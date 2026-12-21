---
name: dsh-canvas
description: Open and drive the built-in DS Harness Canvas (MCP App) backed by local DeepSeek Harness (dsh --profile acp) over ACP stdio. Use whenever opening DS Harness Canvas, delegating coding/testing tasks to local DeepSeek Harness (dsh / DS Harness), monitoring delegated DSH progress, steering off-track or failed runs, or tracing prior DSH sessions for secondary review and follow-up edits.
---

# DS Harness Canvas — 主控派活与零轮询 SOP

Antigravity（主控）通过 ACP stdio 委派本地 `dsh --profile acp`（Worker）执行编码与测试；Canvas 仅展示受管会话。

## 1. 工具边界与护栏

| 工具 | 适用场景 |
| :--- | :--- |
| `dsh_run_task` | 单文件小改、只读分析（`< 2 min` 同步返回，无需看门狗） |
| `open_dsh_canvas` | 多文件改动、含测试/构建（`≥ 2 min` 异步派发，默认 `reasoningEffort: "high"`，返回 `sessionId`） |
| `watch-session.mjs` | 后台零 Token 看门狗（异步派发后**默认等待方式**，替代短间隔 `schedule` 轮询） |
| `dsh_session_status` | 只读查进度/报错/上下文水位（手动复核或受限环境兜底） |
| `dsh_steer_session` | `session/cancel` 并在原 `sessionId` 注入纠偏指令 |
| `dsh_condense_handoff` | 零 Token 浓缩长会话（提导出签名 + `git diff --stat` + 报错）并可选拉起干净新会话 |
| `dsh_find_sessions` | 找回历史受管 `sessionId` 用于复查/打回 |

**核心护栏**：
- **安全熔断**：权限默认自动放行，但 MCP 层硬拦截高危删除、`git reset/clean/commit/push`、提权/全局安装、`mklink`/symlink 与远程管道执行；写越界靠 Prompt 目录约束 + 验收 `git status` 兜底。
- **质量与省额度**：Worker 保持 `reasoningEffort: "high"`（不降档），每会话聚焦单个清晰切片；DS 运行期间主控不并发改同批文件、不提交 Git；脚手架依赖尽量预先明确或装好。

## 2. 派活 Prompt 骨架

固定结构：`Role → 仓库与必读清单 → 任务范围 → 重要约束`。

```markdown
你是本项目的 <Role>，请按设计文档完成 <需求/切片> 的编码与测试：
- 仓库与分支：<绝对路径>（<branch>）；仅读：<必读文档/源码/设计图>
- 已落盘复用摘要（换窗接力时附 10 行关键导出签名，无则省略）：<摘要>

任务范围：
1. 新建/修改 <文件>：<职责、公开签名、边界条件>
2. 测试：<正向、异常、边界、并发场景>

重要约束：
- 仅修改 <允许目录>，禁止触碰 <禁止范围>；禁止破坏性命令、symlink/junction 与 `git commit/push`。
- Web/全栈任务：用 `playwright-cli` 探路后固化为真实 Playwright Test（`*.e2e.spec.ts`，严禁 `page.route`/`playwright-cli route` 与 `.skip`/`.only`），跑通 `verify-e2e.ps1 -PlaywrightCmd ... -FailOnMock -FailOnSkip -RequireTests`。
- 完成后运行 <验证命令> 全绿，简报改动文件、核心实现与验证摘要。
```

## 3. 零 Token 后台看门狗（异步派发后立即启动）

拿到 `open_dsh_canvas` 返回的 `sessionId` 后，立刻用 `run_command`（`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 420`）挂看门狗并结束本轮等待唤醒：

```powershell
node "$env:USERPROFILE\.gemini\config\plugins\dsh-canvas\scripts\watch-session.mjs" --session "<sessionId>" --max-wait 360 --stall-sec 150 --ctx-warn 250000
```

| `event` | 触发条件 | 主控动作 |
| :--- | :--- | :--- |
| `completed` | 本轮完成（已附 `finalMessage` + 最近 `evidence.json` 摘要） | 进入第 5 节白盒验收 |
| `blocked_operation` | 命中高危命令熔断 | 用模板 A 调 `dsh_steer_session` 给合规替代方案 |
| `e2e_violation` | 命中 E2E 违规旁路（`playwright-cli route` / `-SkipMockScan`） | 用模板 A 叫停并要求真实服务 + Playwright Test |
| `repeated_failure` | 本轮新增 `≥ 2` 次工具失败 | 看 `recentFailedTools`，用模板 A 纠偏 |
| `stalled` | `150s` 无进展，或 Playwright/E2E 命令挂起 `≥ 120s` | `dsh_session_status` 复核后用模板 A 纠偏或模板 C 止损 |
| `awaiting_permission` | 手动审批模式下待确认 | 提醒用户在 Canvas 面板审批 |
| `error` | 回合报错或 ACP 断开 | 按模板 C 续跑、浓缩换窗或主控接管 |
| `max_wait_reached` | 平稳运行满 6 分钟心跳 | 健康推进则重挂看门狗，否则纠偏/止损 |

（仅在无法运行 `run_command` 时退回 `schedule` 90–150s + `dsh_session_status`。）

## 4. 纠偏、打回与 250k 止损模板

- `usage.used < 200k`：优先同 `sessionId` 续接（`mode: "fix"` / `"review"`），复用 KV Cache。
- `usage.used ≥ 250k` 或同会话打回 `≥ 2` 次仍失败：**立即止损**，按模板 C 浓缩换窗或主控接管。

**模板 A — 运行中纠偏（`dsh_steer_session`）**：
```markdown
架构师纠偏：立即停止 <错误尝试> 并清理脏改动。
根因：<一句话>；合规做法：<精确路径与方案>（目录红线与禁 commit 不变）。
继续完成：<清单>，跑通 <验证命令> 后简报。
```

**模板 B — 验收失败定点打回（`< 250k`，原 `sessionId` + `mode: "fix"`）**：
```markdown
验收未通过，请定点修复（勿重写已通过部分，禁 commit）：
1. [<文件:行号/测试名>]：<缺陷> → 期望：<要求>
修复后复跑 `<失败命令>` 与 `<全量命令>` 汇报。
```

**模板 C — 中断 / 止损交接**：
1. 首次中断且 `< 250k`：`git status --short` 盘点后用同 `sessionId` + `mode: "continue"` 续跑剩余项。
2. 触发止损（`≥ 250k` 或打回 `≥ 2` 次）：调 `dsh_condense_handoff({ sessionId, spawnNextSession: true, nextTaskPrompt, conversationId, taskKey })` 零 Token 换窗接力；若仅剩 1–2 个小问题由主控直接收尾。

## 5. L2 白盒验收与提交

1. 审 `git status --short` / `git diff`（核查越界改动、新增 `*.e2e.spec.ts` 断言、Mock/Skip 扫描与 `GateScriptModified`），必要时补 codegen。
2. **主控亲自跑 1 次验证命令 / `verify-e2e.ps1`**（0 AGY 浏览器子 Agent 额度），核对 `summary.md`、`WorkspaceHash`、Playwright `total > 0` 与 1–2 张静态截图（深度排障可交由用户 `npx playwright show-trace` 回放）。
3. 全部通过后由主控执行 `git commit`（一需求一提交），汇报 commit hash 与验证摘要。
