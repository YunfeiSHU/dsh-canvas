import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MAX_TOOL_OUTPUT_CHARS = 1000;
const MAX_TOOL_INPUT_CHARS = 600;
const MAX_THOUGHT_CHARS = 2400;

function getDshHomeDir() {
  return process.env.DSH_HOME?.trim() || path.join(os.homedir(), ".dsh");
}

function truncateText(text, maxLen) {
  const s = String(text ?? "");
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}\n… (truncated ${s.length - maxLen} chars)`;
}

function extractTextBlocks(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (!item) return "";
        if (typeof item === "string") return item;
        if (item.type === "text" && typeof item.text === "string") return item.text;
        if (typeof item.text === "string") return item.text;
        if (item.content) return extractTextBlocks(item.content);
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content) return extractTextBlocks(content.content);
  }
  return "";
}

/**
 * Decompress concatenated multi-frame Zstandard buffers using Node 24's built-in zstdDecompressSync.
 */
export function decompressZstdMultiFrame(buf) {
  if (!buf || buf.length === 0) return "";
  const offsets = [];
  let pos = 0;
  while (pos < buf.length) {
    const idx = buf.indexOf(ZSTD_MAGIC, pos);
    if (idx === -1) break;
    offsets.push(idx);
    pos = idx + 4;
  }
  if (offsets.length === 0) {
    return buf.toString("utf8");
  }

  const out = [];
  let i = 0;
  while (i < offsets.length) {
    const start = offsets[i];
    let decoded = null;
    let j = i + 1;
    while (j <= offsets.length) {
      const end = j < offsets.length ? offsets[j] : buf.length;
      try {
        decoded = zlib.zstdDecompressSync(buf.subarray(start, end));
        i = j;
        break;
      } catch {
        j += 1;
      }
    }
    if (!decoded) {
      // Skip malformed frame and try advancing one magic offset
      i += 1;
      continue;
    }
    out.push(decoded.toString("utf8"));
  }
  return out.join("");
}

/**
 * Locate the on-disk session log file for a given DSH sessionId.
 */
export function findDshSessionLogFile(sessionId) {
  if (!sessionId) return null;
  const sessionsRoot = path.join(getDshHomeDir(), "sessions");
  if (!fs.existsSync(sessionsRoot)) return null;

  const candidateDirNames = [sessionId, `session-${sessionId}`];
  const candidateLogNames = [
    "session.v4.jsonl.zstd",
    "session.jsonl.zstd",
    "session.v4.jsonl",
    "session.jsonl",
  ];
  const candidateFlatNames = [
    `${sessionId}.jsonl.zstd`,
    `session-${sessionId}.jsonl.zstd`,
    `${sessionId}.jsonl`,
    `session-${sessionId}.jsonl`,
  ];

  let wsDirs = [];
  try {
    wsDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const dirent of wsDirs) {
    if (!dirent.isDirectory()) continue;
    const wsPath = path.join(sessionsRoot, dirent.name);

    for (const dirName of candidateDirNames) {
      const sessionDir = path.join(wsPath, dirName);
      if (fs.existsSync(sessionDir)) {
        try {
          if (fs.statSync(sessionDir).isDirectory()) {
            for (const logName of candidateLogNames) {
              const p = path.join(sessionDir, logName);
              if (fs.existsSync(p)) return p;
            }
          }
        } catch {}
      }
    }

    for (const flatName of candidateFlatNames) {
      const p = path.join(wsPath, flatName);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

function parseJsonSafe(str) {
  if (typeof str !== "string") return str;
  try {
    return JSON.parse(str);
  } catch {
    return str;
  }
}

function inferToolKind(toolName) {
  const n = String(toolName || "").toLowerCase();
  if (n.includes("read") || n.includes("glob") || n.includes("grep") || n.includes("list")) return "read";
  if (n.includes("edit") || n.includes("write") || n.includes("patch")) return "edit";
  if (n.includes("bash") || n.includes("pwsh") || n.includes("shell") || n.includes("exec")) return "execute";
  if (n.includes("web") || n.includes("search") || n.includes("fetch")) return "fetch";
  return "other";
}

function formatToolTitle(toolName, parsedArgs) {
  if (!parsedArgs || typeof parsedArgs !== "object") return toolName || "Tool";
  const target =
    parsedArgs.file_path ||
    parsedArgs.path ||
    parsedArgs.command ||
    parsedArgs.pattern ||
    parsedArgs.query ||
    parsedArgs.url;
  if (typeof target === "string" && target.trim()) {
    const compact = target.replace(/\s+/g, " ").trim();
    const short = compact.length > 70 ? `${compact.slice(0, 70)}…` : compact;
    return `${toolName}: ${short}`;
  }
  return toolName || "Tool";
}

/**
 * Load historical turns (user prompts, reasoning, tool calls, tool outputs, assistant messages)
 * from a DSH on-disk session log so resumed sessions render their complete conversation timeline.
 */
export function loadDshSessionHistory(sessionId) {
  const logFile = findDshSessionLogFile(sessionId);
  if (!logFile) return { found: false, turns: [], usage: null, title: "" };

  let rawText = "";
  try {
    const buf = fs.readFileSync(logFile);
    rawText = logFile.endsWith(".zstd")
      ? decompressZstdMultiFrame(buf)
      : buf.toString("utf8");
  } catch {
    return { found: false, turns: [], usage: null, title: "" };
  }

  const lines = rawText.split(/\r?\n/);
  const turns = [];
  let currentTurn = null;
  const toolBlockById = new Map();
  let latestTitle = "";
  let contextWindow = 1048576;

  const ensureTurn = (tsMs) => {
    if (!currentTurn) {
      const iso = tsMs ? new Date(tsMs).toISOString() : new Date().toISOString();
      currentTurn = {
        id: `hist-${turns.length + 1}`,
        promptText: "",
        startedAt: iso,
        endedAt: iso,
        stopReason: "replayed",
        error: null,
        blocks: [],
      };
      turns.push(currentTurn);
    }
    return currentTurn;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }

    const tsMs = typeof evt.time === "number" ? evt.time : null;
    const iso = tsMs ? new Date(tsMs).toISOString() : new Date().toISOString();

    if (evt.type === "session/title" && evt.data?.title) {
      latestTitle = String(evt.data.title).trim();
      continue;
    }

    if (evt.type === "request/context" && typeof evt.data?.contextWindow === "number") {
      contextWindow = evt.data.contextWindow;
      continue;
    }

    if (evt.type === "turn/start") {
      currentTurn = {
        id: `hist-${evt.data?.turn ?? turns.length + 1}`,
        promptText: "",
        startedAt: iso,
        endedAt: null,
        stopReason: null,
        error: null,
        blocks: [],
      };
      turns.push(currentTurn);
      continue;
    }

    if (evt.type === "turn/end") {
      if (currentTurn) {
        currentTurn.endedAt = iso;
        currentTurn.stopReason = evt.data?.reason?.kind || "end_turn";
        currentTurn = null;
      }
      continue;
    }

    if (evt.type === "user/message") {
      const sourceKind = evt.data?.source?.kind;
      // Ignore internal injected system reminders (runtime-context, skill-catalog, etc.)
      if (sourceKind && sourceKind !== "user") continue;
      const text = extractTextBlocks(evt.data?.content).trim();
      if (!text || text.startsWith("<system-reminder>")) continue;

      if (!currentTurn || currentTurn.promptText || currentTurn.blocks.length > 0) {
        currentTurn = {
          id: `hist-${turns.length + 1}`,
          promptText: text,
          startedAt: iso,
          endedAt: null,
          stopReason: null,
          error: null,
          blocks: [],
        };
        turns.push(currentTurn);
      } else {
        currentTurn.promptText = text;
        currentTurn.startedAt = iso;
      }
      continue;
    }

    if (evt.type === "assistant/message") {
      const turn = ensureTurn(tsMs);
      const parts = Array.isArray(evt.data?.message?.content)
        ? evt.data.message.content
        : [];
      for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "reasoning" && typeof part.text === "string" && part.text.trim()) {
          const last = turn.blocks[turn.blocks.length - 1];
          if (last && last.type === "thought") {
            last.text = truncateText(`${last.text}\n${part.text}`, MAX_THOUGHT_CHARS);
          } else {
            turn.blocks.push({
              type: "thought",
              id: `th-${evt.seq ?? turn.blocks.length}`,
              text: truncateText(part.text, MAX_THOUGHT_CHARS),
            });
          }
        } else if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
          const last = turn.blocks[turn.blocks.length - 1];
          if (last && last.type === "message") {
            last.text += `\n${part.text}`;
          } else {
            turn.blocks.push({
              type: "message",
              id: `msg-${evt.seq ?? turn.blocks.length}`,
              messageId: null,
              text: part.text,
            });
          }
        } else if (part.type === "tool-call" && part.id) {
          if (!toolBlockById.has(part.id)) {
            const parsedArgs = parseJsonSafe(part.arguments);
            const block = {
              type: "tool_call",
              toolCallId: part.id,
              title: formatToolTitle(part.name, parsedArgs),
              kind: inferToolKind(part.name),
              status: "completed",
              rawInput:
                typeof parsedArgs === "string"
                  ? truncateText(parsedArgs, MAX_TOOL_INPUT_CHARS)
                  : parseJsonSafe(truncateText(JSON.stringify(parsedArgs, null, 2), MAX_TOOL_INPUT_CHARS)),
              rawOutput: null,
              contentText: "",
              locations: [],
            };
            toolBlockById.set(part.id, block);
            turn.blocks.push(block);
          }
        }
      }
      continue;
    }

    if (evt.type === "tool/call") {
      const turn = ensureTurn(tsMs);
      const callId = evt.data?.callId;
      if (callId && !toolBlockById.has(callId)) {
        const parsedArgs = parseJsonSafe(evt.data?.arguments);
        const block = {
          type: "tool_call",
          toolCallId: callId,
          title: formatToolTitle(evt.data?.name, parsedArgs),
          kind: inferToolKind(evt.data?.name),
          status: "completed",
          rawInput:
            typeof parsedArgs === "string"
              ? truncateText(parsedArgs, MAX_TOOL_INPUT_CHARS)
              : parseJsonSafe(truncateText(JSON.stringify(parsedArgs, null, 2), MAX_TOOL_INPUT_CHARS)),
          rawOutput: null,
          contentText: "",
          locations: [],
        };
        toolBlockById.set(callId, block);
        turn.blocks.push(block);
      }
      continue;
    }

    if (evt.type === "tool/result") {
      const msg = evt.data?.message || {};
      const callId = msg.toolCallId || msg.source?.callId;
      const block = callId ? toolBlockById.get(callId) : null;
      if (block) {
        const outText = extractTextBlocks(msg.content);
        if (outText) {
          block.contentText = truncateText(outText, MAX_TOOL_OUTPUT_CHARS);
        }
        block.status = msg.isError ? "failed" : "completed";
      }
    }
  }

  // Filter out completely empty turns and ensure endedAt is set on historical turns
  const cleanTurns = turns.filter((t) => t.promptText || t.blocks.length > 0);
  for (const t of cleanTurns) {
    if (!t.endedAt) {
      t.endedAt = t.startedAt;
      t.stopReason = t.stopReason || "replayed";
    }
  }

  // Also grab latest token usage from projcache if present
  let usage = null;
  try {
    const metaPath = path.join(
      getDshHomeDir(),
      "storages",
      "session_projcache",
      "sessions",
      `${sessionId}.json`
    );
    if (fs.existsSync(metaPath)) {
      const j = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      const cp = j?.record?.rows?.contextPressure?.val;
      if (cp && typeof cp.pressureTokens === "number") {
        usage = {
          used: cp.pressureTokens,
          size: cp.contextWindow || contextWindow,
          cost: null,
        };
      }
    }
  } catch {}

  return {
    found: true,
    logFile,
    turns: cleanTurns,
    usage,
    title: latestTitle,
  };
}
