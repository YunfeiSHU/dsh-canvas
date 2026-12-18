import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VALID_REUSE_POLICIES = ["per_task", "per_branch", "always_new"];

export const VALID_REASONING_EFFORTS = ["off", "low", "high", "max"];

export const DEFAULT_SETTINGS = Object.freeze({
  sessionReusePolicy: "per_task", // per_task | per_branch | always_new
  hideBlankHistory: true,
  autoApprovePermissions: true,
  onlyManagedSessions: true,
  defaultDelegationReasoningEffort: "high",
});

const PROJECT_MARKERS = [
  ".git",
  "package.json",
  "go.mod",
  "Cargo.toml",
  "pyproject.toml",
  "pom.xml",
  "build.gradle",
  "Makefile",
  "CMakeLists.txt",
  "composer.json",
  "Gemfile",
  "requirements.txt",
];

// Cache workspace classification with 5-min TTL and bounded size
const workspaceCache = new Map(); // normalizedPath -> { ts, info }
const CACHE_TTL_MS = 300_000;
const MAX_WORKSPACE_CACHE = 500;

function setWorkspaceCache(key, info) {
  if (workspaceCache.size >= MAX_WORKSPACE_CACHE) {
    const oldest = workspaceCache.keys().next().value;
    if (oldest !== undefined) workspaceCache.delete(oldest);
  }
  workspaceCache.set(key, { ts: Date.now(), info });
}

export function getDataDir() {
  if (process.env.DSH_CANVAS_DATA_DIR?.trim()) {
    return process.env.DSH_CANVAS_DATA_DIR.trim();
  }
  if (process.env.PLUGIN_DATA?.trim()) {
    return process.env.PLUGIN_DATA.trim();
  }
  return path.join(os.homedir(), ".gemini", "config", "plugin-data", "dsh-canvas");
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function normalizePathKey(targetPath) {
  if (!targetPath || typeof targetPath !== "string") return "";
  const abs = path.resolve(targetPath);
  let real = abs;
  try {
    real = fs.realpathSync(abs);
  } catch {
    real = abs;
  }
  const slash = real.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? slash.toLowerCase() : slash;
}

function getGenericNonProjectRoots() {
  const home = os.homedir();
  const localAppData =
    process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const list = [
    home,
    path.join(home, "Desktop"),
    path.join(home, "Documents"),
    path.join(home, "Downloads"),
    path.join(home, ".gemini"),
    path.join(home, ".dsh"),
    path.join(home, ".openhands"),
    path.join(home, "Documents", "deepseek-harness-default-workspace"),
    path.join(localAppData, "Programs", "antigravity"),
    path.join(localAppData, "Programs", "DeepSeek Harness"),
    os.tmpdir(),
  ];
  return new Set(list.map((p) => normalizePathKey(p)).filter(Boolean));
}

function isInsideGenericConfigDir(normPath) {
  const home = normalizePathKey(os.homedir());
  // Allow real project subdirectories under ~/.gemini/antigravity/scratch/<project>
  const scratchRoot = `${home}/.gemini/antigravity/scratch`;
  if (normPath.startsWith(`${scratchRoot}/`) && normPath.length > scratchRoot.length + 1) {
    return false;
  }
  const prefixes = [
    `${home}/.gemini`,
    `${home}/.dsh`,
    `${home}/.openhands`,
    `${home}/appdata/local/programs/antigravity`,
    `${home}/appdata/local/programs/deepseek harness`,
    `${home}/documents/deepseek-harness-default-workspace`,
  ];
  return prefixes.some((p) => normPath === p || normPath.startsWith(`${p}/`));
}

/**
 * Pure-FS upward Git repo + branch detector (zero git.exe subprocesses).
 * Handles both standard `.git/` directories and `.git` gitdir worktree/submodule files.
 */
function findGitInfoFast(startDir) {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 24; depth += 1) {
    const dotGit = path.join(current, ".git");
    try {
      const st = fs.statSync(dotGit);
      let gitDir = dotGit;
      if (st.isFile()) {
        const content = fs.readFileSync(dotGit, "utf8").trim();
        const m = content.match(/^gitdir:\s*(.+)$/im);
        if (m && m[1]) {
          gitDir = path.resolve(current, m[1].trim());
        }
      }
      let branch = "";
      try {
        const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
        if (head.startsWith("ref:")) {
          const ref = head.slice(4).trim();
          branch = ref.startsWith("refs/heads/")
            ? ref.slice("refs/heads/".length)
            : ref.split("/").pop() || ref;
        } else if (head.length >= 7) {
          branch = head.slice(0, 7);
        }
      } catch {}
      return { isGit: true, repoRoot: current, branch };
    } catch {
      // Not here, walk up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { isGit: false, repoRoot: "", branch: "" };
}

function hasProjectMarker(dirPath) {
  try {
    for (const marker of PROJECT_MARKERS) {
      if (fs.existsSync(path.join(dirPath, marker))) return true;
    }
  } catch {}
  return false;
}

/**
 * Classify a cwd into either a Project workspace (grouped by git repo root or project dir)
 * or "general" (No workspace / 一般对话).
 */
export function classifyWorkspace(cwd) {
  if (!cwd || typeof cwd !== "string" || !cwd.trim()) {
    return {
      category: "general",
      groupKey: "__general__",
      groupName: "No workspace",
      projectRoot: "",
      branch: "",
      isGit: false,
    };
  }

  const trimmed = cwd.trim();
  const norm = normalizePathKey(trimmed);
  const cached = workspaceCache.get(norm);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.info;
  }

  const genericExact = getGenericNonProjectRoots();
  if (genericExact.has(norm) || isInsideGenericConfigDir(norm)) {
    const info = {
      category: "general",
      groupKey: "__general__",
      groupName: "No workspace",
      projectRoot: "",
      branch: "",
      isGit: false,
    };
    setWorkspaceCache(norm, info);
    return info;
  }

  let existsDir = false;
  try {
    existsDir = fs.statSync(trimmed).isDirectory();
  } catch {
    existsDir = false;
  }

  if (existsDir) {
    const gitInfo = findGitInfoFast(trimmed);
    if (gitInfo.isGit && gitInfo.repoRoot) {
      const repoRoot = path.resolve(gitInfo.repoRoot);
      const repoNorm = normalizePathKey(repoRoot);
      if (!genericExact.has(repoNorm) && !isInsideGenericConfigDir(repoNorm)) {
        const info = {
          category: "project",
          groupKey: `proj:${repoNorm}`,
          groupName: path.basename(repoRoot) || repoRoot,
          projectRoot: repoRoot,
          branch: gitInfo.branch || "",
          isGit: true,
        };
        setWorkspaceCache(norm, info);
        return info;
      }
    }

    if (hasProjectMarker(trimmed)) {
      const abs = path.resolve(trimmed);
      const info = {
        category: "project",
        groupKey: `proj:${normalizePathKey(abs)}`,
        groupName: path.basename(abs) || abs,
        projectRoot: abs,
        branch: "",
        isGit: false,
      };
      setWorkspaceCache(norm, info);
      return info;
    }
  }

  // Non-generic user folder (e.g. C:\Users\...\workspace\project\xxx or custom folder):
  // Treat dedicated subdirectories under Desktop/workspace/code/projects as projects,
  // unless they are clearly generic root dirs.
  const abs = path.resolve(trimmed);
  const folderName = path.basename(abs);
  if (folderName) {
    const info = {
      category: "project",
      groupKey: `proj:${norm}`,
      groupName: folderName,
      projectRoot: abs,
      branch: "",
      isGit: false,
    };
    setWorkspaceCache(norm, info);
    return info;
  }

  const fallback = {
    category: "general",
    groupKey: "__general__",
    groupName: "No workspace",
    projectRoot: "",
    branch: "",
    isGit: false,
  };
  setWorkspaceCache(norm, infoFallback(fallback));
  return fallback;
}

function infoFallback(v) {
  return v;
}

// --- Settings Persistence ---

function settingsFilePath(dataDir = getDataDir()) {
  return path.join(dataDir, "settings.json");
}

export function loadSettings(dataDir = getDataDir()) {
  const saved = readJson(settingsFilePath(dataDir), {});
  const policy = VALID_REUSE_POLICIES.includes(saved?.sessionReusePolicy)
    ? saved.sessionReusePolicy
    : DEFAULT_SETTINGS.sessionReusePolicy;
  return {
    sessionReusePolicy: policy,
    hideBlankHistory:
      typeof saved?.hideBlankHistory === "boolean"
        ? saved.hideBlankHistory
        : DEFAULT_SETTINGS.hideBlankHistory,
    autoApprovePermissions:
      typeof saved?.autoApprovePermissions === "boolean"
        ? saved.autoApprovePermissions
        : DEFAULT_SETTINGS.autoApprovePermissions,
    onlyManagedSessions:
      typeof saved?.onlyManagedSessions === "boolean"
        ? saved.onlyManagedSessions
        : DEFAULT_SETTINGS.onlyManagedSessions,
    defaultDelegationReasoningEffort: VALID_REASONING_EFFORTS.includes(
      saved?.defaultDelegationReasoningEffort
    )
      ? saved.defaultDelegationReasoningEffort
      : DEFAULT_SETTINGS.defaultDelegationReasoningEffort,
  };
}

export function saveSettings(patch = {}, dataDir = getDataDir()) {
  const current = loadSettings(dataDir);
  const next = {
    sessionReusePolicy: VALID_REUSE_POLICIES.includes(patch.sessionReusePolicy)
      ? patch.sessionReusePolicy
      : current.sessionReusePolicy,
    hideBlankHistory:
      typeof patch.hideBlankHistory === "boolean"
        ? patch.hideBlankHistory
        : current.hideBlankHistory,
    autoApprovePermissions:
      typeof patch.autoApprovePermissions === "boolean"
        ? patch.autoApprovePermissions
        : current.autoApprovePermissions,
    onlyManagedSessions:
      typeof patch.onlyManagedSessions === "boolean"
        ? patch.onlyManagedSessions
        : current.onlyManagedSessions,
    defaultDelegationReasoningEffort: VALID_REASONING_EFFORTS.includes(
      patch.defaultDelegationReasoningEffort
    )
      ? patch.defaultDelegationReasoningEffort
      : current.defaultDelegationReasoningEffort,
  };
  writeJsonAtomic(settingsFilePath(dataDir), next);
  return next;
}

// --- Session Tracking & Tracing Store ---

function sessionsFilePath(dataDir = getDataDir()) {
  return path.join(dataDir, "session-tracking.json");
}

function emptyStore() {
  return {
    version: 1,
    bySessionId: {},
    byTaskKey: {}, // `${conversationId}|${groupKey}|${branch}|${taskKey}` -> sessionId
    byProjectBranch: {}, // `${groupKey}|${branch}` -> sessionId
    pinnedIds: {}, // sessionId -> true
  };
}

export function loadTrackingStore(dataDir = getDataDir()) {
  const raw = readJson(sessionsFilePath(dataDir), null);
  if (!raw || typeof raw !== "object") return emptyStore();
  return {
    version: 1,
    bySessionId: raw.bySessionId && typeof raw.bySessionId === "object" ? raw.bySessionId : {},
    byTaskKey: raw.byTaskKey && typeof raw.byTaskKey === "object" ? raw.byTaskKey : {},
    byProjectBranch:
      raw.byProjectBranch && typeof raw.byProjectBranch === "object"
        ? raw.byProjectBranch
        : {},
    pinnedIds: raw.pinnedIds && typeof raw.pinnedIds === "object" ? raw.pinnedIds : {},
  };
}

export function saveTrackingStore(store, dataDir = getDataDir()) {
  writeJsonAtomic(sessionsFilePath(dataDir), store);
}

export function buildTaskCompositeKey({ conversationId = "", groupKey = "__general__", branch = "", taskKey = "" }) {
  return `${conversationId || "global"}|${groupKey || "__general__"}|${branch || "default"}|${taskKey || "default"}`;
}

export function buildProjectBranchKey({ groupKey = "__general__", branch = "" }) {
  return `${groupKey || "__general__"}|${branch || "default"}`;
}

/**
 * Record or update a tracked DSH session and bind it to task/project keys
 * so subsequent review/fix calls automatically trace back to it.
 */
export function recordTrackedSession(
  {
    sessionId,
    cwd = "",
    title = "",
    conversationId = "",
    taskKey = "",
    action = "delegate", // delegate | review | fix | manual | resume | complete
    promptPreview = "",
    managed = undefined,
  },
  dataDir = getDataDir()
) {
  if (!sessionId) return null;
  const store = loadTrackingStore(dataDir);
  const ws = classifyWorkspace(cwd);
  const now = new Date().toISOString();
  const prev = store.bySessionId[sessionId];

  const hasAgentBinding = Boolean(
    conversationId || taskKey || prev?.conversationId || prev?.taskKey
  );
  const isOriginManagedAction =
    action === "delegate" ||
    action === "review" ||
    action === "fix" ||
    action === "manual";
  const resolvedManaged =
    typeof managed === "boolean"
      ? Boolean(prev?.managed || managed)
      : Boolean(prev?.managed || hasAgentBinding || isOriginManagedAction);

  const isFollowUp = Boolean(prev) && (action === "review" || action === "fix" || action === "delegate");
  const revisionCount = prev
    ? isFollowUp
      ? (prev.revisionCount || 1) + 1
      : prev.revisionCount || 1
    : 1;

  const traceLog = Array.isArray(prev?.traceLog) ? prev.traceLog.slice(-19) : [];
  if (promptPreview || (action !== "manual" && action !== "complete")) {
    traceLog.push({
      ts: now,
      action,
      conversationId: conversationId || prev?.conversationId || "",
      taskKey: taskKey || prev?.taskKey || "",
      preview: String(promptPreview || "").slice(0, 140),
    });
  }

  const entry = {
    sessionId,
    managed: resolvedManaged,
    cwd: cwd || prev?.cwd || "",
    category: ws.category,
    groupKey: ws.groupKey,
    groupName: ws.groupName,
    projectRoot: ws.projectRoot,
    branch: ws.branch || prev?.branch || "",
    isGit: ws.isGit,
    title: title || prev?.title || "",
    conversationId: conversationId || prev?.conversationId || "",
    taskKey: taskKey || prev?.taskKey || "",
    revisionCount,
    lastAction: action,
    traceLog,
    createdAt: prev?.createdAt || now,
    updatedAt: now,
  };

  store.bySessionId[sessionId] = entry;

  if (resolvedManaged) {
    const pbKey = buildProjectBranchKey({ groupKey: entry.groupKey, branch: entry.branch });
    store.byProjectBranch[pbKey] = sessionId;

    if (entry.conversationId || entry.taskKey) {
      const tk = buildTaskCompositeKey({
        conversationId: entry.conversationId,
        groupKey: entry.groupKey,
        branch: entry.branch,
        taskKey: entry.taskKey,
      });
      store.byTaskKey[tk] = sessionId;
    }
  }

  saveTrackingStore(store, dataDir);
  return entry;
}

/**
 * Resolve which previous DSH session should be reused for a follow-up check / review / edit.
 */
export function resolveTrackedSession(
  {
    explicitSessionId = "",
    cwd = "",
    conversationId = "",
    taskKey = "",
    mode = "auto", // auto | new | continue | review | fix
    policy = null,
  },
  dataDir = getDataDir()
) {
  const store = loadTrackingStore(dataDir);
  const settings = loadSettings(dataDir);
  const effectivePolicy = VALID_REUSE_POLICIES.includes(policy)
    ? policy
    : settings.sessionReusePolicy;

  if (explicitSessionId) {
    const existing = store.bySessionId[explicitSessionId] || null;
    return {
      sessionId: explicitSessionId,
      reason: "explicit_session_id",
      record: existing,
    };
  }

  if (mode === "new") {
    return { sessionId: null, reason: "forced_new", record: null };
  }

  const ws = classifyWorkspace(cwd);
  const pbKey = buildProjectBranchKey({ groupKey: ws.groupKey, branch: ws.branch });

  // For explicit review/fix/continue, always try hard to trace back to the prior session
  const wantTrace = mode === "review" || mode === "fix" || mode === "continue";

  if (!wantTrace && effectivePolicy === "always_new") {
    return { sessionId: null, reason: "policy_always_new", record: null };
  }

  // 1. Exact match: conversationId + project + branch + taskKey
  if (conversationId || taskKey) {
    const tk = buildTaskCompositeKey({
      conversationId,
      groupKey: ws.groupKey,
      branch: ws.branch,
      taskKey,
    });
    const sid = store.byTaskKey[tk];
    if (sid && store.bySessionId[sid]) {
      return {
        sessionId: sid,
        reason: "matched_task_binding",
        record: store.bySessionId[sid],
      };
    }

    // Fallback with default taskKey in same conversation + project + branch
    if (taskKey) {
      const tkDefault = buildTaskCompositeKey({
        conversationId,
        groupKey: ws.groupKey,
        branch: ws.branch,
        taskKey: "",
      });
      const sid2 = store.byTaskKey[tkDefault];
      if (sid2 && store.bySessionId[sid2]) {
        return {
          sessionId: sid2,
          reason: "matched_conversation_project",
          record: store.bySessionId[sid2],
        };
      }
    }
  }

  // 2. Project + branch match (used in per_branch policy, OR when user explicitly requests review/fix/continue)
  if (effectivePolicy === "per_branch" || wantTrace) {
    const sid = store.byProjectBranch[pbKey];
    if (sid && store.bySessionId[sid]) {
      return {
        sessionId: sid,
        reason: wantTrace ? "traced_latest_project_branch" : "matched_project_branch",
        record: store.bySessionId[sid],
      };
    }
  }

  return { sessionId: null, reason: "no_prior_match", record: null };
}

export function togglePinSession(sessionId, dataDir = getDataDir()) {
  const store = loadTrackingStore(dataDir);
  if (store.pinnedIds[sessionId]) {
    delete store.pinnedIds[sessionId];
  } else {
    store.pinnedIds[sessionId] = true;
  }
  saveTrackingStore(store, dataDir);
  return Boolean(store.pinnedIds[sessionId]);
}

export function unbindSession(sessionId, dataDir = getDataDir()) {
  const store = loadTrackingStore(dataDir);
  if (!sessionId) return store;
  for (const [k, v] of Object.entries(store.byTaskKey)) {
    if (v === sessionId) delete store.byTaskKey[k];
  }
  for (const [k, v] of Object.entries(store.byProjectBranch)) {
    if (v === sessionId) delete store.byProjectBranch[k];
  }
  if (store.bySessionId[sessionId]) {
    store.bySessionId[sessionId].unboundAt = new Date().toISOString();
  }
  saveTrackingStore(store, dataDir);
  return store;
}

export function getTrackedRecord(sessionId, dataDir = getDataDir()) {
  const store = loadTrackingStore(dataDir);
  return store.bySessionId[sessionId] || null;
}

export function listTrackedRecords(dataDir = getDataDir()) {
  const store = loadTrackingStore(dataDir);
  return Object.values(store.bySessionId || {});
}

export function isRecordManaged(rec) {
  if (!rec || typeof rec !== "object") return false;
  if (rec.managed === false) return false;
  if (rec.conversationId || rec.taskKey) return true;
  if (Array.isArray(rec.traceLog)) {
    const hasManagedAction = rec.traceLog.some(
      (t) =>
        t?.action === "delegate" ||
        t?.action === "review" ||
        t?.action === "fix" ||
        t?.action === "manual"
    );
    if (hasManagedAction) return true;
  }
  if (
    rec.lastAction === "delegate" ||
    rec.lastAction === "review" ||
    rec.lastAction === "fix" ||
    rec.lastAction === "manual" ||
    rec.lastAction === "complete"
  ) {
    return true;
  }
  return false;
}

export function getManagedSessionIdSet(dataDir = getDataDir()) {
  const store = loadTrackingStore(dataDir);
  const ids = new Set();
  for (const [sid, rec] of Object.entries(store.bySessionId || {})) {
    if (isRecordManaged(rec)) ids.add(sid);
  }
  return ids;
}

export function getPinnedSet(dataDir = getDataDir()) {
  const store = loadTrackingStore(dataDir);
  return new Set(Object.keys(store.pinnedIds || {}));
}

export function getLiveStatusFilePath(sessionId, dataDir = getDataDir()) {
  const safeId = String(sessionId || "").replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(dataDir, "live-status", `${safeId}.json`);
}

export function writeLiveStatusSnapshot(sessionId, statusObj, dataDir = getDataDir()) {
  if (!sessionId || !statusObj) return;
  try {
    writeJsonAtomic(getLiveStatusFilePath(sessionId, dataDir), {
      ...statusObj,
      writtenAt: new Date().toISOString(),
    });
  } catch {
    // Non-fatal: watchdog has fallback checks
  }
}

export function isSessionBound(sessionId, dataDir = getDataDir()) {
  const store = loadTrackingStore(dataDir);
  return (
    Object.values(store.byTaskKey).includes(sessionId) ||
    Object.values(store.byProjectBranch).includes(sessionId)
  );
}
