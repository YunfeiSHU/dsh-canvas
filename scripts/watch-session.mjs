#!/usr/bin/env node
/**
 * Zero-Token Smart Watchdog for DS Harness Canvas sessions.
 *
 * Launched by Antigravity as a background command right after open_dsh_canvas(...):
 *   node "<plugin>/scripts/watch-session.mjs" --session <sessionId> --max-wait 360
 *
 * Uses ~0% CPU and 0 LLM tokens while waiting, and exits IMMEDIATELY on:
 *   - completed            (turn finished; prints compact finalMessage + usage + E2E evidence digest)
 *   - blocked_operation    (high-risk command rejected by MCP circuit breaker)
 *   - e2e_violation        (E2E bypass/cheat attempt such as playwright-cli route or -SkipMockScan)
 *   - repeated_failure     (>= 2 new failed tool calls in this turn)
 *   - awaiting_permission  (manual approval pending if auto-approve was turned off)
 *   - stalled              (no tool/thought/message progress for --stall-sec, or hung E2E command for --e2e-hang-sec)
 *   - error                (turn error or ACP disconnect)
 *   - max_wait_reached     (clean heartbeat after --max-wait seconds)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const E2E_TOOL_RE = /\b(playwright|playwright-cli|verify-e2e(?:\.ps1)?)\b/i;
const E2E_VIOLATION_RULES = [
  { rule: "playwright_network_mock", re: /\bplaywright-cli\s+route\b/i },
  { rule: "skip_mock_scan_flag", re: /(?:^|\s)(?:-SkipMockScan|--skip-mock-scan)\b/i },
];

function parseArgs(argv) {
  const out = {
    session: "",
    dataDir: "",
    cwd: "",
    maxWait: 360,
    stallSec: 150,
    e2eHangSec: 120,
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
    } else if (a === "--cwd" && next) {
      out.cwd = next;
      i += 1;
    } else if (a === "--max-wait" && next) {
      out.maxWait = Math.max(10, Math.min(1800, Number(next) || 360));
      i += 1;
    } else if (a === "--stall-sec" && next) {
      out.stallSec = Math.max(30, Math.min(900, Number(next) || 150));
      i += 1;
    } else if (a === "--e2e-hang-sec" && next) {
      out.e2eHangSec = Math.max(20, Math.min(600, Number(next) || 120));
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
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function loadRecentE2eEvidence(workDir, sinceMs) {
  if (!workDir) return null;
  try {
    const latestPtr = path.join(workDir, ".tmp", "verify-e2e-latest.txt");
    if (!fs.existsSync(latestPtr)) return null;
    const evidenceDir = fs.readFileSync(latestPtr, "utf8").replace(/^\uFEFF/, "").trim();
    if (!evidenceDir) return null;
    const evidenceFile = path.join(evidenceDir, "evidence.json");
    if (!fs.existsSync(evidenceFile)) return null;
    const stat = fs.statSync(evidenceFile);
    // Only attach evidence produced during this watch window (or within 10 min before watch start)
    if (stat.mtimeMs < sinceMs - 10 * 60 * 1000) return null;
    const data = readJsonSafe(evidenceFile);
    if (!data || typeof data !== "object") return null;
    return {
      ...data,
      _freshInWatch: stat.mtimeMs >= sinceMs - 5000,
      _file: evidenceFile,
    };
  } catch {
    return null;
  }
}

function detectE2eViolations(tools) {
  const hits = [];
  for (const t of tools) {
    const title = String(t?.title || "");
    if (!title) continue;
    for (const r of E2E_VIOLATION_RULES) {
      if (r.re.test(title)) {
        hits.push({ rule: r.rule, title });
      }
    }
  }
  return hits;
}

const args = parseArgs(process.argv);
if (!args.session) {
  console.error("Usage: node watch-session.mjs --session <sessionId> [--cwd <dir>] [--max-wait 360] [--stall-sec 150] [--e2e-hang-sec 120]");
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
let initialViolationCount = null;
let finished = false;
let watcher = null;
let intervalId = null;

function formatE2eEvidenceLines(ev) {
  if (!ev) return [];
  const lines = [];
  const s = ev.summary || {};
  const c = ev.counts || {};
  const pw = ev.playwright || null;
  const freshTag = ev._freshInWatch ? "fresh" : "recent";
  lines.push(
    `E2E Evidence (${freshTag}): Result=${ev.result || "UNKNOWN"} | RunId=${ev.runId || "?"} | HEAD=${ev.gitHead || "N/A"} | WorkspaceHash=${ev.workspaceHash || "N/A"} | DirtyFiles=${ev.dirtyFilesCount ?? "?"}`
  );
  if (pw) {
    lines.push(
      `  Playwright: ${pw.passed ?? 0}/${pw.total ?? 0} passed, ${pw.failed ?? 0} failed, ${pw.skipped ?? 0} skipped${pw.flaky ? `, ${pw.flaky} flaky` : ""}`
    );
  }
  lines.push(
    `  Checks: Health=${s.HealthStatus || "SKIPPED"} | Test=${s.TestStatus || "SKIPPED"} | Browser=${s.BrowserStatus || "SKIPPED"} | Mock=${c.mockWarnings ?? 0} | SkipPat=${c.skipPatterns ?? 0} | AntiPat=${c.antiPatterns ?? 0} | GateModified=${ev.gateScriptModified ? "YES" : "NO"}`
  );
  const warnings = [];
  if (ev.gateScriptModified) warnings.push("verify-e2e.ps1 modified");
  if ((c.mockWarnings || 0) > 0) warnings.push(`${c.mockWarnings} mock diff hit(s)`);
  if ((c.skipPatterns || 0) > 0) warnings.push(`${c.skipPatterns} skipped/focused test hit(s)`);
  if (pw && pw.total === 0) warnings.push("0 Playwright tests executed");
  if (warnings.length > 0) {
    lines.push(`  [E2E_WARNING]: ${warnings.join("; ")}`);
  }
  if (ev.artifacts?.summaryFile) {
    lines.push(`  Summary: ${ev.artifacts.summaryFile}`);
  }
  if (ev.artifacts?.screenshots?.length) {
    lines.push(`  Screenshots: ${ev.artifacts.screenshots.slice(0, 3).join("; ")}`);
  }
  if (ev.artifacts?.traces?.length) {
    lines.push(`  Traces: ${ev.artifacts.traces.slice(0, 2).join("; ")}`);
  }
  return lines;
}

function formatSummary(event, snap, extra = {}) {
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
    if (extra.e2eViolations?.length) {
      lines.push(
        `E2E policy violations detected:\n${extra.e2eViolations.map((v) => `  - [${v.rule}] ${v.title}`).join("\n")}`
      );
    }
    if (extra.hungE2eTool) {
      lines.push(`Hung E2E tool (>${args.e2eHangSec}s without progress): ${extra.hungE2eTool}`);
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

    const workDir = args.cwd || snap.cwd || "";
    const e2eEvidence = loadRecentE2eEvidence(workDir, startedWatchAt);
    if (e2eEvidence) {
      lines.push(...formatE2eEvidenceLines(e2eEvidence));
    }

    if (event === "completed" && snap.finalMessage) {
      lines.push(`\nFinal report from DS Harness:\n${snap.finalMessage}`);
    }
  } else {
    lines.push(`No live status file found at ${statusFile}`);
  }
  return lines.join("\n");
}

function exitWith(event, snap, extra = {}) {
  if (finished) return;
  finished = true;
  try { watcher?.close(); } catch {}
  if (intervalId) clearInterval(intervalId);
  console.log(formatSummary(event, snap, extra));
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

    const inspectTools = [
      ...(Array.isArray(prog.recentTools) ? prog.recentTools : []),
      ...(prog.runningToolCall ? [prog.runningToolCall] : []),
    ];
    const e2eViolations = detectE2eViolations(inspectTools);

    if (initialFailedCount === null) initialFailedCount = failedCount;
    if (initialBlockedCount === null) initialBlockedCount = blockedCount;
    if (initialViolationCount === null) initialViolationCount = e2eViolations.length;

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

    // 4. E2E anti-cheat / gate bypass detected
    if (e2eViolations.length > initialViolationCount) {
      return exitWith("e2e_violation", snap, { e2eViolations });
    }

    // 5. Manual permission needed (when auto-approve is disabled)
    if (snap.status === "awaiting_permission" || (snap.pendingPermissions?.length || 0) > 0) {
      return exitWith("awaiting_permission", snap);
    }

    // 6. Repeated tool failure (>= 2 new failed tools while running)
    if (snap.status === "running" && failedCount >= initialFailedCount + 2) {
      return exitWith("repeated_failure", snap);
    }

    // 7. Hung Playwright/E2E command or general stall
    const idleSec = (now - lastProgressAt) / 1000;
    const runningTitle = String(prog.runningToolCall?.title || "");
    const isE2eRunning = Boolean(runningTitle && E2E_TOOL_RE.test(runningTitle));
    if (snap.status === "running" && isE2eRunning && idleSec >= args.e2eHangSec) {
      return exitWith("stalled", snap, { hungE2eTool: runningTitle });
    }
    if (snap.status === "running" && idleSec >= args.stallSec) {
      return exitWith("stalled", snap);
    }
  }

  // 8. Max wait safety heartbeat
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
