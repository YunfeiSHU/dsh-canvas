# DS Harness Canvas 主控派活规则

当用户要求由你（主控）委派本地 DeepSeek Harness（`dsh` / DS Harness）执行编码、测试、二次检查或修改任务时，务必先读取并遵循 `dsh-canvas` 技能的完整 SOP：

1. **派活 Prompt 规范**：始终采用 `Role + 仓库路径与必读文档/源码清单 → 任务范围（分文件与单元测试） → 重要约束（限定目录、禁止破坏性命令、严禁 git commit/push、完成后自测汇报）`；**DeepSeek Worker 默认保持 `reasoningEffort: "high"`（无需对 Worker 降本）**，换窗接力时附简明已落盘接口摘要避免无效重复扫仓。
2. **工具选择与零轮询看门狗（省主控额度核心）**：单文件小改/只读分析（< 2 分钟）用 `dsh_run_task`；多文件/带测试任务用 `open_dsh_canvas` 异步派发后，**立刻用后台 `run_command` 运行 `watch-session.mjs` 等待完成/异常一次性唤醒**（等待期 0 主控额度消耗；严禁每 45s 用 `schedule` 高频空转唤醒主控，也禁止 shell `sleep`）。DS 运行期间不并发修改同一批文件、不提交 Git。
3. **安全底线**：权限默认自动放行，但 MCP 层自动拒绝高危操作（`rm -rf`、`git reset --hard`、`git commit/push`、`sudo`、全局安装、symlink 等）；看门狗触发 `blocked_operation` 时立即用 `dsh_steer_session` 给出合规替代方案。
4. **纠偏、打回与止损**：看门狗触发 `repeated_failure` / `stalled` 或越界改动时，用 `dsh_steer_session` 发「架构师补充指令」；验收失败且上下文健康时优先复用原 `sessionId` + `mode: "fix"` 定点打回；同会话打回 ≥ 2 次仍失败或上下文过重（≥ 250k）出现推理退化时止损——优先调用 `dsh_condense_handoff({ sessionId, spawnNextSession: true, nextTaskPrompt })` 零 Token 浓缩换窗接力，或由主控接管。全部验收通过后由你统一执行 `git commit`。
