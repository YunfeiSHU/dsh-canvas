<p align="center">
  <img src="assets/logo.svg" width="76" height="76" alt="DS Harness Canvas Logo" />
</p>

<h1 align="center">DS Harness Canvas (<code>dsh-canvas</code>)</h1>

<p align="center">
  Antigravity 内置 Agent Canvas（MCP App 插件），通过 <strong>ACP（Agent Client Protocol）stdio JSON-RPC</strong> 直连本地 <strong>DeepSeek Harness (<code>dsh --profile acp</code>)</strong>，提供主控派活、实时子 Agent 监控、节点画布、全量历史回放与零 Token 浓缩交接。
</p>

---

## 效果截图与演示

### 1. 主工作台：富文本交付 + 子 Agent 实时监控卡

支持 OpenHands 风格的项目/一般对话自动分组、GFM 表格与代码块卡片、可点击跳转的本地文件 Pill、实时流式监控时间线以及悬浮输入坞（模型 / 推理深度切换、快捷二次检查与停止控制）：

![DS Harness Canvas 主工作台效果](docs/images/canvas-workbench.png)

### 2. 节点画布视图（Node Flow Canvas v2）

一键切换到「节点画布」，彻底告别纯线性长条：默认按 **2D 阶段拓扑（Phase DAG）+ Turn 泳道子图** 展示（`指令输入` → `推理规划 / 代码探索` 并行扇出 → `代码变更 / 命令验证` 汇聚分支 → `交付输出`），支持聚簇节点纵向展开、悬停血缘高亮、右下角可拖拽 **交互式 Minimap**（自动避让右侧面板），以及右侧悬浮 **结构化 Inspector**（终端命令框、可点击文件 Pill、输出预览与「定位到对话」跳转）：

![DS Harness Canvas 节点画布 — 阶段拓扑与结构化 Inspector](docs/images/canvas-flow.png)

也可一键切换至 **「时序网格（Wrapped Serpentine）」** 模式，自动折叠连续读取爆发（如 `读取 × 4`）并每行 4 节点蛇形折行，配合顶部 `全部` / `写改/验证` / `仅失败` 过滤胶囊快速定位瓶颈：

![DS Harness Canvas 节点画布 — 时序网格视图](docs/images/canvas-flow-timeline.png)

### 3. UI 视觉升级前后对比

| 改造前（旧版） | 改造后（Precision Dark Workbench） |
| --- | --- |
| ![改造前界面](docs/images/canvas-before.png) | ![改造后界面](docs/images/canvas-workbench.png) |

主要视觉升级：
- 淘汰全部系统原生 Emoji，内置 27 个 1.5px 细线单色内联 SVG 图标（零外链，满足 `default-src 'none'` CSP）；
- 46px 顶栏整合几何菱形 DS 徽标、凹槽分段切换、堆叠式 Token 用量与 3px 细发光进度条；
- 子 Agent 实时监控卡合并为单条紧凑统计胶囊，并将流式执行链路折叠整合在卡片底部，消除重复状态条；
- 兼容 Antigravity 宿主 CSS 变量与亮/暗双主题切换。

---

## 核心特性

- **原生 Antigravity MCP App 入口**：支持侧边栏全屏视图、右侧面板入口，以及对话内由主控自动调用 `open_dsh_canvas` 打开。
- **OpenHands 风格工作区自动分类**：采用零子进程纯文件系统 `.git/HEAD` 扫描与缓存，按项目仓库与「一般对话（No workspace）」自动归类，并仅展示由主控管理的受管会话。
- **零卡顿切换与多帧 Zstd 历史回放**：
  - 盘优先瞬切（`openSessionInstant`），即使在子 Agent 繁忙执行期间点击切换会话也不阻塞 ACP stdio 管道；
  - 自动解压多帧 Zstandard 会话日志（`~/.dsh/sessions/.../session.v4.jsonl.zstd`），完整回放历史轮次、思考过程、工具调用与 Token 用量；
  - 单次 UI 快照内置 320 KB 硬预算与按会话修订号增量同步，避免超大日志撑爆 RPC。
- **主控-工人异步派活与零轮询看门狗**：
  - 内置标准派活规范（[SKILL.md](skills/dsh-canvas/SKILL.md) 与 [AGENTS.md](rules/AGENTS.md)），Worker 默认保持 `reasoningEffort: "high"`；
  - 配套本地后台看门狗 [scripts/watch-session.mjs](scripts/watch-session.mjs)（`fs.watch` + 1.5s 兜底），在 `completed` / `blocked_operation` / `repeated_failure` / `stalled` / `error` 时一次性唤醒主控，等待期零主控 Token 消耗；
  - 支持同 `sessionId` 追踪复查与定点打回（`mode: "review" | "fix"`），以及运行中即时纠偏（`dsh_steer_session`）。
- **零 Token 浓缩交接（Session Condenser）**：受 OpenHands Condenser 启发，[server/session-condenser.mjs](server/session-condenser.mjs) 纯本地提取关键状态、变更文件与失败日志并自动脱敏密钥，支持一键换窗接力（`dsh_condense_handoff`）。
- **高危操作熔断底线**：默认自动审批常规读写与测试命令，但 MCP 桥接层自动拦截高危操作（如 `rm -rf`、`git reset --hard`、`git commit/push`、`sudo`、跨出工作区写操作、symlink/junction 等）。

---

## 主控派活工作流演示

```text
Antigravity（主控 / 架构师）
  ├─ 1. 评审需求 & 切分任务
  ├─ 2. open_dsh_canvas(cwd, taskKey, reasoningEffort: "high", initialPrompt)
  ├─ 3. 后台挂载 scripts/watch-session.mjs（等待期零主控 Token 消耗）
  │        │
  │        ▼  ACP stdio JSON-RPC (dsh --profile acp)
  │   Local DeepSeek Harness（编码 Worker，在 Canvas 面板实时可见）
  │        │  - 思考 / 读写代码 / 运行自测
  │        │  - 写入实时状态快照与 session.v4.jsonl.zstd
  ├─ 4. 看门狗唤醒主控
  │     ├─ 异常/走偏 → dsh_steer_session 原会话即时纠偏
  │     ├─ 上下文过重(≥250k) → dsh_condense_handoff 零 Token 浓缩换窗接力
  │     └─ 完成 → 主控独立审查 diff + 全量回归测试 + 统一 git commit
```

---

## MCP 工具列表

| 工具名 | 说明 |
| --- | --- |
| `open_dsh_canvas` | 打开 DS Harness Canvas 并可选异步派发任务，返回完整 `sessionId`；支持 `mode: "auto" \| "new" \| "continue" \| "review" \| "fix"` |
| `dsh_run_task` | 同步执行轻量短任务（< 2 分钟的单文件小改或只读分析），带 `timeoutMs` 保护 |
| `dsh_session_status` | 只读查询委派会话的实时状态、耗时、工具进度、失败摘要、上下文占用与最终汇报 |
| `dsh_steer_session` | 运行中纠偏：发送 ACP `session/cancel` 中断当前偏离轮次，并在同一 `sessionId` 下立即注入架构师补充指令 |
| `dsh_condense_handoff` | 零 Token 本地浓缩长会话上下文，可选自动拉起接力新会话 |
| `dsh_find_sessions` | 按项目目录、任务键或关键字检索由主控管理的历史 DSH 会话 |

---

## 快速安装与开发

### 前置条件

- **Antigravity**（支持 MCP Apps 插件）
- **DeepSeek Harness CLI**（本地可执行 `dsh --profile acp`）
- **Node.js >= 22.15**（内置 `zlib.zstdDecompressSync` 用于多帧 Zstd 日志回放）

### 安装到 Antigravity 插件目录

```powershell
# Windows PowerShell
git clone https://github.com/YunfeiSHU/dsh-canvas.git "$env:USERPROFILE\.gemini\config\plugins\dsh-canvas"
cd "$env:USERPROFILE\.gemini\config\plugins\dsh-canvas"
npm install
```

```bash
# macOS / Linux
git clone https://github.com/YunfeiSHU/dsh-canvas.git "$HOME/.gemini/config/plugins/dsh-canvas"
cd "$HOME/.gemini/config/plugins/dsh-canvas"
npm install
```

安装后在 Antigravity「插件」面板启用 **DS Harness Canvas**（或刷新 MCP Server）即可使用。仓库已包含预构建的单文件前端产物 `dist/canvas.html`，开箱即用。

### 修改前端后重新打包

```powershell
cd "$env:USERPROFILE\.gemini\config\plugins\dsh-canvas"
npm run build:ui
```

### 目录结构

```text
dsh-canvas/
├── assets/logo.svg               # 插件几何菱形 DS 徽标
├── docs/images/                  # README 演示与对比截图
├── dist/canvas.html              # esbuild 打包的单文件 MCP App 前端
├── rules/AGENTS.md               # 主控派活行为规则
├── skills/dsh-canvas/SKILL.md    # 完整主控派活与验收 SOP
├── scripts/
│   ├── build-ui.mjs              # 前端单文件打包脚本
│   └── watch-session.mjs         # 零轮询本地后台看门狗
├── server/
│   ├── index.mjs                 # MCP Server 与 App Resource/Tool 注册
│   ├── acp-bridge.mjs            # dsh --profile acp stdio 桥接与安全熔断
│   ├── dsh-history.mjs           # 多帧 Zstd 历史日志解码回放
│   ├── session-condenser.mjs     # 零 Token 上下文浓缩与密钥脱敏
│   └── state-store.mjs           # 纯 FS Git 工作区分类与会话追踪存储
├── ui/
│   ├── app.ts                    # Canvas 交互主程序（对话 / 节点画布 / ACP 日志）
│   ├── flow-canvas.ts            # 2D 阶段拓扑 DAG / 蛇形时序网格 / Minimap / Inspector 引擎
│   ├── icons.ts                  # 统一 1.5px 细线内联 SVG 图标库
│   ├── markdown.ts               # GFM 表格、代码块与本地文件 Pill 渲染
│   └── styles.css                # Precision Dark / Light 双主题样式系统
├── mcp_config.json
├── package.json
└── plugin.json
```
