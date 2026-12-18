/**
 * DS Harness Canvas — modular 2D flow-canvas engine.
 *
 * Owns layout (phase DAG + serpentine timeline), Canvas 2D rendering,
 * hit-testing, camera/minimap interactions and the structured Node Inspector.
 * App only supplies the current session and host callbacks.
 */
import { escHtml } from "./markdown";
import { icon, type IconName } from "./icons";

export type FlowStatus = "completed" | "running" | "pending" | "failed";
export type FlowLayoutMode = "phase" | "timeline";
export type FlowFilter = "all" | "change" | "failed";
export type FlowSemantic =
  | "prompt"
  | "thought"
  | "explore"
  | "change"
  | "verify"
  | "permission"
  | "delivery";

export type FlowToolBlock = {
  type: "tool_call";
  toolCallId: string;
  title: string;
  kind: string;
  status: string;
  rawInput: unknown;
  rawOutput: unknown;
  contentText?: string;
  locations?: Array<{ path?: string; line?: number }>;
};

export type FlowPermissionBlock = {
  type: "permission";
  requestId: string;
  toolCall: { title?: string; kind?: string; rawInput?: unknown };
  options: Array<{ optionId: string; name: string; kind?: string }>;
  resolution: { outcome: string; optionId?: string } | null;
  autoApproved?: boolean;
};

export type FlowTurnBlock =
  | { type: "thought"; id: string; text: string }
  | { type: "message"; id: string; messageId?: string | null; text: string }
  | FlowToolBlock
  | FlowPermissionBlock;

export type FlowTurn = {
  id: string;
  promptText: string;
  startedAt: string;
  endedAt: string | null;
  stopReason: string | null;
  error: string | null;
  omittedTraceSteps?: number;
  blocks: FlowTurnBlock[];
};

export type FlowSession = {
  sessionId: string;
  cwd: string;
  title: string;
  status: string;
  turns: FlowTurn[];
};

export type FlowFileRef = {
  path: string;
  display: string;
  uri: string | null;
};

export type FlowRawItem = {
  id: string;
  blockIndex: number;
  source: "thought" | "message" | "tool" | "permission";
  semantic: FlowSemantic;
  kind: string;
  toolGroup: "read" | "search" | "skill" | "edit" | "execute" | "other";
  verb: string;
  title: string;
  subtitle: string;
  text: string;
  command: string;
  output: string;
  status: FlowStatus;
  statusLabel: string;
  files: FlowFileRef[];
  raw: unknown;
};

export type FlowNodeKind =
  | "prompt"
  | "thoughtCluster"
  | "exploreCluster"
  | "changeCluster"
  | "verify"
  | "verifyCluster"
  | "delivery"
  | "detail"
  | "timelineThought"
  | "timelineTool"
  | "timelineBurst"
  | "timelinePermission"
  | "timelineMessage";

export type FlowNode = {
  id: string;
  kind: FlowNodeKind;
  semantic: FlowSemantic;
  category: string;
  title: string;
  subtitle: string;
  body: string;
  detail: string;
  status: FlowStatus;
  statusLabel: string;
  x: number;
  y: number;
  w: number;
  h: number;
  turnIndex: number;
  turnId: string;
  items: FlowRawItem[];
  files: FlowFileRef[];
  command: string;
  output: string;
  clusterKey?: string;
  expandable: boolean;
  expanded: boolean;
  parentId?: string;
  isBurst?: boolean;
  burstCount?: number;
  errorText?: string;
  expandRect?: { x: number; y: number; w: number; h: number };
};

export type FlowEdgeSide = "left" | "right" | "top" | "bottom";

export type FlowEdge = {
  id: string;
  from: string;
  to: string;
  fromSide: FlowEdgeSide;
  toSide: FlowEdgeSide;
  active: boolean;
  kind: "phase" | "timeline";
};

export type FlowTurnBox = {
  turnId: string;
  turnIndex: number;
  x: number;
  y: number;
  w: number;
  h: number;
  status: FlowStatus;
  statusLabel: string;
  stepCount: number;
  title: string;
};

export type FlowTurnEdge = {
  id: string;
  fromTurnId: string;
  toTurnId: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  active: boolean;
};

export type FlowStats = {
  turns: number;
  steps: number;
  writes: number;
  failures: number;
  failedTurns: number;
};

export type FlowBounds = {
  x: number;
  y: number;
  w: number;
  h: number;
};

export type FlowLayout = {
  mode: FlowLayoutMode;
  filter: FlowFilter;
  nodes: FlowNode[];
  nodeMap: Map<string, FlowNode>;
  edges: FlowEdge[];
  turns: FlowTurnBox[];
  turnEdges: FlowTurnEdge[];
  bounds: FlowBounds;
  stats: FlowStats;
  expandableKeys: string[];
  hasVisibleContent: boolean;
};

export type FlowCanvasCallbacks = {
  getSession?: () => FlowSession | null;
  onOpenFile?: (uri: string) => void | Promise<void>;
  onLocateTurn?: (turnIndex: number, turnId: string) => void;
  onToast?: (message: string) => void;
};

const UI_FONT =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const MONO_FONT =
  '"Cascadia Code", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

const TURN_PAD_X = 18;
const TURN_HEADER_H = 38;
const TURN_PAD_BOTTOM = 16;
const TURN_GAP = 54;
const COL_W = 218;
const COL_GAP = 40;
const STACK_GAP = 14;
const CHILD_GAP = 8;
const CHILD_H = 52;
const CHILD_GRID_H = 56;
const H_PROMPT = 90;
const H_THOUGHT = 82;
const H_CLUSTER = 92;
const H_VERIFY = 100;
const H_DELIVERY = 90;
const TL_NODE_W = 218;
const TL_NODE_H = 90;
const TL_GAP_X = 44;
const TL_ROW_GAP = 22;
const EXPAND_W = 58;
const EXPAND_H = 20;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 2.2;
const MINIMAP_W = 176;
const MINIMAP_H = 104;
const INSPECTOR_W = 328;

type TurnAnalysis = {
  turn: FlowTurn;
  turnIndex: number;
  turnId: string;
  entries: Array<{ blockIndex: number; block: FlowTurnBlock; item: FlowRawItem }>;
  thoughts: FlowRawItem[];
  explore: FlowRawItem[];
  change: FlowRawItem[];
  verifyTools: FlowRawItem[];
  permissions: FlowRawItem[];
  messages: FlowRawItem[];
  traceSteps: number;
  failed: boolean;
  failedCount: number;
  writes: number;
  status: FlowStatus;
  statusLabel: string;
};

type Palette = {
  dark: boolean;
  bg: string;
  card: string;
  card2: string;
  fg1: string;
  fg2: string;
  fg3: string;
  border: string;
  border2: string;
  accent: string;
  violet: string;
  sky: string;
  ok: string;
  warn: string;
  err: string;
};

/* -------------------------------------------------------------------------- */
/* Public text helpers                                                        */
/* -------------------------------------------------------------------------- */

export function fitCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxPx: number
): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (maxPx <= 0) return "";
  if (ctx.measureText(clean).width <= maxPx) return clean;
  const ellipsis = "…";
  if (ctx.measureText(ellipsis).width > maxPx) return "";
  let lo = 0;
  let hi = clean.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${clean.slice(0, mid).trimEnd()}${ellipsis}`;
    if (ctx.measureText(candidate).width <= maxPx) lo = mid;
    else hi = mid - 1;
  }
  if (lo <= 0) return ellipsis;
  return `${clean.slice(0, lo).trimEnd()}${ellipsis}`;
}

export function wrapCanvasLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxPx: number,
  maxLines = 2
): string[] {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean || maxPx <= 0 || maxLines <= 0) return [];
  if (maxLines === 1) return [fitCanvasText(ctx, clean, maxPx)];
  if (ctx.measureText(clean).width <= maxPx) return [clean];

  const lines: string[] = [];
  let rest = clean;
  while (rest && lines.length < maxLines) {
    if (ctx.measureText(rest).width <= maxPx) {
      lines.push(rest);
      rest = "";
      break;
    }
    if (lines.length === maxLines - 1) {
      lines.push(fitCanvasText(ctx, rest, maxPx));
      rest = "";
      break;
    }
    let lo = 1;
    let hi = rest.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (ctx.measureText(rest.slice(0, mid)).width <= maxPx) lo = mid;
      else hi = mid - 1;
    }
    let cut = Math.max(1, lo);
    const slice = rest.slice(0, cut);
    const lastSpace = slice.lastIndexOf(" ");
    if (lastSpace > Math.floor(cut * 0.55)) cut = lastSpace;
    lines.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  return lines.filter((line) => line.length > 0);
}

/* -------------------------------------------------------------------------- */
/* Text / color / path utilities                                              */
/* -------------------------------------------------------------------------- */

function normalizeText(value: string): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function truncatePlain(text: string, max: number): string {
  const clean = normalizeText(text);
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function safeJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function colorWithAlpha(color: string, alpha: number): string {
  const c = String(color || "").trim();
  const hex = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1];
    const full =
      raw.length === 3
        ? raw
            .split("")
            .map((ch) => `${ch}${ch}`)
            .join("")
        : raw;
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgb = c.match(/^rgba?\(([^)]+)\)$/i);
  if (rgb) {
    const parts = rgb[1]
      .split(/[,\s/]+/)
      .map((p) => Number.parseFloat(p))
      .filter((n) => Number.isFinite(n));
    if (parts.length >= 3) {
      return `rgba(${parts[0]}, ${parts[1]}, ${parts[2]}, ${alpha})`;
    }
  }
  return c;
}

function parseRgb(color: string): [number, number, number] | null {
  const c = String(color || "").trim();
  const hex = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1];
    const full =
      raw.length === 3
        ? raw
            .split("")
            .map((ch) => `${ch}${ch}`)
            .join("")
        : raw;
    return [
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
    ];
  }
  const rgb = c.match(/^rgba?\(([^)]+)\)$/i);
  if (rgb) {
    const parts = rgb[1]
      .split(/[,\s/]+/)
      .map((p) => Number.parseFloat(p))
      .filter((n) => Number.isFinite(n));
    if (parts.length >= 3) return [parts[0], parts[1], parts[2]];
  }
  return null;
}

function readPalette(): Palette {
  const cs = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string): string =>
    cs.getPropertyValue(name).trim() || fallback;
  const bg = read("--bg-canvas", read("--bg-1", "#0b0d11"));
  const card = read("--bg-card", read("--bg-2", "#12161f"));
  const card2 = read("--bg-card-2", read("--bg-3", "#141822"));
  const fg1 = read("--fg-1", "#e8ecf3");
  const fg2 = read("--fg-2", "#9aa4b5");
  const fg3 = read("--fg-3", "#6b7587");
  const border = read("--bd-1", "rgba(255,255,255,0.075)");
  const border2 = read("--bd-2", "rgba(255,255,255,0.05)");
  const accent = read("--accent", "#60a5fa");
  let violet = read("--violet", "#a78bfa");
  const ok = read("--ok", "#34d399");
  const warn = read("--warn", "#f59e0b");
  const err = read("--err", "#f87171");
  const bgRgb = parseRgb(bg);
  const bodyRgb = parseRgb(getComputedStyle(document.body).backgroundColor);
  const lumSource = bgRgb || bodyRgb;
  const darkAttr = document.documentElement.getAttribute("data-theme");
  const dark = darkAttr
    ? darkAttr === "dark"
    : lumSource
      ? (lumSource[0] * 0.2126 + lumSource[1] * 0.7152 + lumSource[2] * 0.0722) / 255 < 0.45
      : true;
  if (!dark && violet === "#a78bfa") violet = "#7c3aed";
  return {
    dark,
    bg,
    card,
    card2,
    fg1,
    fg2,
    fg3,
    border,
    border2,
    accent,
    violet,
    sky: dark ? "#38bdf8" : "#0284c7",
    ok,
    warn,
    err,
  };
}

function semanticColor(semantic: FlowSemantic, p: Palette): string {
  switch (semantic) {
    case "prompt":
      return p.accent;
    case "thought":
      return p.violet;
    case "explore":
      return p.sky;
    case "change":
      return p.ok;
    case "verify":
    case "permission":
      return p.warn;
    case "delivery":
      return p.ok;
    default:
      return p.accent;
  }
}

function statusColor(status: FlowStatus, p: Palette): string {
  if (status === "failed") return p.err;
  if (status === "running" || status === "pending") return p.warn;
  return p.ok;
}

function nodeAccent(node: FlowNode, p: Palette): string {
  if (node.status === "failed") return p.err;
  if (node.semantic === "verify" || node.semantic === "permission") {
    return statusColor(node.status, p);
  }
  return semanticColor(node.semantic, p);
}

function statusGlyph(status: FlowStatus): string {
  if (status === "failed") return "✕";
  if (status === "running" || status === "pending") return "●";
  return "✓";
}

function defaultStatusLabel(status: FlowStatus): string {
  if (status === "failed") return "失败";
  if (status === "running") return "运行中";
  if (status === "pending") return "待审批";
  return "完成";
}

function normalizeToolStatus(status: string): FlowStatus {
  const s = String(status || "").toLowerCase();
  if (s === "failed" || s === "error" || s === "cancelled" || s === "canceled") return "failed";
  if (s === "running" || s === "in_progress" || s === "pending" || s === "awaiting") return "running";
  if (s === "pending_permission") return "pending";
  return "completed";
}

function normalizePermissionStatus(block: FlowPermissionBlock): FlowStatus {
  if (!block.resolution) return "pending";
  const outcome = `${block.resolution.outcome || ""} ${block.resolution.optionId || ""}`.toLowerCase();
  if (/(cancel|reject|deny|denied|abort|decline|refuse)/.test(outcome)) return "failed";
  return "completed";
}

function toolPrefix(title: string): string {
  const m = String(title || "").trim().match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*:/);
  return m ? m[1].toLowerCase() : "";
}

function toolGroupOf(kind: string, title: string): FlowRawItem["toolGroup"] {
  const k = String(kind || "").toLowerCase();
  const prefix = toolPrefix(title);
  if (
    k.includes("execute") ||
    k.includes("terminal") ||
    ["pwsh", "bash", "shell", "exec", "command", "run", "terminal"].includes(prefix) ||
    /^(pwsh|bash|shell|exec|command|run|terminal)\b/i.test(title)
  ) {
    return "execute";
  }
  if (
    k.includes("edit") ||
    ["edit", "write", "delete", "move", "rename", "apply_patch", "patch", "create"].includes(prefix) ||
    /^(edit|write|delete|move|rename|apply_patch|patch|create)\b/i.test(title)
  ) {
    return "edit";
  }
  if (
    ["search", "web_search", "web_fetch", "fetch", "grep"].includes(prefix) ||
    k.includes("fetch") ||
    k.includes("search") ||
    /^(search|web_search|web_fetch|fetch|grep)\b/i.test(title)
  ) {
    return "search";
  }
  if (prefix === "skill" || k.includes("skill")) return "skill";
  if (
    ["read", "read_image", "glob", "list", "ls", "find"].includes(prefix) ||
    k.includes("read") ||
    /^(read|read_image|glob|list|ls|find)\b/i.test(title)
  ) {
    return "read";
  }
  return "other";
}

function semanticOfToolGroup(group: FlowRawItem["toolGroup"]): FlowSemantic {
  if (group === "edit") return "change";
  if (group === "execute") return "verify";
  return "explore";
}

function verbOfGroup(group: FlowRawItem["toolGroup"]): string {
  switch (group) {
    case "read":
      return "读取";
    case "search":
      return "检索";
    case "skill":
      return "技能";
    case "edit":
      return "编辑";
    case "execute":
      return "执行";
    default:
      return "工具";
  }
}

const TITLE_PREFIXES = [
  "read_image",
  "web_search",
  "web_fetch",
  "apply_patch",
  "read",
  "glob",
  "grep",
  "list",
  "fetch",
  "search",
  "skill",
  "edit",
  "write",
  "delete",
  "move",
  "rename",
  "patch",
  "create",
  "pwsh",
  "bash",
  "shell",
  "exec",
  "command",
  "terminal",
  "run",
];

function cleanToolTitle(title: string, kind: string): string {
  const raw = normalizeText(title);
  if (!raw) return verbOfGroup(toolGroupOf(kind, ""));
  for (const prefix of TITLE_PREFIXES) {
    const re = new RegExp(`^${prefix}\\s*:\\s*`, "i");
    if (re.test(raw)) {
      const stripped = raw.replace(re, "").trim();
      if (stripped) return stripped;
    }
  }
  return raw;
}

function stringifyValue(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map((x) => stringifyValue(x)).filter(Boolean).join("\n");
  if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    const picked: string[] = [];
    for (const key of ["text", "content", "stdout", "output", "stderr", "message", "error", "result"]) {
      if (key in obj && obj[key] !== undefined && obj[key] !== null) {
        const txt = stringifyValue(obj[key]);
        if (txt) picked.push(txt);
      }
    }
    if (picked.length) return picked.join("\n");
    try {
      return JSON.stringify(v, null, 2);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

function extractOutputText(block: FlowToolBlock): string {
  if (block.contentText) return stringifyValue(block.contentText).trim();
  if (block.rawOutput !== null && block.rawOutput !== undefined) {
    return stringifyValue(block.rawOutput).trim();
  }
  return "";
}

function extractCommandFromInput(rawInput: unknown): string {
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const fromJson = extractCommandFromInput(parsed);
        if (fromJson) return fromJson;
      } catch {
        // plain command string
      }
    }
    return trimmed.split(/\r?\n/)[0].slice(0, 400);
  }
  if (rawInput && typeof rawInput === "object") {
    const obj = rawInput as Record<string, unknown>;
    for (const key of ["command", "cmd", "script", "commandLine", "shell_command", "command_line"]) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) return val.trim().split(/\r?\n/)[0].slice(0, 400);
      if (Array.isArray(val) && val.length) {
        const joined = val.map((x) => String(x)).join(" ").trim();
        if (joined) return joined.slice(0, 400);
      }
    }
  }
  return "";
}

function isUrlLike(value: string): boolean {
  return /^(https?:|mailto:|data:)/i.test(value.trim());
}

function cleanPathCandidate(raw: string): string {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("file://")) {
    try {
      return decodeURIComponent(s.replace(/^file:\/\/\/?/, ""));
    } catch {
      return s;
    }
  }
  s = s.replace(/^["'`(<]+|["'`)>]+$/g, "");
  s = s.replace(/:(\d+)(?::\d+)?$/, "");
  if (!s || isUrlLike(s) || s.length > 500) return "";
  if (/^[a-zA-Z_][a-zA-Z0-9_]*:\s/.test(s) && !/^[a-zA-Z]:[\\/]/.test(s)) return "";
  if (/\s{2,}/.test(s) || /\n/.test(s)) return "";
  return s;
}

function collectPathStrings(value: unknown, out: string[], depth = 0): void {
  if (value === null || value === undefined || depth > 5) return;
  if (typeof value === "string") {
    const s = cleanPathCandidate(value);
    if (s) out.push(s);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPathStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["path", "file_path", "filePath", "file", "abs_path", "absolute_path", "uri"]) {
      if (typeof obj[key] === "string") {
        const s = cleanPathCandidate(obj[key] as string);
        if (s) out.push(s);
      }
    }
  }
}

function extractPathsFromUnknown(value: unknown, out: string[], depth = 0): void {
  if (value === null || value === undefined || depth > 5) return;
  if (typeof value === "string") {
    const raw = value.trim();
    if (!raw) return;
    if (raw.startsWith("{")) {
      try {
        extractPathsFromUnknown(JSON.parse(raw), out, depth + 1);
        return;
      } catch {
        // raw patch / text below
      }
    }
    for (const m of raw.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gm)) {
      const s = cleanPathCandidate(m[1]);
      if (s) out.push(s);
    }
    for (const m of raw.matchAll(/^\*\*\* Move to:\s*(.+)$/gm)) {
      const s = cleanPathCandidate(m[1]);
      if (s) out.push(s);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractPathsFromUnknown(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const [key, val] of Object.entries(obj)) {
      const kl = key.toLowerCase();
      if (
        /^(file_?path|filepath|target_?file|targetfile|filename|file_?name|path|paths|files|locations?|edits?|changes?)$/.test(
          kl
        )
      ) {
        collectPathStrings(val, out, depth + 1);
      } else if (val && typeof val === "object" && depth < 3) {
        extractPathsFromUnknown(val, out, depth + 1);
      }
    }
  }
}

function extractPathFromTitle(title: string): string {
  const clean = cleanToolTitle(title, "");
  const matches = clean.match(
    /(?:[A-Za-z]:[\\\/])?[\w.\-@]+(?:[\\\/][\w.\-@ ]+)+\.[A-Za-z0-9]{1,12}|\b[\w.\-@]+\.(?:tsx?|jsx?|mjs|cjs|json|css|scss|less|html|vue|svelte|md|mdx|py|go|rs|java|kt|rb|php|yml|yaml|toml|xml|sh|ps1|sql|txt|lock)\b/
  );
  return matches ? cleanPathCandidate(matches[0]) : "";
}

function toAbsolutePath(path: string, cwd: string): string {
  let p = String(path || "").trim();
  if (!p) return "";
  if (/^file:\/\//i.test(p)) {
    try {
      p = decodeURIComponent(p.replace(/^file:\/\/\/?/, ""));
    } catch {
      // keep
    }
  }
  if (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\")) return p;
  const base = String(cwd || "").replace(/[\\/]+$/, "");
  if (!base) return p;
  const sep = base.includes("\\") ? "\\" : "/";
  return `${base}${sep}${p.replace(/^[\\/]+/, "")}`;
}

function toFileUri(absPath: string): string | null {
  if (!absPath) return null;
  if (/^file:\/\//i.test(absPath)) return absPath;
  const normalized = absPath.replace(/\\/g, "/");
  if (/^[a-zA-Z]:\//.test(normalized)) return `file:///${normalized}`;
  if (normalized.startsWith("//")) return `file:${normalized}`;
  if (normalized.startsWith("/")) return `file://${normalized}`;
  return `file:///${normalized}`;
}

function makeFileRef(path: string, cwd: string): FlowFileRef | null {
  const abs = toAbsolutePath(path, cwd);
  if (!abs) return null;
  const normalized = abs.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  const display = parts[parts.length - 1] || normalized;
  // Search tools often point `path` at a directory; only keep plausible files.
  if (!display.includes(".") && !/^(makefile|dockerfile|license|readme|procfile|gemfile|rakefile)$/i.test(display)) {
    return null;
  }
  return { path: abs, display, uri: toFileUri(abs) };
}

function dedupeFiles(files: FlowFileRef[]): FlowFileRef[] {
  const seen = new Set<string>();
  const out: FlowFileRef[] = [];
  for (const file of files) {
    const key = file.path.replace(/\\/g, "/").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(file);
  }
  return out;
}

function filesFromTool(
  title: string,
  rawInput: unknown,
  locations: Array<{ path?: string; line?: number }> | undefined,
  cwd: string
): FlowFileRef[] {
  const paths: string[] = [];
  if (locations?.length) {
    for (const loc of locations) {
      if (loc?.path) collectPathStrings(loc.path, paths);
    }
  }
  extractPathsFromUnknown(rawInput, paths);
  const titlePath = extractPathFromTitle(title);
  if (titlePath) paths.push(titlePath);
  const refs: FlowFileRef[] = [];
  for (const p of paths) {
    const ref = makeFileRef(p, cwd);
    if (ref) refs.push(ref);
  }
  return dedupeFiles(refs);
}

function filesFromPermission(block: FlowPermissionBlock, cwd: string): FlowFileRef[] {
  const paths: string[] = [];
  extractPathsFromUnknown(block.toolCall?.rawInput, paths);
  const titlePath = extractPathFromTitle(block.toolCall?.title || "");
  if (titlePath) paths.push(titlePath);
  return dedupeFiles(
    paths.map((p) => makeFileRef(p, cwd)).filter((f): f is FlowFileRef => Boolean(f))
  );
}

function aggregateStatus(items: FlowRawItem[]): FlowStatus {
  if (!items.length) return "completed";
  if (items.some((i) => i.status === "failed")) return "failed";
  if (items.some((i) => i.status === "running" || i.status === "pending")) return "running";
  return "completed";
}

function aggregateStatusLabel(status: FlowStatus): string {
  return defaultStatusLabel(status);
}

function makeThoughtItem(
  block: Extract<FlowTurnBlock, { type: "thought" }>,
  turn: FlowTurn,
  blockIndex: number,
  turnIndex: number
): FlowRawItem {
  const isLast = blockIndex === turn.blocks.length - 1;
  const status: FlowStatus = !turn.endedAt && isLast ? "running" : "completed";
  return {
    id: `thought-${turn.id}-${blockIndex}`,
    blockIndex,
    source: "thought",
    semantic: "thought",
    kind: "thought",
    toolGroup: "other",
    verb: "思考",
    title: "思考",
    subtitle: `${block.text.length} 字`,
    text: block.text,
    command: "",
    output: "",
    status,
    statusLabel: defaultStatusLabel(status),
    files: [],
    raw: block,
  };
}

function makeToolItem(
  block: FlowToolBlock,
  turnIndex: number,
  cwd: string
): FlowRawItem {
  const group = toolGroupOf(block.kind, block.title);
  const semantic = semanticOfToolGroup(group);
  const status = normalizeToolStatus(block.status);
  const command = group === "execute" ? extractCommandFromInput(block.rawInput) : "";
  const output = extractOutputText(block);
  const files = filesFromTool(block.title, block.rawInput, block.locations, cwd);
  const cleaned = cleanToolTitle(block.title, block.kind);
  const title = semantic === "verify" ? "命令验证" : cleaned || verbOfGroup(group);
  const subtitle =
    semantic === "verify"
      ? command || cleaned || "命令验证"
      : files[0]?.display || cleaned || verbOfGroup(group);
  return {
    id: `tool-${block.toolCallId || `${turnIndex}-${block.title}`}`,
    blockIndex: -1,
    source: "tool",
    semantic,
    kind: block.kind || group,
    toolGroup: group,
    verb: verbOfGroup(group),
    title,
    subtitle,
    text: output,
    command: command || (semantic === "verify" ? cleaned : ""),
    output,
    status,
    statusLabel: defaultStatusLabel(status),
    files,
    raw: block,
  };
}

function makePermissionItem(
  block: FlowPermissionBlock,
  turnIndex: number,
  cwd: string
): FlowRawItem {
  const status = normalizePermissionStatus(block);
  const toolTitle = block.toolCall?.title || block.toolCall?.kind || "工具操作";
  const command = extractCommandFromInput(block.toolCall?.rawInput) || toolTitle;
  const files = filesFromPermission(block, cwd);
  const resolutionText = block.resolution
    ? `${block.resolution.outcome || "resolved"}${block.resolution.optionId ? ` · ${block.resolution.optionId}` : ""}`
    : "等待用户确认";
  return {
    id: `perm-${block.requestId}`,
    blockIndex: -1,
    source: "permission",
    semantic: "permission",
    kind: block.toolCall?.kind || "permission",
    toolGroup: toolGroupOf(block.toolCall?.kind || "", toolTitle),
    verb: "权限",
    title: "权限审批",
    subtitle: toolTitle,
    text: resolutionText,
    command,
    output: block.autoApproved ? "自动放行" : resolutionText,
    status,
    statusLabel: status === "pending" ? "待审批" : defaultStatusLabel(status),
    files,
    raw: block,
  };
}

function makeMessageItem(
  block: Extract<FlowTurnBlock, { type: "message" }>,
  turn: FlowTurn,
  blockIndex: number
): FlowRawItem {
  const status: FlowStatus = turn.error ? "failed" : !turn.endedAt ? "running" : "completed";
  return {
    id: `msg-${turn.id}-${blockIndex}`,
    blockIndex,
    source: "message",
    semantic: "delivery",
    kind: "message",
    toolGroup: "other",
    verb: "交付",
    title: "交付输出",
    subtitle: "DSH 交付总结",
    text: block.text,
    command: "",
    output: block.text,
    status,
    statusLabel: defaultStatusLabel(status),
    files: [],
    raw: block,
  };
}

function analyzeTurn(turn: FlowTurn, turnIndex: number, cwd: string): TurnAnalysis {
  const entries: TurnAnalysis["entries"] = [];
  const thoughts: FlowRawItem[] = [];
  const explore: FlowRawItem[] = [];
  const change: FlowRawItem[] = [];
  const verifyTools: FlowRawItem[] = [];
  const permissions: FlowRawItem[] = [];
  const messages: FlowRawItem[] = [];
  let traceSteps = 0;
  let writes = 0;

  for (let bi = 0; bi < turn.blocks.length; bi++) {
    const block = turn.blocks[bi];
    let item: FlowRawItem;
    if (block.type === "thought") {
      item = makeThoughtItem(block, turn, bi, turnIndex);
      thoughts.push(item);
      traceSteps += 1;
    } else if (block.type === "message") {
      item = makeMessageItem(block, turn, bi);
      messages.push(item);
    } else if (block.type === "permission") {
      item = makePermissionItem(block, turnIndex, cwd);
      permissions.push(item);
      traceSteps += 1;
    } else {
      item = makeToolItem(block, turnIndex, cwd);
      item.blockIndex = bi;
      if (item.semantic === "change") {
        change.push(item);
        writes += 1;
      } else if (item.semantic === "verify") {
        verifyTools.push(item);
      } else {
        explore.push(item);
      }
      traceSteps += 1;
    }
    item.blockIndex = bi;
    entries.push({ blockIndex: bi, block, item });
  }

  const allFailureCandidates = [...explore, ...change, ...verifyTools, ...permissions];
  const failedCount = allFailureCandidates.filter((i) => i.status === "failed").length;
  const failed = Boolean(turn.error) || failedCount > 0;
  const status: FlowStatus = failed ? "failed" : !turn.endedAt ? "running" : "completed";
  const statusLabel = failed ? "有失败" : !turn.endedAt ? "执行中" : "已完成";

  return {
    turn,
    turnIndex,
    turnId: turn.id,
    entries,
    thoughts,
    explore,
    change,
    verifyTools,
    permissions,
    messages,
    traceSteps,
    failed,
    failedCount,
    writes,
    status,
    statusLabel,
  };
}

function computeStats(session: FlowSession | null): FlowStats {
  if (!session) return { turns: 0, steps: 0, writes: 0, failures: 0, failedTurns: 0 };
  let steps = 0;
  let writes = 0;
  let failures = 0;
  let failedTurns = 0;
  for (let ti = 0; ti < session.turns.length; ti++) {
    const analysis = analyzeTurn(session.turns[ti], ti, session.cwd || "");
    steps += analysis.traceSteps;
    writes += analysis.writes;
    if (analysis.failed) failedTurns += 1;
    failures += analysis.failedCount;
    if (analysis.turn.error && analysis.failedCount === 0) failures += 1;
  }
  return {
    turns: session.turns.length,
    steps,
    writes,
    failures,
    failedTurns,
  };
}

/* -------------------------------------------------------------------------- */
/* Node creation helpers                                                      */
/* -------------------------------------------------------------------------- */

function baseNode(partial: Partial<FlowNode> & {
  id: string;
  kind: FlowNodeKind;
  semantic: FlowSemantic;
  turnIndex: number;
  turnId: string;
}): FlowNode {
  const status = partial.status || "completed";
  return {
    category: "",
    title: "",
    subtitle: "",
    body: "",
    detail: "",
    status,
    statusLabel: partial.statusLabel || defaultStatusLabel(status),
    x: 0,
    y: 0,
    w: COL_W,
    h: H_CLUSTER,
    items: [],
    files: [],
    command: "",
    output: "",
    expandable: false,
    expanded: false,
    ...partial,
  };
}

function uniqueFiles(items: FlowRawItem[]): FlowFileRef[] {
  return dedupeFiles(items.flatMap((i) => i.files));
}

function shortItemTitle(item: FlowRawItem, index = 0): string {
  if (item.source === "thought") return `思考 #${index + 1}`;
  if (item.source === "message") return "交付输出";
  if (item.source === "permission") return "权限审批";
  if (item.semantic === "verify") return item.command || item.title;
  if (item.files[0]) return item.files[0].display;
  return truncatePlain(item.title || item.verb, 48);
}

function detailCategoryLabel(item: FlowRawItem): string {
  if (item.source === "thought") return "思考";
  if (item.source === "permission") return "权限";
  if (item.semantic === "verify") return "命令";
  if (item.semantic === "change") return "编辑";
  return item.verb || "读取";
}

function makePromptNode(analysis: TurnAnalysis): FlowNode {
  const idx = analysis.turnIndex;
  const prompt = analysis.turn.promptText || "";
  return baseNode({
    id: `prompt-${analysis.turnId}`,
    kind: "prompt",
    semantic: "prompt",
    category: `TURN #${idx + 1}`,
    title: idx === 0 ? "指令输入" : "追问指令",
    subtitle: `Turn #${idx + 1} · ${analysis.traceSteps} 步`,
    body: prompt || "(空指令)",
    detail: prompt || "(空指令)",
    status: "completed",
    statusLabel: "完成",
    w: COL_W,
    h: H_PROMPT,
    turnIndex: idx,
    turnId: analysis.turnId,
  });
}

function makeThoughtCluster(
  analysis: TurnAnalysis,
  expanded: Set<string>
): FlowNode {
  const items = analysis.thoughts;
  const text = items.map((i) => i.text).join("\n\n").trim();
  const chars = items.reduce((n, i) => n + i.text.length, 0);
  const status = aggregateStatus(items);
  const key = `${analysis.turnId}:thought`;
  const isExp = expanded.has(key);
  return baseNode({
    id: `thought-cluster-${analysis.turnId}`,
    kind: "thoughtCluster",
    semantic: "thought",
    category: "THOUGHT · 思考",
    title: "推理规划",
    subtitle: `思考 × ${items.length} · ${chars} 字`,
    body: truncatePlain(text, 120),
    detail: text,
    status,
    statusLabel: aggregateStatusLabel(status),
    items,
    clusterKey: key,
    expandable: true,
    expanded: isExp,
    w: COL_W,
    h: H_THOUGHT,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
  });
}

function makeExploreCluster(
  analysis: TurnAnalysis,
  expanded: Set<string>,
  itemsOverride?: FlowRawItem[]
): FlowNode {
  const items = itemsOverride || analysis.explore;
  const files = uniqueFiles(items);
  const readCalls = items.filter((i) => i.toolGroup === "read" || i.toolGroup === "other").length;
  const searchCalls = items.filter((i) => i.toolGroup === "search").length;
  const readFileCount = files.length || readCalls;
  const status = aggregateStatus(items);
  const key = `${analysis.turnId}:explore`;
  const isExp = expanded.has(key);
  return baseNode({
    id: `explore-cluster-${analysis.turnId}`,
    kind: "exploreCluster",
    semantic: "explore",
    category: "EXPLORE · 代码探索",
    title: "代码探索",
    subtitle: `读取 ${readFileCount} 文件 · 检索 ${searchCalls} 次`,
    body: files.map((f) => f.display).join(" · ") || items.map((i) => i.title).join(" · "),
    detail: items.map((i) => `${i.verb} ${i.title}${i.output ? `\n${i.output}` : ""}`).join("\n\n"),
    status,
    statusLabel: aggregateStatusLabel(status),
    items,
    files,
    clusterKey: key,
    expandable: true,
    expanded: isExp,
    w: COL_W,
    h: H_CLUSTER,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
  });
}

function makeChangeCluster(
  analysis: TurnAnalysis,
  expanded: Set<string>,
  itemsOverride?: FlowRawItem[]
): FlowNode {
  const items = itemsOverride || analysis.change;
  const files = uniqueFiles(items);
  const fileCount = files.length || items.length;
  const status = aggregateStatus(items);
  const key = `${analysis.turnId}:change`;
  const isExp = expanded.has(key);
  return baseNode({
    id: `change-cluster-${analysis.turnId}`,
    kind: "changeCluster",
    semantic: "change",
    category: "CHANGE · 代码变更",
    title: "代码变更",
    subtitle: `修改 ${fileCount} 个文件`,
    body: files.map((f) => f.display).join(" · ") || items.map((i) => i.title).join(" · "),
    detail: items.map((i) => `${i.verb} ${i.title}${i.output ? `\n${i.output}` : ""}`).join("\n\n"),
    status,
    statusLabel: aggregateStatusLabel(status),
    items,
    files,
    clusterKey: key,
    expandable: true,
    expanded: isExp,
    w: COL_W,
    h: H_CLUSTER,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
  });
}

function makeVerifyLeaf(analysis: TurnAnalysis, item: FlowRawItem): FlowNode {
  const isPermission = item.semantic === "permission";
  return baseNode({
    id: `${item.source}-${analysis.turnId}-${item.blockIndex}-${item.id}`,
    kind: "verify",
    semantic: isPermission ? "permission" : "verify",
    category: isPermission ? "PERMISSION · 权限审批" : "VERIFY · 命令验证",
    title: isPermission ? "权限审批" : "命令验证",
    subtitle: isPermission ? item.subtitle : item.command || item.subtitle,
    body: item.command || item.subtitle,
    detail: item.output || item.command || item.title,
    status: item.status,
    statusLabel: item.statusLabel,
    items: [item],
    files: item.files,
    command: item.command || item.subtitle,
    output: item.output,
    w: COL_W,
    h: H_VERIFY,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
  });
}

function makeVerifyCluster(
  analysis: TurnAnalysis,
  items: FlowRawItem[],
  expanded: Set<string>
): FlowNode {
  const key = `${analysis.turnId}:verify`;
  const isExp = expanded.has(key);
  return baseNode({
    id: `verify-cluster-${analysis.turnId}`,
    kind: "verifyCluster",
    semantic: "verify",
    category: "VERIFY · 命令验证",
    title: "命令验证",
    subtitle: `历史成功命令 × ${items.length}`,
    body: items.map((i) => i.command || i.title).join(" · "),
    detail: items.map((i) => `$ ${i.command || i.title}\n${i.output || ""}`).join("\n\n"),
    status: "completed",
    statusLabel: "完成",
    items,
    files: uniqueFiles(items),
    clusterKey: key,
    expandable: true,
    expanded: isExp,
    w: COL_W,
    h: H_VERIFY,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
  });
}

function makeVerifyGroup(analysis: TurnAnalysis, items: FlowRawItem[]): FlowNode {
  const commands = items.map((i) => i.command || i.title);
  const outputLines = items
    .map((i) => i.output)
    .filter(Boolean)
    .join("\n")
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, 6)
    .join("\n");
  return baseNode({
    id: `verify-group-${analysis.turnId}`,
    kind: "verify",
    semantic: "verify",
    category: "VERIFY · 命令验证",
    title: "命令验证",
    subtitle: commands.join(" · "),
    body: commands.join(" · "),
    detail: items.map((i) => `$ ${i.command || i.title}\n${i.output || ""}`).join("\n\n"),
    status: "completed",
    statusLabel: "完成",
    items,
    files: uniqueFiles(items),
    command: commands.join(" · "),
    output: outputLines,
    w: COL_W,
    h: H_VERIFY,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
  });
}

function makeDeliveryNode(
  analysis: TurnAnalysis,
  statusOverride?: FlowStatus,
  bodyOverride?: string,
  errorOnly = false
): FlowNode {
  const turn = analysis.turn;
  const text = bodyOverride ?? analysis.messages.map((m) => m.text).join("\n\n").trim();
  const errorText = turn.error || "";
  let status: FlowStatus;
  let body: string;
  let detail: string;
  if (errorOnly) {
    status = statusOverride || "failed";
    body = text || errorText || "本轮执行失败";
    detail = body;
  } else if (errorText) {
    status = statusOverride || "failed";
    body = text || errorText;
    detail = text ? `${text}\n\n[错误] ${errorText}` : errorText;
  } else if (!turn.endedAt) {
    status = "running";
    body = text || "正在生成最终交付总结…";
    detail = text || body;
  } else {
    status = statusOverride || "completed";
    body = text || (turn.blocks.length === 0 ? "本轮没有执行步骤" : "本轮未产生文本输出");
    detail = text || body;
  }
  const chars = detail.length;
  return baseNode({
    id: `delivery-${analysis.turnId}`,
    kind: "delivery",
    semantic: "delivery",
    category: "DELIVERY · 交付",
    title: "交付输出",
    subtitle: `DSH 交付总结 · ${chars} 字`,
    body,
    detail,
    status,
    statusLabel: defaultStatusLabel(status),
    items: analysis.messages,
    w: COL_W,
    h: H_DELIVERY,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
    errorText: errorText || undefined,
  });
}

function makeDetailChild(
  parent: FlowNode,
  item: FlowRawItem,
  index: number
): FlowNode {
  return baseNode({
    id: `${parent.id}-child-${index}`,
    kind: "detail",
    semantic: item.semantic,
    category: detailCategoryLabel(item),
    title: shortItemTitle(item, index),
    subtitle: item.source === "thought" ? item.subtitle : item.verb,
    body: item.output || item.subtitle || item.title,
    detail: item.text || item.output || item.title,
    status: item.status,
    statusLabel: item.statusLabel,
    items: [item],
    files: item.files,
    command: item.command,
    output: item.output,
    parentId: parent.id,
    expandable: false,
    expanded: false,
    h: CHILD_H,
    turnIndex: parent.turnIndex,
    turnId: parent.turnId,
  });
}

function makeTimelineToolNode(item: FlowRawItem, analysis: TurnAnalysis): FlowNode {
  const isVerify = item.semantic === "verify";
  const isChange = item.semantic === "change";
  const file = item.files[0];
  const title = isVerify
    ? "命令验证"
    : isChange
      ? file?.display || "代码变更"
      : file?.display || truncatePlain(cleanToolTitle(item.title, item.kind), 40);
  return baseNode({
    id: `tl-tool-${analysis.turnId}-${item.blockIndex}-${item.id}`,
    kind: "timelineTool",
    semantic: item.semantic,
    category: isVerify
      ? "VERIFY · 命令"
      : isChange
        ? "CHANGE · 写改"
        : `EXPLORE · ${item.verb}`,
    title,
    subtitle: isVerify
      ? item.command || item.subtitle
      : isChange
        ? `${item.verb} · ${file?.display || item.subtitle}`
        : `${item.verb} · ${item.output ? "已返回" : "完成"}`,
    body: isVerify ? item.command || item.subtitle : item.output || item.subtitle || item.title,
    detail: isVerify ? item.output || item.command : item.output || item.title,
    status: item.status,
    statusLabel: item.statusLabel,
    items: [item],
    files: item.files,
    command: item.command,
    output: item.output,
    w: TL_NODE_W,
    h: TL_NODE_H,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
  });
}

function makeTimelineThoughtNode(item: FlowRawItem, analysis: TurnAnalysis): FlowNode {
  return baseNode({
    id: `tl-thought-${analysis.turnId}-${item.blockIndex}`,
    kind: "timelineThought",
    semantic: "thought",
    category: "THOUGHT · 思考",
    title: "思考",
    subtitle: `${item.text.length} 字`,
    body: item.text,
    detail: item.text,
    status: item.status,
    statusLabel: item.statusLabel,
    items: [item],
    w: TL_NODE_W,
    h: TL_NODE_H,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
  });
}

function makeTimelinePermissionNode(item: FlowRawItem, analysis: TurnAnalysis): FlowNode {
  return baseNode({
    id: `tl-perm-${analysis.turnId}-${item.blockIndex}`,
    kind: "timelinePermission",
    semantic: "permission",
    category: "PERMISSION · 权限",
    title: "权限审批",
    subtitle: item.subtitle,
    body: item.output || item.subtitle,
    detail: item.text || item.subtitle,
    status: item.status,
    statusLabel: item.statusLabel,
    items: [item],
    files: item.files,
    command: item.command,
    output: item.output,
    w: TL_NODE_W,
    h: TL_NODE_H,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
  });
}

function makeTimelineMessageNode(item: FlowRawItem, analysis: TurnAnalysis): FlowNode {
  return baseNode({
    id: `tl-msg-${analysis.turnId}-${item.blockIndex}`,
    kind: "timelineMessage",
    semantic: "delivery",
    category: "DELIVERY · 交付",
    title: "交付输出",
    subtitle: `DSH 交付总结 · ${item.text.length} 字`,
    body: item.text,
    detail: item.text,
    status: item.status,
    statusLabel: item.statusLabel,
    items: [item],
    w: TL_NODE_W,
    h: TL_NODE_H,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
  });
}

function makeTimelineBurstNode(
  items: FlowRawItem[],
  analysis: TurnAnalysis,
  expanded: Set<string>,
  firstBlockIndex: number
): FlowNode {
  const group = items[0]?.toolGroup || "read";
  const key = `${analysis.turnId}:burst:${firstBlockIndex}`;
  const isExp = expanded.has(key);
  const status = aggregateStatus(items);
  const files = uniqueFiles(items);
  const verb = group === "search" ? "检索" : "读取";
  return baseNode({
    id: `tl-burst-${analysis.turnId}-${firstBlockIndex}`,
    kind: "timelineBurst",
    semantic: "explore",
    category: `EXPLORE · ${verb}爆发`,
    title: `${verb} × ${items.length}`,
    subtitle: `连续 ${items.length} 次${verb}调用 · 点击展开`,
    body: files.map((f) => f.display).join(" · ") || items.map((i) => i.title).join(" · "),
    detail: items.map((i) => `${i.verb} ${i.title}`).join("\n"),
    status,
    statusLabel: aggregateStatusLabel(status),
    items,
    files,
    clusterKey: key,
    expandable: true,
    expanded: isExp,
    isBurst: true,
    burstCount: items.length,
    w: TL_NODE_W,
    h: TL_NODE_H,
    turnIndex: analysis.turnIndex,
    turnId: analysis.turnId,
  });
}

/* -------------------------------------------------------------------------- */
/* Layout builders                                                            */
/* -------------------------------------------------------------------------- */

type PhaseStackEntry = { node: FlowNode; children: FlowNode[] };
type PhaseColumn = { entries: PhaseStackEntry[] };

function phaseChildNodes(cluster: FlowNode): FlowNode[] {
  if (!cluster.expanded) return [];
  return cluster.items.map((item, idx) => makeDetailChild(cluster, item, idx));
}

function makeVerifyStack(
  analysis: TurnAnalysis,
  expanded: Set<string>,
  verifyTools: FlowRawItem[],
  permissions: FlowRawItem[],
  filterFailedOnly = false
): FlowNode[] {
  const allVerify: FlowRawItem[] = [...verifyTools, ...permissions];
  if (filterFailedOnly) {
    return allVerify
      .filter((i) => i.status === "failed")
      .map((item) => makeVerifyLeaf(analysis, item));
  }

  const pinned = allVerify
    .filter((i) => i.status === "failed" || i.status === "running" || i.status === "pending")
    .slice()
    .sort((a, b) => {
      const rank = (s: FlowStatus) => (s === "failed" ? 0 : s === "running" ? 1 : 2);
      return rank(a.status) - rank(b.status);
    });
  const successExec = verifyTools.filter((i) => i.status === "completed");
  const resolvedPerms = permissions.filter((i) => i.status === "completed");
  const nodes: FlowNode[] = [];
  for (const item of pinned) nodes.push(makeVerifyLeaf(analysis, item));
  if (successExec.length > 3) {
    nodes.push(makeVerifyCluster(analysis, successExec, expanded));
  } else if (successExec.length >= 2) {
    nodes.push(makeVerifyGroup(analysis, successExec));
  } else {
    for (const item of successExec) nodes.push(makeVerifyLeaf(analysis, item));
  }
  for (const item of resolvedPerms) nodes.push(makeVerifyLeaf(analysis, item));
  return nodes;
}

function buildPhaseTurnColumns(
  analysis: TurnAnalysis,
  filter: FlowFilter,
  expanded: Set<string>
): PhaseColumn[] {
  const cols: PhaseColumn[] = [{ entries: [] }, { entries: [] }, { entries: [] }, { entries: [] }];
  const prompt = makePromptNode(analysis);

  if (filter === "all") {
    cols[0].entries.push({ node: prompt, children: [] });

    if (analysis.thoughts.length > 0) {
      const node = makeThoughtCluster(analysis, expanded);
      cols[1].entries.push({ node, children: phaseChildNodes(node) });
    }
    if (analysis.explore.length > 0) {
      const node = makeExploreCluster(analysis, expanded);
      cols[1].entries.push({ node, children: phaseChildNodes(node) });
    }

    if (analysis.change.length > 0) {
      const node = makeChangeCluster(analysis, expanded);
      cols[2].entries.push({ node, children: phaseChildNodes(node) });
    }
    for (const node of makeVerifyStack(
      analysis,
      expanded,
      analysis.verifyTools,
      analysis.permissions
    )) {
      cols[2].entries.push({ node, children: phaseChildNodes(node) });
    }

    cols[3].entries.push({ node: makeDeliveryNode(analysis), children: [] });
    return cols;
  }

  if (filter === "change") {
    cols[0].entries.push({ node: prompt, children: [] });
    if (analysis.change.length > 0) {
      const node = makeChangeCluster(analysis, expanded);
      cols[2].entries.push({ node, children: phaseChildNodes(node) });
    }
    for (const node of makeVerifyStack(
      analysis,
      expanded,
      analysis.verifyTools,
      analysis.permissions
    )) {
      cols[2].entries.push({ node, children: phaseChildNodes(node) });
    }
    cols[3].entries.push({ node: makeDeliveryNode(analysis), children: [] });
    return cols;
  }

  // filter === "failed"
  cols[0].entries.push({ node: prompt, children: [] });
  const failedExplore = analysis.explore.filter((i) => i.status === "failed");
  if (failedExplore.length > 0) {
    const node = makeExploreCluster(analysis, expanded, failedExplore);
    cols[1].entries.push({ node, children: phaseChildNodes(node) });
  }
  const failedChange = analysis.change.filter((i) => i.status === "failed");
  if (failedChange.length > 0) {
    const node = makeChangeCluster(analysis, expanded, failedChange);
    cols[2].entries.push({ node, children: phaseChildNodes(node) });
  }
  for (const node of makeVerifyStack(
    analysis,
    expanded,
    analysis.verifyTools,
    analysis.permissions,
    true
  )) {
    cols[2].entries.push({ node, children: phaseChildNodes(node) });
  }
  if (analysis.turn.error) {
    const delivery = makeDeliveryNode(analysis, "failed", analysis.turn.error, true);
    cols[3].entries.push({ node: delivery, children: [] });
  }
  return cols;
}

function computeBounds(nodes: FlowNode[], turns: FlowTurnBox[]): FlowBounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const t of turns) {
    minX = Math.min(minX, t.x);
    minY = Math.min(minY, t.y);
    maxX = Math.max(maxX, t.x + t.w);
    maxY = Math.max(maxY, t.y + t.h);
  }
  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.w);
    maxY = Math.max(maxY, n.y + n.h);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { x: 0, y: 0, w: 1, h: 1 };
  }
  const pad = 24;
  return {
    x: minX - pad,
    y: minY - pad,
    w: Math.max(1, maxX - minX + pad * 2),
    h: Math.max(1, maxY - minY + pad * 2),
  };
}

function finalizeExpandRects(nodes: FlowNode[]): void {
  for (const node of nodes) {
    if (node.expandable) {
      node.expandRect = {
        x: node.x + node.w - 12 - EXPAND_W,
        y: node.y + 22,
        w: EXPAND_W,
        h: EXPAND_H,
      };
    } else {
      node.expandRect = undefined;
    }
  }
}

function addPhaseEdge(
  edges: FlowEdge[],
  seen: Set<string>,
  from: FlowNode,
  to: FlowNode
): void {
  if (!from || !to || from.id === to.id) return;
  const id = `${from.id}->${to.id}`;
  if (seen.has(id)) return;
  seen.add(id);
  edges.push({
    id,
    from: from.id,
    to: to.id,
    fromSide: "right",
    toSide: "left",
    active: to.status === "running" || to.status === "pending",
    kind: "phase",
  });
}

function buildPhaseLayout(
  session: FlowSession,
  filter: FlowFilter,
  expanded: Set<string>,
  stats: FlowStats
): FlowLayout {
  const analyses = session.turns.map((turn, idx) => analyzeTurn(turn, idx, session.cwd || ""));
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const edgeSeen = new Set<string>();
  const turnBoxes: FlowTurnBox[] = [];
  const turnEdges: FlowTurnEdge[] = [];
  let cursorY = 0;

  for (const analysis of analyses) {
    if (filter === "failed" && !analysis.failed) continue;
    const cols = buildPhaseTurnColumns(analysis, filter, expanded);
    const activeCols = cols
      .map((col, logicalIndex) => ({ col, logicalIndex }))
      .filter((entry) => entry.col.entries.length > 0);
    if (activeCols.length === 0) continue;

    const containerX = 0;
    const containerY = cursorY;
    const width =
      TURN_PAD_X * 2 +
      activeCols.length * COL_W +
      Math.max(0, activeCols.length - 1) * COL_GAP;
    const contentTop = containerY + TURN_HEADER_H;
    let maxBottom = contentTop;
    const colHeads: FlowNode[][] = [[], [], [], []];

    activeCols.forEach(({ col, logicalIndex }, slotIndex) => {
      const colX = containerX + TURN_PAD_X + slotIndex * (COL_W + COL_GAP);
      let y = contentTop;
      for (const entry of col.entries) {
        const node = entry.node;
        node.w = COL_W;
        node.x = colX;
        node.y = y;
        colHeads[logicalIndex].push(node);
        nodes.push(node);
        y += node.h;
        if (node.expanded && entry.children.length > 0) {
          const children = entry.children;
          const twoCols = children.length > 4;
          const colsCount = twoCols ? 2 : 1;
          const childW = twoCols ? (COL_W - CHILD_GAP) / 2 : COL_W;
          const childH = twoCols ? CHILD_GRID_H : CHILD_H;
          y += 8;
          children.forEach((child, ci) => {
            const row = Math.floor(ci / colsCount);
            const colIdx = ci % colsCount;
            child.w = childW;
            child.h = childH;
            child.x = colX + colIdx * (childW + CHILD_GAP);
            child.y = y + row * (childH + CHILD_GAP);
            nodes.push(child);
          });
          const rows = Math.ceil(children.length / colsCount);
          y += rows * childH + (rows - 1) * CHILD_GAP;
        }
        y += STACK_GAP;
      }
      maxBottom = Math.max(maxBottom, y - STACK_GAP);
    });

    const height = Math.max(
      TURN_HEADER_H + COL_W * 0 + 80,
      maxBottom - containerY + TURN_PAD_BOTTOM
    );
    const box: FlowTurnBox = {
      turnId: analysis.turnId,
      turnIndex: analysis.turnIndex,
      x: containerX,
      y: containerY,
      w: width,
      h: height,
      status: analysis.status,
      statusLabel: analysis.statusLabel,
      stepCount: analysis.traceSteps,
      title: `Turn #${analysis.turnIndex + 1} · ${analysis.statusLabel} · ${analysis.traceSteps} 步`,
    };
    turnBoxes.push(box);

    const c0 = colHeads[0];
    const c1 = colHeads[1];
    const c2 = colHeads[2];
    const c3 = colHeads[3];
    if (c1.length > 0) {
      for (const a of c0) for (const b of c1) addPhaseEdge(edges, edgeSeen, a, b);
      if (c2.length > 0) {
        for (const a of c1) {
          if (a.semantic === "thought") {
            const changes = c2.filter((b) => b.semantic === "change");
            const targets = changes.length
              ? changes
              : c2.filter((b) => b.semantic === "verify" || b.semantic === "permission");
            for (const b of targets) addPhaseEdge(edges, edgeSeen, a, b);
          } else {
            for (const b of c2) addPhaseEdge(edges, edgeSeen, a, b);
          }
        }
      } else if (c3.length > 0) {
        for (const a of c1) for (const b of c3) addPhaseEdge(edges, edgeSeen, a, b);
      }
    } else if (c2.length > 0) {
      for (const a of c0) for (const b of c2) addPhaseEdge(edges, edgeSeen, a, b);
    } else if (c3.length > 0) {
      for (const a of c0) for (const b of c3) addPhaseEdge(edges, edgeSeen, a, b);
    }
    if (c2.length > 0 && c3.length > 0) {
      for (const a of c2) for (const b of c3) addPhaseEdge(edges, edgeSeen, a, b);
    }

    cursorY = containerY + height + TURN_GAP;
  }

  for (let i = 0; i < turnBoxes.length - 1; i++) {
    const a = turnBoxes[i];
    const b = turnBoxes[i + 1];
    turnEdges.push({
      id: `turn-edge-${a.turnId}->${b.turnId}`,
      fromTurnId: a.turnId,
      toTurnId: b.turnId,
      fromX: a.x + a.w / 2,
      fromY: a.y + a.h,
      toX: b.x + b.w / 2,
      toY: b.y,
      active: b.status === "running",
    });
  }

  finalizeExpandRects(nodes);
  return finalizeLayout(session, "phase", filter, nodes, edges, turnBoxes, turnEdges, stats);
}

function buildTimelineTurnSequence(
  analysis: TurnAnalysis,
  filter: FlowFilter,
  expanded: Set<string>
): FlowNode[] {
  const prompt = makePromptNode(analysis);

  if (filter === "failed") {
    if (!analysis.failed) return [];
    const seq: FlowNode[] = [prompt];
    for (const entry of analysis.entries) {
      const item = entry.item;
      if (item.source === "thought" || item.source === "message") continue;
      if (item.status !== "failed") continue;
      if (item.source === "permission") {
        seq.push(makeTimelinePermissionNode(item, analysis));
      } else if (item.semantic === "verify") {
        seq.push(makeTimelineToolNode(item, analysis));
      } else if (item.semantic === "change") {
        seq.push(makeTimelineToolNode(item, analysis));
      } else {
        seq.push(makeTimelineToolNode(item, analysis));
      }
    }
    if (analysis.turn.error) {
      seq.push(makeDeliveryNode(analysis, "failed", analysis.turn.error, true));
    }
    return seq;
  }

  const seq: FlowNode[] = [prompt];
  let hasMessage = false;
  const entries = analysis.entries;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const item = entry.item;
    if (item.source === "message") {
      hasMessage = true;
      seq.push(makeTimelineMessageNode(item, analysis));
      continue;
    }
    if (item.source === "thought") {
      seq.push(makeTimelineThoughtNode(item, analysis));
      continue;
    }
    if (item.source === "permission") {
      seq.push(makeTimelinePermissionNode(item, analysis));
      continue;
    }
    if (
      item.semantic === "explore" &&
      (item.toolGroup === "read" || item.toolGroup === "search")
    ) {
      const groupItems: FlowRawItem[] = [item];
      let j = i + 1;
      while (j < entries.length) {
        const nextItem = entries[j].item;
        if (
          nextItem.source === "tool" &&
          nextItem.semantic === "explore" &&
          nextItem.toolGroup === item.toolGroup
        ) {
          groupItems.push(nextItem);
          j += 1;
        } else {
          break;
        }
      }
      if (groupItems.length >= 2) {
        const key = `${analysis.turnId}:burst:${entry.blockIndex}`;
        if (expanded.has(key)) {
          for (const gi of groupItems) seq.push(makeTimelineToolNode(gi, analysis));
        } else {
          const burst = makeTimelineBurstNode(groupItems, analysis, expanded, entry.blockIndex);
          burst.expanded = false;
          seq.push(burst);
        }
        i = j - 1;
        continue;
      }
    }
    if (item.source === "tool") {
      seq.push(makeTimelineToolNode(item, analysis));
    }
  }
  if (!hasMessage) {
    seq.push(makeDeliveryNode(analysis));
  }

  if (filter === "change") {
    return seq.filter(
      (node) =>
        node.semantic === "prompt" ||
        node.semantic === "change" ||
        node.semantic === "verify" ||
        node.semantic === "permission" ||
        node.semantic === "delivery"
    );
  }
  return seq;
}

function buildTimelineLayout(
  session: FlowSession,
  filter: FlowFilter,
  expanded: Set<string>,
  stats: FlowStats
): FlowLayout {
  const analyses = session.turns.map((turn, idx) => analyzeTurn(turn, idx, session.cwd || ""));
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const turnBoxes: FlowTurnBox[] = [];
  const turnEdges: FlowTurnEdge[] = [];
  let cursorY = 0;

  for (const analysis of analyses) {
    const seq = buildTimelineTurnSequence(analysis, filter, expanded);
    if (seq.length === 0) continue;

    const maxCols = Math.min(4, seq.length);
    const containerX = 0;
    const containerY = cursorY;
    const width =
      TURN_PAD_X * 2 +
      maxCols * TL_NODE_W +
      Math.max(0, maxCols - 1) * TL_GAP_X;
    const contentTop = containerY + TURN_HEADER_H;
    const rowCount = Math.ceil(seq.length / 4);
    const positions: Array<{ row: number; col: number }> = [];

    seq.forEach((node, i) => {
      const row = Math.floor(i / 4);
      const idxInRow = i % 4;
      const col = row % 2 === 0 ? idxInRow : 3 - idxInRow;
      positions.push({ row, col });
      node.w = TL_NODE_W;
      node.h = TL_NODE_H;
      node.x = containerX + TURN_PAD_X + col * (TL_NODE_W + TL_GAP_X);
      node.y = contentTop + row * (TL_NODE_H + TL_ROW_GAP);
      nodes.push(node);
    });

    for (let i = 0; i < seq.length - 1; i++) {
      const a = seq[i];
      const b = seq[i + 1];
      const pa = positions[i];
      const pb = positions[i + 1];
      let fromSide: FlowEdgeSide;
      let toSide: FlowEdgeSide;
      if (pa.row === pb.row) {
        if (pa.row % 2 === 0) {
          fromSide = "right";
          toSide = "left";
        } else {
          fromSide = "left";
          toSide = "right";
        }
      } else {
        fromSide = "bottom";
        toSide = "top";
      }
      edges.push({
        id: `tl-edge-${a.id}->${b.id}`,
        from: a.id,
        to: b.id,
        fromSide,
        toSide,
        active: b.status === "running" || b.status === "pending",
        kind: "timeline",
      });
    }

    const height =
      TURN_HEADER_H +
      rowCount * TL_NODE_H +
      Math.max(0, rowCount - 1) * TL_ROW_GAP +
      TURN_PAD_BOTTOM;
    turnBoxes.push({
      turnId: analysis.turnId,
      turnIndex: analysis.turnIndex,
      x: containerX,
      y: containerY,
      w: width,
      h: height,
      status: analysis.status,
      statusLabel: analysis.statusLabel,
      stepCount: analysis.traceSteps,
      title: `Turn #${analysis.turnIndex + 1} · ${analysis.statusLabel} · ${analysis.traceSteps} 步`,
    });
    cursorY = containerY + height + TURN_GAP;
  }

  for (let i = 0; i < turnBoxes.length - 1; i++) {
    const a = turnBoxes[i];
    const b = turnBoxes[i + 1];
    turnEdges.push({
      id: `turn-edge-${a.turnId}->${b.turnId}`,
      fromTurnId: a.turnId,
      toTurnId: b.turnId,
      fromX: a.x + a.w / 2,
      fromY: a.y + a.h,
      toX: b.x + b.w / 2,
      toY: b.y,
      active: b.status === "running",
    });
  }

  finalizeExpandRects(nodes);
  return finalizeLayout(session, "timeline", filter, nodes, edges, turnBoxes, turnEdges, stats);
}

function finalizeLayout(
  _session: FlowSession,
  mode: FlowLayoutMode,
  filter: FlowFilter,
  nodes: FlowNode[],
  edges: FlowEdge[],
  turns: FlowTurnBox[],
  turnEdges: FlowTurnEdge[],
  stats: FlowStats
): FlowLayout {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const expandableKeys = Array.from(
    new Set(
      nodes
        .filter((n) => n.expandable && n.clusterKey)
        .map((n) => n.clusterKey as string)
    )
  );
  return {
    mode,
    filter,
    nodes,
    nodeMap,
    edges: edges.filter((e) => nodeMap.has(e.from) && nodeMap.has(e.to)),
    turns,
    turnEdges,
    bounds: computeBounds(nodes, turns),
    stats,
    expandableKeys,
    hasVisibleContent: nodes.length > 0,
  };
}

export function buildFlowLayout(
  session: FlowSession | null,
  mode: FlowLayoutMode,
  filter: FlowFilter,
  expanded: Set<string> = new Set()
): FlowLayout {
  const stats = computeStats(session);
  if (!session) {
    return {
      mode,
      filter,
      nodes: [],
      nodeMap: new Map(),
      edges: [],
      turns: [],
      turnEdges: [],
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      stats,
      expandableKeys: [],
      hasVisibleContent: false,
    };
  }
  if (mode === "timeline") {
    return buildTimelineLayout(session, filter, expanded, stats);
  }
  return buildPhaseLayout(session, filter, expanded, stats);
}

/* -------------------------------------------------------------------------- */
/* Inspector HTML                                                             */
/* -------------------------------------------------------------------------- */

function semanticIcon(semantic: FlowSemantic): IconName {
  switch (semantic) {
    case "prompt":
      return "message-circle";
    case "thought":
      return "sparkles";
    case "explore":
      return "search";
    case "change":
      return "edit";
    case "verify":
      return "terminal";
    case "permission":
      return "check-check";
    case "delivery":
      return "send";
    default:
      return "circle";
  }
}

function renderStatusPill(status: FlowStatus, label: string, extraClass = ""): string {
  return `<span class="flow-status-pill ${status} ${extraClass}">${statusGlyph(status)} ${escHtml(label)}</span>`;
}

function renderFilePill(file: FlowFileRef): string {
  if (!file.uri) {
    return `<span class="flow-file-pill disabled" title="${escHtml(file.path)}">${icon("file-code", 12)}<span>${escHtml(file.display)}</span></span>`;
  }
  return `<button type="button" class="flow-file-pill" data-open-file="${escHtml(file.uri)}" title="${escHtml(file.path)}">${icon("file-code", 12)}<span>${escHtml(file.display)}</span>${icon("arrow-up-right", 11)}</button>`;
}

function renderFilePills(files: FlowFileRef[]): string {
  if (!files.length) return "";
  return `<div class="flow-file-pills">${files.map(renderFilePill).join("")}</div>`;
}

function itemPayloadText(item: FlowRawItem): string {
  const raw = item.raw;
  const parts: string[] = [];
  if (item.source === "tool") {
    const tool = raw as FlowToolBlock;
    if (tool.rawInput !== null && tool.rawInput !== undefined) {
      parts.push(`参数:\n${typeof tool.rawInput === "string" ? tool.rawInput : safeJson(tool.rawInput)}`);
    }
    const output = extractOutputText(tool);
    if (output) parts.push(`输出:\n${output}`);
    if (tool.locations?.length) {
      parts.push(
        `位置:\n${tool.locations
          .map((l) => `${l.path || ""}${l.line ? `:${l.line}` : ""}`)
          .join("\n")}`
      );
    }
  } else if (item.source === "permission") {
    const perm = raw as FlowPermissionBlock;
    if (perm.toolCall?.rawInput !== null && perm.toolCall?.rawInput !== undefined) {
      const raw = perm.toolCall.rawInput;
      parts.push(`参数:\n${typeof raw === "string" ? raw : safeJson(raw)}`);
    }
    parts.push(`审批结果:\n${item.output || item.text}`);
  } else if (item.source === "thought") {
    parts.push(item.text);
  } else {
    parts.push(item.text);
  }
  return parts.join("\n\n") || "(无详情)";
}

function renderRawDetails(raw: unknown, label = "查看原始 JSON"): string {
  return `
    <details class="flow-insp-raw">
      <summary>${icon("chevron-right", 12)}<span>${escHtml(label)}</span></summary>
      <pre>${escHtml(safeJson(raw))}</pre>
    </details>
  `;
}

function renderItemCard(item: FlowRawItem, index: number, showFiles = true): string {
  const isVerify = item.semantic === "verify" || item.semantic === "permission";
  const heading = isVerify
    ? item.command || item.subtitle || item.title
    : item.source === "thought"
      ? item.title
      : item.files[0]?.path || item.title;
  return `
    <div class="flow-insp-item">
      <div class="flow-insp-item-head">
        <span class="flow-insp-item-verb">${escHtml(item.verb)}${item.source === "thought" ? ` #${index + 1}` : ""}</span>
        ${renderStatusPill(item.status, item.statusLabel, "mini")}
      </div>
      <div class="flow-insp-item-title" title="${escHtml(heading)}">${escHtml(heading)}</div>
      ${
        showFiles && item.files.length
          ? `<div class="flow-insp-item-files">${renderFilePills(item.files)}</div>`
          : ""
      }
      ${
        item.source === "thought"
          ? `<div class="flow-insp-item-preview">${escHtml(truncatePlain(item.text, 180))}</div>`
          : ""
      }
      <details class="flow-insp-item-details">
        <summary>${icon("chevron-right", 12)}<span>参数与输出</span></summary>
        <pre>${escHtml(itemPayloadText(item))}</pre>
      </details>
    </div>
  `;
}

function renderInspectorBody(node: FlowNode): string {
  const isTextNode =
    node.semantic === "prompt" || node.semantic === "thought" || node.semantic === "delivery";
  if (isTextNode) {
    const text = node.detail || node.body || "(空)";
    const chars = text.length;
    return `
      ${
        node.errorText
          ? `<div class="flow-insp-error">${icon("alert-circle", 14)}<span>${escHtml(node.errorText)}</span></div>`
          : ""
      }
      <div class="flow-insp-section-label">正文内容</div>
      <div class="flow-insp-prose">${escHtml(text)}</div>
      <div class="flow-insp-meta-row">
        <span>${chars} 字</span>
        <span>Turn #${node.turnIndex + 1}</span>
        ${node.items.length > 1 ? `<span>${node.items.length} 条记录</span>` : ""}
      </div>
      ${node.items.length > 0 ? renderRawDetails(node.items[0].raw) : ""}
    `;
  }

  if (node.semantic === "explore" || node.semantic === "change") {
    const files = node.files.length ? node.files : uniqueFiles(node.items);
    const isSingle = node.kind === "detail" || node.kind === "timelineTool";
    const items = node.items;
    return `
      ${
        files.length
          ? `<div class="flow-insp-section-label">涉及文件 (${files.length})</div>${renderFilePills(files)}`
          : ""
      }
      ${
        !isSingle && items.length
          ? `<div class="flow-insp-section-label">步骤清单 (${items.length})</div>
             <div class="flow-insp-items">${items.map((item, i) => renderItemCard(item, i, false)).join("")}</div>`
          : items.length
            ? `<div class="flow-insp-section-label">步骤详情</div>
               <div class="flow-insp-items">${renderItemCard(items[0], 0, false)}</div>`
            : `<div class="flow-insp-empty">暂无步骤明细</div>`
      }
      ${
        items.length > 1
          ? renderRawDetails(
              items.map((i) => i.raw),
              "查看全部原始 JSON"
            )
          : items[0]
            ? renderRawDetails(items[0].raw)
            : ""
      }
    `;
  }

  // verify / permission
  const items = node.items;
  const isCluster = node.kind === "verifyCluster" || items.length > 1;
  if (isCluster) {
    return `
      <div class="flow-insp-section-label">命令清单 (${items.length})</div>
      <div class="flow-insp-items">
        ${items
          .map(
            (item, i) => `
          <div class="flow-insp-item">
            <div class="flow-insp-item-head">
              <span class="flow-insp-item-verb">命令 #${i + 1}</span>
              ${renderStatusPill(item.status, item.statusLabel, "mini")}
            </div>
            <div class="flow-term"><span class="flow-term-prompt">$</span><code>${escHtml(item.command || item.title)}</code></div>
            ${item.files.length ? `<div class="flow-insp-item-files">${renderFilePills(item.files)}</div>` : ""}
            <pre class="flow-insp-output">${escHtml(item.output || "暂无输出记录")}</pre>
            ${renderRawDetails(item.raw)}
          </div>
        `
          )
          .join("")}
      </div>
    `;
  }

  const item = items[0];
  const command = node.command || item?.command || node.body || node.title;
  const output = node.output || item?.output || "";
  const files = node.files.length ? node.files : item?.files || [];
  const raw = item?.raw ?? node.items;
  return `
    <div class="flow-insp-section-label">执行命令</div>
    <div class="flow-term"><span class="flow-term-prompt">$</span><code>${escHtml(command)}</code></div>
    ${
      files.length
        ? `<div class="flow-insp-section-label">关联文件</div>${renderFilePills(files)}`
        : ""
    }
    <div class="flow-insp-section-label">${node.status === "running" || node.status === "pending" ? "实时输出" : "命令输出"}</div>
    <pre class="flow-insp-output">${escHtml(output || "暂无输出记录")}</pre>
    ${raw !== undefined ? renderRawDetails(raw) : ""}
  `;
}

function renderInspectorHtml(node: FlowNode): string {
  return `
    <div class="flow-insp-head">
      <span class="flow-insp-icon sem-${node.semantic}">${icon(semanticIcon(node.semantic), 16)}</span>
      <div class="flow-insp-title-wrap">
        <div class="flow-insp-title" title="${escHtml(node.title)}">${escHtml(node.title)}</div>
        <div class="flow-insp-sub">Turn #${node.turnIndex + 1} · ${escHtml(node.category)}</div>
      </div>
      ${renderStatusPill(node.status, node.statusLabel)}
      <button type="button" class="flow-insp-close" id="btn-close-inspector" title="关闭检查器" aria-label="关闭检查器">${icon("x", 14)}</button>
    </div>
    <div class="flow-insp-body">${renderInspectorBody(node)}</div>
    <div class="flow-insp-foot">
      <button type="button" class="flow-insp-action primary" data-flow-locate-turn="${node.turnIndex}" data-flow-turn-id="${escHtml(node.turnId)}">${icon("arrow-right", 13)}<span>定位到对话 Turn #${node.turnIndex + 1}</span></button>
      <button type="button" class="flow-insp-action" data-flow-copy-detail="1">${icon("copy", 13)}<span>复制详情</span></button>
    </div>
  `;
}

function buildCopyDetail(node: FlowNode, session: FlowSession | null): string {
  const lines: string[] = [];
  lines.push(`${node.title} · ${node.statusLabel}`);
  lines.push(`Turn #${node.turnIndex + 1} · ${node.category}`);
  if (node.semantic === "prompt" || node.semantic === "thought" || node.semantic === "delivery") {
    lines.push("");
    lines.push(node.detail || node.body || "(空)");
    return lines.join("\n");
  }
  if (node.semantic === "explore" || node.semantic === "change") {
    const files = node.files.length ? node.files : uniqueFiles(node.items);
    if (files.length) {
      lines.push("");
      lines.push("文件:");
      for (const f of files) lines.push(`- ${f.path}`);
    }
    lines.push("");
    lines.push("步骤:");
    node.items.forEach((item, idx) => {
      lines.push(`${idx + 1}. [${item.verb}] ${item.files[0]?.path || item.title}`);
      if (item.output) lines.push(itemPayloadText(item));
    });
    return lines.join("\n");
  }
  lines.push("");
  node.items.forEach((item, idx) => {
    lines.push(`#${idx + 1}`);
    lines.push(`$ ${item.command || item.title}`);
    if (item.files.length) {
      lines.push(`文件: ${item.files.map((f) => f.path).join(", ")}`);
    }
    lines.push(item.output || "暂无输出记录");
    lines.push("");
  });
  if (!node.items.length) {
    lines.push(`$ ${node.command || node.title}`);
    lines.push(node.output || "暂无输出记录");
  }
  if (session?.sessionId) lines.push(`session: ${session.sessionId}`);
  return lines.join("\n").trim();
}

/* -------------------------------------------------------------------------- */
/* Canvas drawing                                                             */
/* -------------------------------------------------------------------------- */

function roundRectCanvas(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function portPoint(node: FlowNode, side: FlowEdgeSide): { x: number; y: number } {
  if (side === "left") return { x: node.x, y: node.y + node.h / 2 };
  if (side === "right") return { x: node.x + node.w, y: node.y + node.h / 2 };
  if (side === "top") return { x: node.x + node.w / 2, y: node.y };
  return { x: node.x + node.w / 2, y: node.y + node.h };
}

function sideVector(side: FlowEdgeSide): { x: number; y: number } {
  if (side === "left") return { x: -1, y: 0 };
  if (side === "right") return { x: 1, y: 0 };
  if (side === "top") return { x: 0, y: -1 };
  return { x: 0, y: 1 };
}

function drawBezierEdge(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  tx: number,
  ty: number,
  fromSide: FlowEdgeSide,
  toSide: FlowEdgeSide
): void {
  const v1 = sideVector(fromSide);
  const v2 = sideVector(toSide);
  const dist = Math.hypot(tx - sx, ty - sy);
  const d = Math.max(34, Math.min(150, dist * 0.46));
  const c1x = sx + v1.x * d;
  const c1y = sy + v1.y * d;
  const c2x = tx + v2.x * d;
  const c2y = ty + v2.y * d;
  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.bezierCurveTo(c1x, c1y, c2x, c2y, tx, ty);
}

function drawCanvasPill(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  h: number,
  maxW: number,
  opts: {
    font: string;
    color: string;
    bg: string;
    border: string;
    padX?: number;
    align?: "left" | "right";
  }
): number {
  const padX = opts.padX ?? 6;
  ctx.save();
  ctx.font = opts.font;
  const fullW = ctx.measureText(text).width + padX * 2;
  const w = Math.min(maxW, Math.max(16, fullW));
  const px = opts.align === "right" ? x - w : x;
  roundRectCanvas(ctx, px, y, w, h, h / 2);
  ctx.fillStyle = opts.bg;
  ctx.fill();
  ctx.strokeStyle = opts.border;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.save();
  roundRectCanvas(ctx, px + 2, y + 1, w - 4, h - 2, (h - 2) / 2);
  ctx.clip();
  ctx.fillStyle = opts.color;
  ctx.textBaseline = "middle";
  ctx.fillText(fitCanvasText(ctx, text, w - padX * 2), px + padX, y + h / 2 + 0.5);
  ctx.restore();
  ctx.restore();
  return w;
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxPx: number, maxLines: number): string[] {
  return wrapCanvasLines(ctx, text, maxPx, maxLines);
}

function drawFilePillsRow(
  ctx: CanvasRenderingContext2D,
  node: FlowNode,
  y: number,
  p: Palette,
  maxW: number,
  maxPills = 2
): void {
  const files = node.files;
  if (!files.length) return;
  const h = 18;
  let x = node.x + 14;
  let used = 0;
  const mutedBorder = colorWithAlpha(p.fg2, 0.18);
  const bg = p.dark ? colorWithAlpha("#ffffff", 0.04) : colorWithAlpha("#0f172a", 0.04);
  const shown = files.slice(0, maxPills);
  const overflow = files.length - shown.length;
  let reserved = overflow > 0 ? 30 : 0;
  for (let i = 0; i < shown.length; i++) {
    const file = shown[i];
    if (reserved) {
      const ovW = Math.min(30, ctx.measureText(`+${overflow}`).width + 14);
      reserved = ovW + 5;
    }
    const avail = node.x + 14 + maxW - x - reserved;
    if (avail < 30) break;
    ctx.save();
    ctx.font = `500 9px ${MONO_FONT}`;
    const w = drawCanvasPill(ctx, file.display, x, y, h, Math.min(92, avail), {
      font: `500 9px ${MONO_FONT}`,
      color: p.fg2,
      bg,
      border: mutedBorder,
      padX: 6,
    });
    ctx.restore();
    x += w + 5;
    used += 1;
  }
  if (overflow > 0 && used > 0) {
    const label = `+${overflow}`;
    ctx.save();
    const w = drawCanvasPill(ctx, label, x, y, h, 30, {
      font: `600 9px ${MONO_FONT}`,
      color: p.fg3,
      bg: "transparent",
      border: mutedBorder,
      padX: 5,
    });
    ctx.restore();
    x += w;
  }
}

function drawStatusPillCanvas(
  ctx: CanvasRenderingContext2D,
  node: FlowNode,
  p: Palette
): { x: number; y: number; w: number; h: number } {
  const color = statusColor(node.status, p);
  const label = `${statusGlyph(node.status)} ${node.statusLabel}`;
  ctx.save();
  ctx.font = `600 9.5px ${UI_FONT}`;
  const textW = ctx.measureText(label).width;
  const w = Math.min(node.w - 24, Math.max(38, textW + 14));
  const h = 17;
  const x = node.x + node.w - 10 - w;
  const y = node.y + 7;
  roundRectCanvas(ctx, x, y, w, h, 8.5);
  ctx.fillStyle = colorWithAlpha(color, 0.14);
  ctx.fill();
  ctx.strokeStyle = colorWithAlpha(color, 0.34);
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.save();
  roundRectCanvas(ctx, x + 1, y + 1, w - 2, h - 2, 7.5);
  ctx.clip();
  ctx.fillStyle = color;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillText(fitCanvasText(ctx, label, w - 10), x + w / 2, y + h / 2 + 0.5);
  ctx.restore();
  ctx.restore();
  return { x, y, w, h };
}

function drawExpandHotspot(
  ctx: CanvasRenderingContext2D,
  node: FlowNode,
  p: Palette,
  accent: string
): void {
  if (!node.expandable || !node.expandRect) return;
  const r = node.expandRect;
  const expanded = node.expanded;
  ctx.save();
  roundRectCanvas(ctx, r.x, r.y, r.w, r.h, 6);
  ctx.fillStyle = colorWithAlpha(accent, expanded ? 0.18 : 0.08);
  ctx.fill();
  ctx.strokeStyle = colorWithAlpha(accent, expanded ? 0.55 : 0.32);
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.font = `600 9px ${UI_FONT}`;
  ctx.fillStyle = expanded ? accent : p.fg2;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(expanded ? "− 收起" : "+ 展开", r.x + r.w / 2, r.y + r.h / 2 + 0.5);
  ctx.restore();
}

function drawNodeBase(
  ctx: CanvasRenderingContext2D,
  node: FlowNode,
  p: Palette,
  activeAccent: string
): void {
  const r = node.kind === "detail" ? 8 : 10;
  ctx.save();
  roundRectCanvas(ctx, node.x, node.y, node.w, node.h, r);
  ctx.clip();
  const grad = ctx.createLinearGradient(node.x, node.y, node.x, node.y + node.h);
  grad.addColorStop(0, p.card);
  grad.addColorStop(1, p.dark ? colorWithAlpha(p.card2, 0.94) : p.card);
  ctx.fillStyle = grad;
  ctx.fillRect(node.x, node.y, node.w, node.h);
  // subtle inner top highlight
  ctx.fillStyle = p.dark ? "rgba(255,255,255,0.025)" : "rgba(255,255,255,0.55)";
  ctx.fillRect(node.x + 1, node.y + 1, node.w - 2, 1);
  // 3px semantic left accent bar
  ctx.fillStyle = activeAccent;
  ctx.fillRect(node.x, node.y, node.kind === "detail" ? 2.5 : 3, node.h);
  ctx.restore();

  ctx.save();
  roundRectCanvas(ctx, node.x + 0.5, node.y + 0.5, node.w - 1, node.h - 1, r);
  ctx.strokeStyle = colorWithAlpha(p.fg1, node.kind === "detail" ? 0.1 : 0.12);
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}

function drawNodeHandles(
  ctx: CanvasRenderingContext2D,
  node: FlowNode,
  p: Palette,
  accent: string,
  includeVertical: boolean
): void {
  const sides: FlowEdgeSide[] = includeVertical
    ? ["left", "right", "top", "bottom"]
    : ["left", "right"];
  for (const side of sides) {
    if (includeVertical && side === "top" && node.kind !== "prompt") {
      // Only timeline nodes / wrap edges use vertical handles.
      if (node.kind !== "timelineTool" && node.kind !== "timelineBurst" && node.kind !== "timelineThought" && node.kind !== "timelinePermission" && node.kind !== "timelineMessage") {
        continue;
      }
    }
    const pt = portPoint(node, side);
    ctx.save();
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 4.2, 0, Math.PI * 2);
    ctx.fillStyle = p.card;
    ctx.fill();
    ctx.strokeStyle = colorWithAlpha(accent, 0.92);
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 1.5, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.restore();
  }
}

function drawDetailNode(
  ctx: CanvasRenderingContext2D,
  node: FlowNode,
  p: Palette
): void {
  const accent = nodeAccent(node, p);
  drawNodeBase(ctx, node, p, accent);
  ctx.save();
  roundRectCanvas(ctx, node.x + 1, node.y + 1, node.w - 2, node.h - 2, 7);
  ctx.clip();
  const x = node.x + 10;
  const maxW = node.w - 18;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.font = `600 8.5px ${UI_FONT}`;
  ctx.fillStyle = accent;
  ctx.fillText(fitCanvasText(ctx, node.category, maxW - 14), x, node.y + 14);
  // status dot on the right
  ctx.beginPath();
  ctx.arc(node.x + node.w - 11, node.y + 11, 2.6, 0, Math.PI * 2);
  ctx.fillStyle = statusColor(node.status, p);
  ctx.fill();
  ctx.font = `600 10.5px ${UI_FONT}`;
  ctx.fillStyle = p.fg1;
  ctx.fillText(fitCanvasText(ctx, node.title, maxW), x, node.y + 29);
  ctx.font = `500 9px ${MONO_FONT}`;
  ctx.fillStyle = p.fg3;
  const sub = node.semantic === "verify" ? node.command || node.subtitle : node.subtitle;
  ctx.fillText(fitCanvasText(ctx, sub || node.statusLabel, maxW), x, node.y + 43);
  ctx.restore();
}

function drawMainNode(
  ctx: CanvasRenderingContext2D,
  node: FlowNode,
  p: Palette
): void {
  const accent = nodeAccent(node, p);
  drawNodeBase(ctx, node, p, accent);
  drawNodeHandles(ctx, node, p, accent, node.kind.startsWith("timeline") || node.status === "running");
  ctx.save();
  roundRectCanvas(ctx, node.x + 1, node.y + 1, node.w - 2, node.h - 2, 9);
  ctx.clip();

  // Top row: category + status capsule
  const statusRect = drawStatusPillCanvas(ctx, node, p);
  ctx.save();
  ctx.font = `600 9px ${UI_FONT}`;
  ctx.fillStyle = accent;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  const catMax = statusRect.x - node.x - 20;
  ctx.fillText(fitCanvasText(ctx, node.category, Math.max(20, catMax)), node.x + 14, node.y + 19);
  ctx.restore();

  // Title row (leaves room for expand hotspot)
  const titleMax = node.w - 28 - (node.expandable ? EXPAND_W + 6 : 0);
  ctx.font = `600 12px ${UI_FONT}`;
  ctx.fillStyle = p.fg1;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(fitCanvasText(ctx, node.title, titleMax), node.x + 14, node.y + 36);
  drawExpandHotspot(ctx, node, p, accent);

  const innerLeft = node.x + 14;
  const innerW = node.w - 28;

  if (node.kind === "prompt") {
    ctx.font = `500 10px ${MONO_FONT}`;
    ctx.fillStyle = p.fg3;
    ctx.fillText(fitCanvasText(ctx, node.subtitle, innerW), innerLeft, node.y + 52);
    ctx.font = `500 11px ${UI_FONT}`;
    ctx.fillStyle = p.fg2;
    const lines = wrapLines(ctx, node.body, innerW, 2);
    lines.forEach((line, i) => ctx.fillText(line, innerLeft, node.y + 67 + i * 14));
  } else if (node.kind === "thoughtCluster" || node.kind === "timelineThought") {
    ctx.font = `500 10px ${MONO_FONT}`;
    ctx.fillStyle = p.fg3;
    ctx.fillText(fitCanvasText(ctx, node.subtitle, innerW), innerLeft, node.y + 52);
    ctx.font = `500 11px ${UI_FONT}`;
    ctx.fillStyle = p.fg2;
    const lines = wrapLines(ctx, node.body || node.detail, innerW, 1);
    const lastY = node.y + 68;
    if (lines[0]) ctx.fillText(lines[0], innerLeft, lastY);
  } else if (node.kind === "exploreCluster" || node.kind === "changeCluster") {
    ctx.font = `500 10px ${MONO_FONT}`;
    ctx.fillStyle = p.fg3;
    const meta = node.kind === "changeCluster" && node.status === "completed"
      ? `${node.subtitle} ✓`
      : node.subtitle;
    ctx.fillText(fitCanvasText(ctx, meta, innerW), innerLeft, node.y + 52);
    if (node.files.length) {
      drawFilePillsRow(ctx, node, node.y + 61, p, innerW, 2);
    } else {
      ctx.font = `500 10.5px ${UI_FONT}`;
      ctx.fillStyle = p.fg2;
      const lines = wrapLines(ctx, node.body, innerW, 1);
      if (lines[0]) ctx.fillText(lines[0], innerLeft, node.y + 68);
    }
  } else if (node.semantic === "verify" || node.semantic === "permission") {
    const cmd = node.command || node.subtitle;
    const chipH = 20;
    const chipY = node.y + 42;
    roundRectCanvas(ctx, innerLeft, chipY, innerW, chipH, 5);
    ctx.fillStyle = p.dark ? "rgba(255,255,255,0.035)" : "rgba(15,23,42,0.04)";
    ctx.fill();
    ctx.strokeStyle = colorWithAlpha(accent, 0.2);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.save();
    roundRectCanvas(ctx, innerLeft + 1, chipY + 1, innerW - 2, chipH - 2, 4);
    ctx.clip();
    ctx.font = `500 9.5px ${MONO_FONT}`;
    ctx.fillStyle = p.fg2;
    ctx.textBaseline = "middle";
    const promptPrefix = node.kind === "verifyCluster" ? "›" : "$";
    ctx.fillText(
      fitCanvasText(
        ctx,
        node.kind === "verifyCluster" ? `${promptPrefix} ${node.subtitle}` : `${promptPrefix} ${cmd}`,
        innerW - 12
      ),
      innerLeft + 6,
      chipY + chipH / 2 + 0.5
    );
    ctx.restore();
    ctx.font = `500 10px ${MONO_FONT}`;
    ctx.fillStyle = node.status === "failed" ? colorWithAlpha(p.err, 0.92) : p.fg3;
    const out = node.output || (node.kind === "verifyCluster" ? node.body : "");
    const outLines = wrapLines(
      ctx,
      out || (node.status === "running" || node.status === "pending" ? "等待执行输出…" : "无输出记录"),
      innerW,
      2
    );
    outLines.forEach((line, i) => {
      if (node.y + 78 + i * 13 < node.y + node.h - 5) {
        ctx.fillText(line, innerLeft, node.y + 78 + i * 13);
      }
    });
  } else if (node.kind === "delivery" || node.kind === "timelineMessage") {
    ctx.font = `500 10px ${MONO_FONT}`;
    ctx.fillStyle = p.fg3;
    ctx.fillText(fitCanvasText(ctx, node.subtitle.startsWith("DSH") ? node.subtitle : `DSH 交付总结 · ${node.detail.length} 字`, innerW), innerLeft, node.y + 52);
    ctx.font = `500 11px ${UI_FONT}`;
    ctx.fillStyle = node.status === "failed" ? colorWithAlpha(p.err, 0.95) : p.fg2;
    const lines = wrapLines(ctx, node.body, innerW, 2);
    lines.forEach((line, i) => ctx.fillText(line, innerLeft, node.y + 67 + i * 14));
  } else {
    // Timeline tool leaf (explore / change / verify) and burst fallback
    ctx.font = `500 10px ${MONO_FONT}`;
    ctx.fillStyle = p.fg3;
    const meta = node.subtitle;
    ctx.fillText(fitCanvasText(ctx, meta, innerW), innerLeft, node.y + 52);
    if (node.kind === "timelineTool" && node.files.length && node.semantic !== "verify") {
      drawFilePillsRow(ctx, node, node.y + 61, p, innerW, 2);
    } else {
      ctx.font = `500 10.5px ${UI_FONT}`;
      ctx.fillStyle = node.status === "failed" ? colorWithAlpha(p.err, 0.92) : p.fg2;
      const lines = wrapLines(
        ctx,
        node.semantic === "verify" ? node.command || node.subtitle : node.output || node.body,
        innerW,
        2
      );
      lines.forEach((line, i) => ctx.fillText(line, innerLeft, node.y + 68 + i * 13));
    }
  }

  ctx.restore();

  // Selected / hover halo (outside clip)
  if (node.id === selectedNodeIdStatic) {
    ctx.save();
    roundRectCanvas(ctx, node.x - 2, node.y - 2, node.w + 4, node.h + 4, 12);
    ctx.strokeStyle = colorWithAlpha(p.accent, 0.9);
    ctx.lineWidth = 1.6;
    ctx.shadowColor = colorWithAlpha(p.accent, 0.4);
    ctx.shadowBlur = 10;
    ctx.stroke();
    ctx.restore();
  }
}

// Set transiently before drawing each node so drawMainNode stays stateless.
let selectedNodeIdStatic: string | null = null;

function drawTurnBox(
  ctx: CanvasRenderingContext2D,
  box: FlowTurnBox,
  p: Palette,
  now: number
): void {
  const isRunning = box.status === "running";
  const isFailed = box.status === "failed";
  const borderColor = isFailed
    ? colorWithAlpha(p.err, 0.34)
    : isRunning
      ? colorWithAlpha(p.ok, 0.5)
      : colorWithAlpha(p.fg1, 0.13);
  const fillColor = p.dark
    ? isRunning
      ? colorWithAlpha(p.ok, 0.035)
      : isFailed
        ? colorWithAlpha(p.err, 0.025)
        : "rgba(255,255,255,0.016)"
    : isRunning
      ? colorWithAlpha(p.ok, 0.05)
      : isFailed
        ? colorWithAlpha(p.err, 0.04)
        : "rgba(255,255,255,0.58)";

  ctx.save();
  if (isRunning) {
    const pulse = 0.55 + 0.45 * Math.sin(now / 460);
    ctx.shadowColor = colorWithAlpha(p.ok, 0.32 + pulse * 0.28);
    ctx.shadowBlur = 18;
  }
  roundRectCanvas(ctx, box.x, box.y, box.w, box.h, 14);
  ctx.fillStyle = fillColor;
  ctx.fill();
  ctx.restore();

  ctx.save();
  roundRectCanvas(ctx, box.x + 0.5, box.y + 0.5, box.w - 1, box.h - 1, 14);
  ctx.strokeStyle = borderColor;
  ctx.lineWidth = isRunning ? 1.3 : 1;
  ctx.setLineDash(isRunning ? [] : [5, 4]);
  ctx.stroke();
  ctx.restore();

  // Header
  ctx.save();
  ctx.textBaseline = "middle";
  const headY = box.y + 20;
  ctx.font = `600 11.5px ${UI_FONT}`;
  ctx.fillStyle = p.fg1;
  ctx.textAlign = "left";
  const turnLabel = `Turn #${box.turnIndex + 1}`;
  ctx.fillText(fitCanvasText(ctx, turnLabel, Math.min(90, box.w - 32)), box.x + 16, headY);

  let cursorX = box.x + 16 + Math.min(ctx.measureText(turnLabel).width, Math.min(90, box.w - 32)) + 7;
  ctx.fillStyle = p.fg3;
  ctx.font = `500 11px ${UI_FONT}`;
  ctx.fillText("·", cursorX, headY);
  cursorX += 9;
  const stColor = isFailed ? p.err : isRunning ? p.ok : p.fg2;
  const stText = box.statusLabel;
  ctx.fillStyle = stColor;
  ctx.font = `600 11px ${UI_FONT}`;
  const stMax = Math.max(32, box.x + box.w - 16 - cursorX - 46);
  const fittedSt = fitCanvasText(ctx, stText, stMax);
  ctx.fillText(fittedSt, cursorX, headY);
  cursorX += ctx.measureText(fittedSt).width + 7;
  ctx.fillStyle = p.fg3;
  ctx.font = `500 11px ${UI_FONT}`;
  ctx.fillText("·", cursorX, headY);
  cursorX += 9;
  const stepText = `${box.stepCount} 步`;
  ctx.fillStyle = p.fg3;
  ctx.font = `500 10.5px ${MONO_FONT}`;
  ctx.fillText(fitCanvasText(ctx, stepText, Math.max(18, box.x + box.w - 16 - cursorX)), cursorX, headY);

  // Small status mark at left
  ctx.beginPath();
  ctx.arc(box.x + 11, headY, 2.6, 0, Math.PI * 2);
  ctx.fillStyle = isFailed ? p.err : isRunning ? p.ok : colorWithAlpha(p.fg3, 0.8);
  ctx.fill();
  ctx.restore();
}

function drawTurnEdges(
  ctx: CanvasRenderingContext2D,
  layout: FlowLayout,
  p: Palette,
  now: number
): void {
  for (const edge of layout.turnEdges) {
    const active = edge.active;
    const color = active ? p.ok : colorWithAlpha(p.fg2, 0.26);
    const dx = (edge.toY - edge.fromY) * 0.45;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(edge.fromX, edge.fromY);
    ctx.bezierCurveTo(
      edge.fromX,
      edge.fromY + dx,
      edge.toX,
      edge.toY - dx,
      edge.toX,
      edge.toY
    );
    ctx.strokeStyle = color;
    ctx.lineWidth = active ? 1.8 : 1.25;
    if (active) {
      ctx.setLineDash([6, 5]);
      ctx.lineDashOffset = -(now / 32);
      ctx.shadowColor = colorWithAlpha(p.ok, 0.45);
      ctx.shadowBlur = 8;
    }
    ctx.stroke();
    ctx.restore();
  }
}

function drawEdge(
  ctx: CanvasRenderingContext2D,
  edge: FlowEdge,
  from: FlowNode,
  to: FlowNode,
  p: Palette,
  now: number,
  emphasized: boolean,
  dimmed: boolean
): void {
  const a = portPoint(from, edge.fromSide);
  const b = portPoint(to, edge.toSide);
  const active = edge.active;
  let color = p.dark ? colorWithAlpha(p.fg2, 0.32) : colorWithAlpha(p.fg2, 0.42);
  let width = 1.35;
  if (emphasized) {
    color = colorWithAlpha(p.accent, 0.92);
    width = 2;
  }
  if (active) {
    color = colorWithAlpha(statusColor(to.status, p), emphasized ? 0.98 : 0.82);
    width = emphasized ? 2.2 : 1.7;
  }
  if (dimmed && !emphasized) {
    ctx.save();
    ctx.globalAlpha = 0.14;
  } else {
    ctx.save();
  }
  drawBezierEdge(ctx, a.x, a.y, b.x, b.y, edge.fromSide, edge.toSide);
  if (active) {
    ctx.setLineDash([6, 5]);
    ctx.lineDashOffset = -(now / 34);
    ctx.shadowColor = colorWithAlpha(statusColor(to.status, p), 0.55);
    ctx.shadowBlur = emphasized ? 12 : 8;
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
  ctx.restore();

  if (emphasized) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(b.x, b.y, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();
  }
}

/* -------------------------------------------------------------------------- */
/* Engine                                                                     */
/* -------------------------------------------------------------------------- */

export class FlowCanvasEngine {
  private callbacks: FlowCanvasCallbacks;
  private layoutMode: FlowLayoutMode = "phase";
  private filter: FlowFilter = "all";
  private expanded = new Set<string>();
  private selectedNodeId: string | null = null;
  private hoverNodeId: string | null = null;
  private camX = 24;
  private camY = 64;
  private zoom = 1;
  private session: FlowSession | null = null;
  private layout: FlowLayout | null = null;
  private stage: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private minimap: HTMLCanvasElement | null = null;
  private inspectorEl: HTMLElement | null = null;
  private emptyEl: HTMLElement | null = null;
  private zoomReadoutEl: HTMLElement | null = null;
  private toggleClustersEl: HTMLButtonElement | null = null;
  private attached = false;
  private rafId: number | null = null;
  private pointerPanning = false;
  private minimapDragging = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragOriginX = 0;
  private dragOriginY = 0;
  private dragMoved = false;
  private miniTransform = { scale: 1, offsetX: 0, offsetY: 0, minX: 0, minY: 0 };
  private lastSessionId: string | null = null;
  private needsFitOnEnter = true;
  private needsFitAfterLayoutChange = false;
  private boundWindowMove = (ev: PointerEvent) => this.onWindowPointerMove(ev);
  private boundWindowUp = (ev: PointerEvent) => this.onWindowPointerUp(ev);

  constructor(callbacks: FlowCanvasCallbacks = {}) {
    this.callbacks = callbacks;
  }

  /* ----------------------------- Public API ------------------------------ */

  renderShell(session: FlowSession | null): string {
    const stats = computeStats(session);
    const layout = buildFlowLayout(session, this.layoutMode, this.filter, this.expanded);
    this.session = session;
    this.layout = layout;
    if (this.selectedNodeId && !layout.nodeMap.has(this.selectedNodeId)) {
      this.selectedNodeId = null;
    }
    const selected = this.selectedNodeId ? layout.nodeMap.get(this.selectedNodeId) || null : null;
    const statsHtml = this.renderStatsHtml(stats);
    const hint = this.emptyHintMarkup(layout, session);
    const inspectorOpen = Boolean(selected);
    const zoomLabel = `${Math.round(this.zoom * 100)}%`;
    return `
      <div class="canvas-stage flow-canvas-stage ${inspectorOpen ? "inspector-open" : ""}" id="flow-canvas-stage" data-flow-mode="${this.layoutMode}" data-flow-filter="${this.filter}">
        <canvas class="canvas-el" id="flow-canvas" aria-label="节点流程画布"></canvas>

        <div class="flow-overlay flow-toolbar-left" role="toolbar" aria-label="画布布局与语义过滤">
          <div class="flow-seg" role="group" aria-label="布局模式">
            <button type="button" class="flow-seg-btn ${this.layoutMode === "phase" ? "active" : ""}" data-flow-layout="phase" title="2D 阶段拓扑 DAG">阶段拓扑</button>
            <button type="button" class="flow-seg-btn ${this.layoutMode === "timeline" ? "active" : ""}" data-flow-layout="timeline" title="按时间顺序折行展示">时序网格</button>
          </div>
          <span class="flow-vsep" aria-hidden="true"></span>
          <div class="flow-filter-group" role="group" aria-label="语义过滤">
            <button type="button" class="flow-filter-pill ${this.filter === "all" ? "active" : ""}" data-flow-filter="all"><span>全部</span></button>
            <button type="button" class="flow-filter-pill ${this.filter === "change" ? "active" : ""}" data-flow-filter="change"><span>写改/验证</span></button>
            <button type="button" class="flow-filter-pill ${this.filter === "failed" ? "active" : ""}" data-flow-filter="failed"><span>仅失败</span></button>
          </div>
        </div>

        <div class="flow-overlay flow-stats-pill" id="flow-stats" aria-live="polite">${statsHtml}</div>

        <div class="flow-overlay flow-dock" role="toolbar" aria-label="画布导航">
          <button type="button" class="flow-icon-btn" id="btn-zoom-out" title="缩小" aria-label="缩小">${icon("minus", 14)}</button>
          <button type="button" class="flow-zoom-readout" id="btn-zoom-reset" title="重置为 100% 缩放">${zoomLabel}</button>
          <button type="button" class="flow-icon-btn" id="btn-zoom-in" title="放大" aria-label="放大">${icon("plus", 14)}</button>
          <span class="flow-dock-sep" aria-hidden="true"></span>
          <button type="button" class="flow-dock-btn" id="btn-flow-fit" title="自适应居中铺满画布">${icon("maximize", 13)}<span>自适应</span></button>
          <span class="flow-vsep" aria-hidden="true"></span>
          <button type="button" class="flow-dock-btn" id="btn-flow-toggle-clusters" title="展开或折叠全部语义簇" aria-pressed="false">${icon("layers", 13)}<span>展开/折叠簇</span></button>
        </div>

        <div class="flow-minimap-wrap" id="flow-minimap-wrap">
          <canvas id="flow-minimap" width="${MINIMAP_W}" height="${MINIMAP_H}" aria-label="画布缩略图，可拖拽平移"></canvas>
        </div>

        <div class="flow-empty-hint" id="flow-empty-hint" ${hint ? "" : "hidden"}>${hint}</div>

        <aside class="flow-inspector ${inspectorOpen ? "open" : ""}" id="flow-inspector" aria-label="节点检查器" ${inspectorOpen ? "" : 'aria-hidden="true"'}>
          ${selected ? renderInspectorHtml(selected) : ""}
        </aside>
      </div>
    `;
  }

  attach(root: ParentNode, session: FlowSession | null): void {
    this.detach();
    this.session = session;
    this.stage = (root.querySelector ? root.querySelector("#flow-canvas-stage") : null) as HTMLElement | null;
    if (!this.stage) return;
    this.canvas = this.stage.querySelector<HTMLCanvasElement>("#flow-canvas");
    this.ctx = this.canvas ? this.canvas.getContext("2d") : null;
    this.minimap = this.stage.querySelector<HTMLCanvasElement>("#flow-minimap");
    this.inspectorEl = this.stage.querySelector<HTMLElement>("#flow-inspector");
    this.emptyEl = this.stage.querySelector<HTMLElement>("#flow-empty-hint");
    this.zoomReadoutEl = this.stage.querySelector<HTMLElement>("#btn-zoom-reset");
    this.toggleClustersEl = this.stage.querySelector<HTMLButtonElement>("#btn-flow-toggle-clusters");

    const sessionChanged = session?.sessionId !== this.lastSessionId;
    if (sessionChanged) {
      this.expanded.clear();
      this.selectedNodeId = null;
      this.hoverNodeId = null;
      this.needsFitOnEnter = true;
    }
    this.lastSessionId = session?.sessionId ?? null;

    this.rebuildLayout();
    this.attached = true;
    this.bindStageEvents();
    this.syncInspector();
    this.updateZoomReadout();
    this.updateToggleClustersLabel();

    if (this.needsFitOnEnter || this.needsFitAfterLayoutChange) {
      this.needsFitOnEnter = false;
      this.needsFitAfterLayoutChange = false;
      this.fitView();
    } else {
      this.scheduleDraw();
    }
  }

  detach(): void {
    this.attached = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    window.removeEventListener("pointermove", this.boundWindowMove);
    window.removeEventListener("pointerup", this.boundWindowUp);
    window.removeEventListener("pointercancel", this.boundWindowUp);
    this.pointerPanning = false;
    this.minimapDragging = false;
    this.hoverNodeId = null;
  }

  leaveCanvas(): void {
    this.detach();
    this.needsFitOnEnter = true;
  }

  refreshTheme(): void {
    if (!this.attached) return;
    this.scheduleDraw();
  }

  handleResize(): void {
    if (!this.attached) return;
    this.scheduleDraw();
  }

  fitView(): void {
    if (!this.stage || !this.layout) return;
    const rect = this.stage.getBoundingClientRect();
    const stageW = rect.width || this.canvas?.clientWidth || 960;
    const stageH = rect.height || this.canvas?.clientHeight || 600;
    const layout = this.layout;
    if (!layout.hasVisibleContent) {
      this.camX = 24;
      this.camY = 64;
      this.zoom = 1;
      this.updateZoomReadout();
      this.scheduleDraw();
      return;
    }
    const inspectorOpen = Boolean(this.selectedNodeId && layout.nodeMap.has(this.selectedNodeId));
    let padLeft = 28;
    let padRight = inspectorOpen ? INSPECTOR_W + 34 : 28;
    let padTop = 64;
    let padBottom = 130;
    if (stageW < 760) {
      padLeft = 16;
      padRight = inspectorOpen ? Math.min(INSPECTOR_W + 20, stageW * 0.55) : 16;
      padBottom = 112;
    }
    if (stageH < 420) {
      padTop = 50;
      padBottom = 86;
    }
    const availW = Math.max(120, stageW - padLeft - padRight);
    const availH = Math.max(100, stageH - padTop - padBottom);
    const bounds = layout.bounds;
    const scale = Math.max(
      MIN_ZOOM,
      Math.min(1.15, Math.min(availW / bounds.w, availH / bounds.h))
    );
    const contentW = bounds.w * scale;
    const contentH = bounds.h * scale;
    this.zoom = scale;
    this.camX = padLeft + (availW - contentW) / 2 - bounds.x * scale;
    this.camY = padTop + (availH - contentH) / 2 - bounds.y * scale;
    this.updateZoomReadout();
    this.scheduleDraw();
  }

  getZoom(): number {
    return this.zoom;
  }

  getLayoutMode(): FlowLayoutMode {
    return this.layoutMode;
  }

  getFilter(): FlowFilter {
    return this.filter;
  }

  /* ----------------------------- Markup bits ----------------------------- */

  private renderStatsHtml(stats: FlowStats): string {
    const sep = '<span class="flow-stat-sep">·</span>';
    return [
      `<span class="flow-stat">${stats.turns} 轮</span>`,
      sep,
      `<span class="flow-stat">${stats.steps} 步</span>`,
      sep,
      `<span class="flow-stat">${stats.writes} 写改</span>`,
      sep,
      `<span class="flow-stat ${stats.failures > 0 ? "err" : ""}">${stats.failures} 失败</span>`,
    ].join("");
  }

  private emptyHintMarkup(layout: FlowLayout, session: FlowSession | null): string {
    if (!session) {
      return `<div class="flow-empty-card">${icon("layers", 20)}<div class="flow-empty-title">未选择会话</div><div class="flow-empty-sub">从左侧选择一个会话，查看 2D 阶段拓扑与执行泳道。</div></div>`;
    }
    if (session.turns.length === 0) {
      return `<div class="flow-empty-card">${icon("sparkles", 20)}<div class="flow-empty-title">当前会话暂无执行步骤</div><div class="flow-empty-sub">发送任务后，Turn 泳道与阶段节点会自动生成。</div></div>`;
    }
    if (this.filter === "failed" && layout.nodes.length === 0) {
      return `<div class="flow-empty-card">${icon("alert-circle", 20)}<div class="flow-empty-title">当前会话没有失败步骤</div><div class="flow-empty-sub">所有步骤均已通过，可切换到「全部」查看完整执行拓扑。</div></div>`;
    }
    if (layout.nodes.length === 0) {
      return `<div class="flow-empty-card">${icon("filter", 20)}<div class="flow-empty-title">当前过滤条件下没有可显示的节点</div><div class="flow-empty-sub">切换语义过滤条件查看其他阶段。</div></div>`;
    }
    return "";
  }

  /* ----------------------------- Layout sync ----------------------------- */

  private rebuildLayout(): void {
    const prevSelected = this.selectedNodeId;
    this.layout = buildFlowLayout(this.session, this.layoutMode, this.filter, this.expanded);
    if (this.selectedNodeId && !this.layout.nodeMap.has(this.selectedNodeId)) {
      this.selectedNodeId = null;
    }
    if (prevSelected !== this.selectedNodeId) {
      this.hoverNodeId = null;
    }
  }

  private syncInspector(): void {
    if (!this.stage || !this.inspectorEl) return;
    const node = this.selectedNodeId && this.layout ? this.layout.nodeMap.get(this.selectedNodeId) : null;
    const open = Boolean(node);
    this.stage.classList.toggle("inspector-open", open);
    this.inspectorEl.classList.toggle("open", open);
    if (open) {
      this.inspectorEl.removeAttribute("aria-hidden");
      this.inspectorEl.innerHTML = renderInspectorHtml(node as FlowNode);
    } else {
      this.inspectorEl.setAttribute("aria-hidden", "true");
      this.inspectorEl.innerHTML = "";
    }
    this.bindInspectorEvents();
  }

  private syncEmptyHint(): void {
    if (!this.emptyEl || !this.layout) return;
    const markup = this.emptyHintMarkup(this.layout, this.session);
    this.emptyEl.innerHTML = markup;
    this.emptyEl.hidden = !markup;
  }

  private updateZoomReadout(): void {
    if (this.zoomReadoutEl) {
      this.zoomReadoutEl.textContent = `${Math.round(this.zoom * 100)}%`;
    }
  }

  private updateToggleClustersLabel(): void {
    if (!this.toggleClustersEl || !this.layout) return;
    const keys = this.layout.expandableKeys;
    const allExpanded = keys.length > 0 && keys.every((k) => this.expanded.has(k));
    this.toggleClustersEl.setAttribute("aria-pressed", allExpanded ? "true" : "false");
    this.toggleClustersEl.classList.toggle("active", allExpanded);
    this.toggleClustersEl.title = allExpanded
      ? "折叠画布上的全部语义簇"
      : "展开画布上的全部语义簇";
    this.toggleClustersEl.disabled = keys.length === 0;
  }

  /* ----------------------------- Event binding --------------------------- */

  private bindStageEvents(): void {
    const stage = this.stage;
    if (!stage) return;
    stage.querySelectorAll<HTMLButtonElement>("[data-flow-layout]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.flowLayout as FlowLayoutMode;
        if (mode === "phase" || mode === "timeline") this.setLayoutMode(mode);
      });
    });
    stage.querySelectorAll<HTMLButtonElement>("[data-flow-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const filter = btn.dataset.flowFilter as FlowFilter;
        if (filter === "all" || filter === "change" || filter === "failed") {
          this.setFilter(filter);
        }
      });
    });
    stage.querySelector<HTMLButtonElement>("#btn-zoom-in")?.addEventListener("click", () => {
      this.zoomAtCenter(1.15);
    });
    stage.querySelector<HTMLButtonElement>("#btn-zoom-out")?.addEventListener("click", () => {
      this.zoomAtCenter(1 / 1.15);
    });
    stage.querySelector<HTMLButtonElement>("#btn-zoom-reset")?.addEventListener("click", () => {
      this.resetZoomTo100();
    });
    stage.querySelector<HTMLButtonElement>("#btn-flow-fit")?.addEventListener("click", () => {
      this.fitView();
    });
    stage.querySelector<HTMLButtonElement>("#btn-flow-toggle-clusters")?.addEventListener("click", () => {
      this.toggleAllClusters();
    });

    const canvas = this.canvas;
    if (canvas) {
      canvas.addEventListener("pointerdown", (ev) => this.onCanvasPointerDown(ev));
      canvas.addEventListener("pointermove", (ev) => this.onCanvasHover(ev));
      canvas.addEventListener("pointerleave", () => {
        if (this.hoverNodeId && !this.pointerPanning) {
          this.hoverNodeId = null;
          this.scheduleDraw();
        }
      });
      canvas.addEventListener(
        "wheel",
        (ev) => {
          ev.preventDefault();
          this.onCanvasWheel(ev);
        },
        { passive: false }
      );
      canvas.addEventListener("dblclick", (ev) => this.onCanvasDoubleClick(ev));
    }
    const minimap = this.minimap;
    if (minimap) {
      minimap.addEventListener("pointerdown", (ev) => this.onMinimapPointerDown(ev));
    }
    window.addEventListener("pointermove", this.boundWindowMove);
    window.addEventListener("pointerup", this.boundWindowUp);
    window.addEventListener("pointercancel", this.boundWindowUp);
    this.bindInspectorEvents();
  }

  private bindInspectorEvents(): void {
    const host = this.inspectorEl;
    if (!host) return;
    const closeBtn = host.querySelector<HTMLButtonElement>("#btn-close-inspector");
    if (closeBtn && !closeBtn.dataset.flowBound) {
      closeBtn.dataset.flowBound = "1";
      closeBtn.addEventListener("click", () => this.closeInspector());
    }
    host.querySelectorAll<HTMLButtonElement>("[data-flow-locate-turn]").forEach((btn) => {
      if (btn.dataset.flowBound) return;
      btn.dataset.flowBound = "1";
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.flowLocateTurn ?? "0");
        const turnId = btn.dataset.flowTurnId || "";
        this.callbacks.onLocateTurn?.(idx, turnId);
      });
    });
    host.querySelectorAll<HTMLButtonElement>("[data-flow-copy-detail]").forEach((btn) => {
      if (btn.dataset.flowBound) return;
      btn.dataset.flowBound = "1";
      btn.addEventListener("click", () => void this.copySelectedDetail());
    });
    host.querySelectorAll<HTMLButtonElement>("[data-open-file]").forEach((btn) => {
      if (btn.dataset.flowBound) return;
      btn.dataset.flowBound = "1";
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        const uri = btn.dataset.openFile || "";
        if (uri) void this.callbacks.onOpenFile?.(uri);
      });
    });
  }

  /* ----------------------------- Actions -------------------------------- */

  private setLayoutMode(mode: FlowLayoutMode): void {
    if (mode === this.layoutMode) return;
    this.layoutMode = mode;
    this.hoverNodeId = null;
    this.needsFitAfterLayoutChange = true;
    this.updateActiveToolbar();
    this.rebuildLayout();
    this.syncInspector();
    this.syncEmptyHint();
    this.updateToggleClustersLabel();
    this.fitView();
    this.needsFitAfterLayoutChange = false;
  }

  private setFilter(filter: FlowFilter): void {
    if (filter === this.filter) return;
    this.filter = filter;
    this.hoverNodeId = null;
    this.updateActiveToolbar();
    this.rebuildLayout();
    this.syncInspector();
    this.syncEmptyHint();
    this.updateToggleClustersLabel();
    this.fitView();
  }

  private updateActiveToolbar(): void {
    if (!this.stage) return;
    this.stage.dataset.flowMode = this.layoutMode;
    this.stage.dataset.flowFilter = this.filter;
    this.stage.querySelectorAll<HTMLButtonElement>("[data-flow-layout]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.flowLayout === this.layoutMode);
    });
    this.stage.querySelectorAll<HTMLButtonElement>("[data-flow-filter]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.flowFilter === this.filter);
    });
  }

  private toggleCluster(key: string): void {
    const node = this.layout?.nodes.find((n) => n.clusterKey === key);
    if (!node) return;
    if (this.expanded.has(key)) this.expanded.delete(key);
    else this.expanded.add(key);
    this.hoverNodeId = null;
    this.rebuildLayout();
    this.syncInspector();
    this.syncEmptyHint();
    this.updateToggleClustersLabel();
    this.scheduleDraw();
  }

  private toggleAllClusters(): void {
    if (!this.layout) return;
    const keys = this.layout.expandableKeys;
    if (!keys.length) return;
    const allExpanded = keys.every((k) => this.expanded.has(k));
    if (allExpanded) {
      for (const k of keys) this.expanded.delete(k);
    } else {
      for (const k of keys) this.expanded.add(k);
    }
    this.hoverNodeId = null;
    this.rebuildLayout();
    this.syncInspector();
    this.syncEmptyHint();
    this.updateToggleClustersLabel();
    this.scheduleDraw();
  }

  private closeInspector(): void {
    if (!this.selectedNodeId) return;
    this.selectedNodeId = null;
    this.syncInspector();
    this.scheduleDraw();
  }

  private async copySelectedDetail(): Promise<void> {
    const node =
      this.selectedNodeId && this.layout ? this.layout.nodeMap.get(this.selectedNodeId) : null;
    if (!node) return;
    const text = buildCopyDetail(node, this.session);
    try {
      await navigator.clipboard.writeText(text);
      this.callbacks.onToast?.("已复制节点详情");
    } catch {
      this.callbacks.onToast?.("剪贴板不可用");
    }
  }

  private zoomAtCenter(factor: number): void {
    this.zoomAtPoint(factor, this.canvas);
  }

  private zoomAtPoint(factor: number, canvas: HTMLCanvasElement | null): void {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    this.applyZoom(factor, rect.width / 2, rect.height / 2);
  }

  private applyZoom(factor: number, px: number, py: number): void {
    const oldZoom = this.zoom;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, oldZoom * factor));
    if (Math.abs(nextZoom - oldZoom) < 0.0001) return;
    const worldX = (px - this.camX) / oldZoom;
    const worldY = (py - this.camY) / oldZoom;
    this.zoom = nextZoom;
    this.camX = px - worldX * nextZoom;
    this.camY = py - worldY * nextZoom;
    this.updateZoomReadout();
    this.scheduleDraw();
  }

  private resetZoomTo100(): void {
    if (!this.canvas) return;
    const rect = this.canvas.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const worldX = (cx - this.camX) / this.zoom;
    const worldY = (cy - this.camY) / this.zoom;
    this.zoom = 1;
    this.camX = cx - worldX;
    this.camY = cy - worldY;
    this.updateZoomReadout();
    this.scheduleDraw();
  }

  private onCanvasWheel(ev: WheelEvent): void {
    if (!this.canvas) return;
    const rect = this.canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const factor = Math.max(0.82, Math.min(1.22, Math.exp(-ev.deltaY * 0.0015)));
    this.applyZoom(factor, mx, my);
  }

  private onCanvasPointerDown(ev: PointerEvent): void {
    if (ev.button !== 0 || !this.canvas) return;
    this.pointerPanning = true;
    this.dragMoved = false;
    this.dragStartX = ev.clientX;
    this.dragStartY = ev.clientY;
    this.dragOriginX = this.camX;
    this.dragOriginY = this.camY;
    if (this.canvas) this.canvas.style.cursor = "grabbing";
    ev.preventDefault();
  }

  private onCanvasHover(ev: PointerEvent): void {
    if (this.pointerPanning || !this.canvas || !this.layout) return;
    const hit = this.hitTestCanvas(ev.clientX, ev.clientY);
    const nextHover = hit?.node.id ?? null;
    if (nextHover !== this.hoverNodeId) {
      this.hoverNodeId = nextHover;
      this.canvas.style.cursor = hit?.node.expandRect && hit.inExpand ? "pointer" : hit ? "pointer" : "grab";
      this.scheduleDraw();
    } else if (this.canvas) {
      this.canvas.style.cursor = hit?.node.expandRect && hit.inExpand ? "pointer" : hit ? "pointer" : "grab";
    }
  }

  private onCanvasDoubleClick(ev: MouseEvent): void {
    const hit = this.hitTestCanvas(ev.clientX, ev.clientY);
    if (hit?.node.expandable && hit.node.clusterKey) {
      ev.preventDefault();
      this.toggleCluster(hit.node.clusterKey);
    }
  }

  private onWindowPointerMove(ev: PointerEvent): void {
    if (this.minimapDragging) {
      this.panFromMinimap(ev.clientX, ev.clientY);
      return;
    }
    if (!this.pointerPanning || !this.attached) return;
    const dx = ev.clientX - this.dragStartX;
    const dy = ev.clientY - this.dragStartY;
    if (!this.dragMoved && Math.hypot(dx, dy) >= 4) this.dragMoved = true;
    if (this.dragMoved) {
      this.camX = this.dragOriginX + dx;
      this.camY = this.dragOriginY + dy;
      this.scheduleDraw();
    }
  }

  private onWindowPointerUp(ev: PointerEvent): void {
    if (this.minimapDragging) {
      this.minimapDragging = false;
      if (this.minimap) this.minimap.style.cursor = "grab";
      return;
    }
    if (!this.pointerPanning) return;
    this.pointerPanning = false;
    if (this.canvas) this.canvas.style.cursor = "grab";
    if (!this.attached) return;
    if (!this.dragMoved && this.canvas) {
      const rect = this.canvas.getBoundingClientRect();
      if (
        ev.clientX >= rect.left &&
        ev.clientX <= rect.right &&
        ev.clientY >= rect.top &&
        ev.clientY <= rect.bottom
      ) {
        const hit = this.hitTestCanvas(ev.clientX, ev.clientY);
        if (hit && hit.inExpand && hit.node.expandable && hit.node.clusterKey) {
          this.toggleCluster(hit.node.clusterKey);
          return;
        }
        if (hit) {
          this.selectedNodeId = hit.node.id;
        } else {
          this.selectedNodeId = null;
        }
        this.syncInspector();
        this.scheduleDraw();
      }
    }
  }

  /* ----------------------------- Hit testing ---------------------------- */

  private canvasPoint(clientX: number, clientY: number): { x: number; y: number } | null {
    if (!this.canvas) return null;
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left - this.camX) / this.zoom,
      y: (clientY - rect.top - this.camY) / this.zoom,
    };
  }

  private hitTestCanvas(
    clientX: number,
    clientY: number
  ): { node: FlowNode; inExpand: boolean } | null {
    if (!this.layout) return null;
    const pt = this.canvasPoint(clientX, clientY);
    if (!pt) return null;
    for (let i = this.layout.nodes.length - 1; i >= 0; i--) {
      const node = this.layout.nodes[i];
      if (pt.x < node.x || pt.x > node.x + node.w || pt.y < node.y || pt.y > node.y + node.h) {
        continue;
      }
      const r = node.expandRect;
      const inExpand =
        Boolean(r) &&
        Boolean(r && pt.x >= r.x && pt.x <= r.x + r.w && pt.y >= r.y && pt.y <= r.y + r.h);
      return { node, inExpand };
    }
    return null;
  }

  /* ----------------------------- Minimap -------------------------------- */

  private onMinimapPointerDown(ev: PointerEvent): void {
    if (ev.button !== 0 || !this.minimap) return;
    ev.preventDefault();
    ev.stopPropagation();
    this.minimapDragging = true;
    this.minimap.style.cursor = "grabbing";
    this.panFromMinimap(ev.clientX, ev.clientY);
  }

  private panFromMinimap(clientX: number, clientY: number): void {
    if (!this.minimap || !this.stage) return;
    const rect = this.minimap.getBoundingClientRect();
    const mx = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const my = Math.max(0, Math.min(rect.height, clientY - rect.top));
    const { scale, offsetX, offsetY, minX, minY } = this.miniTransform;
    if (!scale) return;
    const wx = minX + (mx - offsetX) / scale;
    const wy = minY + (my - offsetY) / scale;
    const stageRect = this.stage.getBoundingClientRect();
    this.camX = stageRect.width / 2 - wx * this.zoom;
    this.camY = stageRect.height / 2 - wy * this.zoom;
    this.scheduleDraw();
  }

  private renderMinimap(p: Palette): void {
    const canvas = this.minimap;
    if (!canvas || !this.layout) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const cssW = MINIMAP_W;
    const cssH = MINIMAP_H;
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = p.dark ? "rgba(11,13,17,0.92)" : "rgba(255,255,255,0.95)";
    ctx.fillRect(0, 0, cssW, cssH);

    const layout = this.layout;
    if (!layout.hasVisibleContent) {
      ctx.fillStyle = p.fg3;
      ctx.font = `500 10px ${UI_FONT}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("无节点", cssW / 2, cssH / 2);
      ctx.restore();
      return;
    }

    const pad = 10;
    const b = layout.bounds;
    const scale = Math.min((cssW - pad * 2) / b.w, (cssH - pad * 2) / b.h);
    const offsetX = (cssW - b.w * scale) / 2 - b.x * scale;
    const offsetY = (cssH - b.h * scale) / 2 - b.y * scale;
    this.miniTransform = { scale, offsetX, offsetY, minX: b.x, minY: b.y };
    const mapX = (x: number) => offsetX + x * scale;
    const mapY = (y: number) => offsetY + y * scale;

    // Turn containers
    for (const box of layout.turns) {
      const x = mapX(box.x);
      const y = mapY(box.y);
      const w = box.w * scale;
      const h = box.h * scale;
      roundRectCanvas(ctx, x, y, w, h, Math.min(4, w / 2, h / 2));
      ctx.fillStyle =
        box.status === "failed"
          ? colorWithAlpha(p.err, 0.08)
          : box.status === "running"
            ? colorWithAlpha(p.ok, 0.1)
            : p.dark
              ? "rgba(255,255,255,0.025)"
              : "rgba(15,23,42,0.03)";
      ctx.fill();
      ctx.strokeStyle =
        box.status === "failed"
          ? colorWithAlpha(p.err, 0.45)
          : box.status === "running"
            ? colorWithAlpha(p.ok, 0.55)
            : colorWithAlpha(p.fg1, 0.16);
      ctx.lineWidth = 0.9;
      ctx.stroke();
    }

    // Mini nodes, status-aware
    for (const node of layout.nodes) {
      const x = mapX(node.x);
      const y = mapY(node.y);
      const w = Math.max(2.5, node.w * scale);
      const h = Math.max(2, node.h * scale);
      let color = semanticColor(node.semantic, p);
      if (node.status === "failed") color = p.err;
      else if (node.status === "running" || node.status === "pending") color = p.warn;
      ctx.globalAlpha = node.kind === "detail" ? 0.62 : 0.9;
      ctx.fillStyle = color;
      roundRectCanvas(ctx, x, y, w, h, 1.6);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Current viewport rectangle
    if (this.canvas && this.stage) {
      const stageRect = this.stage.getBoundingClientRect();
      const vx = -this.camX / this.zoom;
      const vy = -this.camY / this.zoom;
      const vw = stageRect.width / this.zoom;
      const vh = stageRect.height / this.zoom;
      const x1 = Math.max(1, mapX(vx));
      const y1 = Math.max(1, mapY(vy));
      const x2 = Math.min(cssW - 1, mapX(vx + vw));
      const y2 = Math.min(cssH - 1, mapY(vy + vh));
      if (x2 > x1 && y2 > y1) {
        roundRectCanvas(ctx, x1, y1, x2 - x1, y2 - y1, 2);
        ctx.fillStyle = colorWithAlpha(p.accent, 0.12);
        ctx.fill();
        ctx.strokeStyle = colorWithAlpha(p.accent, 0.86);
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  /* ----------------------------- Drawing loop --------------------------- */

  private scheduleDraw(): void {
    if (!this.attached || this.rafId !== null) return;
    this.rafId = requestAnimationFrame((now) => {
      this.rafId = null;
      this.drawFrame(now);
    });
  }

  private drawFrame(now: number): void {
    if (!this.attached || !this.stage || !this.canvas || !this.ctx || !this.layout) return;
    this.renderMainCanvas(now);
    const palette = readPalette();
    this.renderMinimap(palette);
    if (this.hasActiveAnimation() && this.attached) {
      this.rafId = requestAnimationFrame((t) => {
        this.rafId = null;
        this.drawFrame(t);
      });
    }
  }

  private hasActiveAnimation(): boolean {
    if (!this.layout) return false;
    if (this.layout.edges.some((e) => e.active)) return true;
    if (this.layout.turnEdges.some((e) => e.active)) return true;
    return this.layout.nodes.some(
      (n) => n.status === "running" || n.status === "pending"
    );
  }

  private computeLineage(hoverId: string): {
    nodes: Set<string>;
    edges: Set<string>;
  } {
    const nodes = new Set<string>();
    const edges = new Set<string>();
    const layout = this.layout;
    if (!layout) return { nodes, edges };
    const node = layout.nodeMap.get(hoverId);
    if (!node) return { nodes, edges };
    const baseId = node.parentId || node.id;
    if (node.parentId) {
      const parent = layout.nodeMap.get(node.parentId);
      if (parent) {
        nodes.add(parent.id);
        for (const n of layout.nodes) {
          if (n.parentId === parent.id) nodes.add(n.id);
        }
      }
    }
    nodes.add(node.id);

    const upstream = new Map<string, FlowEdge[]>();
    const downstream = new Map<string, FlowEdge[]>();
    for (const e of layout.edges) {
      if (!downstream.has(e.from)) downstream.set(e.from, []);
      downstream.get(e.from)!.push(e);
      if (!upstream.has(e.to)) upstream.set(e.to, []);
      upstream.get(e.to)!.push(e);
    }
    const walkUp = (id: string) => {
      const queue = [...(upstream.get(id) || [])];
      while (queue.length) {
        const edge = queue.shift() as FlowEdge;
        edges.add(edge.id);
        nodes.add(edge.from);
        const more = upstream.get(edge.from) || [];
        for (const next of more) {
          if (!edges.has(next.id)) queue.push(next);
        }
      }
    };
    const walkDown = (id: string) => {
      const queue = [...(downstream.get(id) || [])];
      while (queue.length) {
        const edge = queue.shift() as FlowEdge;
        edges.add(edge.id);
        nodes.add(edge.to);
        const more = downstream.get(edge.to) || [];
        for (const next of more) {
          if (!edges.has(next.id)) queue.push(next);
        }
      }
    };
    walkUp(baseId);
    walkDown(baseId);
    // Include direct siblings connected to the same parents so "邻接节点" feel natural.
    for (const e of layout.edges) {
      if (nodes.has(e.to) && nodes.has(e.from)) edges.add(e.id);
    }
    return { nodes, edges };
  }

  private renderMainCanvas(now: number): void {
    if (!this.canvas || !this.ctx || !this.stage || !this.layout) return;
    const ctx = this.ctx;
    const palette = readPalette();
    const dpr = window.devicePixelRatio || 1;
    const rect = this.stage.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    if (
      this.canvas.width !== Math.round(width * dpr) ||
      this.canvas.height !== Math.round(height * dpr)
    ) {
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);
    }
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, width, height);

    // Subtle world-anchored dot grid
    const gridStep = 24 * this.zoom;
    if (gridStep >= 10) {
      const offX = ((this.camX % gridStep) + gridStep) % gridStep;
      const offY = ((this.camY % gridStep) + gridStep) % gridStep;
      ctx.save();
      ctx.fillStyle = palette.dark
        ? "rgba(255,255,255,0.055)"
        : "rgba(15,23,42,0.09)";
      for (let x = offX; x < width; x += gridStep) {
        for (let y = offY; y < height; y += gridStep) {
          ctx.fillRect(x, y, 1.35, 1.35);
        }
      }
      ctx.restore();
    }

    ctx.translate(this.camX, this.camY);
    ctx.scale(this.zoom, this.zoom);

    const layout = this.layout;
    const hoverId = this.hoverNodeId;
    const lineage = hoverId ? this.computeLineage(hoverId) : null;

    // Turn subgraph containers
    for (const box of layout.turns) {
      if (lineage && !lineage.nodes.size) continue;
      drawTurnBox(ctx, box, palette, now);
    }

    // Turn-to-turn curves
    drawTurnEdges(ctx, layout, palette, now);

    // Node edges: non-highlighted first, then highlighted
    const edgePairs: Array<{ edge: FlowEdge; from: FlowNode; to: FlowNode }> = [];
    for (const edge of layout.edges) {
      const from = layout.nodeMap.get(edge.from);
      const to = layout.nodeMap.get(edge.to);
      if (from && to) edgePairs.push({ edge, from, to });
    }
    edgePairs.sort((a, b) => {
      const ah = lineage?.edges.has(a.edge.id) ? 1 : 0;
      const bh = lineage?.edges.has(b.edge.id) ? 1 : 0;
      return ah - bh;
    });
    for (const { edge, from, to } of edgePairs) {
      const emphasized = Boolean(lineage?.edges.has(edge.id));
      const dimmed = Boolean(lineage && !emphasized);
      drawEdge(ctx, edge, from, to, palette, now, emphasized, dimmed);
    }

    // Nodes (details first, main cards on top)
    selectedNodeIdStatic = this.selectedNodeId;
    const ordered = layout.nodes.slice().sort((a, b) => {
      const ad = a.kind === "detail" ? 0 : 1;
      const bd = b.kind === "detail" ? 0 : 1;
      return ad - bd;
    });
    for (const node of ordered) {
      if (lineage && !lineage.nodes.has(node.id)) {
        ctx.save();
        ctx.globalAlpha = 0.2;
        if (node.kind === "detail") drawDetailNode(ctx, node, palette);
        else drawMainNode(ctx, node, palette);
        ctx.restore();
      } else {
        if (node.kind === "detail") drawDetailNode(ctx, node, palette);
        else drawMainNode(ctx, node, palette);
        if (node.id === hoverId && node.id !== this.selectedNodeId) {
          ctx.save();
          roundRectCanvas(ctx, node.x - 2, node.y - 2, node.w + 4, node.h + 4, 12);
          ctx.strokeStyle = colorWithAlpha(palette.accent, 0.55);
          ctx.lineWidth = 1.4;
          ctx.stroke();
          ctx.restore();
        }
      }
    }
    selectedNodeIdStatic = null;
    ctx.restore();
  }
}
