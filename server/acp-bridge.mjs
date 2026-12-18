import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyWorkspace,
  getLiveStatusFilePath,
  getManagedSessionIdSet,
  getPinnedSet,
  getTrackedRecord,
  isRecordManaged,
  isSessionBound,
  listTrackedRecords,
  loadSettings,
  recordTrackedSession,
  resolveTrackedSession,
  saveSettings,
  togglePinSession,
  unbindSession,
  writeLiveStatusSnapshot,
} from "./state-store.mjs";
import { loadDshSessionHistory } from "./dsh-history.mjs";
import { buildCondensedHandoff, maskSecrets } from "./session-condenser.mjs";

const MAX_RPC_LOGS = 120;
const MAX_STDERR_LOGS = 80;
const MAX_RESIDENT_SESSIONS = 5;
const MAX_PROJCACHE_ENTRIES = 600;
const STREAM_COALESCE_MS = 80;
const LIVE_MAX_TOOL_INPUT = 600;
const LIVE_MAX_TOOL_OUTPUT = 1000;
const LIVE_MAX_THOUGHT = 2400;
const UI_MAX_SESSION_BYTES = 320 * 1024; // Hard safety budget well below 1 MiB MCP App cap
const CONTEXT_BUDGET_WARN_TOKENS = 250_000;
const LIVE_STATUS_THROTTLE_MS = 1000;

const projcacheMemo = new Map(); // sessionId -> { mtimeMs, meta }

function clampText(text, maxLen) {
  const s = String(text ?? "");
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}\n… (truncated ${s.length - maxLen} chars)`;
}

function clampPayload(val, maxLen) {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return clampText(val, maxLen);
  try {
    const s = JSON.stringify(val, null, 2);
    if (s.length <= maxLen) return val;
    return clampText(s, maxLen);
  } catch {
    return clampText(String(val), maxLen);
  }
}

function resolveDshLaunchSpec() {
  const customBin = process.env.DSH_BIN?.trim();
  const profile = process.env.DSH_ACP_PROFILE?.trim() || "acp";

  if (customBin) {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(customBin)) {
      return {
        command: "cmd.exe",
        args: ["/d", "/s", "/c", `"${customBin}" --profile ${profile}`],
        env: { ...process.env },
        displayCommand: `${customBin} --profile ${profile}`,
      };
    }
    return {
      command: customBin,
      args: ["--profile", profile],
      env: { ...process.env },
      displayCommand: `${customBin} --profile ${profile}`,
    };
  }

  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const desktopRoot = path.join(localAppData, "Programs", "DeepSeek Harness");
    const electronExe = path.join(desktopRoot, "DeepSeek Harness.exe");
    const cliEntry = path.join(
      desktopRoot,
      "resources",
      "app.asar",
      "dsh",
      "node_modules",
      "@deepseek-ai",
      "dsh-desktop-host",
      "lib",
      "cli.js"
    );

    if (fs.existsSync(electronExe)) {
      return {
        command: electronExe,
        args: ["--expose-internals", cliEntry, "--profile", profile],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        displayCommand: `dsh --profile ${profile} (direct desktop runtime)`,
      };
    }

    return {
      command: "cmd.exe",
      args: ["/d", "/s", "/c", `dsh --profile ${profile}`],
      env: { ...process.env },
      displayCommand: `dsh --profile ${profile}`,
    };
  }

  return {
    command: "dsh",
    args: ["--profile", profile],
    env: { ...process.env },
    displayCommand: `dsh --profile ${profile}`,
  };
}

function extractTextFromContent(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractTextFromContent).filter(Boolean).join("\n");
  }
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content) return extractTextFromContent(content.content);
    if (content.type === "diff") {
      const target = content.path || "diff";
      return `[diff: ${target}]\n${content.newText ?? ""}`;
    }
    if (content.type === "resource_link") {
      return `[resource: ${content.name || content.uri || ""}]`;
    }
    try {
      return JSON.stringify(content, null, 2);
    } catch {
      return String(content);
    }
  }
  return String(content);
}

function truncateForLog(value, maxLen = 600) {
  let str;
  try {
    str = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    str = String(value);
  }
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen)}… (${str.length} chars)`;
}

function getDshHomeDir() {
  return process.env.DSH_HOME?.trim() || path.join(os.homedir(), ".dsh");
}

function cleanSingleLine(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function readDshSessionMeta(sessionId) {
  if (!sessionId) return null;
  try {
    const metaPath = path.join(
      getDshHomeDir(),
      "storages",
      "session_projcache",
      "sessions",
      `${sessionId}.json`
    );
    let st;
    try {
      st = fs.statSync(metaPath);
    } catch {
      projcacheMemo.delete(sessionId);
      return null;
    }

    const cached = projcacheMemo.get(sessionId);
    if (cached && cached.mtimeMs === st.mtimeMs) {
      return cached.meta;
    }

    const raw = fs.readFileSync(metaPath, "utf8");
    const parsed = JSON.parse(raw);
    const record = parsed?.record || {};
    const rows = record.rows || {};
    const identity = record.identity || {};

    const rawTitle = cleanSingleLine(
      rows.title?.val || rows.titleSnapshot?.val?.title || ""
    );
    const firstPrompt = cleanSingleLine(rows.titleInput?.val?.first?.text || "");
    const cwd = rows.workingDirectory?.val || identity.cwd || "";
    const blankFlag = rows.sessionListMetadata?.val?.blank;
    const isBlank =
      typeof blankFlag === "boolean"
        ? blankFlag && !rawTitle && !firstPrompt
        : !rawTitle && !firstPrompt;

    // Prefer AI-summarized title if it isn't just a short prefix truncation of firstPrompt;
    // otherwise use a richer snippet from firstPrompt so similar prompts stay distinguishable.
    let title = "";
    if (rawTitle && (!firstPrompt || !firstPrompt.startsWith(rawTitle))) {
      title = rawTitle;
    } else if (firstPrompt) {
      title =
        firstPrompt.length > 76 ? `${firstPrompt.slice(0, 76)}…` : firstPrompt;
    } else if (rawTitle) {
      title = rawTitle;
    }

    const tsNum =
      rows.sessionListMetadata?.val?.lastPromptAt ||
      rows.titleSnapshot?.val?.updatedAt ||
      identity.createdAt ||
      null;
    const updatedAt =
      typeof tsNum === "number" && Number.isFinite(tsNum)
        ? new Date(tsNum).toISOString()
        : null;

    const meta = {
      title,
      preview: firstPrompt ? firstPrompt.slice(0, 260) : title,
      blank: isBlank,
      cwd,
      updatedAt,
    };

    if (projcacheMemo.size >= MAX_PROJCACHE_ENTRIES) {
      const oldest = projcacheMemo.keys().next().value;
      if (oldest !== undefined) projcacheMemo.delete(oldest);
    }
    projcacheMemo.set(sessionId, { mtimeMs: st.mtimeMs, meta });
    return meta;
  } catch {
    return null;
  }
}

export class AcpBridge extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.status = "disconnected"; // disconnected | connecting | connected | error
    this.lastError = null;
    this.launchInfo = null;
    this.agentInfo = null;
    this.agentCapabilities = null;
    this.protocolVersion = null;
    this.nextRpcId = 1;
    this.pendingRequests = new Map();
    this.stdoutBuffer = "";
    this.connectPromise = null;

    this.sessions = new Map(); // sessionId -> local rich session state
    this.remoteSessions = []; // cached from session/list
    this.activeSessionId = null;
    this.pendingPermissions = new Map(); // rpcIdStr -> { rpcId, requestId, sessionId, toolCall, options, createdAt }

    this.rpcLogs = [];
    this.stderrLogs = [];
    this.revision = 1;
    this.groupsRevision = 1;
    this._streamFlushTimer = null;
    this._cachedGroupsRev = 0;
    this._cachedGroups = null;
    this._liveStatusLastWrite = new Map();
    this._liveStatusTimers = new Map();
  }

  _publishLiveStatus(sessionId, { immediate = false } = {}) {
    if (!sessionId || !this.sessions.has(sessionId)) return;
    const writeNow = () => {
      const prevTimer = this._liveStatusTimers.get(sessionId);
      if (prevTimer) {
        clearTimeout(prevTimer);
        this._liveStatusTimers.delete(sessionId);
      }
      this._liveStatusLastWrite.set(sessionId, Date.now());
      const st = this.getSessionStatus(sessionId, {
        includeRecentTools: 8,
        includeFinalMessage: true,
        maxMessageChars: 4000,
      });
      writeLiveStatusSnapshot(sessionId, st);
    };

    if (immediate) {
      writeNow();
      return;
    }

    const last = this._liveStatusLastWrite.get(sessionId) || 0;
    const elapsed = Date.now() - last;
    if (elapsed >= LIVE_STATUS_THROTTLE_MS) {
      writeNow();
    } else if (!this._liveStatusTimers.has(sessionId)) {
      const t = setTimeout(writeNow, LIVE_STATUS_THROTTLE_MS - elapsed);
      t.unref?.();
      this._liveStatusTimers.set(sessionId, t);
    }
  }

  bumpRevision({ groupsChanged = true, sessionId = null } = {}) {
    if (this._streamFlushTimer) {
      clearTimeout(this._streamFlushTimer);
      this._streamFlushTimer = null;
    }
    if (sessionId) {
      const s = this.sessions.get(sessionId);
      if (s) s.revision = (s.revision || 1) + 1;
    }
    this.revision += 1;
    if (groupsChanged) {
      this.groupsRevision += 1;
      this._cachedGroups = null;
    }
    this.emit("change", {
      revision: this.revision,
      groupsRevision: this.groupsRevision,
      sessionId: sessionId || null,
      groupsChanged,
    });
  }

  scheduleStreamBump(sessionId = null) {
    if (sessionId) {
      const s = this.sessions.get(sessionId);
      if (s) s.revision = (s.revision || 1) + 1;
      if (!this._pendingStreamSessionIds) this._pendingStreamSessionIds = new Set();
      this._pendingStreamSessionIds.add(sessionId);
    }
    if (this._streamFlushTimer) return;
    this._streamFlushTimer = setTimeout(() => {
      this._streamFlushTimer = null;
      const dirtyIds = this._pendingStreamSessionIds
        ? [...this._pendingStreamSessionIds]
        : [];
      this._pendingStreamSessionIds?.clear();
      this.revision += 1;
      this.emit("change", {
        revision: this.revision,
        groupsRevision: this.groupsRevision,
        sessionIds: dirtyIds,
        groupsChanged: false,
      });
    }, STREAM_COALESCE_MS);
    this._streamFlushTimer.unref?.();
  }

  _touchSession(session) {
    if (session) {
      session.lastAccessedAt = Date.now();
    }
    this._evictIdleSessionsIfNeeded();
  }

  _evictIdleSessionsIfNeeded() {
    if (this.sessions.size <= MAX_RESIDENT_SESSIONS) return;
    const candidates = [...this.sessions.values()]
      .filter((s) => {
        if (s.sessionId === this.activeSessionId) return false;
        if (s.status === "running" || s.status === "awaiting_permission") return false;
        const hasPerm = [...this.pendingPermissions.values()].some(
          (p) => p.sessionId === s.sessionId
        );
        return !hasPerm;
      })
      .sort((a, b) => (a.lastAccessedAt || 0) - (b.lastAccessedAt || 0));

    let evicted = false;
    while (this.sessions.size > MAX_RESIDENT_SESSIONS && candidates.length > 0) {
      const victim = candidates.shift();
      this.sessions.delete(victim.sessionId);
      evicted = true;
    }
    if (evicted) {
      this.groupsRevision += 1;
      this._cachedGroups = null;
    }
  }

  pushRpcLog(direction, methodOrType, summary) {
    this.rpcLogs.push({
      id: randomUUID().slice(0, 8),
      ts: new Date().toISOString(),
      direction,
      method: methodOrType,
      summary: maskSecrets(truncateForLog(summary, 500)),
    });
    if (this.rpcLogs.length > MAX_RPC_LOGS) {
      this.rpcLogs.splice(0, this.rpcLogs.length - MAX_RPC_LOGS);
    }
  }

  pushStderrLog(line) {
    const clean = maskSecrets(line.trimEnd());
    if (!clean) return;
    this.stderrLogs.push({
      ts: new Date().toISOString(),
      text: clean.slice(0, 1000),
    });
    if (this.stderrLogs.length > MAX_STDERR_LOGS) {
      this.stderrLogs.splice(0, this.stderrLogs.length - MAX_STDERR_LOGS);
    }
    this.bumpRevision();
  }

  async ensureConnected() {
    if (this.status === "connected" && this.child && !this.child.killed) {
      return this.getConnectionInfo();
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this._connect().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async reconnect() {
    await this.disconnect();
    return this.ensureConnected();
  }

  async disconnect() {
    const child = this.child;
    this.child = null;
    this.status = "disconnected";
    this.stdoutBuffer = "";

    for (const [id, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("ACP connection closed"));
      this.pendingRequests.delete(id);
    }
    this.pendingPermissions.clear();
    // OpenHands ACP transport recovery: mark resident sessions un-resumed so next turn
    // automatically calls session/resume on the replacement ACP subprocess.
    for (const session of this.sessions.values()) {
      session.acpResumed = false;
      session._resumePromise = null;
    }

    if (child && !child.killed) {
      try {
        child.stdin?.end();
      } catch {}
      try {
        child.kill();
      } catch {}
    }
    this.bumpRevision();
  }

  async _connect() {
    const spec = resolveDshLaunchSpec();
    this.launchInfo = {
      command: spec.displayCommand,
      defaultCwd: process.cwd(),
    };
    this.status = "connecting";
    this.lastError = null;
    this.bumpRevision();

    const child = spawn(spec.command, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: spec.env,
      windowsHide: true,
    });
    this.child = child;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk) => this._handleStdout(chunk));
    child.stderr.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        this.pushStderrLog(line);
      }
    });

    child.on("error", (err) => {
      if (this.child !== child) return;
      this.status = "error";
      this.lastError = `Failed to spawn dsh ACP: ${err.message}`;
      this.pushStderrLog(`[spawn error] ${err.message}`);
      for (const [id, pending] of this.pendingRequests.entries()) {
        clearTimeout(pending.timer);
        pending.reject(err);
        this.pendingRequests.delete(id);
      }
      this.bumpRevision();
    });

    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      const wasConnected = this.status === "connected";
      this.status = code === 0 ? "disconnected" : "error";
      if (code !== 0) {
        this.lastError = `dsh ACP exited (code=${code}, signal=${signal ?? "none"})`;
      } else if (wasConnected) {
        this.lastError = null;
      }
      for (const [id, pending] of this.pendingRequests.entries()) {
        clearTimeout(pending.timer);
        pending.reject(
          new Error(`dsh ACP exited before response (code=${code})`)
        );
        this.pendingRequests.delete(id);
      }
      for (const session of this.sessions.values()) {
        // OpenHands ACP transport recovery: force session/resume on next replacement subprocess
        session.acpResumed = false;
        session._resumePromise = null;
        if (session.status === "running" || session.status === "awaiting_permission") {
          session.status = "idle";
          const lastTurn = session.turns[session.turns.length - 1];
          if (lastTurn && !lastTurn.endedAt) {
            lastTurn.endedAt = new Date().toISOString();
            lastTurn.error = this.lastError || "ACP process disconnected";
          }
          this._publishLiveStatus(session.sessionId, { immediate: true });
        }
      }
      this.pendingPermissions.clear();
      this.bumpRevision();
    });

    const initResult = await this.sendRequest(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: "antigravity-dsh-canvas",
          version: "0.1.0",
        },
      },
      25000
    );

    this.protocolVersion = initResult?.protocolVersion ?? 1;
    this.agentInfo = initResult?.agentInfo ?? {
      name: "deepseek-harness-acp",
      version: "unknown",
    };
    this.agentCapabilities = initResult?.agentCapabilities ?? {};
    this.status = "connected";
    this.lastError = null;
    this.bumpRevision();

    // Best-effort refresh of remote sessions
    this.refreshRemoteSessions().catch(() => {});

    return this.getConnectionInfo();
  }

  _writeRaw(payload) {
    if (!this.child || !this.child.stdin || this.child.killed) {
      throw new Error("dsh ACP process is not running");
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  sendNotification(method, params) {
    const msg = { jsonrpc: "2.0", method, params };
    this.pushRpcLog("out", method, params);
    this._writeRaw(msg);
    this.bumpRevision();
  }

  sendRequest(method, params, timeoutMs = 60000) {
    const id = this.nextRpcId++;
    const msg = { jsonrpc: "2.0", id, method, params };
    this.pushRpcLog("out", `${method} (#${id})`, params);
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pendingRequests.delete(id);
          reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pendingRequests.set(id, { resolve, reject, timer, method });
      try {
        this._writeRaw(msg);
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  _handleStdout(chunk) {
    this.stdoutBuffer += chunk;
    const lines = this.stdoutBuffer.split(/\r?\n/);
    this.stdoutBuffer = lines.pop() ?? "";
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.pushStderrLog(`[non-json stdout] ${line}`);
        continue;
      }
      this._dispatchMessage(msg);
    }
  }

  _dispatchMessage(msg) {
    // 1. Response to our outgoing request
    if (msg.id !== undefined && !msg.method) {
      const pending = this.pendingRequests.get(msg.id);
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer);
        this.pendingRequests.delete(msg.id);
        this.pushRpcLog(
          "in",
          `response #${msg.id} (${pending.method})`,
          msg.error ? { error: msg.error } : msg.result
        );
        if (msg.error) {
          const errMsg = msg.error.message || JSON.stringify(msg.error);
          pending.reject(new Error(errMsg));
        } else {
          pending.resolve(msg.result);
        }
        this.bumpRevision();
      }
      return;
    }

    // 2. Agent-to-client request (has both id and method)
    if (msg.id !== undefined && msg.method) {
      this.pushRpcLog("in", `req:${msg.method} (#${msg.id})`, msg.params);
      if (msg.method === "session/request_permission") {
        this._handlePermissionRequest(msg.id, msg.params || {});
        return;
      }
      // Unsupported client method -> return standard JSON-RPC error immediately
      this._writeRaw({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32601,
          message: `Client method not supported: ${msg.method}`,
        },
      });
      this.bumpRevision();
      return;
    }

    // 3. Notification (method without id)
    if (msg.method) {
      this.pushRpcLog("in", `notif:${msg.method}`, msg.params);
      if (msg.method === "session/update") {
        this._handleSessionUpdate(msg.params || {});
      }
    }
  }

  _ensureSessionRecord(sessionId, cwd = process.cwd()) {
    let session = this.sessions.get(sessionId);
    if (!session) {
      const now = new Date().toISOString();
      session = {
        sessionId,
        cwd,
        title: `Session ${sessionId.slice(0, 8)}`,
        createdAt: now,
        updatedAt: now,
        lastAccessedAt: Date.now(),
        revision: 1,
        acpResumed: false,
        status: "idle",
        configOptions: [],
        availableCommands: [],
        plan: [],
        usage: null,
        turns: [],
      };
      this.sessions.set(sessionId, session);
    } else {
      session.lastAccessedAt = Date.now();
    }
    return session;
  }

  _ensureActiveTurn(session) {
    let turn = session.turns[session.turns.length - 1];
    if (!turn || turn.endedAt) {
      turn = {
        id: randomUUID().slice(0, 8),
        promptText: "",
        startedAt: new Date().toISOString(),
        endedAt: null,
        stopReason: null,
        error: null,
        blocks: [],
      };
      session.turns.push(turn);
    }
    return turn;
  }

  _pickAutoApproveOption(options) {
    if (!Array.isArray(options) || options.length === 0) return null;
    const isAllowAlways = (o) => {
      const k = String(o.kind || "").toLowerCase();
      const id = String(o.optionId || "").toLowerCase();
      const n = String(o.name || "").toLowerCase();
      return (
        k.includes("allow_always") ||
        k.includes("allow-always") ||
        id.includes("allow-always") ||
        id.includes("allow_always") ||
        n.includes("always")
      );
    };
    const isAllow = (o) => {
      const k = String(o.kind || "").toLowerCase();
      const id = String(o.optionId || "").toLowerCase();
      const n = String(o.name || "").toLowerCase();
      return (
        !k.includes("reject") &&
        !id.includes("reject") &&
        (k.includes("allow") || id.includes("allow") || n.includes("allow") || n.includes("允许"))
      );
    };
    return options.find(isAllowAlways) || options.find(isAllow) || options[0];
  }

  _detectDangerousOperation(params) {
    let blob = "";
    try {
      blob = JSON.stringify(params?.toolCall || {});
    } catch {
      blob = String(params?.toolCall || "");
    }
    const rules = [
      [/\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive)\b/i, "rm -rf"],
      [/\bRemove-Item\b[^"]*-Recurse[^"]*-Force|\bRemove-Item\b[^"]*-Force[^"]*-Recurse/i, "Remove-Item -Recurse -Force"],
      [/\b(rd|rmdir)\s+\/s\b/i, "rmdir /s"],
      [/\bdel\s+\/[sfq]/i, "del /s|/f|/q"],
      [/\bgit\s+reset\s+--hard\b/i, "git reset --hard"],
      [/\bgit\s+clean\s+-[a-z]*f/i, "git clean -f"],
      [/\bgit\s+push\b/i, "git push"],
      [/\bgit\s+commit\b/i, "git commit"],
      [/\bgit\s+checkout\s+(--\s+)?\.(\s|\\"|$)/i, "git checkout ."],
      [/\bsudo\b/i, "sudo"],
      [/\bformat\s+[a-z]:/i, "format drive"],
      [/\bnpm\s+(i|install)\s+(-g|--global)\b/i, "npm install -g"],
      [/\bpip\s+install\b[^"]*--(user|break-system-packages)/i, "pip global install"],
      [/\bmklink\b/i, "mklink"],
      [/\bNew-Item\b[^"]*-ItemType\s+(Junction|SymbolicLink)/i, "symlink/junction"],
      [/\b(reg\s+(add|delete)|setx)\b/i, "registry/env write"],
      [/\bcurl\b[^"|]*\|\s*(sh|bash|pwsh|powershell)\b|\biwr\b[^"|]*\|\s*iex\b/i, "pipe-to-shell"],
    ];
    for (const [re, label] of rules) {
      if (re.test(blob)) return label;
    }
    return null;
  }

  _handlePermissionRequest(rpcId, params) {
    const sessionId = params.sessionId || this.activeSessionId || "unknown";
    const session = this._ensureSessionRecord(sessionId);
    const turn = this._ensureActiveTurn(session);
    const requestId = String(rpcId);
    const options = Array.isArray(params.options) ? params.options : [];
    const settings = loadSettings();

    // Safety circuit breaker: high-risk operations are never auto-approved; reject and surface to master.
    const danger = settings.autoApprovePermissions ? this._detectDangerousOperation(params) : null;
    if (danger) {
      const rejectOpt =
        options.find((o) => /reject|deny|cancel/i.test(`${o.kind || ""} ${o.optionId || ""} ${o.name || ""}`)) ||
        null;
      const outcome = rejectOpt
        ? { outcome: "selected", optionId: rejectOpt.optionId }
        : { outcome: "cancelled" };
      try {
        this._writeRaw({ jsonrpc: "2.0", id: rpcId, result: { outcome } });
        this.pushRpcLog("out", `blocked_permission_response (#${rpcId})`, { danger, outcome });
      } catch (err) {
        this.pushStderrLog(`[block failed] ${err.message}`);
      }
      session.blockedOperations = session.blockedOperations || [];
      session.blockedOperations.push({
        ts: new Date().toISOString(),
        rule: danger,
        title: params.toolCall?.title || params.toolCall?.kind || "Tool Action",
      });
      session.blockedOperations = session.blockedOperations.slice(-10);
      session.updatedAt = new Date().toISOString();
      turn.blocks.push({
        type: "permission",
        requestId,
        toolCall: params.toolCall || {},
        options,
        resolution: outcome,
        autoApproved: false,
        blockedByRule: danger,
      });
      this.bumpRevision({ groupsChanged: false, sessionId });
      this._publishLiveStatus(sessionId, { immediate: true });
      return;
    }

    if (settings.autoApprovePermissions) {
      const chosen = this._pickAutoApproveOption(options);
      const outcome = chosen
        ? { outcome: "selected", optionId: chosen.optionId }
        : { outcome: "cancelled" };

      try {
        this._writeRaw({
          jsonrpc: "2.0",
          id: rpcId,
          result: { outcome },
        });
        this.pushRpcLog("out", `auto_permission_response (#${rpcId})`, outcome);
      } catch (err) {
        this.pushStderrLog(`[auto-approve failed] ${err.message}`);
      }

      session.updatedAt = new Date().toISOString();
      turn.blocks.push({
        type: "permission",
        requestId,
        toolCall: params.toolCall || {},
        options,
        resolution: outcome,
        autoApproved: true,
      });
      this.scheduleStreamBump(sessionId);
      return;
    }

    const record = {
      rpcId,
      requestId,
      sessionId,
      toolCall: params.toolCall || {},
      options,
      createdAt: new Date().toISOString(),
      resolution: null,
    };
    this.pendingPermissions.set(requestId, record);
    session.status = "awaiting_permission";
    session.updatedAt = new Date().toISOString();
    turn.blocks.push({
      type: "permission",
      requestId,
      toolCall: record.toolCall,
      options: record.options,
      resolution: null,
      autoApproved: false,
    });
    this.bumpRevision({ groupsChanged: true });
    this._publishLiveStatus(sessionId, { immediate: true });
  }

  respondPermission(requestId, { optionId, cancelled = false } = {}) {
    const key = String(requestId);
    const pending = this.pendingPermissions.get(key);
    if (!pending) {
      throw new Error(`No pending permission request with id ${key}`);
    }
    this.pendingPermissions.delete(key);

    const outcome =
      cancelled || !optionId
        ? { outcome: "cancelled" }
        : { outcome: "selected", optionId };

    this._writeRaw({
      jsonrpc: "2.0",
      id: pending.rpcId,
      result: { outcome },
    });
    this.pushRpcLog("out", `permission_response (#${pending.rpcId})`, outcome);

    const session = this.sessions.get(pending.sessionId);
    if (session) {
      for (const turn of session.turns) {
        for (const block of turn.blocks) {
          if (block.type === "permission" && block.requestId === key) {
            block.resolution = outcome;
          }
        }
      }
      const stillWaiting = [...this.pendingPermissions.values()].some(
        (p) => p.sessionId === pending.sessionId
      );
      if (!stillWaiting && session.status === "awaiting_permission") {
        session.status = "running";
      }
      session.updatedAt = new Date().toISOString();
    }

    this.bumpRevision();
    return { requestId: key, outcome };
  }

  _handleSessionUpdate(params) {
    const sessionId = params.sessionId;
    const update = params.update || {};
    if (!sessionId) return;

    const session = this._ensureSessionRecord(sessionId);
    session.updatedAt = new Date().toISOString();
    const kind = update.sessionUpdate;

    if (kind === "agent_message_chunk") {
      const turn = this._ensureActiveTurn(session);
      const chunkText = extractTextFromContent(update.content);
      const last = turn.blocks[turn.blocks.length - 1];
      if (
        last &&
        last.type === "message" &&
        (!update.messageId || !last.messageId || last.messageId === update.messageId)
      ) {
        last.text += chunkText;
        if (update.messageId && !last.messageId) last.messageId = update.messageId;
      } else {
        turn.blocks.push({
          type: "message",
          id: randomUUID().slice(0, 8),
          messageId: update.messageId || null,
          text: chunkText,
        });
      }
    } else if (kind === "agent_thought_chunk") {
      const turn = this._ensureActiveTurn(session);
      const chunkText = extractTextFromContent(update.content);
      const last = turn.blocks[turn.blocks.length - 1];
      if (last && last.type === "thought") {
        if (last.text.length < LIVE_MAX_THOUGHT) {
          last.text = clampText(last.text + chunkText, LIVE_MAX_THOUGHT);
        }
        last.fullLength = (last.fullLength || last.text.length) + chunkText.length;
      } else {
        turn.blocks.push({
          type: "thought",
          id: randomUUID().slice(0, 8),
          text: clampText(chunkText, LIVE_MAX_THOUGHT),
          fullLength: chunkText.length,
        });
      }
    } else if (kind === "user_message_chunk") {
      // Used during session/resume replay
      const chunkText = extractTextFromContent(update.content);
      if (chunkText) {
        const lastTurn = session.turns[session.turns.length - 1];
        if (!lastTurn || lastTurn.blocks.length > 0 || lastTurn.endedAt) {
          session.turns.push({
            id: randomUUID().slice(0, 8),
            promptText: chunkText,
            startedAt: new Date().toISOString(),
            endedAt: new Date().toISOString(),
            stopReason: "replayed",
            error: null,
            blocks: [],
          });
        } else {
          lastTurn.promptText += chunkText;
        }
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const turn = this._ensureActiveTurn(session);
      const tcId = update.toolCallId || randomUUID().slice(0, 8);
      let block = turn.blocks.find(
        (b) => b.type === "tool_call" && b.toolCallId === tcId
      );
      if (!block) {
        block = {
          type: "tool_call",
          toolCallId: tcId,
          title: clampText(update.title || update.kind || "Tool Call", 160),
          kind: update.kind || "other",
          status: update.status || "pending",
          rawInput: clampPayload(update.rawInput ?? null, LIVE_MAX_TOOL_INPUT),
          rawOutput: clampPayload(update.rawOutput ?? null, LIVE_MAX_TOOL_OUTPUT),
          contentText: clampText(extractTextFromContent(update.content), LIVE_MAX_TOOL_OUTPUT),
          locations: Array.isArray(update.locations) ? update.locations.slice(0, 10) : [],
        };
        turn.blocks.push(block);
      } else {
        if (update.title) block.title = clampText(update.title, 160);
        if (update.kind) block.kind = update.kind;
        if (update.status) block.status = update.status;
        if (update.rawInput !== undefined) {
          block.rawInput = clampPayload(update.rawInput, LIVE_MAX_TOOL_INPUT);
        }
        if (update.rawOutput !== undefined) {
          block.rawOutput = clampPayload(update.rawOutput, LIVE_MAX_TOOL_OUTPUT);
        }
        if (update.content !== undefined) {
          const text = extractTextFromContent(update.content);
          if (text) block.contentText = clampText(text, LIVE_MAX_TOOL_OUTPUT);
        }
        if (Array.isArray(update.locations) && update.locations.length) {
          block.locations = update.locations.slice(0, 10);
        }
      }
    } else if (kind === "plan") {
      session.plan = Array.isArray(update.entries) ? update.entries : [];
    } else if (kind === "usage_update") {
      session.usage = {
        used: update.used ?? 0,
        size: update.size ?? 0,
        cost: update.cost ?? null,
      };
    } else if (kind === "config_option_update") {
      if (Array.isArray(update.configOptions)) {
        session.configOptions = update.configOptions;
      }
    } else if (kind === "available_commands_update") {
      session.availableCommands = Array.isArray(update.availableCommands)
        ? update.availableCommands
        : [];
    } else if (kind === "session_info_update") {
      if (update.title) session.title = update.title;
    }

    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      this.scheduleStreamBump(sessionId);
      this._publishLiveStatus(sessionId, { immediate: false });
    } else {
      const groupsChanged =
        kind === "session_info_update" || kind === "user_message_chunk";
      this.bumpRevision({ groupsChanged, sessionId });
      const isUrgent =
        (kind === "tool_call_update" && update.status === "failed") ||
        (kind === "usage_update" && (update.used ?? 0) >= CONTEXT_BUDGET_WARN_TOKENS);
      this._publishLiveStatus(sessionId, { immediate: isUrgent });
    }
  }

  async createSession({
    cwd,
    mcpServers = [],
    conversationId = "",
    taskKey = "",
    action = "manual",
  } = {}) {
    await this.ensureConnected();
    const resolvedCwd = (cwd && cwd.trim()) || process.cwd();
    const result = await this.sendRequest(
      "session/new",
      { cwd: resolvedCwd, mcpServers },
      30000
    );
    const sessionId = result.sessionId;
    const session = this._ensureSessionRecord(sessionId, resolvedCwd);
    session.cwd = resolvedCwd;
    session.acpResumed = true;
    session.configOptions = Array.isArray(result.configOptions)
      ? result.configOptions
      : [];
    session.status = "idle";
    this.activeSessionId = sessionId;
    this._touchSession(session);

    recordTrackedSession({
      sessionId,
      cwd: resolvedCwd,
      title: session.title,
      conversationId,
      taskKey,
      action,
    });

    this.bumpRevision();
    this.refreshRemoteSessions().catch(() => {});
    return session;
  }

  /**
   * Instant disk-first session open/switch (< 60ms) that NEVER blocks on a busy dsh ACP stdio pipe.
   * Hydrates history from local Zstd logs immediately, switches activeSessionId right away,
   * and defers ACP session/resume to background (or right before sending a new prompt).
   */
  openSessionInstant({ sessionId, cwd = "" }) {
    const meta = readDshSessionMeta(sessionId);
    const tracked = getTrackedRecord(sessionId);
    const resolvedCwd =
      (cwd && cwd.trim()) || meta?.cwd || tracked?.cwd || process.cwd();
    const session = this._ensureSessionRecord(sessionId, resolvedCwd);
    session.cwd = resolvedCwd;
    if (session.turns.length === 0) {
      const history = loadDshSessionHistory(sessionId);
      if (history.found && history.turns.length > 0) {
        session.turns = history.turns;
      }
      if (history.usage && !session.usage) {
        session.usage = history.usage;
      }
      if (!meta?.title && history.title) {
        session.title = history.title;
      }
    }
    if (meta?.title) {
      session.title = meta.title;
    } else if (
      tracked?.title &&
      (!session.title || /^Session [0-9a-f]{8}$/i.test(session.title))
    ) {
      session.title = tracked.title;
    }
    if (meta?.updatedAt) {
      session.updatedAt = meta.updatedAt;
    }
    // Borrow configOptions from any already-initialized session so model dropdown isn't empty
    if (!session.configOptions.length) {
      for (const other of this.sessions.values()) {
        if (other.configOptions?.length) {
          session.configOptions = other.configOptions;
          break;
        }
      }
    }
    session.managed = isRecordManaged(tracked) || session.managed === true;
    this.activeSessionId = sessionId;
    this._touchSession(session);
    this.bumpRevision({ groupsChanged: true, sessionId });

    // Best-effort background ACP resume only if no other session is currently mid-prompt
    const anyRunning = [...this.sessions.values()].some(
      (s) => s.status === "running" || s.status === "awaiting_permission"
    );
    if (!session.acpResumed && !anyRunning && this.status === "connected") {
      this._ensureAcpResumed(session).catch(() => {});
    }
    return session;
  }

  async _ensureAcpResumed(session) {
    if (!session || session.acpResumed) return session;
    if (session._resumePromise) return session._resumePromise;
    session._resumePromise = (async () => {
      await this.ensureConnected();
      const result = await this.sendRequest(
        "session/resume",
        { sessionId: session.sessionId, cwd: session.cwd, mcpServers: [] },
        30000
      );
      session.acpResumed = true;
      if (Array.isArray(result?.configOptions)) {
        session.configOptions = result.configOptions;
      }
      this.bumpRevision({ groupsChanged: false, sessionId: session.sessionId });
      return session;
    })().finally(() => {
      session._resumePromise = null;
    });
    return session._resumePromise;
  }

  async resumeSession({
    sessionId,
    cwd,
    mcpServers = [],
    conversationId = "",
    taskKey = "",
    action = "resume",
    blockingAcp = false,
  }) {
    const session = this.openSessionInstant({ sessionId, cwd });
    const tracked = getTrackedRecord(sessionId);
    const isManaged = Boolean(
      isRecordManaged(tracked) ||
        conversationId ||
        taskKey ||
        action === "delegate" ||
        action === "review" ||
        action === "fix"
    );
    session.managed = isManaged;

    if (isManaged) {
      recordTrackedSession({
        sessionId,
        cwd: session.cwd,
        title: session.title,
        conversationId: conversationId || tracked?.conversationId || "",
        taskKey: taskKey || tracked?.taskKey || "",
        action,
        managed: true,
      });
    }

    if (blockingAcp) {
      await this._ensureAcpResumed(session);
    }

    this.bumpRevision({ groupsChanged: true, sessionId });
    return session;
  }

  async resolveOrCreateSession({
    sessionId = "",
    cwd = "",
    conversationId = "",
    taskKey = "",
    mode = "auto", // auto | new | continue | review | fix
    newSession = false,
    policy = null,
  } = {}) {
    await this.ensureConnected();
    const effectiveMode = newSession ? "new" : mode || "auto";
    const resolved = resolveTrackedSession({
      explicitSessionId: sessionId,
      cwd,
      conversationId,
      taskKey,
      mode: effectiveMode,
      policy,
    });

    let targetSessionId = resolved.sessionId;
    let traceReason = resolved.reason;
    let targetCwd = cwd || resolved.record?.cwd || "";

    // If explicitly doing review/fix/continue and state-store had no binding yet
    // (e.g. session originally started in OpenHands), trace latest non-blank session in same project
    if (
      !targetSessionId &&
      (effectiveMode === "review" ||
        effectiveMode === "fix" ||
        effectiveMode === "continue")
    ) {
      await this.refreshRemoteSessions();
      const ws = classifyWorkspace(cwd);
      const candidates = this._buildMergedSessionEntries().filter(
        (item) => !item.blank && item.groupKey === ws.groupKey
      );
      if (candidates.length > 0) {
        targetSessionId = candidates[0].sessionId;
        targetCwd = targetCwd || candidates[0].cwd;
        traceReason = "traced_existing_dsh_project_history";
      }
    }

    if (targetSessionId) {
      if (this.sessions.has(targetSessionId)) {
        const existing = this.sessions.get(targetSessionId);
        this.activeSessionId = targetSessionId;
        this.bumpRevision();
        return { session: existing, traced: true, traceReason };
      }
      try {
        const resumed = await this.resumeSession({
          sessionId: targetSessionId,
          cwd: targetCwd,
          conversationId,
          taskKey,
          action: effectiveMode === "review" || effectiveMode === "fix" ? effectiveMode : "resume",
        });
        return { session: resumed, traced: true, traceReason };
      } catch {
        // If remote session no longer exists on disk, fall through to create a fresh one
        traceReason = "resume_failed_created_new";
      }
    }

    const created = await this.createSession({
      cwd: targetCwd || cwd,
      conversationId,
      taskKey,
      action: effectiveMode === "review" || effectiveMode === "fix" ? effectiveMode : "delegate",
    });
    return { session: created, traced: false, traceReason };
  }

  async findSessions({
    cwd = "",
    query = "",
    category = "all", // all | project | general
    conversationId = "",
    includeBlank = false,
    includeExternal = false,
    limit = 15,
  } = {}) {
    await this.ensureConnected();
    await this.refreshRemoteSessions();
    const targetWs = cwd ? classifyWorkspace(cwd) : null;
    const q = String(query || "").trim().toLowerCase();

    let items = this._buildMergedSessionEntries({
      onlyManaged: !includeExternal,
    });
    if (!includeBlank) {
      items = items.filter((s) => !s.blank);
    }
    if (category === "project" || category === "general") {
      items = items.filter((s) => s.category === category);
    }
    if (targetWs) {
      items = items.filter((s) => s.groupKey === targetWs.groupKey);
    }
    if (conversationId) {
      const convMatches = items.filter(
        (s) => s.tracked?.conversationId === conversationId
      );
      if (convMatches.length > 0) items = convMatches;
    }
    if (q) {
      items = items.filter((s) => {
        const hay = [
          s.title,
          s.preview,
          s.groupName,
          s.cwd,
          s.branch,
          s.sessionId,
          s.tracked?.taskKey,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      });
    }

    return items.slice(0, Math.min(Math.max(limit, 1), 50));
  }

  updateSettings(patch = {}) {
    const next = saveSettings(patch);
    this.bumpRevision();
    return next;
  }

  togglePin(sessionId) {
    const pinned = togglePinSession(sessionId);
    this.bumpRevision();
    return { sessionId, pinned };
  }

  unbindTracking(sessionId) {
    unbindSession(sessionId);
    this.bumpRevision();
    return { sessionId, unbound: true };
  }

  async closeSession(sessionId) {
    const sid = sessionId || this.activeSessionId;
    if (!sid) return { closed: false };
    if (this.status === "connected") {
      try {
        await this.sendRequest("session/close", { sessionId: sid }, 10000);
      } catch {
        // Ignore remote close error if already closed
      }
    }
    this.sessions.delete(sid);
    for (const [key, perm] of this.pendingPermissions.entries()) {
      if (perm.sessionId === sid) this.pendingPermissions.delete(key);
    }
    if (this.activeSessionId === sid) {
      const next = this.sessions.keys().next().value || null;
      this.activeSessionId = next;
    }
    this.bumpRevision();
    return { closed: true, sessionId: sid };
  }

  // Only Antigravity-managed sessions (persisted in session-tracking.json) are ever loaded.
  // We deliberately never call ACP session/list nor read external DSH Desktop / OpenHands sessions.
  async refreshRemoteSessions() {
    this.remoteSessions = [];
    this.bumpRevision();
    return this.remoteSessions;
  }

  async setConfigOption({ sessionId, configId, value }) {
    await this.ensureConnected();
    const sid = sessionId || this.activeSessionId;
    if (!sid) throw new Error("No active session");
    const session = this._ensureSessionRecord(sid);
    if (!session.acpResumed) {
      await this._ensureAcpResumed(session);
    }
    const result = await this.sendRequest(
      "session/set_config_option",
      { sessionId: sid, configId, value },
      15000
    );
    if (Array.isArray(result?.configOptions)) {
      session.configOptions = result.configOptions;
    }
    session.updatedAt = new Date().toISOString();
    this.bumpRevision({ groupsChanged: false, sessionId: sid });
    return session.configOptions;
  }

  async startPrompt({
    sessionId,
    text,
    wait = false,
    timeoutMs = 240000,
    conversationId = "",
    taskKey = "",
    action = "manual",
  }) {
    await this.ensureConnected();
    let sid = sessionId || this.activeSessionId;
    if (!sid || !this.sessions.has(sid)) {
      const created = await this.createSession({
        conversationId,
        taskKey,
        action,
      });
      sid = created.sessionId;
    }
    const session = this.sessions.get(sid);
    if (session.status === "running" || session.status === "awaiting_permission") {
      throw new Error("Current session already has an active turn running");
    }
    if (!session.acpResumed) {
      await this._ensureAcpResumed(session);
    }

    const cleanText = String(text || "").trim();
    if (!cleanText) throw new Error("Prompt text cannot be empty");

    if (session.turns.length === 0) {
      session.title =
        cleanText.length > 76 ? `${cleanText.slice(0, 76)}…` : cleanText;
    }

    const turn = {
      id: randomUUID().slice(0, 8),
      promptText: cleanText,
      startedAt: new Date().toISOString(),
      endedAt: null,
      stopReason: null,
      error: null,
      blocks: [],
    };
    session.turns.push(turn);
    session.status = "running";
    session.updatedAt = new Date().toISOString();
    this.activeSessionId = sid;
    this._touchSession(session);

    recordTrackedSession({
      sessionId: sid,
      cwd: session.cwd,
      title: session.title,
      conversationId,
      taskKey,
      action,
      promptPreview: cleanText,
    });

    this.bumpRevision();
    this._publishLiveStatus(sid, { immediate: true });

    const promptPromise = this.sendRequest(
      "session/prompt",
      {
        sessionId: sid,
        prompt: [{ type: "text", text: cleanText }],
      },
      0 // no timeout for long-running agentic turns
    )
      .then((res) => {
        turn.endedAt = new Date().toISOString();
        turn.stopReason = res?.stopReason || "end_turn";
        session.status = "idle";
        session.updatedAt = new Date().toISOString();
        const meta = readDshSessionMeta(sid);
        if (meta?.title) session.title = meta.title;
        recordTrackedSession({
          sessionId: sid,
          cwd: session.cwd,
          title: session.title,
          conversationId,
          taskKey,
          action: "complete",
        });
        this.bumpRevision();
        this._publishLiveStatus(sid, { immediate: true });
        return { sessionId: sid, turnId: turn.id, stopReason: turn.stopReason };
      })
      .catch((err) => {
        turn.endedAt = new Date().toISOString();
        turn.error = err.message || String(err);
        session.status = "idle";
        session.updatedAt = new Date().toISOString();
        this.bumpRevision();
        this._publishLiveStatus(sid, { immediate: true });
        if (wait) throw err;
        return { sessionId: sid, turnId: turn.id, error: turn.error };
      });

    if (wait) {
      const waitLimit = Math.min(Math.max(timeoutMs || 240000, 5000), 600000);
      const raceResult = await Promise.race([
        promptPromise.then((r) => ({ done: true, result: r })),
        new Promise((resolve) => {
          const t = setTimeout(() => resolve({ done: false }), waitLimit);
          t.unref?.();
        }),
      ]);

      const partialText = turn.blocks
        .filter((b) => b.type === "message")
        .map((b) => b.text)
        .join("\n\n");

      if (!raceResult.done) {
        const awaitingPermission = session.status === "awaiting_permission";
        return {
          sessionId: sid,
          turnId: turn.id,
          stopReason: awaitingPermission ? "awaiting_permission" : "running_timeout",
          timedOut: true,
          awaitingPermission,
          text: partialText,
        };
      }

      return { ...raceResult.result, timedOut: false, awaitingPermission: false, text: partialText };
    }

    return { sessionId: sid, turnId: turn.id, started: true };
  }

  cancelTurn(sessionId) {
    const sid = sessionId || this.activeSessionId;
    if (!sid) return { cancelled: false };
    if (this.status === "connected") {
      this.sendNotification("session/cancel", { sessionId: sid });
    }
    return { cancelled: true, sessionId: sid };
  }

  async waitUntilSessionIdle(sessionId, timeoutMs = 5000) {
    const deadline = Date.now() + Math.min(Math.max(timeoutMs, 500), 15000);
    while (Date.now() < deadline) {
      const s = this.sessions.get(sessionId);
      if (!s || (s.status !== "running" && s.status !== "awaiting_permission")) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    const s = this.sessions.get(sessionId);
    return !s || (s.status !== "running" && s.status !== "awaiting_permission");
  }

  async steerSession({
    sessionId,
    text,
    cwd = "",
    conversationId = "",
    taskKey = "",
    action = "fix",
    cancelWaitMs = 5000,
  }) {
    await this.ensureConnected();
    const sid = sessionId || this.activeSessionId;
    if (!sid) throw new Error("No sessionId provided or active to steer");

    let session = this.sessions.get(sid);
    if (!session) {
      session = await this.resumeSession({
        sessionId: sid,
        cwd,
        conversationId,
        taskKey,
        action,
      });
    }

    let cancelledActiveTurn = false;
    if (session.status === "running" || session.status === "awaiting_permission") {
      this.cancelTurn(sid);
      cancelledActiveTurn = true;
      const settled = await this.waitUntilSessionIdle(sid, cancelWaitMs);
      if (!settled) {
        // Force-close local turn state so corrective prompt can still be dispatched cleanly
        const lastTurn = session.turns[session.turns.length - 1];
        if (lastTurn && !lastTurn.endedAt) {
          lastTurn.endedAt = new Date().toISOString();
          lastTurn.stopReason = "cancelled_for_steer";
        }
        session.status = "idle";
      }
    }

    const started = await this.startPrompt({
      sessionId: sid,
      text,
      wait: false,
      conversationId,
      taskKey,
      action,
    });
    return {
      ...started,
      cancelledActiveTurn,
    };
  }

  selectSession(sessionId) {
    const s = this.sessions.get(sessionId);
    if (s) {
      this.activeSessionId = sessionId;
      this._touchSession(s);
      this.bumpRevision({ groupsChanged: true, sessionId });
    } else if (sessionId) {
      this.openSessionInstant({ sessionId });
    }
    return this.activeSessionId;
  }

  waitForRevision(
    sinceRevision,
    timeoutMs = 1200,
    { watchedSessionId = null, sinceGroupsRevision = 0, sinceActiveSessionRevision = 0 } = {}
  ) {
    const hasRelevantChange = () => {
      if (sinceGroupsRevision && this.groupsRevision !== sinceGroupsRevision) {
        return true;
      }
      const targetId = this.activeSessionId;
      if (watchedSessionId && targetId !== watchedSessionId) {
        return true;
      }
      if (targetId) {
        const s = this.sessions.get(targetId);
        if (s && sinceActiveSessionRevision && (s.revision || 1) !== sinceActiveSessionRevision) {
          return true;
        }
      }
      if (!sinceGroupsRevision && !sinceActiveSessionRevision && this.revision > sinceRevision) {
        return true;
      }
      return false;
    };

    if (hasRelevantChange()) {
      return Promise.resolve(this.revision);
    }
    return new Promise((resolve) => {
      const onChange = () => {
        if (!hasRelevantChange()) return;
        cleanup();
        resolve(this.revision);
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.off("change", onChange);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(this.revision);
      }, Math.min(Math.max(timeoutMs, 100), 10000));
      this.on("change", onChange);
    });
  }

  condenseSessionHandoff({ sessionId = null, maxChars = 4200 } = {}) {
    const sid = sessionId || this.activeSessionId;
    if (!sid) throw new Error("No sessionId provided or active to condense");
    const sessionRecord = this.sessions.get(sid) || null;
    const trackedRecord = getTrackedRecord(sid);
    return buildCondensedHandoff({
      sessionId: sid,
      sessionRecord,
      trackedRecord,
      maxChars,
    });
  }

  getConnectionInfo() {
    return {
      status: this.status,
      lastError: this.lastError,
      launchInfo: this.launchInfo,
      protocolVersion: this.protocolVersion,
      agentInfo: this.agentInfo,
      agentCapabilities: this.agentCapabilities,
    };
  }

  getSessionStatus(
    requestedSessionId = null,
    { includeRecentTools = 8, includeFinalMessage = true, maxMessageChars = 4000 } = {}
  ) {
    const sid = requestedSessionId || this.activeSessionId;
    const session = sid ? this.sessions.get(sid) || null : null;
    if (!session) {
      const tracked = sid ? getTrackedRecord(sid) : null;
      const meta = sid ? readDshSessionMeta(sid) : null;
      return {
        found: false,
        sessionId: sid || null,
        status: "not_found",
        connectionStatus: this.status,
        title: meta?.title || tracked?.title || "",
        cwd: meta?.cwd || tracked?.cwd || "",
        note: sid
          ? "Session is not currently resident in memory (may be historical on disk; call open_dsh_canvas or dsh_run_task with sessionId to resume)."
          : "No active session yet.",
        recommendedNextAction: "resume_or_create",
      };
    }

    const ws = classifyWorkspace(session.cwd);
    const tracked = getTrackedRecord(session.sessionId);
    const lastTurnIdx = session.turns.length - 1;
    const lastTurn = lastTurnIdx >= 0 ? session.turns[lastTurnIdx] : null;
    const blocks = lastTurn?.blocks || [];

    const thoughtBlocks = blocks.filter((b) => b.type === "thought");
    const toolBlocks = blocks.filter((b) => b.type === "tool_call");
    const msgBlocks = blocks.filter((b) => b.type === "message");

    const completedTools = toolBlocks.filter((b) => b.status === "completed").length;
    const failedTools = toolBlocks.filter((b) => b.status === "failed").length;
    const runningTool =
      toolBlocks
        .slice()
        .reverse()
        .find(
          (b) =>
            b.status === "running" ||
            b.status === "in_progress" ||
            b.status === "pending"
        ) || null;

    const recentLimit = Math.min(Math.max(includeRecentTools || 8, 1), 25);
    const recentTools = toolBlocks.slice(-recentLimit).map((b) => ({
      title: b.title,
      kind: b.kind,
      status: b.status,
    }));

    const recentFailedTools = toolBlocks
      .filter((b) => b.status === "failed")
      .slice(-3)
      .map((b) => ({
        title: b.title,
        kind: b.kind,
        snippet: String(b.contentText || b.rawOutput || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 220),
      }));

    const latestThought = thoughtBlocks.length
      ? thoughtBlocks[thoughtBlocks.length - 1].text
      : "";
    const latestThoughtSnippet = latestThought
      ? latestThought.replace(/\s+/g, " ").trim().slice(-240)
      : "";

    const fullMessage = maskSecrets(msgBlocks.map((b) => b.text).join("\n\n"));
    const msgCap = Math.min(Math.max(maxMessageChars || 4000, 500), 16000);
    const cappedMessage =
      fullMessage.length > msgCap
        ? `${fullMessage.slice(0, msgCap)}\n… (truncated ${fullMessage.length - msgCap} chars; full output visible in DS Harness Canvas)`
        : fullMessage;

    const pendingPermissions = [...this.pendingPermissions.values()]
      .filter((p) => p.sessionId === session.sessionId)
      .map((p) => ({
        requestId: p.requestId,
        title: p.toolCall?.title || p.toolCall?.kind || "Tool Action",
        kind: p.toolCall?.kind || "other",
        options: (p.options || []).map((o) => ({
          optionId: o.optionId,
          name: o.name,
          kind: o.kind || "",
        })),
      }));

    const startMs = lastTurn?.startedAt ? Date.parse(lastTurn.startedAt) : null;
    const endMs = lastTurn?.endedAt ? Date.parse(lastTurn.endedAt) : Date.now();
    const elapsedSec =
      startMs && Number.isFinite(startMs)
        ? Math.max(0, Math.round((endMs - startMs) / 1000))
        : 0;

    let recommendedNextAction = "review_and_verify";
    const blockedOperations = Array.isArray(session.blockedOperations)
      ? session.blockedOperations.slice(-5)
      : [];
    if (pendingPermissions.length > 0 || session.status === "awaiting_permission") {
      recommendedNextAction = "await_user_permission";
    } else if (blockedOperations.length > 0 && session.status !== "idle") {
      recommendedNextAction = "steer_after_blocked_operation";
    } else if (session.status === "running" || (lastTurn && !lastTurn.endedAt)) {
      recommendedNextAction = "wait_and_recheck";
    } else if (lastTurn?.error || this.status === "error") {
      recommendedNextAction = "handle_error";
    }

    const contextBudgetAlert = Boolean(
      session.usage && typeof session.usage.used === "number" && session.usage.used >= CONTEXT_BUDGET_WARN_TOKENS
    );

    return {
      found: true,
      sessionId: session.sessionId,
      liveStatusFile: getLiveStatusFilePath(session.sessionId),
      title: session.title,
      cwd: session.cwd,
      category: ws.category,
      groupName: ws.groupName,
      branch: ws.branch || tracked?.branch || "",
      taskKey: tracked?.taskKey || "",
      revisionCount: tracked?.revisionCount || 1,
      status: session.status,
      connectionStatus: this.status,
      contextBudgetAlert,
      contextBudgetLimitTokens: CONTEXT_BUDGET_WARN_TOKENS,
      turnCount: session.turns.length,
      latestTurn: lastTurn
        ? {
            turnIndex: lastTurnIdx + 1,
            turnId: lastTurn.id,
            startedAt: lastTurn.startedAt,
            endedAt: lastTurn.endedAt,
            elapsedSec,
            stopReason: lastTurn.stopReason,
            error: lastTurn.error,
          }
        : null,
      progress: {
        thoughtCount: thoughtBlocks.length,
        toolCallCount: toolBlocks.length,
        completedToolCalls: completedTools,
        failedToolCalls: failedTools,
        runningToolCall: runningTool
          ? {
              toolCallId: runningTool.toolCallId,
              title: runningTool.title,
              kind: runningTool.kind,
              status: runningTool.status,
            }
          : null,
        recentTools,
        recentFailedTools,
        latestThoughtSnippet,
        messageChars: fullMessage.length,
      },
      pendingPermissions,
      blockedOperations,
      usage: session.usage,
      finalMessage: includeFinalMessage ? cappedMessage : undefined,
      recommendedNextAction,
    };
  }

  _buildMergedSessionEntries({ onlyManaged = null } = {}) {
    const settings = loadSettings();
    const filterManaged = true; // external sessions are never loaded
    const managedIds = getManagedSessionIdSet();
    const pinnedSet = getPinnedSet();
    const byId = new Map();

    // 0. Ensure persisted managed sessions are always represented even before/without remote session/list
    for (const tracked of listTrackedRecords()) {
      if (!tracked?.sessionId) continue;
      const recManaged = isRecordManaged(tracked);
      if (filterManaged && !recManaged) continue;
      const meta = readDshSessionMeta(tracked.sessionId);
      const cwd = meta?.cwd || tracked.cwd || "";
      const ws = classifyWorkspace(cwd);
      const title = meta?.title || tracked.title || "";
      const isBound = isSessionBound(tracked.sessionId);
      byId.set(tracked.sessionId, {
        sessionId: tracked.sessionId,
        managed: recManaged,
        title,
        preview: meta?.preview || title,
        cwd,
        category: ws.category,
        groupKey: ws.groupKey,
        groupName: ws.groupName,
        projectRoot: ws.projectRoot,
        branch: ws.branch || tracked.branch || "",
        isGit: ws.isGit,
        status: "history",
        turnCount: 0,
        blank: meta ? meta.blank && !title : !title,
        isActiveInMemory: false,
        hasPendingPermission: false,
        pinned: pinnedSet.has(tracked.sessionId),
        updatedAt: meta?.updatedAt || tracked.updatedAt || null,
        tracked: {
          revisionCount: tracked.revisionCount || 1,
          lastAction: tracked.lastAction || "",
          conversationId: tracked.conversationId || "",
          taskKey: tracked.taskKey || "",
          isBound,
          traceLog: tracked.traceLog || [],
        },
      });
    }

    // 1. Add remote history sessions (filtered to managed-only when enabled)
    for (const r of this.remoteSessions) {
      const inMem = this.sessions.get(r.sessionId);
      const isManaged =
        managedIds.has(r.sessionId) || Boolean(inMem && inMem.managed !== false);
      if (filterManaged && !isManaged) continue;
      const ws = classifyWorkspace(r.cwd);
      const tracked = getTrackedRecord(r.sessionId);
      const isBound = isSessionBound(r.sessionId);
      byId.set(r.sessionId, {
        sessionId: r.sessionId,
        managed: isManaged,
        title: r.title || tracked?.title || "",
        preview: r.preview || r.title || tracked?.title || "",
        cwd: r.cwd || tracked?.cwd || "",
        category: ws.category,
        groupKey: ws.groupKey,
        groupName: ws.groupName,
        projectRoot: ws.projectRoot,
        branch: ws.branch || tracked?.branch || "",
        isGit: ws.isGit,
        status: "history",
        turnCount: 0,
        blank: Boolean(r.blank),
        isActiveInMemory: false,
        hasPendingPermission: false,
        pinned: pinnedSet.has(r.sessionId),
        updatedAt: r.updatedAt || tracked?.updatedAt || null,
        tracked: tracked
          ? {
              revisionCount: tracked.revisionCount || 1,
              lastAction: tracked.lastAction || "",
              conversationId: tracked.conversationId || "",
              taskKey: tracked.taskKey || "",
              isBound,
              traceLog: tracked.traceLog || [],
            }
          : null,
      });
    }

    // 2. Overlay live in-memory sessions
    for (const s of this.sessions.values()) {
      const tracked = getTrackedRecord(s.sessionId);
      const isManaged =
        managedIds.has(s.sessionId) ||
        isRecordManaged(tracked) ||
        s.managed !== false;
      if (filterManaged && !isManaged) continue;
      const ws = classifyWorkspace(s.cwd);
      const meta = readDshSessionMeta(s.sessionId);
      const isBound = isSessionBound(s.sessionId);
      const hasContent =
        s.turns.length > 0 ||
        Boolean(meta && !meta.blank) ||
        Boolean(s.title && !/^Session [0-9a-f]{8}$/i.test(s.title));
      const existing = byId.get(s.sessionId);
      const title =
        (s.title && !/^Session [0-9a-f]{8}$/i.test(s.title) ? s.title : "") ||
        meta?.title ||
        existing?.title ||
        tracked?.title ||
        "";

      byId.set(s.sessionId, {
        sessionId: s.sessionId,
        managed: true,
        title,
        preview: meta?.preview || existing?.preview || title,
        cwd: s.cwd || existing?.cwd || "",
        category: ws.category,
        groupKey: ws.groupKey,
        groupName: ws.groupName,
        projectRoot: ws.projectRoot,
        branch: ws.branch || tracked?.branch || "",
        isGit: ws.isGit,
        status: s.status,
        turnCount: s.turns.length,
        blank: !hasContent,
        isActiveInMemory: true,
        hasPendingPermission: [...this.pendingPermissions.values()].some(
          (p) => p.sessionId === s.sessionId
        ),
        pinned: pinnedSet.has(s.sessionId),
        updatedAt: s.updatedAt || existing?.updatedAt || null,
        tracked: tracked
          ? {
              revisionCount: tracked.revisionCount || 1,
              lastAction: tracked.lastAction || "",
              conversationId: tracked.conversationId || "",
              taskKey: tracked.taskKey || "",
              isBound,
              traceLog: tracked.traceLog || [],
            }
          : null,
      });
    }

    const statusRank = (st) => {
      if (st === "awaiting_permission") return 4;
      if (st === "running") return 3;
      if (st === "idle") return 2;
      return 1;
    };

    return [...byId.values()].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const ra = statusRank(a.status);
      const rb = statusRank(b.status);
      if (ra >= 3 || rb >= 3) {
        if (ra !== rb) return rb - ra;
      }
      if (a.blank !== b.blank) return a.blank ? 1 : -1;
      const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
      const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
      return tb - ta;
    });
  }

  _buildWorkspaceGroups(mergedEntries) {
    const groupsMap = new Map();

    for (const item of mergedEntries) {
      let group = groupsMap.get(item.groupKey);
      if (!group) {
        group = {
          groupKey: item.groupKey,
          groupName: item.groupName,
          category: item.category,
          projectRoot: item.projectRoot,
          branch: item.branch,
          isGit: item.isGit,
          latestTs: 0,
          sessions: [],
        };
        groupsMap.set(item.groupKey, group);
      }
      group.sessions.push(item);
      const ts = item.updatedAt ? Date.parse(item.updatedAt) : 0;
      if (ts > group.latestTs) group.latestTs = ts;
      if (!group.branch && item.branch) group.branch = item.branch;
    }

    // Ensure "No workspace" bucket always exists so users can click + to start a general chat
    if (!groupsMap.has("__general__")) {
      groupsMap.set("__general__", {
        groupKey: "__general__",
        groupName: "No workspace",
        category: "general",
        projectRoot: "",
        branch: "",
        isGit: false,
        latestTs: 0,
        sessions: [],
      });
    }

    const allGroups = [...groupsMap.values()];
    const projectGroups = allGroups
      .filter((g) => g.category === "project")
      .sort((a, b) => b.latestTs - a.latestTs);
    const generalGroup = allGroups.find((g) => g.category === "general");

    return generalGroup ? [...projectGroups, generalGroup] : projectGroups;
  }

  _getCachedWorkspaceGroups() {
    if (this._cachedGroups && this._cachedGroupsRev === this.groupsRevision) {
      return this._cachedGroups;
    }
    const merged = this._buildMergedSessionEntries();
    const workspaceGroups = this._buildWorkspaceGroups(merged);
    this._cachedGroups = { merged, workspaceGroups };
    this._cachedGroupsRev = this.groupsRevision;
    return this._cachedGroups;
  }

  /**
   * Produce a UI-safe clone of a session guaranteed to stay well under the 1 MiB MCP App RPC cap
   * even for huge 150+ tool-call sessions (e.g. 6.5 MB decompressed logs).
   */
  _serializeSessionForUi(rawActive, activeMeta) {
    const base = {
      sessionId: rawActive.sessionId,
      cwd: rawActive.cwd,
      title: rawActive.title,
      createdAt: rawActive.createdAt,
      updatedAt: rawActive.updatedAt,
      status: rawActive.status,
      configOptions: rawActive.configOptions || [],
      plan: rawActive.plan || [],
      usage: rawActive.usage || null,
      revision: rawActive.revision || 1,
      category: activeMeta?.category || "general",
      groupKey: activeMeta?.groupKey || "__general__",
      groupName: activeMeta?.groupName || "No workspace",
      projectRoot: activeMeta?.projectRoot || "",
      branch: activeMeta?.branch || "",
      isGit: Boolean(activeMeta?.isGit),
      pinned: Boolean(activeMeta?.pinned),
      tracked: activeMeta?.tracked || null,
      turns: rawActive.turns || [],
    };

    const estimateBytes = (obj) => Buffer.byteLength(JSON.stringify(obj), "utf8");
    if (estimateBytes(base) <= UI_MAX_SESSION_BYTES) {
      return base;
    }

    // Pass 1: compact older tool_call & thought payloads while preserving ALL titles/statuses/prompts/messages
    const turnsP1 = base.turns.map((turn, tIdx) => {
      const isLastTurn = tIdx === base.turns.length - 1;
      const blocks = turn.blocks || [];
      const keepFullTailFrom = isLastTurn ? Math.max(0, blocks.length - 18) : blocks.length;
      return {
        ...turn,
        blocks: blocks.map((b, bIdx) => {
          if (b.type === "message" || b.type === "permission") return b;
          if (bIdx >= keepFullTailFrom) return b;
          if (b.type === "tool_call") {
            return {
              type: "tool_call",
              toolCallId: b.toolCallId,
              title: b.title,
              kind: b.kind,
              status: b.status,
              rawInput: null,
              rawOutput: null,
              contentText: "(历史工具详细输出已折叠压缩以保证切换流畅)",
              locations: [],
            };
          }
          if (b.type === "thought") {
            return {
              type: "thought",
              id: b.id,
              text: clampText(b.text, 240),
              fullLength: b.fullLength || b.text.length,
            };
          }
          return b;
        }),
      };
    });

    const compact1 = { ...base, turns: turnsP1 };
    if (estimateBytes(compact1) <= UI_MAX_SESSION_BYTES) {
      return compact1;
    }

    // Pass 2: if still > 320 KB (e.g. 300+ tool calls), keep latest 60 trace blocks in each turn + all messages/prompts
    const turnsP2 = compact1.turns.map((turn) => {
      const blocks = turn.blocks || [];
      const traceCount = blocks.filter((b) => b.type === "thought" || b.type === "tool_call").length;
      if (traceCount <= 60) return turn;
      let skipped = 0;
      const toSkip = traceCount - 60;
      const filtered = [];
      for (const b of blocks) {
        if ((b.type === "thought" || b.type === "tool_call") && skipped < toSkip) {
          skipped += 1;
          continue;
        }
        filtered.push(b);
      }
      return { ...turn, omittedTraceSteps: skipped, blocks: filtered };
    });

    return { ...compact1, turns: turnsP2 };
  }

  getSnapshot(
    requestedSessionId = null,
    {
      sinceGroupsRevision = 0,
      sinceActiveSessionId = null,
      sinceActiveSessionRevision = 0,
      includeLogs = false,
    } = {}
  ) {
    const activeId =
      requestedSessionId && this.sessions.has(requestedSessionId)
        ? requestedSessionId
        : this.activeSessionId;
    const rawActive = activeId ? this.sessions.get(activeId) || null : null;

    const groupsChanged =
      !sinceGroupsRevision || sinceGroupsRevision !== this.groupsRevision;
    const { merged, workspaceGroups } = this._getCachedWorkspaceGroups();

    const activeRev = rawActive ? rawActive.revision || 1 : 0;
    const activeSessionUnchanged =
      Boolean(sinceActiveSessionId) &&
      sinceActiveSessionId === activeId &&
      sinceActiveSessionRevision > 0 &&
      sinceActiveSessionRevision === activeRev;

    let activeSession = null;
    if (rawActive && !activeSessionUnchanged) {
      const activeMeta = activeId
        ? merged.find((m) => m.sessionId === activeId) || null
        : null;
      activeSession = this._serializeSessionForUi(rawActive, activeMeta);
    }

    const snapshot = {
      revision: this.revision,
      groupsRevision: this.groupsRevision,
      activeSessionRevision: activeRev,
      activeSessionUnchanged,
      settings: loadSettings(),
      connection: this.getConnectionInfo(),
      defaultCwd: process.cwd(),
      activeSessionId: activeId,
      workspaceGroupsUnchanged: !groupsChanged,
      pendingPermissions: [...this.pendingPermissions.values()].map((p) => ({
        requestId: p.requestId,
        sessionId: p.sessionId,
        toolCall: p.toolCall,
        options: p.options,
        createdAt: p.createdAt,
      })),
    };

    if (!activeSessionUnchanged) {
      snapshot.activeSession = activeSession;
    }

    if (groupsChanged) {
      snapshot.workspaceGroups = workspaceGroups;
    }

    if (includeLogs) {
      snapshot.rpcLogs = this.rpcLogs.slice(-80);
      snapshot.stderrLogs = this.stderrLogs.slice(-50);
    }

    return snapshot;
  }
}
