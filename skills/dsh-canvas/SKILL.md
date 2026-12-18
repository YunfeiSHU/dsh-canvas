---
name: dsh-canvas
description: Open and drive the built-in DS Harness Canvas (MCP App) backed by local DeepSeek Harness (dsh --profile acp) over ACP stdio. Use whenever opening DS Harness Canvas, delegating coding/testing tasks to local DeepSeek Harness (dsh / DS Harness), monitoring delegated DSH progress, steering off-track or failed runs, or tracing prior DSH sessions for secondary review and follow-up edits.
---

# DS Harness Canvas — 主控派活 / 零轮询监控 / 交接护栏 SOP

Antigravity（**主控**）通过 ACP stdio 把任务委派给本地 DeepSeek Harness（`dsh --profile acp`，**执行者**）。Canvas 仅加载主控管理的会话；工具权限默认自动放行，但受「安全底线」熔断约束。

## 0. 安全底线（高危操作熔断）

自动放行 ≠ 无限制。MCP 层对以下操作**自动拒绝**并写入 `blockedOperations`：

| 类别 | 拦截规则 |
| :--- | :--- |
| 破坏性删除 | `rm -rf`、`Remove-Item -Recurse -Force`、`rmdir /s`、`del /s /f /q`、`format <盘符>:` |
| Git 破坏与越权 | `git reset --hard`、`git clean -f`、`git checkout .`、`git commit`、`git push` |
| 提权与全局变更 | `sudo`、`npm i -g`、`pip install --user`、`reg add/delete`、`setx` |
| 绕过约束 | `mklink`、symlink / junction、`curl ... \| sh`、`iwr ... \| iex` |

主控规则：

1. 看门狗返回 `event=blocked_operation` 或 `dsh_session_status` 返回 `blockedOperations` 非空时，必须立即用 `dsh_steer_session`（模板 A）给出合规替代方案。
2. 派活 Prompt 的「重要约束」必须写明：限定可写目录、禁止破坏性命令、禁止 `git commit/push`。
3. 熔断基于命令文本匹配，无法拦截「写入 cwd 之外的普通文件」，该风险靠目录约束 + 验收检查 `git status` 兜底。

## 1. 工具与选择边界

| 工具 | 用途 | 何时使用 |
| :--- | :--- | :--- |
| `dsh_run_task` | 同步委派，带 `timeoutMs` 保护 | **单文件小改、只读分析、预计 < 2 分钟**；无需后台看门狗 |
| `open_dsh_canvas` | 异步派活并打开 Canvas，返回完整 `sessionId`（默认 `reasoningEffort: "high"`） | **多文件改动、含测试/构建、预计 ≥ 2 分钟**；派发后立即挂后台看门狗 |
| `watch-session.mjs`（后台命令） | **零 Token 智能看门狗**（0 LLM 消耗、~0% CPU），完成或异常时一次性唤醒主控 | **默认等待方式**（替代高频 `schedule` 定时轮询） |
| `dsh_session_status` | 只读查询会话进度、报错、上下文水位与摘要 | 手动复核或 `watch-session.mjs` 不可用时的兜底 |
| `dsh_steer_session` | `session/cancel` 当前轮次并在同一 `sessionId` 注入纠偏指令 | 走偏、命中熔断、重复失败、原地空转 |
| `dsh_condense_handoff` | **零 Token 结构化浓缩交接**（源自 OpenHands `summarizing_system.j2`），自动提取已改文件导出签名 + `git diff --stat` + 报错落盘到 `handoffs/<id>.md`，可选一键起新会话接力 | 上下文 ≥ 250k 或需换窗接力时，替代主控手工扫文件写交接摘要 |
| `dsh_find_sessions` | 检索主控管理的历史会话 | 二次检查/修改前找回 `sessionId` |

## 2. 主控省额度与交付质量护栏（参照 OpenHands 高效单轮模式）

核心目标：**省 Antigravity 主控额度，同时保证 DeepSeek Worker 满血质量（默认 `reasoningEffort: "high"`，无需对 Worker 降本）**：

1. **禁止用短间隔 `schedule` 反复唤醒主控空转**：异步派活后，优先挂一条后台 `watch-session.mjs` 等待通知（等待期主控 0 轮唤醒、0 额度消耗），不要每 45 秒唤醒一次主控大模型只为说“还在跑”。
2. **Worker 默认保持 `reasoningEffort: "high"`**：无需对 DeepSeek 降档降本，优先保障复杂编码与架构实现质量（除非用户主动要求切换）。
3. **小切片单轮收工（保障上下文质量）**：每个 DSH 会话聚焦 **1 个清晰模块或需求切片**，避免把整站全量任务塞进同一轮导致上下文过重、单步卡顿或推理退化。
4. **主控预装依赖 + 换窗给摘要**：脚手架依赖尽量写清版本或提前装好，减少无意义的 registry 探测耗时；换窗接力（`newSession: true`）时在 Prompt 中附 10–15 行「已落盘接口摘要」并列出本切片相关文件，避免重复扫仓拖慢节奏。

## 3. 派活 Prompt 模板

结构固定为：`Role → 仓库与必读清单 → 任务范围 → 重要约束`。

```markdown
你是本项目的 <Role，如：Go 后端开发工程师>，请严格按照已评审的设计文档完成 <需求编号，如 REQ-3.4> 的编码与单元测试工作：

- 仓库路径：<项目根目录绝对路径>
- 当前分支：<branch>（<工作区状态>）
- 仅需阅读以下文件（不要无意义全仓扫描）：<必读设计文档、接口定义、直接相关源码与对应设计图>
- 已落盘可复用基础层摘要（如有，无需重写）：<关键导出文件路径与函数/类型签名>

任务范围：
1. 新建 <目录/文件>：
   - <文件 A>：<职责、公开接口签名、并发/边界条件>
   - <测试文件>：<必须覆盖的正向、异常、边界、并发场景>
2. 更新 <目录/文件>：
   - <改造点、向后兼容要求>

重要约束：
- 只修改/新增 <允许目录>，不要修改 <禁止范围>。
- 禁止破坏性命令（rm -rf、git reset --hard 等）、禁止 symlink/junction 绕路。
- **不要执行 `git commit` 或 `git push`**，审查与提交由主控负责。
- 完成后必须亲自运行 <验证命令> 并全部通过，简洁汇报修改文件清单、核心实现与测试结果摘要。
```

## 4. 零 Token 后台看门狗等待流程（核心省额度机制）

调用 `open_dsh_canvas` 拿到完整 `sessionId` 后，**立即**用 `run_command` 启动一次后台看门狗（`WaitMsBeforeAsync: 500`，`NotificationTimeoutSeconds: 420`），然后结束当前轮次，等待系统自动唤醒：

```powershell
node "$env:USERPROFILE\.gemini\config\plugins\dsh-canvas\scripts\watch-session.mjs" --session "<sessionId>" --max-wait 360 --stall-sec 150 --ctx-warn 250000
```

看门狗会在以下任一事件发生时**立即退出并唤醒主控**（正常等待期间消耗 0 主控 Token）：

| 看门狗 `event` | 含义 | 主控下一步动作 |
| :--- | :--- | :--- |
| `completed` | DS 本轮已完成，输出中已附带 `finalMessage` 与上下文用量 | 直接进入第 6 节审 `git diff` 与全量验收（无需再补调 `dsh_session_status`） |
| `blocked_operation` | 命中高危熔断被自动拒绝 | 立即用 `dsh_steer_session`（模板 A）给出合规替代方案，再挂看门狗 |
| `repeated_failure` | 本轮新增 ≥ 2 次失败工具调用 | 查看输出的 `recentFailedTools`，立即用 `dsh_steer_session`（模板 A）纠偏 |
| `stalled` | 连续 `150s` 无任何工具/思考/输出进展 | 调 `dsh_session_status` 复核后用模板 A 纠偏或模板 C 止损 |
| `awaiting_permission` | 手动审批模式下等待用户确认 | 提醒用户在 Canvas 面板点击审批 |
| `error` | 回合报错或 ACP 断开 | 按模板 C 恢复或接管 |
| `max_wait_reached` | 已平稳运行满 6 分钟（安全心跳） | 看输出进展：仍在健康推进就再挂一次看门狗；否则纠偏/止损 |

仅在无法使用 `run_command` 的受限环境下，才退回 `schedule`（建议 90–150s 长间隔）+ `dsh_session_status`。
DS 运行期间，主控不得并发修改同一批文件，也不得执行 `git commit/rebase`。

## 5. 上下文止损线与纠偏模板

**上下文质量止损线（防长上下文推理退化与单步卡顿）**：
- `usage.used < 200k`：健康，优先同窗续接（`sessionId` + `mode: "fix"` / `"review"`），复用 KV Cache 零重读；
- `usage.used ≥ 250k`（`OVER_250K_BUDGET`），或同会话已被打回 `≥ 2` 次仍未通过：**触发止损，不再往旧会话继续叠加新轮次**，按模板 C 调用 `dsh_condense_handoff` 零 Token 浓缩换窗重派，或由主控接管。

### 模板 A — 中途走偏 / 熔断 / 重复失败纠偏（`dsh_steer_session`）

```markdown
架构师补充指令（请立即执行）：
请立即停止 <错误尝试，如 mklink /J、反复探测 npm、重复读同一文件>，并清理已产生的临时文件或脏改动。

原因：<一句话说明约束或报错根因>。
调整后的授权与做法：
- 允许在 <精确路径> 下实现 <推荐做法>；
- 红线不变：仍禁止修改 <不可触碰目录>，仍禁止 git commit/push。

请按此方案继续完成原目标：
1. <交付项 / 核心测试清单>
2. ...

完成后跑通 <验证命令> 并简洁汇报结果。
```

### 模板 B — 验收失败定点打回（上下文 < 250k 时用原 `sessionId` + `mode: "fix"`）

```markdown
代码审查与全量回归未通过，请在当前会话基础上定点修复（保留已通过部分，切勿重写）：

问题清单：
1. [<文件:行号 或 测试名>]：<关键报错/缺陷描述> → 期望修复：<明确要求>
2. ...

重要约束：
- 只修复上述问题并补对应测试，不扩大范围、不破坏既有公开接口，禁止 git commit/push。
- 修复后复跑 `<失败复现命令>` 与 `<全量校验命令>`，确认通过后简洁汇报。
```

### 模板 C — 报错中断 / 超过 250k 止损交接

1. **首次中断且上下文 < 250k**：先 `git status --short` 盘点已落盘文件，同 `sessionId` 用 `mode: "continue"` 续跑（列明已完成无需重写的文件 + 剩余清单 + 需规避报错）。
2. **触发止损（上下文 ≥ 250k 或打回 ≥ 2 次仍失败）**：停止硬耗旧会话，二选一：
   1. **零 Token 浓缩换窗重派（推荐）**：直接调用 `dsh_condense_handoff({ sessionId, spawnNextSession: true, nextTaskPrompt: "<本轮聚焦小切片任务>", conversationId, taskKey })`——自动从 `.zstd` 日志 + `git diff --stat` + 源码导出签名生成 OpenHands 结构交接摘要并落盘，直接以 ~3k 上下文启动干净新会话；
   2. **主控接管**：仅剩 1–2 个环境、竞态或类型问题时，主控直接修复、跑全量回归并提交。

## 6. 端到端闭环

1. **派活**：按第 1 节选工具；Worker 默认保持 `reasoningEffort: "high"` 保证质量，单会话聚焦一个清晰切片；异步派活记录完整 `sessionId`。
2. **零轮询等待**：立刻启动后台 `watch-session.mjs`（第 4 节）并结束本轮等待唤醒。
3. **验收**：收到 `event=completed` 后直接审 `git status` / `git diff`，补 codegen，跑全量 lint 与回归。
4. **打回 / 止损**：上下文 < 250k 用模板 B 同窗打回；≥ 250k 或连续失败 ≥ 2 次按模板 C 调 `dsh_condense_handoff` 零 Token 浓缩换窗接力，或由主控接管。
5. **提交**：全部通过后主控执行 `git commit`（一需求一提交），汇报 commit hash 与验证摘要，再推进下一切片。
