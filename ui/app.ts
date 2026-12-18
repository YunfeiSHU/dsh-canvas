import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { escHtml, renderRichMarkdown } from "./markdown";
import { icon, type IconName } from "./icons";

type ConfigOptionValue = {
  value: string;
  name: string;
  description?: string;
};

type ConfigOptionGroup = {
  group: string;
  name: string;
  options: ConfigOptionValue[];
};

type ConfigOption = {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue?: string;
  options?: Array<ConfigOptionValue | ConfigOptionGroup>;
};

type TurnBlock =
  | { type: "thought"; id: string; text: string }
  | { type: "message"; id: string; messageId?: string | null; text: string }
  | {
      type: "tool_call";
      toolCallId: string;
      title: string;
      kind: string;
      status: string;
      rawInput: unknown;
      rawOutput: unknown;
      contentText?: string;
      locations?: Array<{ path?: string; line?: number }>;
    }
  | {
      type: "permission";
      requestId: string;
      toolCall: { title?: string; kind?: string; rawInput?: unknown };
      options: Array<{ optionId: string; name: string; kind?: string }>;
      resolution: { outcome: string; optionId?: string } | null;
      autoApproved?: boolean;
    };

type Turn = {
  id: string;
  promptText: string;
  startedAt: string;
  endedAt: string | null;
  stopReason: string | null;
  error: string | null;
  omittedTraceSteps?: number;
  blocks: TurnBlock[];
};

type TrackedMeta = {
  revisionCount: number;
  lastAction: string;
  conversationId: string;
  taskKey: string;
  isBound: boolean;
  traceLog: Array<{
    ts: string;
    action: string;
    conversationId?: string;
    taskKey?: string;
    preview?: string;
  }>;
};

type GroupedSessionEntry = {
  sessionId: string;
  title: string;
  preview: string;
  cwd: string;
  category: "project" | "general";
  groupKey: string;
  groupName: string;
  projectRoot: string;
  branch: string;
  isGit: boolean;
  status: string;
  turnCount: number;
  blank: boolean;
  isActiveInMemory: boolean;
  hasPendingPermission: boolean;
  pinned: boolean;
  updatedAt: string | null;
  tracked: TrackedMeta | null;
};

type WorkspaceGroup = {
  groupKey: string;
  groupName: string;
  category: "project" | "general";
  projectRoot: string;
  branch: string;
  isGit: boolean;
  latestTs: number;
  sessions: GroupedSessionEntry[];
};

type SessionDetail = {
  sessionId: string;
  cwd: string;
  title: string;
  status: string;
  category?: "project" | "general";
  groupKey?: string;
  groupName?: string;
  projectRoot?: string;
  branch?: string;
  isGit?: boolean;
  pinned?: boolean;
  tracked?: TrackedMeta | null;
  configOptions: ConfigOption[];
  plan: Array<{ content?: string; status?: string; priority?: string }>;
  usage: { used: number; size: number } | null;
  turns: Turn[];
};

type Snapshot = {
  revision: number;
  groupsRevision?: number;
  activeSessionRevision?: number;
  activeSessionUnchanged?: boolean;
  workspaceGroupsUnchanged?: boolean;
  settings?: {
    sessionReusePolicy: "per_task" | "per_branch" | "always_new";
    hideBlankHistory: boolean;
    autoApprovePermissions?: boolean;
    onlyManagedSessions?: boolean;
  };
  connection: {
    status: string;
    lastError: string | null;
    launchInfo: { command: string; defaultCwd: string } | null;
    protocolVersion: number | null;
    agentInfo: { name: string; version: string } | null;
  };
  defaultCwd: string;
  activeSessionId: string | null;
  workspaceGroups?: WorkspaceGroup[];
  activeSession: SessionDetail | null;
  pendingPermissions: Array<{
    requestId: string;
    sessionId: string;
    toolCall: { title?: string; kind?: string; rawInput?: unknown };
    options: Array<{ optionId: string; name: string; kind?: string }>;
  }>;
  rpcLogs?: Array<{
    id: string;
    ts: string;
    direction: string;
    method: string;
    summary: string;
  }>;
  stderrLogs?: Array<{ ts: string; text: string }>;
};

type FlowNode = {
  id: string;
  kind: "session" | "prompt" | "thought" | "tool" | "permission" | "message";
  title: string;
  subtitle: string;
  status: string;
  detail: string;
  x: number;
  y: number;
  w: number;
  h: number;
};

type FlowEdge = {
  from: string;
  to: string;
};

const app = new App(
  { name: "DS Harness Canvas", version: "0.3.0" },
  {},
  { autoResize: true }
);

const AuxPaneResponseSchema = z.object({ isError: z.boolean().optional() }).passthrough();

let state: Snapshot | null = null;
let viewMode: "stream" | "canvas" | "logs" = "stream";
let sidebarOpen = window.innerWidth >= 820;
let hideBlankHistory = true;
let showCustomDirForm = false;
let searchQuery = "";
let nextPromptAction: "manual" | "review" | "fix" = "manual";
const collapsedGroups = new Set<string>();
const expandedGroups = new Set<string>();
const expandedTraces = new Set<string>(); // turn.id -> user explicitly expanded execution chain
const expandedPrompts = new Set<string>(); // turn.id -> user expanded long prompt
let draftPrompt = "";
let newSessionCwd = "";
let busyAction = false;
let toastText = "";
let toastTimer: number | null = null;
let pollingActive = false;
let pollAbort = false;
let connectedToHost = false;
let selectionEpoch = 0;
let pendingSwitchSessionId: string | null = null;
let pointerDownInSidebar = false;
let deferredRenderAfterPointer = false;

// Canvas view camera & selection
let camX = 36;
let camY = 36;
let camZoom = 1;
let isDragging = false;
let dragStartX = 0;
let dragStartY = 0;
let dragOriginX = 0;
let dragOriginY = 0;
let flowNodes: FlowNode[] = [];
let flowEdges: FlowEdge[] = [];
let selectedNodeId: string | null = null;
let canvasRafId: number | null = null;

function showToast(msg: string) {
  toastText = msg;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastText = "";
    renderToastOnly();
  }, 2400);
  renderToastOnly();
}

function renderToastOnly() {
  const existing = document.getElementById("dsh-toast");
  if (!toastText) {
    existing?.remove();
    return;
  }
  if (existing) {
    existing.textContent = toastText;
  } else {
    const el = document.createElement("div");
    el.id = "dsh-toast";
    el.className = "toast";
    el.textContent = toastText;
    document.body.appendChild(el);
  }
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${Math.max(1, diffSec)}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return `${Math.floor(diffDay / 30)}mo`;
}

function formatShortDate(iso?: string | null): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return "";
  }
}

function formatFolderName(cwd?: string): string {
  if (!cwd) return "";
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || trimmed;
}

function toolKindLabel(kind: string): string {
  const k = String(kind || "").toLowerCase();
  if (k === "read") return "读取";
  if (k === "edit") return "编辑";
  if (k === "execute") return "执行";
  if (k === "fetch") return "检索";
  return "工具";
}

// Ported from OpenHands `get-acp-tool-call-content.ts` (stripRedundantTitlePrefix)
// + extended for dsh tool prefixes (`read:`, `write:`, `edit:`, `pwsh:`, `glob:`, `grep:`).
const REDUNDANT_TITLE_PREFIXES: Record<string, readonly string[]> = {
  read: ["Read ", "read:", "read_image:", "glob:", "grep:"],
  edit: ["Edit ", "Write ", "edit:", "write:", "apply_patch:"],
  execute: ["Bash ", "Run ", "pwsh:", "bash:", "shell:"],
  fetch: ["Fetch ", "WebFetch ", "web_search:", "web_fetch:"],
};

function cleanToolTitle(title: string, kind: string): string {
  const raw = String(title || "").trim();
  if (!raw) return toolKindLabel(kind);
  const prefixes = REDUNDANT_TITLE_PREFIXES[String(kind || "").toLowerCase()];
  if (!prefixes) return raw;
  for (const p of prefixes) {
    if (raw.toLowerCase().startsWith(p.toLowerCase())) {
      const stripped = raw.slice(p.length).trimStart();
      if (stripped) return stripped;
    }
  }
  return raw;
}

// Ported from OpenHands `event-group-summary.ts` (getEventGroupSummaryParts):
// Counts steps by action verb in order of first appearance.
function buildGroupedTraceParts(
  traceBlocks: Array<Extract<TurnBlock, { type: "thought" | "tool_call" | "permission" }>>
): string[] {
  const counts = new Map<string, number>();
  let failed = 0;
  for (const b of traceBlocks) {
    if (b.type === "thought") {
      counts.set("思考", (counts.get("思考") ?? 0) + 1);
    } else if (b.type === "permission") {
      counts.set("放行权限", (counts.get("放行权限") ?? 0) + 1);
    } else if (b.type === "tool_call") {
      const lbl = toolKindLabel(b.kind);
      counts.set(lbl, (counts.get(lbl) ?? 0) + 1);
      if (b.status === "failed") failed += 1;
    }
  }
  const parts = [...counts.entries()].map(([k, n]) => `${k} ${n}`);
  if (failed > 0) parts.push(`失败 ${failed}`);
  return parts;
}

function sleep(ms: number) {
  return new Promise((r) => window.setTimeout(r, ms));
}

async function callServer(
  name: string,
  args: Record<string, unknown> = {},
  { expectedEpoch }: { expectedEpoch?: number } = {}
) {
  const res = await app.callServerTool({ name, arguments: args });
  // Drop stale poll responses if user switched sessions while poll was in flight
  if (expectedEpoch !== undefined && expectedEpoch !== selectionEpoch) {
    return undefined;
  }
  const sc = (res as { structuredContent?: unknown })?.structuredContent as
    | (Snapshot & { error?: string; snapshot?: Snapshot })
    | undefined;
  if (res.isError) {
    if (sc?.snapshot) {
      applySnapshot(sc.snapshot);
    }
    const msg =
      sc?.error ||
      (Array.isArray(res.content) && res.content[0]?.type === "text"
        ? res.content[0].text
        : `Tool ${name} failed`);
    throw new Error(msg);
  }
  if (sc && typeof sc.revision === "number") {
    applySnapshot(sc);
  }
  return sc;
}

function isStreamNearBottom(): boolean {
  const el = document.getElementById("stream-scroll");
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 100;
}

function scrollStreamToBottom() {
  requestAnimationFrame(() => {
    const el = document.getElementById("stream-scroll");
    if (el) el.scrollTop = el.scrollHeight;
  });
}

function applySnapshot(rawNext: Snapshot) {
  const prev = state;
  const prevRev = prev?.revision ?? 0;
  const prevTurnCount = prev?.activeSession?.turns.length ?? 0;
  const wasAtBottom = isStreamNearBottom();

  const keepActiveSession =
    Boolean(rawNext.activeSessionUnchanged) &&
    Boolean(prev?.activeSession) &&
    rawNext.activeSessionId === prev?.activeSessionId;

  const next: Snapshot = {
    ...rawNext,
    activeSession: keepActiveSession
      ? prev!.activeSession
      : rawNext.activeSession ?? null,
    workspaceGroups:
      rawNext.workspaceGroupsUnchanged && prev?.workspaceGroups
        ? prev.workspaceGroups
        : rawNext.workspaceGroups || prev?.workspaceGroups || [],
    rpcLogs: rawNext.rpcLogs ?? prev?.rpcLogs ?? [],
    stderrLogs: rawNext.stderrLogs ?? prev?.stderrLogs ?? [],
  };

  state = next;
  if (pendingSwitchSessionId && next.activeSessionId === pendingSwitchSessionId) {
    pendingSwitchSessionId = null;
  }
  if (typeof next.settings?.hideBlankHistory === "boolean") {
    hideBlankHistory = next.settings.hideBlankHistory;
  }
  if (!newSessionCwd && next.defaultCwd) {
    newSessionCwd = next.activeSession?.cwd || next.defaultCwd;
  }

  // Zero-work fast bailout when nothing visible actually changed (e.g. background session streaming)
  if (
    prev &&
    rawNext.workspaceGroupsUnchanged &&
    keepActiveSession &&
    viewMode !== "logs" &&
    prev.connection.status === next.connection.status &&
    prev.pendingPermissions.length === next.pendingPermissions.length
  ) {
    return;
  }

  if (next.revision !== prevRev || prevRev === 0) {
    if (prev && tryPatchStreamingTurn(prev, next)) {
      if (wasAtBottom) scrollStreamToBottom();
      return;
    }
    // Never destroy sidebar DOM while user's pointer is mid-click inside the sidebar
    if (pointerDownInSidebar) {
      deferredRenderAfterPointer = true;
      return;
    }
    render();
    if (
      viewMode === "stream" &&
      (wasAtBottom || (next.activeSession?.turns.length ?? 0) > prevTurnCount)
    ) {
      scrollStreamToBottom();
    }
  }
}

function tryPatchStreamingTurn(prev: Snapshot, next: Snapshot): boolean {
  if (viewMode !== "stream") return false;
  if (!prev.activeSession || !next.activeSession) return false;
  if (prev.activeSessionId !== next.activeSessionId) return false;
  if ((prev.groupsRevision ?? 0) !== (next.groupsRevision ?? 0)) return false;
  if (prev.connection.status !== next.connection.status) return false;
  if (prev.activeSession.status !== next.activeSession.status) return false;
  if (prev.pendingPermissions.length !== next.pendingPermissions.length) return false;
  if ((prev.activeSession.plan?.length ?? 0) !== (next.activeSession.plan?.length ?? 0)) return false;

  const prevTurns = prev.activeSession.turns;
  const nextTurns = next.activeSession.turns;
  if (prevTurns.length === 0 || prevTurns.length !== nextTurns.length) return false;

  const lastIdx = nextTurns.length - 1;
  const lastTurn = nextTurns[lastIdx];
  const turnEl = document.querySelector<HTMLElement>(
    `#stream-scroll .turn-group[data-turn-id="${CSS.escape(lastTurn.id)}"]`
  );
  if (!turnEl) return false;

  const caps = connectedToHost ? app.getHostCapabilities() : undefined;
  const canUpdateCtx = Boolean(caps?.updateModelContext);
  const canSendMsg = Boolean(caps?.message);

  turnEl.innerHTML = renderSingleTurnInner(lastTurn, lastIdx, canUpdateCtx, canSendMsg);
  bindTurnEvents(turnEl);

  const usageEl = document.getElementById("usage-wrap");
  if (usageEl && next.activeSession.usage && next.activeSession.usage.size > 0) {
    const pct = Math.min(
      100,
      Math.round((next.activeSession.usage.used / next.activeSession.usage.size) * 100)
    );
    const fill = usageEl.querySelector<HTMLElement>(".usage-fill");
    const txt = usageEl.querySelector<HTMLElement>(".usage-text");
    if (fill) fill.style.width = `${pct}%`;
    if (txt) {
      txt.textContent = `${formatTokens(next.activeSession.usage.used)} / ${formatTokens(next.activeSession.usage.size)}`;
    }
  }
  return true;
}

async function startPollLoop() {
  if (pollingActive) return;
  pollingActive = true;
  while (!pollAbort) {
    if (!connectedToHost || document.hidden) {
      await sleep(800);
      continue;
    }
    try {
      const epochAtStart = selectionEpoch;
      const currentRev = state?.revision ?? 0;
      const isLive =
        state?.connection.status === "connecting" ||
        state?.activeSession?.status === "running" ||
        state?.activeSession?.status === "awaiting_permission" ||
        (state?.pendingPermissions.length ?? 0) > 0;
      const timeoutMs = isLive ? 1200 : 3200;
      await callServer(
        "dsh_poll_state",
        {
          sinceRevision: currentRev,
          sinceGroupsRevision: state?.groupsRevision ?? 0,
          sinceActiveSessionId: state?.activeSessionId || undefined,
          sinceActiveSessionRevision: state?.activeSessionRevision ?? 0,
          includeLogs: viewMode === "logs",
          timeoutMs,
        },
        { expectedEpoch: epochAtStart }
      );
    } catch {
      await sleep(1500);
    }
  }
  pollingActive = false;
}

function isOptionGroup(
  item: ConfigOptionValue | ConfigOptionGroup
): item is ConfigOptionGroup {
  return "group" in item && Array.isArray(item.options);
}

function renderConfigSelect(opt: ConfigOption, sessionId: string): string {
  const optionsHtml = (opt.options || [])
    .map((item) => {
      if (isOptionGroup(item)) {
        const inner = item.options
          .map(
            (o) =>
              `<option value="${escHtml(o.value)}" ${o.value === opt.currentValue ? "selected" : ""}>${escHtml(o.name)}</option>`
          )
          .join("");
        return `<optgroup label="${escHtml(item.name)}">${inner}</optgroup>`;
      }
      return `<option value="${escHtml(item.value)}" ${item.value === opt.currentValue ? "selected" : ""}>${escHtml(item.name)}</option>`;
    })
    .join("");

  return `
    <select class="composer-select" title="${escHtml(opt.name)}" data-config-id="${escHtml(opt.id)}" data-session-id="${escHtml(sessionId)}">
      ${optionsHtml}
    </select>
  `;
}

function formatElapsed(startedAt: string): string {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "";
  const sec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function renderLiveMonitorCard(
  turn: Turn,
  traceBlocks: Array<Extract<TurnBlock, { type: "thought" | "tool_call" | "permission" }>>,
  inCardTraceHtml = ""
): string {
  if (turn.endedAt) return "";

  const thoughts = traceBlocks.filter(
    (b): b is Extract<TurnBlock, { type: "thought" }> => b.type === "thought"
  );
  const tools = traceBlocks.filter(
    (b): b is Extract<TurnBlock, { type: "tool_call" }> => b.type === "tool_call"
  );
  const editCount = tools.filter((t) => t.kind === "edit").length;
  const readCount = tools.filter((t) => t.kind === "read").length;
  const execCount = tools.filter((t) => t.kind === "execute").length;
  const fetchCount = tools.filter((t) => t.kind === "fetch").length;
  const failedCount = tools.filter((t) => t.status === "failed").length;
  const omitted = turn.omittedTraceSteps || 0;

  const runningTool =
    tools
      .slice()
      .reverse()
      .find(
        (t) =>
          t.status === "running" ||
          t.status === "in_progress" ||
          t.status === "pending"
      ) || null;
  const latestBlock = traceBlocks[traceBlocks.length - 1] || null;

  let actionState = "waiting";
  let actionLabel = "正在等待";
  let actionText = "DS Harness 响应…";
  let actionIcon: IconName = "terminal";
  if (runningTool) {
    actionState = "running";
    actionLabel = "正在执行";
    actionIcon = "terminal";
    actionText = cleanToolTitle(runningTool.title, runningTool.kind);
  } else if (latestBlock?.type === "thought") {
    actionState = "thought";
    actionLabel = "正在思考";
    actionIcon = "sparkles";
    actionText = latestBlock.text.replace(/\s+/g, " ").trim().slice(-96) || "…";
  } else if (latestBlock?.type === "tool_call") {
    actionState = "recent";
    actionLabel = "最近完成";
    actionIcon = "terminal";
    actionText = cleanToolTitle(latestBlock.title, latestBlock.kind);
  } else if (latestBlock?.type === "permission") {
    actionState = "recent";
    actionLabel = "权限已放行";
    actionIcon = "check-check";
    actionText = latestBlock.toolCall?.title || latestBlock.toolCall?.kind || "工具操作";
  }

  const recentFeed = traceBlocks
    .filter((b) => b.type === "tool_call" || b.type === "thought")
    .slice(-6)
    .map((b) => {
      if (b.type === "thought") {
        const snippet = b.text.replace(/\s+/g, " ").trim().slice(0, 68);
        return `
          <div class="live-feed-row kind-thought">
            <span class="live-feed-left">
              <span class="live-feed-dot thought"></span>
              <span class="live-feed-label" title="${escHtml(b.text.replace(/\s+/g, " ").trim())}">
                <span class="live-feed-kind">思考</span><span class="live-feed-sep">·</span><span class="live-feed-summary">${escHtml(snippet)}${b.text.length > 68 ? "…" : ""}</span>
              </span>
            </span>
            <span class="live-feed-status">${b.text.length} 字</span>
          </div>
        `;
      }
      const kindKey = String(b.kind || "tool").toLowerCase().replace(/[^a-z]/g, "") || "tool";
      const isRun =
        b.status === "running" || b.status === "in_progress" || b.status === "pending";
      const isFailed = b.status === "failed";
      const dotCls = `kind-${kindKey}${isRun ? " running" : ""}${isFailed ? " failed" : ""}`;
      const cleanT = cleanToolTitle(b.title, b.kind);
      const statusCls = isFailed ? "failed" : isRun ? "running" : "completed";
      const statusHtml = isFailed
        ? "失败"
        : isRun
          ? '<span class="live-status-dot"></span>运行中'
          : "完成";
      return `
        <div class="live-feed-row kind-${escHtml(kindKey)}">
          <span class="live-feed-left">
            <span class="live-feed-dot ${dotCls}"></span>
            <span class="live-feed-label" title="${escHtml(b.title)}">
              <span class="live-feed-kind">${escHtml(toolKindLabel(b.kind))}</span><span class="live-feed-sep">·</span><span class="live-feed-summary">${escHtml(cleanT)}</span>
            </span>
          </span>
          <span class="live-feed-status ${statusCls}">${statusHtml}</span>
        </div>
      `;
    })
    .join("");

  const elapsed = formatElapsed(turn.startedAt);

  return `
    <div class="live-monitor-card">
      <div class="live-monitor-head">
        <span class="live-monitor-title">
          <span class="dot pulse" style="color:var(--ok)"></span>
          子 Agent 实时监控${elapsed ? ` · ${escHtml(elapsed)}` : ""}
        </span>
        <span class="live-monitor-stats" title="${omitted ? `已折叠 ${omitted} 步历史记录` : "执行统计"}">
          <span class="live-stat">思考 ${thoughts.length}</span>
          <span class="live-stat">读取 ${readCount}</span>
          <span class="live-stat">写改 ${editCount}</span>
          <span class="live-stat">命令 ${execCount}</span>
          ${fetchCount ? `<span class="live-stat">检索 ${fetchCount}</span>` : ""}
          ${failedCount ? `<span class="live-stat err">失败 ${failedCount}</span>` : ""}
          ${omitted ? `<span class="live-stat muted">折叠 ${omitted}</span>` : ""}
        </span>
      </div>
      <div class="live-current-action state-${actionState}">
        <span class="live-current-icon">${icon(actionIcon, 14)}</span>
        <span class="live-current-label">${escHtml(actionLabel)}</span>
        <span class="live-current-text" title="${escHtml(actionText)}">${escHtml(actionText)}</span>
      </div>
      ${recentFeed ? `<div class="live-feed">${recentFeed}</div>` : ""}
      ${inCardTraceHtml}
    </div>
  `;
}

function renderExecutionTrace(
  turn: Turn,
  traceBlocks: Array<Extract<TurnBlock, { type: "thought" | "tool_call" | "permission" }>>,
  inCard = false
): string {
  if (traceBlocks.length === 0) return "";

  const isStreaming = !turn.endedAt;
  const isOpen = expandedTraces.has(turn.id);

  let summaryText = "";
  const groupedParts = buildGroupedTraceParts(traceBlocks);
  if (isStreaming) {
    const latest = traceBlocks[traceBlocks.length - 1];
    if (latest.type === "tool_call") {
      summaryText = `正在执行：${cleanToolTitle(latest.title, latest.kind)}（${groupedParts.join(" · ")}）`;
    } else if (latest.type === "permission") {
      summaryText = `已自动放行工具权限（${groupedParts.join(" · ")}）`;
    } else {
      summaryText = `正在思考中（${groupedParts.join(" · ")}）`;
    }
  } else {
    summaryText = `思考与执行链路（${groupedParts.join(" · ")}）`;
  }

  const stepsHtml = traceBlocks
    .map((block) => {
      if (block.type === "thought") {
        const preview = block.text.replace(/\s+/g, " ").trim().slice(0, 72);
        return `
          <div class="trace-step kind-thought">
            <details>
              <summary>
                <span class="step-left">
                  <span class="step-verb thought">思考</span>
                  <span class="step-label">${escHtml(preview)}${block.text.length > 72 ? "…" : ""}</span>
                </span>
                <span class="step-meta">${block.text.length} 字</span>
              </summary>
              <div class="step-body">
                <div class="thought-prose">${escHtml(block.text)}</div>
              </div>
            </details>
          </div>
        `;
      }

      if (block.type === "permission") {
        const label = block.toolCall?.title || block.toolCall?.kind || "工具操作";
        const resText = block.autoApproved
          ? "自动放行"
          : block.resolution?.optionId || block.resolution?.outcome || "已处理";
        const inputPreview = block.toolCall?.rawInput
          ? typeof block.toolCall.rawInput === "string"
            ? block.toolCall.rawInput
            : JSON.stringify(block.toolCall.rawInput, null, 2)
          : "";
        return `
          <div class="trace-step kind-tool st-completed">
            <details>
              <summary>
                <span class="step-left">
                  <span class="step-verb">权限</span>
                  <span class="step-label" title="${escHtml(label)}">${escHtml(label)}</span>
                </span>
                <span class="step-meta">${escHtml(resText)}</span>
              </summary>
              ${
                inputPreview
                  ? `<div class="step-body"><pre class="tool-pre">${escHtml(inputPreview)}</pre></div>`
                  : ""
              }
            </details>
          </div>
        `;
      }

      const payloadParts: string[] = [];
      if (block.locations?.length) {
        payloadParts.push(
          `路径:\n${block.locations.map((l) => `${l.path || ""}${l.line ? `:${l.line}` : ""}`).join("\n")}`
        );
      }
      if (block.rawInput !== null && block.rawInput !== undefined) {
        payloadParts.push(
          `参数:\n${typeof block.rawInput === "string" ? block.rawInput : JSON.stringify(block.rawInput, null, 2)}`
        );
      }
      if (block.contentText) {
        payloadParts.push(`输出:\n${block.contentText}`);
      }
      if (block.rawOutput !== null && block.rawOutput !== undefined) {
        payloadParts.push(
          `结果:\n${typeof block.rawOutput === "string" ? block.rawOutput : JSON.stringify(block.rawOutput, null, 2)}`
        );
      }

      const stClass =
        block.status === "failed"
          ? "st-failed"
          : block.status === "running" || block.status === "in_progress" || block.status === "pending"
            ? "st-running"
            : "st-completed";
      const verbCls =
        block.status === "failed"
          ? "failed"
          : stClass === "st-running"
            ? "running"
            : "";

      return `
        <div class="trace-step kind-tool ${stClass}">
          <details>
            <summary>
              <span class="step-left">
                <span class="step-verb ${verbCls}">${escHtml(toolKindLabel(block.kind))}</span>
                <span class="step-label" title="${escHtml(block.title)}">${escHtml(cleanToolTitle(block.title, block.kind))}</span>
              </span>
              <span class="step-meta">${block.status === "failed" ? "失败" : stClass === "st-running" ? "运行中" : "完成"}</span>
            </summary>
            <div class="step-body">
              <pre class="tool-pre">${escHtml(payloadParts.join("\n\n") || "(无详情)")}</pre>
            </div>
          </details>
        </div>
      `;
    })
    .join("");

  if (inCard) {
    return `
      <details class="trace-disclosure trace-in-card" data-trace-turn="${escHtml(turn.id)}" ${isOpen ? "open" : ""}>
        <summary>
          <span class="trace-chevron">${icon("chevron-down", 13)}</span>
          <span class="trace-summary-text">展开执行链路 · ${traceBlocks.length} 步</span>
        </summary>
        <div class="trace-body trace-timeline">
          ${stepsHtml}
        </div>
      </details>
    `;
  }

  return `
    <details class="trace-disclosure" data-trace-turn="${escHtml(turn.id)}" ${isOpen ? "open" : ""}>
      <summary>
        ${isStreaming ? `<span class="dot pulse" style="color:var(--accent)"></span>` : `<span class="trace-chevron">${icon("chevron-right", 13)}</span>`}
        <span class="trace-summary-text">${escHtml(summaryText)}</span>
      </summary>
      <div class="trace-body trace-timeline">
        ${stepsHtml}
      </div>
    </details>
  `;
}

function renderSingleTurnInner(
  turn: Turn,
  idx: number,
  canUpdateCtx: boolean,
  canSendMsg: boolean
): string {
  const traceBlocks: Array<Extract<TurnBlock, { type: "thought" | "tool_call" | "permission" }>> = [];
  const unresolvedPerms: Array<Extract<TurnBlock, { type: "permission" }>> = [];
  const msgBlocks: Array<Extract<TurnBlock, { type: "message" }>> = [];

  for (const b of turn.blocks) {
    if (b.type === "thought" || b.type === "tool_call") {
      traceBlocks.push(b);
    } else if (b.type === "permission") {
      if (b.resolution) {
        // Fold auto-approved or already-resolved permission records inside execution trace
        traceBlocks.push(b);
      } else {
        unresolvedPerms.push(b);
      }
    } else if (b.type === "message") {
      msgBlocks.push(b);
    }
  }

  const isLongPrompt =
    turn.promptText.length > 260 || turn.promptText.split("\n").length > 5;
  const promptExpanded = expandedPrompts.has(turn.id);

  const promptHtml = turn.promptText
    ? `
      <div class="user-prompt-box ${isLongPrompt && !promptExpanded ? "clamped" : ""}">
        <span class="user-prompt-badge">${idx === 0 ? "指令" : "追问"}</span>
        <div class="user-prompt-text">${escHtml(turn.promptText)}</div>
        ${
          isLongPrompt
            ? `<button type="button" class="user-prompt-toggle" data-toggle-prompt="${escHtml(turn.id)}">${icon(promptExpanded ? "chevron-up" : "chevron-down", 13)}<span>${promptExpanded ? "收起指令" : "展开完整指令"}</span></button>`
            : ""
        }
      </div>
    `
    : "";

  // Only keep genuinely unresolved manual permission cards prominent outside the collapsed trace
  const permsHtml = unresolvedPerms
    .map((block) => {
      const resolved = block.resolution;
      const inputPreview = block.toolCall?.rawInput
        ? typeof block.toolCall.rawInput === "string"
          ? block.toolCall.rawInput
          : JSON.stringify(block.toolCall.rawInput, null, 2)
        : "";
      return `
        <div class="perm-card">
          <div class="perm-header">
            <span>需要权限确认：${escHtml(block.toolCall?.title || block.toolCall?.kind || "工具操作")}</span>
            ${
              resolved
                ? `<span class="badge completed">${escHtml(resolved.outcome)}${resolved.optionId ? `: ${escHtml(resolved.optionId)}` : ""}</span>`
                : `<span class="badge pending">等待确认</span>`
            }
          </div>
          ${inputPreview ? `<pre class="tool-pre">${escHtml(inputPreview)}</pre>` : ""}
          ${
            !resolved
              ? `<div class="perm-actions">
                  ${block.options
                    .map((opt) => {
                      const cls = opt.kind?.includes("reject")
                        ? "btn danger"
                        : opt.kind?.includes("allow")
                          ? "btn ok"
                          : "btn";
                      return `<button class="${cls}" data-perm-req="${escHtml(block.requestId)}" data-perm-opt="${escHtml(opt.optionId)}">${escHtml(opt.name)}</button>`;
                    })
                    .join("")}
                  <button class="btn danger" data-perm-req="${escHtml(block.requestId)}" data-perm-cancel="1">取消</button>
                </div>`
              : ""
          }
        </div>
      `;
    })
    .join("");

  // While a turn is streaming, fold the execution chain into the bottom of the
  // live monitor card to avoid a duplicated "executing" capsule below it.
  const inCardTraceHtml = !turn.endedAt ? renderExecutionTrace(turn, traceBlocks, true) : "";
  const liveMonitorHtml = renderLiveMonitorCard(turn, traceBlocks, inCardTraceHtml);
  const traceHtml = liveMonitorHtml ? "" : renderExecutionTrace(turn, traceBlocks, false);

  const fullMsgText = msgBlocks.map((b) => b.text).join("\n\n");
  const responseHtml = fullMsgText
    ? `
      <div class="assistant-response">
        <div class="md-prose">${renderRichMarkdown(fullMsgText)}</div>
      </div>
    `
    : "";

  const statusLabel = turn.error
    ? `出错：${turn.error}`
    : turn.endedAt
      ? `第 ${idx + 1} 轮 · ${formatTime(turn.endedAt)}`
      : `第 ${idx + 1} 轮 · 正在流式生成…`;

  return `
    ${promptHtml}
    ${liveMonitorHtml}
    ${traceHtml}
    ${permsHtml}
    ${responseHtml}
    ${
      turn.error
        ? `<div class="banner error turn-error">${escHtml(turn.error)}</div>`
        : ""
    }
    <div class="assistant-footer">
      <span class="turn-status">${escHtml(statusLabel)}</span>
      <div class="turn-actions">
        ${
          fullMsgText
            ? `<button class="btn ghost turn-action" data-copy-turn="${escHtml(turn.id)}">${icon("copy", 13)}<span>复制</span></button>`
            : ""
        }
        ${
          fullMsgText && canUpdateCtx
            ? `<button class="btn ghost turn-action" data-attach-turn="${escHtml(turn.id)}">${icon("paperclip", 13)}<span>附加到对话</span></button>`
            : ""
        }
        ${
          fullMsgText && canSendMsg
            ? `<button class="btn ghost turn-action" data-send-chat-turn="${escHtml(turn.id)}">${icon("send", 13)}<span>发送到对话</span></button>`
            : ""
        }
      </div>
    </div>
  `;
}

function renderStreamView(session: SessionDetail | null): string {
  const caps = connectedToHost ? app.getHostCapabilities() : undefined;
  const canUpdateCtx = Boolean(caps?.updateModelContext);
  const canSendMsg = Boolean(caps?.message);

  if (!session || session.turns.length === 0) {
    const agent = state?.connection.agentInfo;
    return `
      <div class="stream-scroll" id="stream-scroll">
        <div class="empty-state">
          <h2>DS Harness Canvas</h2>
          <p>
            已直连本地 ACP（<code>dsh --profile acp</code>）${
              agent ? ` · ${escHtml(agent.name)} v${escHtml(agent.version)}` : ""
            }。从左侧点选任意项目历史即可回放并续接上下文，或在下方直接委派新任务。
          </p>
          <div class="starter-chips">
            <button class="btn" data-starter="检查当前目录的文件结构，并用表格简要说明各模块职责">梳理目录结构</button>
            <button class="btn" data-starter="简要列出你当前可用的工具和能力">查看可用工具</button>
            <button class="btn" data-starter="用 3 句话总结你的 ACP 运行环境与当前工作目录">验证 ACP 环境</button>
          </div>
        </div>
      </div>
    `;
  }

  const planHtml =
    session.plan && session.plan.length > 0
      ? `
      <div class="plan-card">
        <div class="plan-card-title">执行计划</div>
        ${session.plan
          .map(
            (p) => `
          <div class="plan-entry">
            <span class="badge ${escHtml(p.status || "pending")}">${escHtml(p.status || "pending")}</span>
            <span>${escHtml(p.content || "")}</span>
          </div>
        `
          )
          .join("")}
      </div>
    `
      : "";

  const turnsHtml = session.turns
    .map(
      (turn, idx) =>
        `<div class="turn-group" data-turn-id="${escHtml(turn.id)}">${renderSingleTurnInner(turn, idx, canUpdateCtx, canSendMsg)}</div>`
    )
    .join("");

  return `
    <div class="stream-scroll" id="stream-scroll">
      <div class="stream-column">
        ${planHtml}
        ${turnsHtml}
      </div>
    </div>
  `;
}

function buildFlowGraph(session: SessionDetail | null) {
  flowNodes = [];
  flowEdges = [];
  if (!session) return;

  const rootId = "session-root";
  flowNodes.push({
    id: rootId,
    kind: "session",
    title: session.title || `Session ${session.sessionId.slice(0, 8)}`,
    subtitle: session.cwd,
    status: session.status,
    detail: `Session ID: ${session.sessionId}\nCWD: ${session.cwd}\nStatus: ${session.status}\nTurns: ${session.turns.length}`,
    x: 24,
    y: 24,
    w: 230,
    h: 64,
  });

  let prevTurnAnchor = rootId;
  let yCursor = 122;

  for (let i = 0; i < session.turns.length; i++) {
    const turn = session.turns[i];
    const promptId = `prompt-${turn.id}`;
    flowNodes.push({
      id: promptId,
      kind: "prompt",
      title: `Turn #${i + 1}`,
      subtitle: turn.promptText.slice(0, 42) || "(empty)",
      status: turn.endedAt ? "completed" : "in_progress",
      detail: turn.promptText,
      x: 24,
      y: yCursor,
      w: 230,
      h: 64,
    });
    flowEdges.push({ from: prevTurnAnchor, to: promptId });

    let prevStepId = promptId;
    let xCursor = 295;

    for (let j = 0; j < turn.blocks.length; j++) {
      const b = turn.blocks[j];
      if (b.type === "thought") {
        const nid = `thought-${turn.id}-${j}`;
        flowNodes.push({
          id: nid,
          kind: "thought",
          title: "思考",
          subtitle: `${b.text.length} 字`,
          status: turn.endedAt ? "completed" : "in_progress",
          detail: b.text,
          x: xCursor,
          y: yCursor,
          w: 180,
          h: 64,
        });
        flowEdges.push({ from: prevStepId, to: nid });
        prevStepId = nid;
        xCursor += 215;
      } else if (b.type === "tool_call") {
        const nid = `tool-${b.toolCallId}`;
        flowNodes.push({
          id: nid,
          kind: "tool",
          title: b.title || "工具调用",
          subtitle: `${toolKindLabel(b.kind)} · ${b.status}`,
          status: b.status,
          detail: JSON.stringify(
            {
              toolCallId: b.toolCallId,
              kind: b.kind,
              status: b.status,
              rawInput: b.rawInput,
              contentText: b.contentText,
              rawOutput: b.rawOutput,
            },
            null,
            2
          ),
          x: xCursor,
          y: yCursor,
          w: 210,
          h: 64,
        });
        flowEdges.push({ from: prevStepId, to: nid });
        prevStepId = nid;
        xCursor += 245;
      } else if (b.type === "permission") {
        const nid = `perm-${b.requestId}`;
        flowNodes.push({
          id: nid,
          kind: "permission",
          title: "权限审批",
          subtitle: b.resolution ? b.resolution.outcome : "等待确认",
          status: b.resolution ? "completed" : "pending",
          detail: JSON.stringify(b, null, 2),
          x: xCursor,
          y: yCursor,
          w: 185,
          h: 64,
        });
        flowEdges.push({ from: prevStepId, to: nid });
        prevStepId = nid;
        xCursor += 220;
      } else if (b.type === "message") {
        const nid = `msg-${turn.id}-${j}`;
        flowNodes.push({
          id: nid,
          kind: "message",
          title: "DSH 输出",
          subtitle: b.text.replace(/\s+/g, " ").slice(0, 38),
          status: turn.endedAt ? "completed" : "in_progress",
          detail: b.text,
          x: xCursor,
          y: yCursor,
          w: 230,
          h: 64,
        });
        flowEdges.push({ from: prevStepId, to: nid });
        prevStepId = nid;
        xCursor += 265;
      }
    }

    prevTurnAnchor = promptId;
    yCursor += 102;
  }
}

function drawFlowCanvas() {
  const canvas = document.getElementById("flow-canvas") as HTMLCanvasElement | null;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;

  if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
  }

  const cs = getComputedStyle(document.documentElement);
  const bg1 = cs.getPropertyValue("--bg-1").trim() || "#0b0d11";
  const bg2 = cs.getPropertyValue("--bg-2").trim() || "#12161f";
  const fg1 = cs.getPropertyValue("--fg-1").trim() || "#e8ecf3";
  const fg2 = cs.getPropertyValue("--fg-2").trim() || "#9aa4b5";
  const bd1 = cs.getPropertyValue("--bd-1").trim() || "rgba(255, 255, 255, 0.075)";
  const accent = cs.getPropertyValue("--accent").trim() || "#60a5fa";
  const ok = cs.getPropertyValue("--ok").trim() || "#34d399";
  const warn = cs.getPropertyValue("--warn").trim() || "#f59e0b";
  const err = cs.getPropertyValue("--err").trim() || "#ef4444";
  const violet = cs.getPropertyValue("--violet").trim() || "#a78bfa";

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = bg1;
  ctx.fillRect(0, 0, rect.width, rect.height);

  const step = 24 * camZoom;
  if (step >= 10) {
    ctx.fillStyle = bd1;
    ctx.globalAlpha = 0.5;
    const offX = ((camX % step) + step) % step;
    const offY = ((camY % step) + step) % step;
    for (let x = offX; x < rect.width; x += step) {
      for (let y = offY; y < rect.height; y += step) {
        ctx.fillRect(x, y, 1.4, 1.4);
      }
    }
    ctx.globalAlpha = 1;
  }

  ctx.translate(camX, camY);
  ctx.scale(camZoom, camZoom);

  const nodeById = new Map(flowNodes.map((n) => [n.id, n]));

  ctx.lineWidth = 1.6;
  for (const e of flowEdges) {
    const a = nodeById.get(e.from);
    const b = nodeById.get(e.to);
    if (!a || !b) continue;
    const sameRow = Math.abs(a.y - b.y) < 10;
    const sx = sameRow ? a.x + a.w : a.x + a.w / 2;
    const sy = sameRow ? a.y + a.h / 2 : a.y + a.h;
    const tx = sameRow ? b.x : b.x + b.w / 2;
    const ty = sameRow ? b.y + b.h / 2 : b.y;

    ctx.strokeStyle = bd1;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    if (sameRow) {
      const mx = (sx + tx) / 2;
      ctx.bezierCurveTo(mx, sy, mx, ty, tx, ty);
    } else {
      const my = (sy + ty) / 2;
      ctx.bezierCurveTo(sx, my, tx, my, tx, ty);
    }
    ctx.stroke();

    ctx.fillStyle = bd1;
    ctx.beginPath();
    if (sameRow) {
      ctx.moveTo(tx, ty);
      ctx.lineTo(tx - 7, ty - 4);
      ctx.lineTo(tx - 7, ty + 4);
    } else {
      ctx.moveTo(tx, ty);
      ctx.lineTo(tx - 4, ty - 7);
      ctx.lineTo(tx + 4, ty - 7);
    }
    ctx.closePath();
    ctx.fill();
  }

  const kindColor = (n: FlowNode) => {
    if (n.status === "failed") return err;
    if (n.kind === "session" || n.kind === "prompt") return accent;
    if (n.kind === "thought") return violet;
    if (n.kind === "tool" || n.kind === "permission") return warn;
    return ok;
  };

  const now = performance.now();
  let anyPulsing = false;

  for (const n of flowNodes) {
    const stroke = kindColor(n);
    const isSelected = n.id === selectedNodeId;
    const isActive =
      n.status === "in_progress" || n.status === "running" || n.status === "pending";

    if (isActive) {
      anyPulsing = true;
      const pulseAlpha = 0.2 + 0.22 * Math.sin(now / 260);
      ctx.save();
      ctx.strokeStyle = stroke;
      ctx.globalAlpha = pulseAlpha;
      ctx.lineWidth = 5;
      roundRect(ctx, n.x - 2, n.y - 2, n.w + 4, n.h + 4, 11);
      ctx.stroke();
      ctx.restore();
    }

    ctx.fillStyle = bg2;
    roundRect(ctx, n.x, n.y, n.w, n.h, 9);
    ctx.fill();

    ctx.strokeStyle = isSelected ? fg1 : bd1;
    ctx.lineWidth = isSelected ? 2 : 1.2;
    roundRect(ctx, n.x, n.y, n.w, n.h, 9);
    ctx.stroke();

    ctx.fillStyle = stroke;
    roundRect(ctx, n.x, n.y, 4, n.h, 2);
    ctx.fill();

    ctx.fillStyle = fg1;
    ctx.font = "600 12px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
    ctx.fillText(truncateCanvasText(n.title, 26), n.x + 14, n.y + 24);

    ctx.fillStyle = fg2;
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(truncateCanvasText(n.subtitle, 28), n.x + 14, n.y + 44);
  }

  ctx.restore();

  if (anyPulsing && viewMode === "canvas") {
    if (canvasRafId) cancelAnimationFrame(canvasRafId);
    canvasRafId = requestAnimationFrame(drawFlowCanvas);
  }
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function truncateCanvasText(s: string, maxChars: number): string {
  const clean = String(s || "").replace(/\s+/g, " ").trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

function renderCanvasView(session: SessionDetail | null): string {
  buildFlowGraph(session);
  const selected = flowNodes.find((n) => n.id === selectedNodeId) || null;
  return `
    <div class="canvas-stage">
      <div class="canvas-toolbar">
        <button class="btn ghost canvas-tool-btn" id="btn-zoom-in" title="放大">${icon("plus", 14)}</button>
        <button class="btn ghost canvas-tool-btn" id="btn-zoom-out" title="缩小">${icon("minus", 14)}</button>
        <button class="btn ghost" id="btn-zoom-reset">重置视图</button>
      </div>
      <canvas class="canvas-el" id="flow-canvas"></canvas>
      ${
        selected
          ? `
        <div class="node-inspector">
          <div class="inspector-head">
            <span>${escHtml(selected.title)} <span class="badge kind">${escHtml(selected.kind)}</span></span>
            <button class="btn ghost" id="btn-close-inspector">${icon("x", 13)}<span>关闭</span></button>
          </div>
          <pre class="tool-pre">${escHtml(selected.detail)}</pre>
        </div>
      `
          : ""
      }
    </div>
  `;
}

function renderLogsView(): string {
  const rpcRows = (state?.rpcLogs || [])
    .slice()
    .reverse()
    .map(
      (l) => `
      <div class="log-row">
        <span>${escHtml(formatTime(l.ts))}</span>
        <span class="${l.direction === "out" ? "log-dir-out" : "log-dir-in"}">${escHtml(l.direction.toUpperCase())}</span>
        <span>${escHtml(l.method)}</span>
        <span class="log-summary">${escHtml(l.summary)}</span>
      </div>
    `
    )
    .join("");

  const stderrRows = (state?.stderrLogs || [])
    .slice()
    .reverse()
    .map(
      (l) => `
      <div class="log-row">
        <span>${escHtml(formatTime(l.ts))}</span>
        <span class="log-dir-err">ERR</span>
        <span>dsh stderr</span>
        <span class="log-summary">${escHtml(l.text)}</span>
      </div>
    `
    )
    .join("");

  return `
    <div class="logs-pane">
      <div class="sidebar-label">ACP JSON-RPC 报文 (${state?.rpcLogs?.length ?? 0})</div>
      ${rpcRows || '<div style="color:var(--fg-3)">暂无报文记录。</div>'}
      <div class="sidebar-label" style="margin-top:12px">dsh stderr (${state?.stderrLogs?.length ?? 0})</div>
      ${stderrRows || '<div style="color:var(--fg-3)">暂无错误输出。</div>'}
    </div>
  `;
}

function renderWorkspaceSidebar(): string {
  const groups = state?.workspaceGroups || [];
  const q = searchQuery.trim().toLowerCase();
  const policy = state?.settings?.sessionReusePolicy || "per_task";
  const autoApprove = state?.settings?.autoApprovePermissions !== false;

  const groupsHtml = groups
    .map((g) => {
      let rows = hideBlankHistory
        ? g.sessions.filter((s) => !s.blank || s.sessionId === state?.activeSessionId)
        : g.sessions;

      if (q) {
        rows = rows.filter((s) => {
          const hay = [
            s.title,
            s.preview,
            g.groupName,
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

      if (q && rows.length === 0) return "";

      const isCollapsed = collapsedGroups.has(g.groupKey);
      const isExpanded = expandedGroups.has(g.groupKey) || Boolean(q);
      const limit = 5;
      const visibleRows = isExpanded ? rows : rows.slice(0, limit);
      const hiddenCount = Math.max(0, rows.length - visibleRows.length);

      const folderLabel =
        g.category === "general" ? "一般对话" : g.groupName;
      const folderTitle =
        g.category === "general"
          ? "一般对话（No workspace）"
          : `${g.projectRoot}${g.branch ? ` (${g.branch})` : ""}`;

      const rowsHtml = visibleRows
        .map((s) => {
          const isActive =
            s.sessionId === (pendingSwitchSessionId || state?.activeSessionId);
          const isRunning = s.status === "running";
          const isWaiting = s.status === "awaiting_permission" || s.hasPendingPermission;

          let iconHtml = `<span class="st-icon done">${icon("check", 13)}</span>`;
          if (isWaiting) {
            iconHtml = `<span class="st-icon awaiting_permission"><span class="dot pulse"></span></span>`;
          } else if (isRunning) {
            iconHtml = `<span class="st-icon running"><span class="dot pulse"></span></span>`;
          } else if (s.blank) {
            iconHtml = `<span class="st-icon blank">${icon("circle", 13)}</span>`;
          }

          const displayTitle =
            s.title ||
            (s.blank
              ? `(空会话 · ${s.sessionId.slice(0, 6)})`
              : `Session ${s.sessionId.slice(0, 8)}`);

          const rel = formatRelativeTime(s.updatedAt);
          const rev = s.tracked?.revisionCount || 0;
          const tooltip = [
            s.preview || displayTitle,
            g.category === "project"
              ? `项目: ${g.groupName}${s.branch ? ` (${s.branch})` : ""}`
              : "分类: 一般对话 (No workspace)",
            s.cwd ? `目录: ${s.cwd}` : "",
            s.tracked?.isBound
              ? `追踪状态: 已绑定 (Rev #${rev}${s.tracked.taskKey ? ` · ${s.tracked.taskKey}` : ""})`
              : "",
            s.updatedAt ? `更新: ${formatShortDate(s.updatedAt)}` : "",
            `ID: ${s.sessionId}`,
          ]
            .filter(Boolean)
            .join("\n");

          return `
            <div class="session-item ${isActive ? "active" : ""} ${isRunning ? "running-row" : ""}"
                 data-open-session="${escHtml(s.sessionId)}"
                 data-open-cwd="${escHtml(s.cwd || g.projectRoot || "")}"
                 data-open-inmem="${s.isActiveInMemory ? "1" : "0"}"
                 title="${escHtml(tooltip)}">
              ${iconHtml}
              <div class="session-meta">
                <div class="session-name ${s.blank ? "muted" : ""}">${escHtml(displayTitle)}</div>
              </div>
              <div class="session-right">
                ${rev > 1 ? `<span class="rev-pill" title="已追踪复审/续接 ${rev} 次">R${rev}</span>` : ""}
                <button class="pin-btn ${s.pinned ? "pinned" : ""}" data-pin-session="${escHtml(s.sessionId)}" title="${s.pinned ? "取消置顶" : "置顶"}">${icon("pin", 13)}</button>
                ${rel ? `<span class="rel-time">${escHtml(rel)}</span>` : ""}
              </div>
            </div>
          `;
        })
        .join("");

      return `
        <div class="ws-group">
          <div class="ws-group-header" title="${escHtml(folderTitle)}">
            <div class="ws-group-left" data-toggle-group="${escHtml(g.groupKey)}">
              <span class="ws-folder-icon">${icon(g.category === "general" ? "message-circle" : "folder", 14)}</span>
              <span class="ws-group-name">${escHtml(folderLabel)}</span>
              ${g.branch ? `<span class="ws-branch-tag">${escHtml(g.branch)}</span>` : ""}
            </div>
            <button class="ws-add-btn"
                    data-new-in-group="${escHtml(g.projectRoot || "")}"
                    data-group-cat="${escHtml(g.category)}"
                    title="${g.category === "general" ? "新建一般对话" : `在 ${g.groupName} 新建会话`}">${icon("plus", 14)}</button>
          </div>
          ${
            !isCollapsed
              ? `<div class="ws-sessions">
                  ${rowsHtml || `<div class="ws-empty">${g.category === "general" ? "暂无一般对话" : "暂无会话"}</div>`}
                  ${
                    hiddenCount > 0
                      ? `<button class="more-btn" data-expand-group="${escHtml(g.groupKey)}">${icon("chevron-down", 13)}<span>展开更多 (${hiddenCount})</span></button>`
                      : rows.length > limit && isExpanded && !q
                        ? `<button class="more-btn" data-collapse-more="${escHtml(g.groupKey)}">${icon("chevron-up", 13)}<span>收起</span></button>`
                        : ""
                  }
                </div>`
              : ""
          }
        </div>
      `;
    })
    .filter(Boolean)
    .join("");

  return `
    <aside class="sidebar ${sidebarOpen ? "" : "hidden"}">
      <div class="sidebar-section">
        <div class="sidebar-search-row">
          <div class="search-field">
            ${icon("search", 14)}
            <input type="text" class="sidebar-search" id="session-search-input" placeholder="搜索项目或对话…" value="${escHtml(searchQuery)}" aria-label="搜索项目或对话" />
          </div>
          <button class="icon-btn square" id="btn-toggle-custom-dir" title="指定任意目录新建会话" aria-label="指定任意目录新建会话">${icon("plus", 15)}</button>
        </div>
        ${
          showCustomDirForm
            ? `<div class="new-session-form">
                <input type="text" id="new-cwd-input" placeholder="输入项目路径（留空为一般对话）" value="${escHtml(newSessionCwd || "")}" />
                <button class="btn primary" id="btn-new-session" ${busyAction ? "disabled" : ""}>${icon("plus", 13)}<span>新建会话</span></button>
              </div>`
            : ""
        }
        <div class="sidebar-controls">
          <select id="sel-reuse-policy" class="pill-select" title="二次检查与修改时的会话追踪策略" aria-label="会话追踪策略">
            <option value="per_task" ${policy === "per_task" ? "selected" : ""}>按任务</option>
            <option value="per_branch" ${policy === "per_branch" ? "selected" : ""}>按分支</option>
            <option value="always_new" ${policy === "always_new" ? "selected" : ""}>每次新建</option>
          </select>
          <div class="sidebar-controls-right">
            <div class="segmented-pill">
              <button class="seg-btn ${autoApprove ? "active" : ""}" id="btn-toggle-auto-approve" title="切换是否自动放行 DSH 工具权限请求">
                ${autoApprove ? "免批" : "手批"}
              </button>
              <button class="seg-btn ${!hideBlankHistory ? "active" : ""}" id="btn-toggle-blank" title="显示或隐藏无内容的空会话">
                ${hideBlankHistory ? "显空" : "隐空"}
              </button>
            </div>
            <button class="icon-btn" id="btn-refresh-remote" title="刷新会话列表" aria-label="刷新会话列表">${icon("refresh", 14)}</button>
          </div>
        </div>
      </div>

      <div class="session-list">
        ${groupsHtml || '<div class="ws-empty">未找到匹配的会话。</div>'}
      </div>
    </aside>
  `;
}

function renderTraceStrip(session: SessionDetail | null): string {
  if (!session) return "";
  const isProject = session.category === "project";
  const rev = session.tracked?.revisionCount || 1;
  const isBound = Boolean(session.tracked?.isBound);
  const overBudget = Boolean(session.usage?.used && session.usage.used >= 250_000);
  return `
    <div class="trace-strip">
      <div class="trace-left">
        <span class="trace-path" title="${escHtml(session.cwd)}">
          <span class="trace-path-icon">${icon(isProject ? "folder" : "message-circle", 14)}</span>
          <span class="trace-project">${escHtml(isProject ? session.groupName || "" : "一般对话")}</span>
          ${session.branch ? `<span class="trace-sep">/</span><span class="trace-branch">${escHtml(session.branch)}</span>` : ""}
        </span>
        <span class="trace-chip ${isBound ? "bound" : ""}" title="${escHtml(isBound ? "二次检查或修改会自动追踪并续接此会话" : "未绑定自动追踪")}">
          ${isBound ? `已追踪 · 第 ${rev} 轮` : `第 ${rev} 轮`}
        </span>
        ${session.tracked?.taskKey ? `<span class="trace-chip mono" title="任务标识">${escHtml(session.tracked.taskKey)}</span>` : ""}
      </div>
      <div class="trace-right">
        <button class="btn ghost trace-action ${overBudget ? "active-pill" : ""}" id="btn-condense-active" title="按 OpenHands 结构零 Token 浓缩当前会话交接摘要并复制/落盘">${icon("condense", 13)}<span>浓缩交接</span></button>
        <button class="btn ghost trace-action" id="btn-pin-active" title="${session.pinned ? "取消置顶" : "置顶当前会话"}">${icon("pin", 13)}<span>${session.pinned ? "已置顶" : "置顶"}</span></button>
        ${isBound ? `<button class="btn ghost trace-action" id="btn-unbind-active" title="解除绑定后，下次新委派将开启全新会话">${icon("unlink", 13)}<span>解绑</span></button>` : ""}
        <button class="btn ghost trace-action" id="btn-close-active" title="关闭当前会话">${icon("x", 13)}<span>关闭</span></button>
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById("root");
  if (!root) return;

  const activeEl = document.activeElement as HTMLElement | null;
  const activeId = activeEl?.id || "";
  const wasComposerFocused = activeId === "prompt-input";
  const wasSearchFocused = activeId === "session-search-input";
  const selStart =
    wasComposerFocused || wasSearchFocused
      ? (activeEl as HTMLInputElement | HTMLTextAreaElement).selectionStart
      : null;
  const selEnd =
    wasComposerFocused || wasSearchFocused
      ? (activeEl as HTMLInputElement | HTMLTextAreaElement).selectionEnd
      : null;

  const conn = state?.connection;
  const connStatus = conn?.status || "disconnected";
  const session = state?.activeSession || null;
  const isRunning =
    session?.status === "running" || session?.status === "awaiting_permission";
  const pendingCount = state?.pendingPermissions.length ?? 0;

  const usageHtml =
    session?.usage && session.usage.size > 0
      ? (() => {
          const pct = Math.min(
            100,
            Math.round((session.usage.used / session.usage.size) * 100)
          );
          return `
            <div class="usage-wrap" id="usage-wrap" title="上下文 Token 用量">
              <span class="usage-text">${formatTokens(session.usage.used)} / ${formatTokens(session.usage.size)}</span>
              <div class="usage-bar"><div class="usage-fill" style="width:${pct}%"></div></div>
            </div>
          `;
        })()
      : "";

  const configSelectsHtml =
    session && session.configOptions.length > 0
      ? session.configOptions
          .map((opt) => renderConfigSelect(opt, session.sessionId))
          .join("")
      : "";

  const mainContent =
    viewMode === "stream"
      ? renderStreamView(session)
      : viewMode === "canvas"
        ? renderCanvasView(session)
        : renderLogsView();

  root.innerHTML = `
    <header class="topbar">
      <div class="brand-group">
        <button class="icon-btn topbar-icon" id="btn-toggle-sidebar" title="切换会话侧边栏" aria-label="切换会话侧边栏">${icon("menu", 15)}</button>
        <span class="brand-emblem" aria-hidden="true">${icon("emblem", 16)}</span>
        <span class="brand-title">DS Harness Canvas</span>
        <span class="status-pill ${escHtml(connStatus)}">
          <span class="dot ${connStatus === "connecting" || isRunning ? "pulse" : ""}"></span>
          ${escHtml(
            connStatus === "connected"
              ? isRunning
                ? "执行中"
                : "ACP 就绪"
              : connStatus === "connecting"
                ? "连接中"
                : "未连接"
          )}
        </span>
        ${
          pendingCount > 0
            ? `<span class="status-pill connecting">待审批 (${pendingCount})</span>`
            : ""
        }
      </div>

      <div class="tabs">
        <button class="tab-btn ${viewMode === "stream" ? "active" : ""}" data-view="stream">对话</button>
        <button class="tab-btn ${viewMode === "canvas" ? "active" : ""}" data-view="canvas">节点画布</button>
        <button class="tab-btn ${viewMode === "logs" ? "active" : ""}" data-view="logs">ACP 日志</button>
      </div>

      <div class="actions-group">
        ${usageHtml}
        <button class="btn reconnect-btn" id="btn-reconnect" ${busyAction ? "disabled" : ""} title="重启本地 dsh ACP 进程">${icon("refresh", 13)}<span>重连</span></button>
      </div>
    </header>

    ${
      conn?.lastError
        ? `<div class="banner error">
            <span>${escHtml(conn.lastError)}</span>
            <button class="btn danger" id="btn-retry-conn">重试连接</button>
          </div>`
        : ""
    }

    <div class="workspace">
      ${renderWorkspaceSidebar()}

      <main class="main-pane">
        ${renderTraceStrip(session)}
        ${mainContent}

        <div class="composer-wrap">
          <div class="composer">
            <div class="composer-row">
              <textarea id="prompt-input" rows="2" placeholder="${
                nextPromptAction === "review"
                  ? "输入二次检查 / 复审要求（将续接当前追踪会话）…"
                  : nextPromptAction === "fix"
                    ? "输入继续修改要求（将续接当前会话上下文）…"
                    : "给本地 DeepSeek Harness 发送任务…（Enter 发送，Shift+Enter 换行）"
              }">${escHtml(draftPrompt)}</textarea>
            </div>
            <div class="composer-meta">
              <div class="composer-controls-left">
                ${configSelectsHtml || `<span class="composer-cmd">${escHtml(conn?.launchInfo?.command || "dsh --profile acp")}</span>`}
              </div>
              <div class="composer-controls-right">
                ${
                  session && !isRunning
                    ? `<button class="btn composer-ghost ${nextPromptAction === "review" ? "active-pill" : ""}" id="btn-mode-review" title="以二次检查模式在当前会话续接">${icon("check-check", 13)}<span>二次检查</span></button>
                       <button class="btn composer-ghost ${nextPromptAction === "fix" ? "active-pill" : ""}" id="btn-mode-fix" title="以继续修改模式在当前会话续接">${icon("edit", 13)}<span>修改</span></button>`
                    : ""
                }
                ${
                  isRunning
                    ? `<button class="btn danger composer-send" id="btn-cancel" title="停止当前执行">${icon("stop", 13)}<span>停止</span></button>`
                    : `<button class="btn primary composer-send" id="btn-send" ${busyAction ? "disabled" : ""}>${icon("send", 13)}<span>发送</span></button>`
                }
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  `;

  bindEvents();

  if (wasComposerFocused || wasSearchFocused) {
    const focusEl = document.getElementById(activeId) as
      | HTMLInputElement
      | HTMLTextAreaElement
      | null;
    if (focusEl) {
      focusEl.focus();
      if (selStart !== null && selEnd !== null) {
        focusEl.setSelectionRange(selStart, selEnd);
      }
    }
  }

  if (viewMode === "canvas") {
    drawFlowCanvas();
  }
}

function bindTurnEvents(container: ParentNode) {
  // Persist user's expand/collapse toggle on execution trace
  container
    .querySelectorAll<HTMLDetailsElement>("details.trace-disclosure[data-trace-turn]")
    .forEach((det) => {
      det.addEventListener("toggle", () => {
        const tid = det.dataset.traceTurn;
        if (!tid) return;
        if (det.open) expandedTraces.add(tid);
        else expandedTraces.delete(tid);
      });
    });

  // Expand / collapse long user prompt
  container.querySelectorAll<HTMLButtonElement>("[data-toggle-prompt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tid = btn.dataset.togglePrompt;
      if (!tid) return;
      if (expandedPrompts.has(tid)) expandedPrompts.delete(tid);
      else expandedPrompts.add(tid);
      render();
    });
  });

  // Copy fenced code block
  container.querySelectorAll<HTMLButtonElement>("[data-copy-code]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const text = decodeURIComponent(btn.dataset.copyCode || "");
        await navigator.clipboard.writeText(text);
        btn.innerHTML = `${icon("check", 13)}<span>已复制</span>`;
        window.setTimeout(() => {
          btn.innerHTML = `${icon("copy", 13)}<span>复制</span>`;
        }, 1500);
      } catch {
        showToast("无法访问剪贴板");
      }
    });
  });

  // Open local file link inside Antigravity side pane
  container.querySelectorAll<HTMLAnchorElement>("[data-open-file]").forEach((a) => {
    a.addEventListener("click", async (ev) => {
      ev.preventDefault();
      const uri = a.dataset.openFile;
      if (!uri) return;
      try {
        const res = await app.request(
          {
            method: "com.google.antigravity/toggle-aux-pane",
            params: { tabType: "fileView", uri },
          },
          AuxPaneResponseSchema
        );
        if (res?.isError) {
          await navigator.clipboard.writeText(decodeURIComponent(uri.replace(/^file:\/\/\/?/, "")));
          showToast("已复制文件路径（当前视图不支持侧栏打开）");
        }
      } catch {
        try {
          await navigator.clipboard.writeText(decodeURIComponent(uri.replace(/^file:\/\/\/?/, "")));
          showToast("已复制文件路径");
        } catch {
          showToast("无法打开该本地文件链接");
        }
      }
    });
  });

  // Open external HTTP/HTTPS link via host
  container.querySelectorAll<HTMLAnchorElement>("[data-open-url]").forEach((a) => {
    a.addEventListener("click", async (ev) => {
      ev.preventDefault();
      const url = a.dataset.openUrl;
      if (!url) return;
      try {
        await app.openLink({ url });
      } catch {
        showToast("无法打开外部链接");
      }
    });
  });

  // Permission approval buttons
  container.querySelectorAll<HTMLButtonElement>("[data-perm-req]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const requestId = btn.dataset.permReq;
      const optionId = btn.dataset.permOpt;
      const cancelled = btn.dataset.permCancel === "1";
      if (!requestId) return;
      try {
        await callServer("dsh_respond_permission", {
          requestId,
          optionId,
          cancelled,
        });
        showToast(cancelled ? "已取消权限请求" : "已提交审批");
      } catch (e) {
        showToast((e as Error).message);
      }
    });
  });

  // Copy full turn response
  container.querySelectorAll<HTMLButtonElement>("[data-copy-turn]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const text = getTurnMessageText(btn.dataset.copyTurn || "");
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        showToast("已复制回复内容");
      } catch {
        showToast("剪贴板不可用");
      }
    });
  });

  // Attach to Antigravity model context
  container.querySelectorAll<HTMLButtonElement>("[data-attach-turn]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const text = getTurnMessageText(btn.dataset.attachTurn || "");
      if (!text) return;
      try {
        await app.updateModelContext({
          content: [
            {
              type: "text",
              text: `[DeepSeek Harness ACP Output]\n\n${text}`,
              _meta: {
                "com.google.antigravity/ui": {
                  label: "DSH ACP 输出",
                },
              },
            } as unknown as { type: "text"; text: string },
          ],
        });
        showToast("已附加到下条 Antigravity 消息上下文");
      } catch (e) {
        showToast((e as Error).message);
      }
    });
  });

  // Send to Antigravity conversation
  container.querySelectorAll<HTMLButtonElement>("[data-send-chat-turn]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const text = getTurnMessageText(btn.dataset.sendChatTurn || "");
      if (!text) return;
      try {
        await app.sendMessage({
          role: "user",
          content: [
            {
              type: "text",
              text: `以下是本地 DeepSeek Harness (ACP) 的执行结果：\n\n${text}`,
            },
          ],
        });
        showToast("已发送到当前对话");
      } catch (e) {
        showToast((e as Error).message);
      }
    });
  });
}

function bindEvents() {
  document.getElementById("btn-toggle-sidebar")?.addEventListener("click", () => {
    sidebarOpen = !sidebarOpen;
    render();
  });

  document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.view as "stream" | "canvas" | "logs";
      if (next && next !== viewMode) {
        viewMode = next;
        render();
        if (next === "logs") {
          void callServer("dsh_get_state", {
            sessionId: state?.activeSessionId || undefined,
            sinceGroupsRevision: state?.groupsRevision ?? 0,
            includeLogs: true,
          }).catch(() => {});
        }
      }
    });
  });

  const handleReconnect = async () => {
    busyAction = true;
    render();
    try {
      await callServer("dsh_reconnect", { cwd: newSessionCwd || undefined });
      showToast("已重连本地 dsh ACP");
    } catch (e) {
      showToast((e as Error).message);
    } finally {
      busyAction = false;
      render();
    }
  };
  document.getElementById("btn-reconnect")?.addEventListener("click", handleReconnect);
  document.getElementById("btn-retry-conn")?.addEventListener("click", handleReconnect);

  const searchInput = document.getElementById("session-search-input") as HTMLInputElement | null;
  searchInput?.addEventListener("input", () => {
    searchQuery = searchInput.value;
    render();
  });

  document.getElementById("btn-toggle-custom-dir")?.addEventListener("click", () => {
    showCustomDirForm = !showCustomDirForm;
    render();
  });

  const cwdInput = document.getElementById("new-cwd-input") as HTMLInputElement | null;
  cwdInput?.addEventListener("input", () => {
    newSessionCwd = cwdInput.value;
  });

  document.getElementById("btn-new-session")?.addEventListener("click", async () => {
    busyAction = true;
    render();
    try {
      await callServer("dsh_new_session", { cwd: newSessionCwd || undefined });
      showCustomDirForm = false;
      showToast("已新建 ACP 会话");
    } catch (e) {
      showToast((e as Error).message);
    } finally {
      busyAction = false;
      render();
    }
  });

  const policySel = document.getElementById("sel-reuse-policy") as HTMLSelectElement | null;
  policySel?.addEventListener("change", async () => {
    try {
      await callServer("dsh_update_settings", {
        sessionReusePolicy: policySel.value,
      });
      showToast("已更新追踪策略");
    } catch (e) {
      showToast((e as Error).message);
    }
  });

  document.getElementById("btn-toggle-auto-approve")?.addEventListener("click", async () => {
    const nextVal = !(state?.settings?.autoApprovePermissions !== false);
    try {
      await callServer("dsh_update_settings", { autoApprovePermissions: nextVal });
      showToast(nextVal ? "已开启权限自动放行" : "已切换为手动审批权限");
    } catch (e) {
      showToast((e as Error).message);
    }
  });

  document.getElementById("btn-toggle-blank")?.addEventListener("click", async () => {
    hideBlankHistory = !hideBlankHistory;
    render();
    try {
      await callServer("dsh_update_settings", { hideBlankHistory });
    } catch {}
  });

  document.getElementById("btn-refresh-remote")?.addEventListener("click", async () => {
    try {
      await callServer("dsh_refresh_sessions", {});
      showToast("已刷新会话列表");
    } catch (e) {
      showToast((e as Error).message);
    }
  });

  document.querySelectorAll<HTMLElement>("[data-toggle-group]").forEach((el) => {
    el.addEventListener("click", () => {
      const key = el.dataset.toggleGroup;
      if (!key) return;
      if (collapsedGroups.has(key)) collapsedGroups.delete(key);
      else collapsedGroups.add(key);
      render();
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-expand-group]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.expandGroup;
      if (key) {
        expandedGroups.add(key);
        render();
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-collapse-more]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.collapseMore;
      if (key) {
        expandedGroups.delete(key);
        render();
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-new-in-group]").forEach((btn) => {
    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const targetCwd = btn.dataset.newInGroup || undefined;
      busyAction = true;
      render();
      try {
        await callServer("dsh_new_session", { cwd: targetCwd });
        showToast(targetCwd ? `已在 ${formatFolderName(targetCwd)} 新建会话` : "已新建一般对话");
      } catch (e) {
        showToast((e as Error).message);
      } finally {
        busyAction = false;
        render();
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-pin-session]").forEach((btn) => {
    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const sid = btn.dataset.pinSession;
      if (!sid) return;
      try {
        await callServer("dsh_toggle_pin", { sessionId: sid });
      } catch (e) {
        showToast((e as Error).message);
      }
    });
  });

  const sidebarEl = document.querySelector<HTMLElement>("aside.sidebar");
  sidebarEl?.addEventListener("pointerdown", () => {
    pointerDownInSidebar = true;
  });

  document.querySelectorAll<HTMLElement>("[data-open-session]").forEach((el) => {
    el.addEventListener("click", async (ev) => {
      if ((ev.target as HTMLElement).closest("[data-pin-session]")) return;
      const sid = el.dataset.openSession;
      const cwd = el.dataset.openCwd || undefined;
      if (!sid) return;
      if (sid === state?.activeSessionId && !pendingSwitchSessionId) return;

      selectionEpoch += 1;
      pendingSwitchSessionId = sid;
      // Instant visual highlight without waiting for RPC roundtrip
      document.querySelectorAll<HTMLElement>("[data-open-session].active").forEach((n) => {
        n.classList.remove("active");
      });
      el.classList.add("active");

      try {
        await callServer("dsh_select_session", { sessionId: sid, cwd });
      } catch (e) {
        pendingSwitchSessionId = null;
        showToast((e as Error).message);
      }
    });
  });

  document.getElementById("btn-condense-active")?.addEventListener("click", async () => {
    const sid = state?.activeSessionId;
    if (!sid) return;
    try {
      const res = (await app.callServerTool({
        name: "dsh_condense_handoff",
        arguments: { sessionId: sid },
      })) as { structuredContent?: { markdown?: string; handoffFile?: string } };
      const md = res?.structuredContent?.markdown || "";
      if (md) {
        try {
          await navigator.clipboard.writeText(md);
          showToast("已生成并复制 OpenHands 交接摘要（已落盘）");
        } catch {
          showToast("已生成交接摘要并落盘");
        }
      }
    } catch (e) {
      showToast((e as Error).message);
    }
  });

  document.getElementById("btn-pin-active")?.addEventListener("click", async () => {
    const sid = state?.activeSessionId;
    if (!sid) return;
    await callServer("dsh_toggle_pin", { sessionId: sid });
  });

  document.getElementById("btn-unbind-active")?.addEventListener("click", async () => {
    const sid = state?.activeSessionId;
    if (!sid) return;
    await callServer("dsh_unbind_session", { sessionId: sid });
    showToast("已解绑追踪");
  });

  document.getElementById("btn-close-active")?.addEventListener("click", async () => {
    const sid = state?.activeSessionId;
    if (!sid) return;
    await callServer("dsh_close_session", { sessionId: sid });
    showToast("已关闭会话");
  });

  document.getElementById("btn-mode-review")?.addEventListener("click", () => {
    nextPromptAction = nextPromptAction === "review" ? "manual" : "review";
    if (nextPromptAction === "review" && !draftPrompt.trim()) {
      draftPrompt = "请对刚才的改动做一次二次检查，重点排查边界条件、类型/测试回归和遗漏项。";
    }
    render();
    document.getElementById("prompt-input")?.focus();
  });

  document.getElementById("btn-mode-fix")?.addEventListener("click", () => {
    nextPromptAction = nextPromptAction === "fix" ? "manual" : "fix";
    render();
    document.getElementById("prompt-input")?.focus();
  });

  document.querySelectorAll<HTMLSelectElement>("select[data-config-id]").forEach((sel) => {
    sel.addEventListener("change", async () => {
      const configId = sel.dataset.configId;
      const sessionId = sel.dataset.sessionId;
      if (!configId || !sessionId) return;
      try {
        await callServer("dsh_set_config", {
          sessionId,
          configId,
          value: sel.value,
        });
        showToast("配置已更新");
      } catch (e) {
        showToast((e as Error).message);
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-starter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const text = btn.dataset.starter || "";
      if (text) void sendPrompt(text);
    });
  });

  bindTurnEvents(document);

  const ta = document.getElementById("prompt-input") as HTMLTextAreaElement | null;
  ta?.addEventListener("input", () => {
    draftPrompt = ta.value;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 150)}px`;
  });
  ta?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      void sendPrompt(draftPrompt);
    }
  });

  document.getElementById("btn-send")?.addEventListener("click", () => {
    void sendPrompt(draftPrompt);
  });

  document.getElementById("btn-cancel")?.addEventListener("click", async () => {
    try {
      await callServer("dsh_cancel_turn", {
        sessionId: state?.activeSessionId || undefined,
      });
      showToast("已发送停止指令");
    } catch (e) {
      showToast((e as Error).message);
    }
  });

  const canvas = document.getElementById("flow-canvas") as HTMLCanvasElement | null;
  if (canvas) {
    canvas.addEventListener("mousedown", (ev) => {
      isDragging = true;
      dragStartX = ev.clientX;
      dragStartY = ev.clientY;
      dragOriginX = camX;
      dragOriginY = camY;
    });
    window.onmousemove = (ev) => {
      if (!isDragging || viewMode !== "canvas") return;
      camX = dragOriginX + (ev.clientX - dragStartX);
      camY = dragOriginY + (ev.clientY - dragStartY);
      drawFlowCanvas();
    };
    window.onmouseup = (ev) => {
      if (!isDragging) return;
      const moved = Math.hypot(ev.clientX - dragStartX, ev.clientY - dragStartY);
      isDragging = false;
      if (moved < 5 && viewMode === "canvas") {
        const rect = canvas.getBoundingClientRect();
        const wx = (ev.clientX - rect.left - camX) / camZoom;
        const wy = (ev.clientY - rect.top - camY) / camZoom;
        const hit = flowNodes.find(
          (n) => wx >= n.x && wx <= n.x + n.w && wy >= n.y && wy <= n.y + n.h
        );
        selectedNodeId = hit ? hit.id : null;
        render();
      }
    };
    canvas.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        const factor = ev.deltaY < 0 ? 1.1 : 0.9;
        camZoom = Math.min(2.2, Math.max(0.45, camZoom * factor));
        drawFlowCanvas();
      },
      { passive: false }
    );
  }

  document.getElementById("btn-zoom-in")?.addEventListener("click", () => {
    camZoom = Math.min(2.2, camZoom * 1.15);
    drawFlowCanvas();
  });
  document.getElementById("btn-zoom-out")?.addEventListener("click", () => {
    camZoom = Math.max(0.45, camZoom * 0.85);
    drawFlowCanvas();
  });
  document.getElementById("btn-zoom-reset")?.addEventListener("click", () => {
    camX = 36;
    camY = 36;
    camZoom = 1;
    drawFlowCanvas();
  });
  document.getElementById("btn-close-inspector")?.addEventListener("click", () => {
    selectedNodeId = null;
    render();
  });
}

function getTurnMessageText(turnId: string): string {
  const turn = state?.activeSession?.turns.find((t) => t.id === turnId);
  if (!turn) return "";
  return turn.blocks
    .filter((b): b is Extract<TurnBlock, { type: "message" }> => b.type === "message")
    .map((b) => b.text)
    .join("\n\n");
}

async function sendPrompt(text: string) {
  const trimmed = text.trim();
  if (!trimmed || busyAction) return;
  const action = nextPromptAction;
  draftPrompt = "";
  nextPromptAction = "manual";
  busyAction = true;
  render();
  try {
    await callServer("dsh_send_prompt", {
      sessionId: state?.activeSessionId || undefined,
      text: trimmed,
      action,
    });
    scrollStreamToBottom();
  } catch (e) {
    draftPrompt = trimmed;
    nextPromptAction = action;
    showToast((e as Error).message);
  } finally {
    busyAction = false;
    render();
  }
}

function applyThemeContext(ctx: ReturnType<App["getHostContext"]>) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute("data-theme", ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (viewMode === "canvas") {
    drawFlowCanvas();
  }
}

// Register MCP App handlers BEFORE connect()
app.ontoolinput = () => {
  render();
};

app.ontoolresult = (result) => {
  const sc = (result as { structuredContent?: Snapshot })?.structuredContent;
  if (sc && typeof sc.revision === "number") {
    applySnapshot(sc);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

window.addEventListener("resize", () => {
  if (viewMode === "canvas") drawFlowCanvas();
});

window.addEventListener("pointerup", () => {
  if (!pointerDownInSidebar) return;
  pointerDownInSidebar = false;
  if (deferredRenderAfterPointer) {
    deferredRenderAfterPointer = false;
    render();
  }
});

window.addEventListener("pointercancel", () => {
  pointerDownInSidebar = false;
  deferredRenderAfterPointer = false;
});

async function boot() {
  render();
  try {
    await app.connect();
    connectedToHost = true;
    applyThemeContext(app.getHostContext());
    await callServer("dsh_get_state", { autoConnect: true });
    void startPollLoop();
  } catch (err) {
    showToast(`MCP App host connect error: ${(err as Error).message}`);
  }
}

void boot();
