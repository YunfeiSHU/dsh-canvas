import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { AcpBridge } from "./acp-bridge.mjs";
import { loadSettings } from "./state-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = "ui://dsh-canvas/app.html";
const DEFAULT_HTML_PATH = path.resolve(__dirname, "..", "dist", "canvas.html");

const bridge = new AcpBridge();

const server = new McpServer({
  name: "dsh-canvas",
  version: "0.2.0",
});

function readCanvasHtml() {
  const htmlPath = process.env.DSH_CANVAS_HTML || DEFAULT_HTML_PATH;
  if (!fs.existsSync(htmlPath)) {
    return `<!doctype html><html><body style="font-family:sans-serif;padding:16px">
      <h3>DS Harness Canvas UI not built</h3>
      <p>Missing file: <code>${htmlPath}</code>. Run <code>npm run build:ui</code> in the plugin directory.</p>
    </body></html>`;
  }
  return fs.readFileSync(htmlPath, "utf8");
}

function appOk(data, textSummary = "ok") {
  return {
    content: [{ type: "text", text: textSummary }],
    structuredContent: data,
  };
}

function appErr(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    structuredContent: {
      error: message,
      snapshot: bridge.getSnapshot(),
    },
  };
}

// Register the MCP App HTML resource
registerAppResource(
  server,
  "DS Harness Canvas",
  APP_URI,
  {
    description:
      "Interactive Antigravity Canvas connected to local DeepSeek Harness (dsh --profile acp) over ACP stdio.",
    mimeType: RESOURCE_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: readCanvasHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  })
);

// Primary UI Entrypoint Tool (Side Pane + Global Sidebar + Inline)
registerAppTool(
  server,
  "open_dsh_canvas",
  {
    title: "DS Harness Canvas",
    description:
      "Open the built-in DS Harness Canvas connected to local DeepSeek Harness (dsh --profile acp) over ACP stdio. Supports automatic session tracing back to prior project/task sessions for follow-up review or edits.",
    inputSchema: {
      cwd: z
        .string()
        .optional()
        .describe("Optional project or working directory path."),
      sessionId: z
        .string()
        .optional()
        .describe("Explicit DSH sessionId to open/resume and continue."),
      conversationId: z
        .string()
        .optional()
        .describe("Current Antigravity conversation ID for per_task session tracking."),
      taskKey: z
        .string()
        .optional()
        .describe("Optional logical task key (e.g. 'REQ-2.2') for precise follow-up tracing."),
      mode: z
        .enum(["auto", "new", "continue", "review", "fix"])
        .optional()
        .describe("Use 'review', 'fix', or 'continue' to trace and resume the prior DSH session automatically; 'new' to force a fresh session."),
      newSession: z
        .boolean()
        .optional()
        .describe("Shorthand to force creating a brand-new session."),
      initialPrompt: z
        .string()
        .optional()
        .describe("Optional prompt to dispatch immediately to local dsh."),
      reasoningEffort: z
        .enum(["off", "low", "high", "max"])
        .optional()
        .describe("Optional reasoning effort override before dispatching initialPrompt (defaults to 'high' for full worker quality)."),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          {
            type: "aux_pane",
            title: "DS Harness Canvas",
            hideFloatingComposer: true,
          },
          {
            type: "global",
            title: "DS Harness Canvas",
          },
        ],
      },
    },
  },
  async ({
    cwd,
    sessionId,
    conversationId,
    taskKey,
    mode,
    newSession,
    initialPrompt,
    reasoningEffort,
  } = {}) => {
    let traceNote = "";
    try {
      await bridge.ensureConnected();
      const hasExplicitTarget = Boolean(
        cwd || sessionId || conversationId || taskKey || mode || newSession || initialPrompt
      );
      if (hasExplicitTarget) {
        const resolved = await bridge.resolveOrCreateSession({
          sessionId,
          cwd,
          conversationId,
          taskKey,
          mode: mode || "auto",
          newSession: Boolean(newSession),
        });
        traceNote = resolved.traced
          ? `traced prior session (${resolved.traceReason})`
          : `new session (${resolved.traceReason})`;
        if (initialPrompt && initialPrompt.trim()) {
          const targetEffort =
            reasoningEffort || loadSettings().defaultDelegationReasoningEffort || "high";
          try {
            await bridge.setConfigOption({
              sessionId: resolved.session.sessionId,
              configId: "reasoning_effort",
              value: targetEffort,
            });
            traceNote += `; effort=${targetEffort}`;
          } catch {
            // Non-fatal if model ignores reasoning_effort
          }
          await bridge.startPrompt({
            sessionId: resolved.session.sessionId,
            text: initialPrompt.trim(),
            wait: false,
            conversationId,
            taskKey,
            action:
              mode === "review" || mode === "fix" ? mode : "delegate",
          });
        }
      } else if (!bridge.activeSessionId) {
        await bridge.refreshRemoteSessions();
      }
    } catch {
      // Surface connection error gracefully inside the Canvas UI
    }

    const snapshot = bridge.getSnapshot();
    const active = snapshot.activeSession;
    const statusText =
      snapshot.connection.status === "connected"
        ? `DS Harness Canvas ready (${snapshot.connection.agentInfo?.name || "dsh"} v${snapshot.connection.agentInfo?.version || "?"}; sessionId=${active ? active.sessionId : "none"}${active ? ` [${active.groupName}${active.branch ? `/${active.branch}` : ""}]` : ""}${traceNote ? `; ${traceNote}` : ""}).`
        : `DS Harness Canvas opened, ACP status: ${snapshot.connection.status}${snapshot.connection.lastError ? ` (${snapshot.connection.lastError})` : ""}.`;

    return appOk(snapshot, statusText);
  }
);

// Model-callable synchronous task runner with full prior-session tracing
server.registerTool(
  "dsh_run_task",
  {
    title: "Run or Follow Up Task in Local DS Harness (ACP)",
    description:
      "Delegate a task, secondary review, or follow-up edit to local DeepSeek Harness (dsh --profile acp) over ACP and wait for completion. Automatically traces and resumes the matching prior DSH session when mode is 'review', 'fix', 'continue', or under per_task/per_branch policy.",
    inputSchema: {
      prompt: z.string().describe("Prompt text to send to local DeepSeek Harness."),
      cwd: z
        .string()
        .optional()
        .describe("Project or working directory path (used for workspace grouping and session tracing)."),
      sessionId: z
        .string()
        .optional()
        .describe("Explicit prior DSH sessionId to resume and continue."),
      conversationId: z
        .string()
        .optional()
        .describe("Current Antigravity conversation ID for per_task isolation and follow-up tracing."),
      taskKey: z
        .string()
        .optional()
        .describe("Optional task identifier (e.g. 'REQ-2.2') to bind follow-up checks to the same session."),
      mode: z
        .enum(["auto", "new", "continue", "review", "fix"])
        .optional()
        .describe("Use 'review' or 'fix' for secondary inspection/edits so the prior session is traced and resumed automatically."),
      newSession: z
        .boolean()
        .optional()
        .describe("Force a brand-new session instead of reusing a bound one."),
      reasoningEffort: z
        .enum(["off", "low", "high", "max"])
        .optional()
        .describe("Optional reasoning effort override before sending the prompt."),
      timeoutMs: z
        .number()
        .int()
        .min(5000)
        .max(600000)
        .optional()
        .describe("Optional synchronous wait limit in ms (default 240000). If exceeded, returns cleanly with sessionId so work continues in Canvas."),
    },
  },
  async ({
    prompt,
    cwd,
    sessionId,
    conversationId,
    taskKey,
    mode = "auto",
    newSession = false,
    reasoningEffort,
    timeoutMs = 240000,
  }) => {
    try {
      const resolved = await bridge.resolveOrCreateSession({
        sessionId,
        cwd,
        conversationId,
        taskKey,
        mode,
        newSession,
      });
      const sid = resolved.session.sessionId;
      const targetEffort =
        reasoningEffort || loadSettings().defaultDelegationReasoningEffort || "high";
      try {
        await bridge.setConfigOption({
          sessionId: sid,
          configId: "reasoning_effort",
          value: targetEffort,
        });
      } catch {
        // Ignore if unsupported
      }
      const action = mode === "review" || mode === "fix" ? mode : "delegate";
      const res = await bridge.startPrompt({
        sessionId: sid,
        text: prompt,
        wait: true,
        timeoutMs,
        conversationId,
        taskKey,
        action,
      });
      const snap = bridge.getSnapshot(sid);
      const active = snap.activeSession;
      const metaHeader = `[dsh session=${sid.slice(0, 8)} | group=${active?.groupName || "No workspace"}${active?.branch ? ` (${active.branch})` : ""} | ${resolved.traced ? `traced:${resolved.traceReason}` : "new"} | rev=#${active?.tracked?.revisionCount || 1}${res.timedOut ? ` | status=${res.stopReason}` : ""}]`;
      const bodyText = res.timedOut
        ? `${res.awaitingPermission ? "DSH is currently waiting for a tool permission approval in DS Harness Canvas. Please approve/reject in the Canvas pane." : "DSH is still running in the background inside DS Harness Canvas."} Partial output so far:\n\n${res.text || "(none yet)"}`
        : res.text || `(dsh finished with stopReason=${res.stopReason})`;
      return appOk(
        {
          sessionId: sid,
          traced: resolved.traced,
          traceReason: resolved.traceReason,
          groupName: active?.groupName || "No workspace",
          category: active?.category || "general",
          branch: active?.branch || "",
          revisionCount: active?.tracked?.revisionCount || 1,
          turnId: res.turnId,
          stopReason: res.stopReason,
          timedOut: Boolean(res.timedOut),
          awaitingPermission: Boolean(res.awaitingPermission),
          text: res.text,
        },
        `${metaHeader}\n\n${bodyText}`
      );
    } catch (err) {
      return appErr(err);
    }
  }
);

// Model-callable read-only progress monitor for async delegated DSH sessions
server.registerTool(
  "dsh_session_status",
  {
    title: "Inspect Local DS Harness Session Progress",
    description:
      "Read-only status & progress check for a local DS Harness (ACP) session dispatched asynchronously via open_dsh_canvas. Returns current status (running / awaiting_permission / idle), elapsed time, active & recent tool calls, pending permission prompts, context usage, and final completion report when finished.",
    inputSchema: {
      sessionId: z
        .string()
        .optional()
        .describe("Full DSH sessionId to inspect (defaults to currently active session)."),
      includeRecentTools: z
        .number()
        .int()
        .min(1)
        .max(25)
        .optional()
        .describe("Number of recent tool calls to include in progress summary (default 8)."),
      includeFinalMessage: z
        .boolean()
        .optional()
        .describe("Include latest assistant message text / completion report (default true when idle, omitted while running unless needed)."),
      maxMessageChars: z
        .number()
        .int()
        .min(500)
        .max(16000)
        .optional()
        .describe("Max chars of finalMessage to include (default 4000 to keep master context lean)."),
    },
  },
  async ({ sessionId, includeRecentTools = 8, includeFinalMessage = true, maxMessageChars = 4000 } = {}) => {
    try {
      const info = bridge.getSessionStatus(sessionId, {
        includeRecentTools,
        includeFinalMessage,
        maxMessageChars,
      });

      if (!info.found) {
        return appOk(info, info.note);
      }

      const lines = [
        `Session: ${info.sessionId} [${info.groupName}${info.branch ? `/${info.branch}` : ""}${info.taskKey ? ` · ${info.taskKey}` : ""} · Rev #${info.revisionCount}]`,
        `Status: ${info.status} | Next: ${info.recommendedNextAction}${info.latestTurn ? ` | Turn #${info.latestTurn.turnIndex} (${info.latestTurn.elapsedSec}s${info.latestTurn.stopReason ? `, stop=${info.latestTurn.stopReason}` : ""})` : ""}`,
        `Progress: ${info.progress.thoughtCount} thoughts, ${info.progress.toolCallCount} tools (${info.progress.completedToolCalls} ok, ${info.progress.failedToolCalls} failed)${info.usage?.size ? ` | Context: ${info.usage.used}/${info.usage.size}${info.contextBudgetAlert ? " [OVER_250K_BUDGET]" : ""}` : ""}`,
      ];

      if (info.progress.runningToolCall) {
        lines.push(`Running tool: ${info.progress.runningToolCall.title} (${info.progress.runningToolCall.status})`);
      }
      if (info.progress.recentTools.length > 0) {
        lines.push(
          `Recent tools:\n${info.progress.recentTools.map((t) => `  - [${t.status}] ${t.title}`).join("\n")}`
        );
      }
      if (info.progress.recentFailedTools?.length > 0) {
        lines.push(
          `Recent failed tools:\n${info.progress.recentFailedTools.map((t) => `  - ${t.title}${t.snippet ? ` => ${t.snippet}` : ""}`).join("\n")}`
        );
      }
      if (info.blockedOperations?.length > 0) {
        lines.push(
          `Blocked high-risk operations (auto-rejected by circuit breaker):\n${info.blockedOperations.map((b) => `  - [${b.rule}] ${b.title}`).join("\n")}`
        );
      }
      if (info.pendingPermissions.length > 0) {
        lines.push(
          `Pending permissions (user action required in DS Harness Canvas):\n${info.pendingPermissions.map((p) => `  - #${p.requestId}: ${p.title} (${p.options.map((o) => o.name).join(" / ")})`).join("\n")}`
        );
      }
      if (info.latestTurn?.error) {
        lines.push(`Error: ${info.latestTurn.error}`);
      }
      if (includeFinalMessage && info.finalMessage) {
        lines.push(`\nAssistant output:\n${info.finalMessage}`);
      }

      return appOk(info, lines.join("\n"));
    } catch (err) {
      return appErr(err);
    }
  }
);

// Model-callable mid-flight steering / correction tool (cancel off-track turn + inject architect correction on same session)
server.registerTool(
  "dsh_steer_session",
  {
    title: "Cancel & Steer Local DS Harness Session",
    description:
      "Mid-flight course correction for a running or stalled DSH session: sends ACP session/cancel if a turn is currently running, waits briefly for it to settle, and immediately dispatches a corrective architect instruction or fix prompt on the SAME sessionId.",
    inputSchema: {
      sessionId: z
        .string()
        .describe("Exact DSH sessionId to steer/correct."),
      prompt: z
        .string()
        .describe("Corrective architect instruction or failure-recovery prompt."),
      cwd: z
        .string()
        .optional()
        .describe("Project directory path if resuming a disk session."),
      conversationId: z
        .string()
        .optional()
        .describe("Current Antigravity conversation ID."),
      taskKey: z
        .string()
        .optional()
        .describe("Task key for tracking."),
      action: z
        .enum(["fix", "review"])
        .optional()
        .describe("Tracking action tag (default 'fix')."),
      reasoningEffort: z
        .enum(["off", "low", "high", "max"])
        .optional()
        .describe("Optional reasoning effort override before steering."),
    },
  },
  async ({ sessionId, prompt, cwd, conversationId, taskKey, action = "fix", reasoningEffort }) => {
    try {
      if (reasoningEffort) {
        try {
          await bridge.setConfigOption({
            sessionId,
            configId: "reasoning_effort",
            value: reasoningEffort,
          });
        } catch {}
      }
      const res = await bridge.steerSession({
        sessionId,
        text: prompt,
        cwd,
        conversationId,
        taskKey,
        action,
      });
      return appOk(
        res,
        `Steered DSH session ${res.sessionId} (cancelledPrevious=${res.cancelledActiveTurn}, turnId=${res.turnId}).`
      );
    } catch (err) {
      return appErr(err);
    }
  }
);

// Model + App tool: OpenHands-structured zero-token session condenser & disk handoff
server.registerTool(
  "dsh_condense_handoff",
  {
    title: "Condense DSH Session Handoff (Zero-Token)",
    description:
      "Condense a DSH session into an OpenHands-structured handoff digest (USER_CONTEXT, COMPLETED, CODE_STATE with exported signatures, TESTS, PENDING, VERSION_CONTROL_STATUS) in pure Node (< 100ms, 0 LLM tokens) and persist it to disk. Optionally spawns a fresh clean DSH session seeded with this handoff + nextTaskPrompt.",
    inputSchema: {
      sessionId: z
        .string()
        .optional()
        .describe("Source DSH sessionId to condense (defaults to active session)."),
      maxChars: z
        .number()
        .int()
        .min(1000)
        .max(12000)
        .optional()
        .describe("Maximum digest length in chars (default 4200)."),
      spawnNextSession: z
        .boolean()
        .optional()
        .describe("If true, immediately creates a fresh new DSH session seeded with the condensed handoff."),
      nextTaskPrompt: z
        .string()
        .optional()
        .describe("Focused instructions for the next slice when spawnNextSession is true."),
      conversationId: z.string().optional(),
      taskKey: z.string().optional(),
      reasoningEffort: z.enum(["off", "low", "high", "max"]).optional(),
    },
  },
  async ({
    sessionId,
    maxChars = 4200,
    spawnNextSession = false,
    nextTaskPrompt = "",
    conversationId = "",
    taskKey = "",
    reasoningEffort,
  } = {}) => {
    try {
      const digest = bridge.condenseSessionHandoff({ sessionId, maxChars });
      let nextSessionId = null;

      if (spawnNextSession) {
        const created = await bridge.createSession({
          cwd: digest.cwd || undefined,
          conversationId,
          taskKey: taskKey || (digest.taskKey ? `${digest.taskKey}-next` : ""),
          action: "delegate",
        });
        nextSessionId = created.sessionId;
        const targetEffort =
          reasoningEffort || loadSettings().defaultDelegationReasoningEffort || "high";
        try {
          await bridge.setConfigOption({
            sessionId: nextSessionId,
            configId: "reasoning_effort",
            value: targetEffort,
          });
        } catch {}

        if (nextTaskPrompt && nextTaskPrompt.trim()) {
          const handoffPrompt = [
            "以下是前序会话的精简交接摘要（已落盘文件与导出签名无需重写，仅按需读取直接相关文件，不要全仓扫描）：",
            "",
            digest.markdown,
            "",
            "本轮接力任务：",
            nextTaskPrompt.trim(),
          ].join("\n");

          await bridge.startPrompt({
            sessionId: nextSessionId,
            text: handoffPrompt,
            wait: false,
            conversationId,
            taskKey: taskKey || digest.taskKey || "",
            action: "delegate",
          });
        }
      }

      const summaryText = nextSessionId
        ? `Condensed session ${digest.sessionId.slice(0, 8)} -> ${digest.handoffFile} and spawned fresh sessionId=${nextSessionId}.\n\n${digest.markdown}`
        : `Condensed session ${digest.sessionId.slice(0, 8)} -> ${digest.handoffFile} (${digest.modifiedFilesCount} files, ${digest.turnsCount} turns, peakCtx=${Math.round(digest.peakContextTokens / 1000)}k).\n\n${digest.markdown}`;

      return appOk(
        {
          ...digest,
          nextSessionId,
          snapshot: spawnNextSession ? bridge.getSnapshot(nextSessionId) : undefined,
        },
        summaryText
      );
    } catch (err) {
      return appErr(err);
    }
  }
);

// Model + App tool to search & trace prior DSH sessions across projects or general chats
server.registerTool(
  "dsh_find_sessions",
  {
    title: "Find Prior Local DS Harness Sessions",
    description:
      "Search and list prior DeepSeek Harness (dsh) sessions grouped by project workspace or general chat ('No workspace'), including synced titles, branches, and tracking metadata. Use before a secondary review or modification to locate the exact prior sessionId.",
    inputSchema: {
      cwd: z
        .string()
        .optional()
        .describe("Filter to sessions belonging to this project/directory."),
      query: z
        .string()
        .optional()
        .describe("Optional keyword matching conversation title, prompt preview, project name, branch, or taskKey."),
      category: z
        .enum(["all", "project", "general"])
        .optional()
        .describe("Filter by 'project' workspaces or 'general' (No workspace) chats."),
      conversationId: z
        .string()
        .optional()
        .describe("Prefer sessions previously tracked from this Antigravity conversation ID."),
      includeBlank: z
        .boolean()
        .optional()
        .describe("Include empty sessions with no prompt (default false)."),
      includeExternal: z
        .boolean()
        .optional()
        .describe("Include external non-Antigravity DSH sessions (default false; only searches Antigravity-managed sessions)."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max results to return (default 15)."),
    },
  },
  async ({ cwd, query, category = "all", conversationId, includeBlank = false, includeExternal = false, limit = 15 } = {}) => {
    try {
      const items = await bridge.findSessions({
        cwd,
        query,
        category,
        conversationId,
        includeBlank,
        includeExternal,
        limit,
      });
      const lines = items.map(
        (s) =>
          `- ${s.sessionId} | [${s.category === "project" ? s.groupName : "No workspace"}${s.branch ? `/${s.branch}` : ""}] ${s.title || "(blank)"}${s.tracked?.revisionCount ? ` (rev #${s.tracked.revisionCount})` : ""}${s.updatedAt ? ` · ${s.updatedAt}` : ""}`
      );
      return appOk(
        { count: items.length, sessions: items },
        items.length
          ? `Found ${items.length} DSH session(s):\n${lines.join("\n")}`
          : "No matching DSH sessions found."
      );
    } catch (err) {
      return appErr(err);
    }
  }
);

// --- App-only tools (hidden from model, callable only by the Canvas UI) ---
const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

server.registerTool(
  "dsh_get_state",
  {
    title: "Get Canvas State",
    description: "Fetch the current ACP bridge and session state.",
    inputSchema: {
      sessionId: z.string().optional(),
      autoConnect: z.boolean().optional(),
      sinceGroupsRevision: z.number().int().nonnegative().optional(),
      includeLogs: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ sessionId, autoConnect, sinceGroupsRevision = 0, includeLogs = false } = {}) => {
    if (autoConnect && bridge.status === "disconnected") {
      try {
        await bridge.ensureConnected();
        await bridge.refreshRemoteSessions();
      } catch {
        // Error captured in snapshot.connection.lastError
      }
    }
    return appOk(
      bridge.getSnapshot(sessionId, { sinceGroupsRevision, includeLogs })
    );
  }
);

server.registerTool(
  "dsh_poll_state",
  {
    title: "Long-Poll Canvas State",
    description: "Wait until relevant state advances or timeout, then return incremental snapshot.",
    inputSchema: {
      sinceRevision: z.number().int().nonnegative(),
      sinceGroupsRevision: z.number().int().nonnegative().optional(),
      sinceActiveSessionId: z.string().optional(),
      sinceActiveSessionRevision: z.number().int().nonnegative().optional(),
      includeLogs: z.boolean().optional(),
      timeoutMs: z.number().int().min(100).max(8000).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({
    sinceRevision,
    sinceGroupsRevision = 0,
    sinceActiveSessionId = null,
    sinceActiveSessionRevision = 0,
    includeLogs = false,
    timeoutMs = 1500,
  }) => {
    await bridge.waitForRevision(sinceRevision, timeoutMs, {
      watchedSessionId: sinceActiveSessionId,
      sinceGroupsRevision,
      sinceActiveSessionRevision,
    });
    // Always follow bridge.activeSessionId — never let a stale poll revert an active session switch!
    return appOk(
      bridge.getSnapshot(null, {
        sinceGroupsRevision,
        sinceActiveSessionId,
        sinceActiveSessionRevision,
        includeLogs,
      })
    );
  }
);

server.registerTool(
  "dsh_reconnect",
  {
    title: "Reconnect ACP",
    description: "Restart local dsh --profile acp subprocess and re-handshake.",
    inputSchema: {
      cwd: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cwd } = {}) => {
    try {
      await bridge.reconnect();
      await bridge.refreshRemoteSessions();
      if (!bridge.activeSessionId && cwd) {
        await bridge.createSession({ cwd });
      }
      return appOk(bridge.getSnapshot(), "reconnected");
    } catch (err) {
      return appErr(err);
    }
  }
);

server.registerTool(
  "dsh_new_session",
  {
    title: "Create ACP Session",
    description: "Create a new session/new on local dsh ACP.",
    inputSchema: {
      cwd: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cwd } = {}) => {
    try {
      const session = await bridge.createSession({ cwd, action: "manual" });
      return appOk(bridge.getSnapshot(session.sessionId), `created ${session.sessionId}`);
    } catch (err) {
      return appErr(err);
    }
  }
);

server.registerTool(
  "dsh_select_session",
  {
    title: "Select Active Session",
    description: "Switch active session in Canvas instantly from memory or disk.",
    inputSchema: {
      sessionId: z.string(),
      cwd: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ sessionId, cwd }) => {
    if (bridge.sessions.has(sessionId)) {
      bridge.selectSession(sessionId);
    } else {
      bridge.openSessionInstant({ sessionId, cwd });
    }
    return appOk(bridge.getSnapshot(sessionId));
  }
);

server.registerTool(
  "dsh_resume_session",
  {
    title: "Resume Remote ACP Session",
    description: "Open a previous dsh session instantly from disk and resume ACP in background.",
    inputSchema: {
      sessionId: z.string(),
      cwd: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ sessionId, cwd }) => {
    try {
      await bridge.resumeSession({ sessionId, cwd, action: "resume", blockingAcp: false });
      return appOk(bridge.getSnapshot(sessionId), `resumed ${sessionId}`);
    } catch (err) {
      return appErr(err);
    }
  }
);

server.registerTool(
  "dsh_close_session",
  {
    title: "Close ACP Session",
    description: "Close an ACP session via session/close.",
    inputSchema: {
      sessionId: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ sessionId }) => {
    try {
      await bridge.closeSession(sessionId);
      return appOk(bridge.getSnapshot(), `closed ${sessionId}`);
    } catch (err) {
      return appErr(err);
    }
  }
);

server.registerTool(
  "dsh_refresh_sessions",
  {
    title: "Refresh Remote Sessions",
    description: "List existing dsh sessions via session/list.",
    inputSchema: {
      cwd: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cwd } = {}) => {
    try {
      await bridge.ensureConnected();
      await bridge.refreshRemoteSessions(cwd);
      return appOk(bridge.getSnapshot());
    } catch (err) {
      return appErr(err);
    }
  }
);

server.registerTool(
  "dsh_set_config",
  {
    title: "Set ACP Session Config",
    description: "Update a dsh session configOption (e.g. model, reasoning_effort).",
    inputSchema: {
      sessionId: z.string(),
      configId: z.string(),
      value: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ sessionId, configId, value }) => {
    try {
      await bridge.setConfigOption({ sessionId, configId, value });
      return appOk(bridge.getSnapshot(sessionId));
    } catch (err) {
      return appErr(err);
    }
  }
);

server.registerTool(
  "dsh_send_prompt",
  {
    title: "Send Prompt to Local dsh ACP",
    description: "Start an asynchronous session/prompt turn in dsh.",
    inputSchema: {
      sessionId: z.string().optional(),
      text: z.string(),
      action: z.enum(["manual", "review", "fix"]).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ sessionId, text, action = "manual" }) => {
    try {
      const started = await bridge.startPrompt({
        sessionId,
        text,
        wait: false,
        action,
      });
      return appOk(bridge.getSnapshot(started.sessionId), `started ${started.turnId}`);
    } catch (err) {
      return appErr(err);
    }
  }
);

server.registerTool(
  "dsh_cancel_turn",
  {
    title: "Cancel Running Turn",
    description: "Send session/cancel notification to local dsh ACP.",
    inputSchema: {
      sessionId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ sessionId } = {}) => {
    bridge.cancelTurn(sessionId);
    return appOk(bridge.getSnapshot(sessionId), "cancel requested");
  }
);

server.registerTool(
  "dsh_respond_permission",
  {
    title: "Respond to ACP Permission Request",
    description: "Approve or cancel a pending session/request_permission from dsh.",
    inputSchema: {
      requestId: z.string(),
      optionId: z.string().optional(),
      cancelled: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ requestId, optionId, cancelled = false }) => {
    try {
      bridge.respondPermission(requestId, { optionId, cancelled });
      return appOk(bridge.getSnapshot(), `permission ${requestId} handled`);
    } catch (err) {
      return appErr(err);
    }
  }
);

server.registerTool(
  "dsh_update_settings",
  {
    title: "Update Canvas Settings",
    description: "Persist sessionReusePolicy, hideBlankHistory, autoApprovePermissions, or onlyManagedSessions settings.",
    inputSchema: {
      sessionReusePolicy: z.enum(["per_task", "per_branch", "always_new"]).optional(),
      hideBlankHistory: z.boolean().optional(),
      autoApprovePermissions: z.boolean().optional(),
      onlyManagedSessions: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({
    sessionReusePolicy,
    hideBlankHistory,
    autoApprovePermissions,
    onlyManagedSessions,
  } = {}) => {
    bridge.updateSettings({
      sessionReusePolicy,
      hideBlankHistory,
      autoApprovePermissions,
      onlyManagedSessions,
    });
    return appOk(bridge.getSnapshot(), "settings updated");
  }
);

server.registerTool(
  "dsh_toggle_pin",
  {
    title: "Toggle Pin on Session",
    description: "Pin or unpin a DSH session in the sidebar.",
    inputSchema: {
      sessionId: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ sessionId }) => {
    const res = bridge.togglePin(sessionId);
    return appOk(bridge.getSnapshot(), res.pinned ? "pinned" : "unpinned");
  }
);

server.registerTool(
  "dsh_unbind_session",
  {
    title: "Unbind Session Tracking",
    description: "Unbind task/project tracking mappings from a session so future delegations start fresh.",
    inputSchema: {
      sessionId: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ sessionId }) => {
    bridge.unbindTracking(sessionId);
    return appOk(bridge.getSnapshot(), "unbound");
  }
);

async function cleanup() {
  await bridge.disconnect();
}

process.on("SIGINT", async () => {
  await cleanup();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  await cleanup();
  process.exit(0);
});

process.stdin.on("close", async () => {
  await cleanup();
  process.exit(0);
});

const transport = new StdioServerTransport();
await server.connect(transport);
