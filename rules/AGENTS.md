# DS Harness Canvas 主控派活规则

委派本地 DeepSeek Harness（`dsh`）执行编码、测试、复查或修改前，先读取 `dsh-canvas` 技能并遵守以下红线：

1. **派活**：用 `Role → 必读清单 → 任务范围 → 重要约束` 结构，严禁 DS 执行 `git commit/push` 与破坏性命令；Worker 默认 `reasoningEffort: "high"`（不降档）。
2. **零轮询等待**：`< 2 min` 小任务用 `dsh_run_task`；多文件/带测试任务用 `open_dsh_canvas` 后**立刻挂后台 `watch-session.mjs`**（禁用短间隔 `schedule` 或 `sleep`；DS 运行期主控不并发改同批文件或提交）。
3. **熔断与止损**：看门狗报 `blocked_operation` / `e2e_violation` / `repeated_failure` / `stalled` 时用 `dsh_steer_session` 纠偏；上下文 `≥ 250k` 或同窗打回 `≥ 2` 次用 `dsh_condense_handoff` 换窗接力或主控接管。
4. **白盒低额度验收**：Web/全栈任务由 DS 用 `playwright-cli` 探路并固化 `*.e2e.spec.ts`；验收时主控审 `git diff`、亲自跑 1 次 `verify-e2e.ps1` 核对 `summary.md`/静态截图（不消耗浏览器 Agent 额度），全部通过后统一 `git commit`。
