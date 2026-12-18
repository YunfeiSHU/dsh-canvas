#!/usr/bin/env node
/**
 * Zero-Token Smart Watchdog for DS Harness Canvas sessions.
 *
 * Launched by Antigravity as a background command right after open_dsh_canvas(...):
 *   node "<plugin>/scripts/watch-session.mjs" --session <sessionId> --max-wait 360
 *
 * Uses ~0% CPU and 0 LLM tokens while waiting, and exits IMMEDIATELY on:
 *   - completed            (turn finished; prints compact finalMessage + usage)
 *   - blocked_operation    (high-risk command rejected by MCP circuit breaker)
 *   - repeated_failure     (>= 2 new failed tool calls in this turn)
 *   - awaiting_permission  (manual approval pending if auto-approve was turned off)
 *   - stalled              (no tool/thought/message progress for --stall-sec)
 *   - error                (turn error or ACP disconnect)
 *   - max_wait_reached     (clean heartbeat after --max-wait seconds)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseArgs(argv) {
  const out = {
    session: "",
    dataDir: "",
    maxWait: 360,
    stallSec: 150,
    ctxWarn: 250000,
    turnId: "",
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === "--session" && next) {
      out.session = next;
      i += 1;
    } else if (a === "--data-dir" && next) {
      out.dataDir = next;
      i += 1;
    } else if (a === "--max-wait" && next) {
      out.maxWait = Math.max(10, Math.min(1800, Number(next) || 360));
      i += 1;
    } else if (a === "--stall-sec" && next) {
      out.stallSec = Math.max(30, Math.min(900, Number(next) || 150));
      i += 1;
    } else if (a === "--ctx-warn" && next) {
      out.ctxWarn = Math.max(50000, Number(next) || 250000);
      i += 1;
    } else if (a === "--turn-id" && next) {
      out.turnId = next;
      i += 1;
    }
  }
  return out;
}

function resolveStatusFile(sessionId, explicitDataDir) {
  const safeId = String(sessionId || "").replace(/[^a-zA-Z0-9._-]/g, "_");
  const candidates = [];
  if (explicitDataDir) candidates.push(explicitDataDir);
  if (process.env.DSH_CANVAS_DATA_DIR) candidates.push(process.env.DSH_CANVAS_DATA_DIR);
  if (process.env.PLUGIN_DATA) candidates.push(process.env.PLUGIN_DATA);
  candidates.push(path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "dsh-canvas"));
  candidates.push(path.join(os.homedir(), ".gemini", "config", "plugin-data", "dsh-canvas"));

  for (const dir of candidates) {
    const p = path.join(dir, "live-status", `${safeId}.json`);
    if (fs.existsSync(p)) return p;
  }
  return path.join(candidates[0], "live-status", `${safeId}.json`);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

const args = parseArgs(process.argv);
if (!args.session) {
  console.error("Usage: node watch-session.mjs --session <sessionId> [--max-wait 360] [--stall-sec 150]");
  process.exit(2);
}

const statusFile = resolveStatusFile(args.session, args.dataDir);
const statusDir = path.dirname(statusFile);
fs.mkdirSync(statusDir, { recursive: true });

const startedWatchAt = Date.now();
let lastProgressAt = Date.now();
let lastProgressSig = "";
let initialFailedCount = null;
let initialBlockedCount = null;
let finished = false;
let watcher = null;
let intervalId = null;

function formatSummary(event, snap) {
  const elapsedWatchSec = Math.round((Date.now() - startedWatchAt) / 1000);
  const turn = snap?.latestTurn || null;
  const prog = snap?.progress || {};
  const usage = snap?.usage || null;
  const overBudget = Boolean(usage?.used && usage.used >= args.ctxWarn);

  const lines = [
    `[DSH WATCHDOG] event=${event} | session=${args.session} | watched=${elapsedWatchSec}s`,
  ];
  if (snap) {
    lines.push(
      `Status: ${snap.status} | Group: ${snap.groupName || "No workspace"}${snap.branch ? `/${snap.branch}` : ""}${snap.taskKey ? ` | Task: ${snap.taskKey}` : ""} | Rev #${snap.revisionCount || 1}`
    );
    if (turn) {
      lines.push(
        `Turn #${turn.turnIndex} (${turn.elapsedSec ?? elapsedWatchSec}s${turn.stopReason ? `, stop=${turn.stopReason}` : ""}) | Tools: ${prog.toolCallCount ?? 0} (${prog.completedToolCalls ?? 0} ok, ${prog.failedToolCalls ?? 0} failed) | Thoughts: ${prog.thoughtCount ?? 0}`
      );
    }
    if (usage?.size) {
      lines.push(
        `Context: ${Math.round(usage.used / 1000)}k / ${Math.round(usage.size / 1000)}k${overBudget ? ` [OVER_${Math.round(args.ctxWarn / 1000)}K_BUDGET — DO NOT REUSE THIS SESSION FOR NEXT BIG TASK]` : ""}`
      );
    }
    if (snap.blockedOperations?.length) {
      lines.push(
        `Blocked operations:\n${snap.blockedOperations.map((b) => `  - [${b.rule}] ${b.title}`).join("\n")}`
      );
    }
    if (snap.pendingPermissions?.length) {
      lines.push(
        `Pending permissions:\n${snap.pendingPermissions.map((p) => `  - #${p.requestId}: ${p.title}`).join("\n")}`
      );
    }
    if (prog.recentFailedTools?.length && (event === "repeated_failure" || event === "error" || event === "stalled")) {
      lines.push(
        `Recent failed tools:\n${prog.recentFailedTools.map((t) => `  - ${t.title}${t.snippet ? ` => ${t.snippet}` : ""}`).join("\n")}`
      );
    }
    if (prog.recentTools?.length && event !== "completed") {
      lines.push(
        `Recent tools:\n${prog.recentTools.slice(-5).map((t) => `  - [${t.status}] ${t.title}`).join("\n")}`
      );
    }
    if (turn?.error) {
      lines.push(`Error: ${turn.error}`);
    }
    if (event === "completed" && snap.finalMessage) {
      lines.push(`\nFinal report from DS Harness:\n${snap.finalMessage}`);
    }
  } else {
    lines.push(`No live status file found at ${statusFile}`);
  }
  return lines.join("\n");
}

function exitWith(event, snap) {
  if (finished) return;
  finished = true;
  try { watcher?.close(); } catch {}
  if (intervalId) clearInterval(intervalId);
  console.log(formatSummary(event, snap));
  process.exit(0);
}

function evaluate() {
  if (finished) return;
  const now = Date.now();
  const snap = readJsonSafe(statusFile);

  if (snap) {
    const turn = snap.latestTurn || null;
    const prog = snap.progress || {};
    const failedCount = prog.failedToolCalls || 0;
    const blockedCount = snap.blockedOperations?.length || 0;

    if (initialFailedCount === null) initialFailedCount = failedCount;
    if (initialBlockedCount === null) initialBlockedCount = blockedCount;

    const progressSig = `${turn?.turnId || ""}|${prog.toolCallCount || 0}|${prog.completedToolCalls || 0}|${prog.thoughtCount || 0}|${prog.messageChars || 0}|${snap.status}`;
    if (progressSig !== lastProgressSig) {
      lastProgressSig = progressSig;
      lastProgressAt = now;
    }

    // 1. Completed cleanly
    if (snap.status === "idle" && turn?.endedAt) {
      if (turn.error) return exitWith("error", snap);
      return exitWith("completed", snap);
    }

    // 2. Connection error
    if (snap.connectionStatus === "error") {
      return exitWith("error", snap);
    }

    // 3. Circuit breaker blocked a dangerous operation
    if (blockedCount > initialBlockedCount) {
      return exitWith("blocked_operation", snap);
    }

    // 4. Manual permission needed (when auto-approve is disabled)
    if (snap.status === "awaiting_permission" || (snap.pendingPermissions?.length || 0) > 0) {
      return exitWith("awaiting_permission", snap);
    }

    // 5. Repeated tool failure (>= 2 new failed tools while running)
    if (snap.status === "running" && failedCount >= initialFailedCount + 2) {
      return exitWith("repeated_failure", snap);
    }

    // 6. Stalled with zero observable progress
    if (snap.status === "running" && (now - lastProgressAt) / 1000 >= args.stallSec) {
      return exitWith("stalled", snap);
    }
  }

  // 7. Max wait safety heartbeat
  if ((now - startedWatchAt) / 1000 >= args.maxWait) {
    return exitWith("max_wait_reached", snap);
  }
}

try {
  watcher = fs.watch(statusDir, (_evtType, filename) => {
    if (!filename || filename === path.basename(statusFile)) {
      evaluate();
    }
  });
  watcher.on("error", () => {});
} catch {
  // Fallback interval handles polling cleanly
}

intervalId = setInterval(evaluate, 1500);
evaluate();
