/**
 * OpenHands-inspired Zero-Token Session Condenser & Externalized Disk Handoff.
 *
 * Adapts the structured condensation schema from OpenHands `summarizing_system.j2`
 * (USER_CONTEXT, COMPLETED, CODE_STATE, TESTS, CHANGES, PENDING, VERSION_CONTROL_STATUS)
 * plus secret masking (from OpenHands S21-acp-agent) for local Master-Worker handoffs.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadDshSessionHistory } from "./dsh-history.mjs";
import { getDataDir } from "./state-store.mjs";

const SECRET_PATTERNS = [
  [/\bsk-[a-zA-Z0-9_-]{16,}\b/g, "sk-***MASKED***"],
  [/\b(ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}\b/g, "$1_***MASKED***"],
  [/\bgithub_pat_[a-zA-Z0-9_]{20,}\b/g, "github_pat_***MASKED***"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "AIza***MASKED***"],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1***MASKED***"],
  [/((?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{12,}/gi, "$1***MASKED***"],
];

export function maskSecrets(input) {
  if (typeof input !== "string" || !input) return input;
  let out = input;
  for (const [re, rep] of SECRET_PATTERNS) {
    out = out.replace(re, rep);
  }
  return out;
}

function tryGitText(cwd, args) {
  if (!cwd || !fs.existsSync(cwd)) return "";
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 3000,
    }).trim();
  } catch {
    return "";
  }
}

/**
 * Extract lightweight exported symbols (TS/JS/Go/Python) from a modified source file
 * so the next DSH session knows exact signatures without re-reading the entire repo.
 */
function extractExportedSymbols(absFilePath, maxSymbols = 8) {
  try {
    if (!fs.existsSync(absFilePath)) return [];
    const st = fs.statSync(absFilePath);
    if (!st.isFile() || st.size > 200 * 1024) return [];
    const ext = path.extname(absFilePath).toLowerCase();
    const text = fs.readFileSync(absFilePath, "utf8");
    const lines = text.split(/\r?\n/);
    const symbols = [];

    for (const rawLine of lines) {
      if (symbols.length >= maxSymbols) break;
      const line = rawLine.trim();
      if (!line || line.startsWith("//") || line.startsWith("#") || line.startsWith("*")) continue;

      if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) {
        const m = line.match(
          /^export\s+(?:default\s+)?(?:async\s+)?(function|class|interface|type|const|enum)\s+([A-Za-z0-9_$]+)/
        );
        if (m) symbols.push(`${m[1]} ${m[2]}`);
      } else if (ext === ".go") {
        const mFunc = line.match(/^func\s+(?:\([^)]+\)\s+)?([A-Z][A-Za-z0-9_]*\([^)]*\))/);
        const mType = line.match(/^type\s+([A-Z][A-Za-z0-9_]*)\s+(struct|interface)/);
        if (mFunc) symbols.push(`func ${mFunc[1]}`);
        else if (mType) symbols.push(`type ${mType[1]} ${mType[2]}`);
      } else if (ext === ".py") {
        const m = line.match(/^(?:async\s+)?(def|class)\s+([A-Za-z][A-Za-z0-9_]*)/);
        if (m && !m[2].startsWith("_")) symbols.push(`${m[1]} ${m[2]}`);
      }
    }
    return symbols;
  } catch {
    return [];
  }
}

function normalizeRelPath(filePath, cwd) {
  if (!filePath) return "";
  const clean = String(filePath).trim().replace(/^["']|["']$/g, "");
  if (!cwd) return clean;
  try {
    const abs = path.isAbsolute(clean) ? clean : path.resolve(cwd, clean);
    const rel = path.relative(cwd, abs).replace(/\\/g, "/");
    return rel && !rel.startsWith("..") ? rel : clean;
  } catch {
    return clean;
  }
}

function extractPathFromTool(block, cwd) {
  if (block.locations?.length && block.locations[0]?.path) {
    return normalizeRelPath(block.locations[0].path, cwd);
  }
  if (block.rawInput && typeof block.rawInput === "object") {
    const p = block.rawInput.file_path || block.rawInput.path;
    if (typeof p === "string") return normalizeRelPath(p, cwd);
  }
  const m = String(block.title || "").match(/(?:write|edit|patch|read):\s*(.+)$/i);
  if (m && m[1]) return normalizeRelPath(m[1].replace(/…$/, ""), cwd);
  return "";
}

/**
 * Condense a DSH session (in-memory or on-disk) into an OpenHands-structured Handoff Digest
 * and persist it to `${PLUGIN_DATA}/handoffs/<sessionId>.md`.
 */
export function buildCondensedHandoff({
  sessionId,
  sessionRecord = null,
  trackedRecord = null,
  dataDir = getDataDir(),
  maxChars = 4200,
}) {
  const cwd = sessionRecord?.cwd || trackedRecord?.cwd || "";
  const diskHist =
    !sessionRecord?.turns?.length ? loadDshSessionHistory(sessionId) : null;
  const turns = sessionRecord?.turns?.length
    ? sessionRecord.turns
    : diskHist?.turns || [];
  const usage = sessionRecord?.usage || diskHist?.usage || null;

  // 1. USER_CONTEXT: first prompt + latest follow-up prompt (if multi-turn)
  const firstPrompt = turns[0]?.promptText || trackedRecord?.title || sessionRecord?.title || "";
  const latestPrompt =
    turns.length > 1 ? turns[turns.length - 1]?.promptText || "" : "";

  // 2. Scan tool calls across turns for edited/created files & test runs
  const editedFiles = new Set();
  const testRuns = [];
  const failedRuns = [];

  for (const turn of turns) {
    for (const b of turn.blocks || []) {
      if (b.type !== "tool_call") continue;
      if (b.kind === "edit") {
        const p = extractPathFromTool(b, cwd);
        if (p) editedFiles.add(p);
      } else if (b.kind === "execute") {
        const title = String(b.title || "");
        const isCheck =
          /\b(test|lint|typecheck|tsc|build|check|vitest|jest|pytest|golangci|go test|npm run)\b/i.test(
            title
          );
        const snippet = maskSecrets(
          String(b.contentText || b.rawOutput || "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 220)
        );
        if (b.status === "failed") {
          failedRuns.push({ title: maskSecrets(title.slice(0, 110)), snippet });
        } else if (isCheck) {
          testRuns.push({
            title: maskSecrets(title.slice(0, 110)),
            status: b.status,
            snippet: snippet.slice(0, 140),
          });
        }
      }
    }
  }

  // 3. Git working tree status & diff stat (externalized ground truth!)
  const gitBranch = tryGitText(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const gitHead = tryGitText(cwd, ["rev-parse", "--short", "HEAD"]);
  const gitStatus = tryGitText(cwd, ["status", "--short"]);
  const gitDiffStat = tryGitText(cwd, ["diff", "--stat"]);

  // Merge git modified/untracked files into CODE_STATE file set
  const codeFiles = new Set(editedFiles);
  if (gitStatus) {
    for (const line of gitStatus.split(/\r?\n/)) {
      const m = line.match(/^.{2}\s+(.+)$/);
      if (m && m[1]) {
        const rel = m[1].trim().replace(/^"|"$/g, "");
        if (!rel.includes("node_modules/") && !rel.startsWith("dist/")) {
          codeFiles.add(rel);
        }
      }
    }
  }

  // Extract exported symbols for up to 14 key modified source files
  const codeStateLines = [];
  for (const rel of [...codeFiles].slice(0, 14)) {
    const abs = cwd ? path.resolve(cwd, rel) : rel;
    const syms = extractExportedSymbols(abs, 6);
    codeStateLines.push(
      syms.length > 0 ? `- \`${rel}\`: ${syms.join(", ")}` : `- \`${rel}\``
    );
  }
  if (codeFiles.size > 14) {
    codeStateLines.push(`- … (+${codeFiles.size - 14} more files)`);
  }

  // 4. Last assistant message summary
  let lastAssistantMsg = "";
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const msgs = (turns[i].blocks || [])
      .filter((b) => b.type === "message")
      .map((b) => b.text)
      .join("\n");
    if (msgs.trim()) {
      lastAssistantMsg = maskSecrets(msgs.trim());
      break;
    }
  }
  const completedSummary =
    lastAssistantMsg.length > 1000
      ? `${lastAssistantMsg.slice(0, 1000)}…`
      : lastAssistantMsg;

  const blocked = Array.isArray(sessionRecord?.blockedOperations)
    ? sessionRecord.blockedOperations
    : [];

  const capSection = (str, limit) =>
    str.length > limit ? `${str.slice(0, limit)}…` : str;

  // 5. Assemble OpenHands-style structured handoff markdown with per-section budgets
  // so no critical section (especially VERSION_CONTROL_STATUS) is ever tail-truncated.
  const sections = [];
  sections.push(
    `# DSH Condensed Handoff (${sessionId.slice(0, 8)}${trackedRecord?.taskKey ? ` · ${trackedRecord.taskKey}` : ""})`
  );
  sections.push(
    `USER_CONTEXT:\n${capSection(maskSecrets(firstPrompt), 480)}${latestPrompt ? `\nLatest follow-up: ${capSection(maskSecrets(latestPrompt), 240)}` : ""}`
  );
  if (trackedRecord?.taskKey) {
    sections.push(
      `TASK_TRACKING:\n- Task: ${trackedRecord.taskKey} | Prior session: ${sessionId} | Turns: ${turns.length} | Rev #${trackedRecord.revisionCount || 1}${usage?.used ? ` | Peak context: ${Math.round(usage.used / 1000)}k` : ""}`
    );
  }
  sections.push(
    `COMPLETED:\n${capSection(completedSummary || "(No final assistant summary yet; see CODE_STATE and git status below.)", 800)}`
  );
  sections.push(
    `CODE_STATE (已落盘关键文件与导出签名，无需重写):\n${capSection(codeStateLines.length ? codeStateLines.join("\n") : "- (No modified source files detected)", 1100)}`
  );

  const testLines = [];
  for (const tr of testRuns.slice(-4)) {
    testLines.push(`- [${tr.status}] ${tr.title}${tr.snippet ? ` — ${tr.snippet}` : ""}`);
  }
  for (const fr of failedRuns.slice(-4)) {
    testLines.push(`- [FAILED] ${fr.title}${fr.snippet ? ` => ${fr.snippet}` : ""}`);
  }
  sections.push(
    `TESTS:\n${capSection(testLines.length ? testLines.join("\n") : "- (No test/lint commands recorded yet)", 650)}`
  );

  if (blocked.length > 0 || failedRuns.length > 0) {
    const pendingLines = [];
    for (const b of blocked.slice(-3)) {
      pendingLines.push(`- Blocked high-risk op [${b.rule}]: ${b.title}`);
    }
    for (const fr of failedRuns.slice(-3)) {
      pendingLines.push(`- Unresolved failure: ${fr.title}`);
    }
    sections.push(`PENDING / BLOCKERS:\n${capSection(pendingLines.join("\n"), 450)}`);
  }

  const vcParts = [];
  if (gitBranch || gitHead) vcParts.push(`Branch: ${gitBranch || "unknown"} | HEAD: ${gitHead || "unknown"}`);
  if (gitStatus) {
    const statusLines = gitStatus.split(/\r?\n/).slice(0, 15);
    vcParts.push(`git status:\n${statusLines.join("\n")}${gitStatus.split(/\r?\n/).length > 15 ? "\n…" : ""}`);
  }
  if (gitDiffStat) {
    const statLines = gitDiffStat.split(/\r?\n/).slice(-10);
    vcParts.push(`git diff --stat:\n${statLines.join("\n")}`);
  }
  sections.push(
    `VERSION_CONTROL_STATUS:\n${capSection(vcParts.length ? vcParts.join("\n") : `cwd: ${cwd || "(none)"} (not a git repo)`, 550)}`
  );

  let markdown = sections.join("\n\n");
  if (markdown.length > maxChars) {
    markdown = `${markdown.slice(0, maxChars)}\n\n… (condensed to ${maxChars} chars)`;
  }

  // Persist externalized handoff artifact to disk (OpenHands "state on disk, not in RAM")
  const handoffDir = path.join(dataDir, "handoffs");
  fs.mkdirSync(handoffDir, { recursive: true });
  const safeName = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, "_");
  const handoffFile = path.join(handoffDir, `${safeName}.md`);
  fs.writeFileSync(handoffFile, markdown, "utf8");

  return {
    sessionId,
    handoffFile,
    cwd,
    branch: gitBranch || trackedRecord?.branch || "",
    taskKey: trackedRecord?.taskKey || "",
    turnsCount: turns.length,
    modifiedFilesCount: codeFiles.size,
    failedRunsCount: failedRuns.length,
    peakContextTokens: usage?.used || 0,
    markdown,
  };
}
