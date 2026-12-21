# ait-web

AIT 工作流控制台 —— 浏览器内走 AIT 全流程（**本机单用户工具**）。设计方案见
[DESIGN.md](./DESIGN.md)，接口规范见 [API-PLAN.md](./API-PLAN.md)。早期的高保真原型
（ui-preview / redesign / workflow / plan1 demo）已随真实控制台落地而删除，视觉以 `web/src/*.css` 与实际页面为准；
仅保留 plan1 第四版原型 `ui-plan1-v4-demo.html` 供后续迭代对照。

## 三层架构

```
pi ──/ait-web start──▶ ait-pi/pi launcher ──spawn──▶ ait-pi (ait-agent 共享服务) ──▶ ait-core（createCoreApi，进程内）
                                        └─spawn──▶ ait-web server
浏览器 ──/api/* (token)──▶ ait-web server ──/aap/v1/* (secret, SSE 透传)──▶ ait-agent ──▶ LlmAdapter（pi 由 ait-pi 注入 …）
```

- **ait-web server 不保存任何数据、不含业务逻辑**：只提供静态资源、请求门禁，并按
  [`server/api-contract.mjs`](./server/api-contract.mjs) 的显式路由表把 `/api/*` 转发给 agent。
  路由表就是 web 对外的接口定义；ait-agent 换成其他实现（pi / deepseek / Claude SDK / 其他语言）时，web 不用改。
- **ait-agent**（[`ait-agent`](https://github.com/AIT-Squad/ait-agent)，共享服务）：负责 spec/chunk 查询、命令执行、写锁、二次确认、
  对话编排、LLM 会话、历史记录和审计。协议见 [PROTOCOL.md](https://github.com/AIT-Squad/ait-agent/blob/main/PROTOCOL.md)。运行时无关——LLM 适配器由壳包注入。
- **ait-pi**（[`ait-pi`](https://github.com/AIT-Squad/ait-pi)）：pi 运行时壳，提供 pi 适配器与 `pi --ait-web` 扩展/launcher。
- **ait-core**：现有 `ait` CLI，本层不做修改。

## 仓库与安装

AIT 由四个独立的仓库组成：[ait-core](https://github.com/AIT-Squad/ait-core)、[ait-agent](https://github.com/AIT-Squad/ait-agent)、[ait-pi](https://github.com/AIT-Squad/ait-pi)、[ait-web](https://github.com/AIT-Squad/ait-web)（本仓库），版本号保持一致。本仓库是可选组件，服务端没有 npm 依赖。

- **使用**：不需要单独安装本仓库，执行 [ait-pi](https://github.com/AIT-Squad/ait-pi) 的一键安装脚本即可（它会一并安装并构建控制台；只要命令行时加 `--no-web`）。
- **开发**：把四个仓库克隆到同一目录（启动器按 `../ait-web` 找本仓库），在本仓库执行 `npm run install:all && npm run build` 构建前端，再按下文「运行」启动。

## 运行

下面的命令假定四个仓库已克隆到同一目录。
```bash
# 1. 构建前端（build 前先做 tsc 类型检查）
npm run install:all && npm run build

# 2a. 经 pi 启动（推荐）：在宿主项目根目录启动 pi，并加载 ../ait-pi 扩展
pi -e ../ait-pi/pi/index.ts           # 然后输入 /ait-web start

# 2b. 不经 pi 启动
node ../ait-pi/pi/launcher.mjs start /path/to/host-project [--adapter fake] [--no-open]
```

viewer 也可以单独运行（前提是已有一个在运行的 agent）：
`AIT_AGENT_SECRET=… node bin/viewer.mjs --agent-url http://127.0.0.1:<port> [--port n] [--no-open]`。
启动时会检查 agent 的 `/aap/v1/health`，协议版本不是 `aap/1` 时报 `AGENT_PROTOCOL_MISMATCH` 并退出。

开发模式（前端热更新）：`npm run dev`（即 `launcher start --dev`：web 固定监听 8787 并放行 vite 源）
+ `npm run dev:web`，然后打开打印出的 Dev URL。

测试（`node:test`，真实 agent 进程 + fake adapter + fake ait，不需要 LLM）：

```bash
npm test             # 转发层 / 请求门禁 / 分层检查 / 工作流编排与发令安检单测 + web↔agent 冒烟
npm run test:e2e     # 端到端（串行）：协议、真实 core、工作流、浏览器交互、spec-evolution、pi 栈
npm run test:all     # 四个仓的测试套件 + e2e，串行（ait-core 套件最慢，约 3 分钟）
npm run typecheck    # 前端类型检查
```

## 对话

- **每次打开对话框都会新建一个 agent 会话**（`POST /api/chat/sessions` → agent openSession）；「新对话」按钮也会新建会话。
  图中右键「发起讨论」等价于新建会话并立即执行对应的 create 命令。
- **第九版本：对话区不封装任何 `/ait` 业务动作**。输入框就是纯会话：想执行操作请自己输入 `/ait prd create …` 之类的命令
  （`/ait` 斜杠补全只填文本，不发送）；草稿卡只做只读回执，不再有「确认锁定 / 丢弃 / 写入工作区」按钮——业务动作走主图
  右键 / 工作流操作栏弹框装配命令（见下「第九版增量」）。
- 输入框支持 `/ait` 斜杠命令（输入 `/` 或按 Tab 补全，`/ait help` 查看完整列表）：
  - `/ait prd create "我要做一个新的需求"`：agent 先调用 `ait prd create` 获取讨论背景和 context_token，再交给 LLM 讨论，结果流式返回。
  - LLM 产出 ` ````ait-chunk ` 草稿后，由 agent **直接写入版本工作区**（事件 `draft_written`；写前做草稿归属预检并重新
    prepare 比对 token）。直写失败（写锁冲突、校验拒绝、背景漂移、草稿夹带其它文件的 chunk）时保留草稿并给出原因，
    可 `/ait commit` 重试或下一轮重写；本轮没有产出围栏时回 `draft_missing`，继续提问或手输 `/ait` 命令重试。
    「确认」= 后续的阶段「确认锁定」（`<layer> confirm`），不再有单独的草稿落盘确认弹窗。
  - `/ait prd confirm`、`revert`、`version merge` 等冻结或危险操作会弹出二次确认，确认后才执行。
  - 不以 `/ait` 开头的输入直接作为对话发给 LLM。
- **历史**：列表和对话记录都由 agent 从 LLM 会话存储（pi session）中读取，web 不保存。查看历史默认只读；
  点「继续对话」后可以接着聊，讨论任务会重新获取背景（旧 token 作废）。
- LLM 不可用时对话降级，`/ait` 命令仍可执行。

## 工作流控制面（plan1 第四版）

页面不自行推导工作流状态：step / 子状态 / 可用动作 / chunk 的状态与来源 / 右键菜单项，全部来自服务端
[`server/workflow-orchestrator.mjs`](./server/workflow-orchestrator.mjs) 给出的 `WorkflowState`，前端只渲染。
规格见 [plan1-v4-spec](./docs/plan1-v4-spec.md)。

本地路由（不转发 agent，由 `server/router.mjs` 直接交给编排器；仍须过 token / Origin / JSON 门禁）：

| 路由 | 作用 |
|---|---|
| `GET /api/workflow/status` | `mode` + `run` + 执行日志 `log` + `state` |
| `POST /api/workflow/mode` | `{mode: auto\|manual}`；PRD 锁定后才能开自动，关闭不打断正在执行的动作 |
| `POST /api/workflow/step` | `{action, chunkId?}` 阶段动作：`lock-prd` `gen-fsd` `lock-fsd` `redesign-fsd` `continue` `design-tdd` `lock-tdd` `codegen` `version-confirm` `merge` `discard` `revert` |
| `POST /api/workflow/chunk` | `{action, chunkId}` chunk 动作：`decompose` `mark-done` `design-tdd` `redesign-tdd`（须被当前右键菜单矩阵放行） |
| `POST /api/debug/log` | `{entries:[{kind, data}]}` 页面诊断事件：转发给 agent 写入调试日志（ait-web server 自己的请求出入参也经 agent 落盘——本服务不写文件；`AIT_DEBUG_LOG=0` 关闭） |

- **回执**：每个写动作都带回新的 `state`。业务拒绝（门禁、已合并、参数非法）回 `200 + ok:false` 并带 `code` / `error`；
  互斥拒绝 `RUN_ACTIVE`（正在执行）/ `AUTO_ACTIVE`（自动执行中）回 `409`。
- **门禁在服务端再判一次**：前端的置灰只是展示。在对话框手输的 `/ait <layer> confirm` 也会经过同一道差集门禁。
- **事件**：自动链的进度目前由前端轮询 `status` 获得（run 处于 `running` 时每 1.5s 一次，到终态即停），尚未接入 SSE 的 `workflow_state` 事件。
- **自动模式失败**：停在当前阶段并切回手动，对话区给出原因；不自动重试。重试 = 再点一次对应阶段动作。
- **标记持久化**：「方案设计已接受」与「FSD 标记设计完成」是 ait-web 的派生状态，ait-core 没有对应字段。
  目前采用 spec 5.6 的方案①——存在 ait-web 的状态文件（`$AIT_WEB_STATE_DIR/workflow.json`，未设置时为
  `~/.ait-web/workflow/<项目>-<hash8>.json`），合并后清除；因此命令行单独走流程时看不到这两个标记。
  spec 建议的方案②（约定 frontmatter 字段）尚未实施。
- **已知限制**：ait-core 不允许一份 FSD 文档同时细化 TDD 和分解子 FSD，菜单会把这类 FSD 的 Decompose 置灰；
  版本没有任何本版本 TDD 时代码生成会被跳过，相位停在「实现锁定」（`CODEGEN_SKIPPED`）。
- **ait-specgraph/2 项目（spec-evolution/1）**：图 DTO 带 `graph_schema: "ait-specgraph/2"`，编排规则随图格式切换——
  一个 PRD 根只对应一个顶层 FSD（derives：PRD 根 → FSD 根），需求条目不再逐条拆分设计；FSD 锁定由 agent 附接口评审
  （目前是确定性 mock 评审）；`version confirm` 是真实终检（跑验收），层锁定后不再当作 checkpoint 调用；
  代码生成覆盖 TDD 根、单测 TEST、模块 TEST 三类属主，版本锁定前先登记覆盖全部 `required_runs` 的验收计划；
  codegen 与版本锁定期间相位停在 `tdd-confirm`，靠图 DTO 的 `generated` / `version_confirmed` 区分阶段；
  「丢弃」在这类项目上停用（`DISCARD_UNSUPPORTED`，改用「回退」重开对应层或 `/ait version revert` 整版退出）。
  新旧协议差异见 [`docs/spec-evolution-vs-legacy.md`](./docs/spec-evolution-vs-legacy.md)。

### 第五版增量

- **方案设计在对话里进行**：「设计 FSD」不再开编排器的隐藏讨论会话，而是在右侧可见对话里发送
  `/ait fsd create <目标> --version <v> --action … "<提问>"`。目标与提问来自 `state.nextFsd`（服务端由
  `designTargets` 派生）；会话保持活动，可继续讨论，草稿由 agent 直写 FSD 文件，草稿卡给「确认锁定 / 丢弃」。
  服务端 `gen-fsd` 阶段动作保留给自动模式与命令行。
- **门禁透明化**：`state.gate` = `{uncovered, stale, pending, error}`，与 `layerGate` 的差集同源。
  「继续往下走」按这三类总数禁用并显示原因，另有「继续设计 FSD」清差集，不会再出现「看着能点、点了才被拦」。
- **标识统一**：卡片 / 目录的小圆点与标签同源（`chunkDot` 由 `WorkflowChunkView` 推导），不再用 core 的
  `working` 红点——它表示「版本工作区有改写」，层锁定后仍存在；相邻标签统一为 40×16px。

### 第九版增量（产品操作一致性 + FSD decompose skill）

规格：[plan1-v9-spec](./docs/plan1-v9-spec.md)；原型：`ui-plan1-v9-demo.html`。

- **对话区去封装**：删除草稿卡的「确认锁定 / 丢弃 / 写入工作区 / 重新生成草稿」与按阶段隐式发起的 `/ait` 命令；
  输入框一律走 `sendChat`，草稿只作只读回执。危险命令保留 `confirm_required` 安全确认卡（同一命令 + 一次性 token 重发，
  不属于业务动作封装）。
- **主图装配命令**：`WorkflowState.menu[*].form` 与 `state.forms` 由服务端下发 `ActionForm`（字段 + 命令模板 + 影响清单 +
  skill）。右键菜单（设计 PRD / 设计 FSD / Decompose / 设计 TDD）或阶段按钮弹 `CommandFormModal` 填内容 → 实时预览
  `/ait …` → 提交走 `POST /api/chat/sessions/:id/messages` 投递到当前可见会话；前端只做 `{{key}}` 替换与引号转义
  （`web/src/logic/commandForm.ts`），与手输同会话、同白名单、同 `confirmGate` 门禁。编排型动作（discard 重放、
  mark-done、自动链）保留 `/api/workflow/step|chunk`，同样把底层命令回显到对话。
- **可见会话登记**：新增 `POST /api/workflow/session {sessionId}`（只登记 id）。编排器的 `runCommand` / `discussOnce` /
  codegen 优先复用登记的可见会话（命令与结果经 SSE 显示在对话）；会话失效（`SESSION_NOT_FOUND`）或无页面 / 命令行时
  回退隐藏会话；`run.sessionId` 随状态回执带出。
- **`ait-fsd-decompose` skill**（`ait-agent/src/skills/`）：`/ait fsd decompose`（手输或表单装配）时按
  `intent.operation === "decompose"` 注入 `[AIT skill · ait-fsd-decompose]` 块——先确认团队 / 小组 / 职责边界，再给
  「组织结构 → FSD tree」对照表；不放开 pi 的 `noSkills:true`，不改 AAP 事件类型。

## 安全模型

- 默认只监听 `127.0.0.1`；`ait.sh start --host 0.0.0.0`（或 viewer `--host` / `AIT_WEB_HOST`）监听所有网卡，仅在可信网络、配合防火墙或 HTTPS 反代使用（HTTP 明文，token 首次在 URL 里）。agent 侧始终只监听 `127.0.0.1`。
- 浏览器 → web：每个 `/api/*` 请求须满足：`Host` 为本服务（防 DNS rebinding；`0.0.0.0` 模式放行任意 Host，改由 `Origin` 与请求 Host 同源判定）、`Origin`/`Sec-Fetch-Site` 同源、
  `x-ait-token` 请求头（常量时间比较，**不接受 query 参数**）、写请求 `Content-Type: application/json`。
  令牌来源唯一：前端首次加载读取 `?token=` → 存入 `sessionStorage` → 立即从地址栏清除。
- web → agent：agent 地址只能是 loopback；由 web 注入 `x-aap-secret`（由启动器生成，经环境变量传入）；
  浏览器的 cookie / Origin / 令牌等请求头一律不转发；路由表之外的路径返回 404，web 不能被当作开放代理使用。
- exec 白名单、写锁、只操作当前开发版本、危险操作二次确认、只读 LLM 会话、审计日志：均由 ait-agent 负责（见其 README）。
- 静态资源：CSP / nosniff / `Referrer-Policy: no-referrer` / `X-Frame-Options: DENY`，不提供 sourcemap。

## 错误码（除 CLI 与 agent 错误码外）

| 错误码 | 含义 |
|---|---|
| `AGENT_UNAVAILABLE` | web 无法连接 agent（502） |
| `AGENT_TIMEOUT` | agent 未在上游时限内响应（504） |
| `AGENT_PROTOCOL_MISMATCH` | 启动时 agent 协议版本不是 `aap/1` |
| `FORBIDDEN` / `FORBIDDEN_ORIGIN` / `FORBIDDEN_HOST` | 令牌 / 跨源 / Host 校验失败 |
| `UNSUPPORTED_MEDIA_TYPE` / `BODY_TOO_LARGE` | 写请求不是 JSON / 超过 2MB |
| `NOT_FOUND` / `METHOD_NOT_ALLOWED` | 转发路由表与本地路由表中都没有该端点 |
| `BAD_JSON` | 请求体不是 JSON 对象（400） |
| `INTERNAL` | 服务端未捕获异常（500） |

工作流本地路由的业务码：互斥 `RUN_ACTIVE`（有动作执行中）/ `AUTO_ACTIVE`（自动执行中）回 `409`；其余拒绝回
`200 + ok:false`——`BAD_ACTION` / `BAD_MODE`（参数非法）、`WORKFLOW_GATE_BLOCKED`（门禁差集未清空，带原因）、
`PHASE_MISMATCH` / `PRD_NOT_READY` / `NO_VERSION` / `ALREADY_MERGED`（阶段不符）、`DISCARD_UNSUPPORTED`
（ait-specgraph/2 项目的版本工作区带图绑定，不能用 `/ait write` 重放，丢弃停用）、`CODEGEN_SKIPPED`、
`STATE_UNAVAILABLE`（版本 state 读取失败，工作流状态无法派生）。其中 `RUN_ACTIVE`、`AUTO_ACTIVE`、`WORKFLOW_GATE_BLOCKED`、
`BAD_ACTION`、`BAD_MODE`、`DISCARD_UNSUPPORTED`、`CODEGEN_SKIPPED`、`STATE_UNAVAILABLE` 也出现在写动作回执体里。

agent 的错误码（`BAD_ARGS`、`CONFIRM_REQUIRED`、`WRITE_BUSY`、`VERSION_NOT_WRITABLE`、`CORE_UNAVAILABLE`、
`CORE_TIMEOUT`、`CORE_STILL_RUNNING`、`TURN_IN_PROGRESS`、`SESSION_NOT_FOUND`、`UNKNOWN_COMMAND`、
`ADAPTER_UNAVAILABLE` …）原样透传，见 [PROTOCOL.md §6](https://github.com/AIT-Squad/ait-agent/blob/main/PROTOCOL.md)。

## 能力

- **图 / 大纲双视图**：节点 = 文件（含 split 行、TDD target_file），四种关系边（derives / decomposes / details / depends_on），
  diff 高亮。数据全部来自真实 CLI（经 agent），没有模拟数据兜底。
- **版本视图**：baseline / 开发版本 / merged 三态切换。
- **工作流条**：10 步常驻主列顶部，手动逐阶段执行；PRD 锁定后可打开「自动执行」连续跑到版本合并。阶段内只有「确认锁定 / 丢弃」，
  方案设计中右击 chunk 做 Decompose / 标记设计完成，实现规划中设计 TDD。
- **右键菜单**：菜单项由服务端按 chunk 类型与子状态给出（未放行的只显示原因），左击空白 / Esc / 滚动画布关闭。
- **危险操作网关**：confirm / revert / merge 强制二次确认，弹窗展示命令原文和影响清单（影响清单来自 agent 的命令注册表）。
- **对话闭环**、**codegen**（bundle 经 sha256 校验后注入只读会话，代码由 agent 直接写入交付的 `target_file`——项目根，project-docs 同级）、**acceptance run**。

## 结构

```
bin/viewer.mjs           入口（默认 127.0.0.1、可选 0.0.0.0、一次性 token、agent 健康检查、端口递增、优雅退出）
server/api-contract.mjs  /api ↔ /aap/v1 显式路由表（web 的接口定义）
server/agent-client.mjs  上游客户端（loopback 限定、注入密钥、流式透传、断开即中止）
server/http-guard.mjs    Host / Origin / Sec-Fetch-Site / Content-Type / 令牌门禁
server/router.mjs        静态 dist + 门禁 + 按路由表转发 + 工作流本地路由
server/workflow-orchestrator.mjs  工作流控制面（WorkflowState 派生、阶段 / chunk 动作、自动执行器）
server/workflow-guard.mjs         发令安检（讨论目标结构校验）
test/                    单测：proxy / layering / http-guard / workflow-guard / workflow-orchestrator；e2e/：冒烟、协议、真实 core、
                         工作流、浏览器交互、spec-evolution、pi 栈（test/e2e/run.mjs 为串行入口）
web/                     Vite 5 + React 18 + TS + Tailwind v4 + React Flow（@xyflow/react）+ ELK；样式在 console.css / global.css / tokens.css
```
