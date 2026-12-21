# ait-web 设计方案

> **v7 修订（2026-12）：一条命令面（plan1 第九版，ADR-07，见文末）。** 对话区不再封装任何 `/ait` 业务动作，
> 主图右键 / 操作栏通过服务端下发的 `ActionForm` 弹框装配命令并投递可见会话；agent 新增 `ait-fsd-decompose` skill。
> **v6 修订（2026-12）：工作流控制面（plan1 第四版 + 第五版增量，ADR-06，见下）。**
> 页面不再在前端推导工作流状态：step / 子状态 / 可用动作 / chunk 视图 / 右键菜单全部由 `ait-web/server` 的
> WorkflowState 给出，前端只渲染；PRD 锁定后可开「自动执行」连续跑到版本合并。**当前实现见 [§0 快照](#0-当前实现快照v6以代码为准)**，
> 日常使用以 [README.md](./README.md) 为准，接口以 [API-PLAN.md](./API-PLAN.md) 为准。
> 早期的高保真原型（ui-preview / redesign / workflow / plan1 demo）已删除，视觉以真实控制台为准。
>
> **v5 修订（2026-10-16）：三层拆分 ait-core / ait-agent / ait-web（ADR-05，见下）。**
> ait-web server 退化为**纯转发层**（静态资源 + 请求门禁 + 显式路由表），所有业务逻辑——AitBridge、白名单、写锁、
> 二次确认、审计、ChatService、AgentProvider——迁入独立进程 [ait-agent](https://github.com/AIT-Squad/ait-agent)，二者之间是
> 带版本号的 [AAP v1 协议](https://github.com/AIT-Squad/ait-agent/blob/main/PROTOCOL.md)。LLM 接入改为 pi SDK（`LlmAdapter` 首个实现），
> codebuddy-cli provider 下线（需要时可作为第二个 adapter 补回）。入口改为 pi 扩展（[ait-pi/pi](https://github.com/AIT-Squad/ait-pi/blob/main/pi/README.md)）
> （`/ait-web start`）。下文 §2 的进程图、§5.1/§5.3/§5.5 的 provider 细节以及 §5.4 中「server 内会话」的描述
> 已被 ADR-05 取代，作为历史保留；数据模型、动作矩阵、对话闭环硬规则（token 绑定 / re-prepare 比对 /
> 回灌上限）语义不变，只是执行位置移到 agent。
>
> 状态：v4 修订（2026-09-20）。v4 变更：新增 §5.3 Agent SDK 接入配置（依赖/鉴权/options 最小集）
> 与 §5.5 CodeBuddy CLI Provider（ADR-04）；
> §5.2 明确讨论背景裁剪策略与两个 doc root；§5.4 补后台会话状态机与回灌循环；
> §7 context_token 时效应对改为「写前 re-prepare 比对」；草稿临时文件改到 os.tmpdir()（§3）。
> **实施进度（2026-09-21）：M0 + M1 + M2 + M3 全部交付并通过真实链路验收（详见 §8）。**
> **M0 两只读口子已走 dogfood v2.96 合入，ait-web 版本/图数据已切真实 CLI（source=cli，前端零改动）。**
> **M3 持续交付链已交付：impact 高亮、链式推进向导 + PipelineBar 步进可点、**
> **codegen bundle 注入对话（code 围栏草稿，不代写文件）、acceptance run 端点。**
> **GA 加固（2026-09-30）：定位为本机单用户工具；exec 白名单、请求门禁（Host/Origin/头令牌）、**
> **写锁 + 写命令超时不强杀、移除 mock 回落与 claude-sdk 通道、围栏状态机、sha256 服务端校验、**
> **Agent 读取限于项目目录（见 §2「GA 安全模型」、§5.1/§5.5 修订、§8 第 13 项）。**
> v3 变更：数据模型补齐「文件/split」层（§3 末小节），
> §4 动作矩阵修正（confirm/revert 为层级命令、decompose/details/depends_on 落在 split 上），
> §5.2 上下文定位升级为「文件 + chunk id（含 split）」。
> 此前已拍板决策：
> ① LLM 接入 = Claude Agent SDK（in-process）；② M1 图 + 树双视图；
> ③ 版本/baseline 视图切换；④ 对话携带 chunk 上下文。
> 修订：AIT 从「零改动」放宽为「最小增量 2 个只读口子」（§2 ADR-02）。

## ADR-05：三层拆分（v5）

**背景**：需求是「pi 扩展拉起 → 每个对话框一个 LLM 会话 → `/ait …` 命令由 agent 编排（先调 core，再调 LLM）→
历史由 LLM 会话存储提供 → web server 不记录数据 → 换 agent 实现不改 web」。

**决策**：

```
pi ─/ait-web start─▶ ait-pi/pi launcher ─▶ ait-pi (ait-agent 共享服务, AAP v1, 127.0.0.1, x-aap-secret) ─▶ ait-core
                                     └▶ ait-web server（纯转发）◀─ 浏览器（x-ait-token）
```

1. **两级扩展点**：web↔agent 用 AAP v1（可整体替换 agent 进程）；agent 内用 `LlmAdapter`（加 Claude SDK = 一个文件 + 一行注册）。
2. **显式路由表而非透明代理**：`server/api-contract.mjs` 是 web 的接口定义；未登记的路径 404，上游只能是 loopback，浏览器请求头不转发。
3. **命令注册表单一来源**：GUI exec 与对话 `/ait` 斜杠命令共用 agent 的 `orchestrator/commands.mjs`（白名单、参数正则、是否需确认、影响清单）。
4. **无状态二次确认**：危险命令返回 `CONFIRM_REQUIRED` / SSE `confirm_required`（含命令原文与影响），客户端带 `confirm:true` 重提，agent 重新校验；agent 不保存待确认命令。chunk 草稿写入同样需要确认；`<layer> confirm` 冻结与 AIT 工作流一致，由用户显式触发。
5. **会话模型**：一个对话框 = 一个 adapter 会话；`/ait <layer> create` 给会话挂上任务（layer/target/version/token/草稿/回灌次数），讨论背景以带标记的上下文块注入下一轮，不重建会话。内存只留活动会话（TTL 30 分钟、最多 8 个、LRU），释放运行时不删历史；继续历史讨论时重新 prepare（旧 token 作废）。
6. **pi 会话只读**：只启用 read/grep/find/ls，`tool_call` 守卫做 realpath 限定；关闭扩展、skill 和 prompt 模板的自动发现，防止递归加载 `pi/index.ts`。会话存放在 `~/.ait-agent/sessions/<project>-<hash8>/`，与用户自己的 pi 会话隔离。

## 0. 当前实现快照（v6，以代码为准）

> 本节描述**现在**的 ait-web；§1 起是 v1–v5 的设计演进记录（其中 §2 / §3 / §5 的进程模型、目录与 provider 细节已被
> ADR-05 / ADR-06 取代，仅作历史保留；数据模型、动作语义、对话闭环硬规则的**语义**不变，执行位置移到了 agent）。

```
浏览器 ──/api/* (x-ait-token)──▶ ait-web server ──/aap/v1/* (x-aap-secret)──▶ ait-agent ──CoreGateway──▶ ait-core
                                      │                                               └──▶ LlmAdapter（pi，由 ait-pi 注入；fake）
                                      └─ /api/workflow/*：workflow-orchestrator（经 agent-client 调 agent，
                                         复用与手动点击完全相同的命令序列；agent 命令面不感知自动模式）
```

**「server 不保存数据、不含业务逻辑」的唯一例外**是工作流控制面：编排器派生 WorkflowState、执行阶段 / chunk 动作、
跑自动链，并把两个 ait-core 没有字段的派生标记（「方案设计已接受」「FSD 标记设计完成」）写进 ait-web 自己的状态文件
（`$AIT_WEB_STATE_DIR/workflow.json`，未设置时为 `~/.ait-web/workflow/<项目>-<hash8>.json`），不碰 `project-docs`。

```
ait-web/
├── README.md / API-PLAN.md / DESIGN.md      使用说明 / 接口规范 / 本文档
├── ui-plan1-v4-demo.html                    plan1 第四版原型（后续迭代对照用）
├── bin/viewer.mjs                           入口：agent 健康检查（aap/1）、令牌、端口递增、装配编排器
├── server/
│   ├── api-contract.mjs                     ROUTES（转发到 AAP v1）+ LOCAL_ROUTES（工作流本地路由）
│   ├── http-guard.mjs                       Host / Origin / Sec-Fetch-Site / Content-Type / 令牌门禁
│   ├── agent-client.mjs                     上游客户端：loopback 限定、注入密钥、流式透传；call() / subscribeEvents()
│   ├── router.mjs                           静态 dist + 门禁 + 转发 + 本地路由分派 + messages 的 confirm 门禁
│   ├── workflow-orchestrator.mjs            控制面：WorkflowState 派生、阶段 / chunk 动作、自动执行器、标记持久化
│   └── workflow-guard.mjs                   发令安检：create / decompose 目标与草稿归属的结构预检
├── test/                                    单测（proxy / layering / http-guard / workflow-guard / workflow-orchestrator）
│   └── e2e/                                 冒烟、协议、真实 core、工作流、浏览器交互、spec-evolution、pi 栈
└── web/                                     Vite 5 + React 18 + TS 5.6 + Tailwind v4 + @xyflow/react 12 + elkjs
    └── src/
        ├── api/        client.ts（boot / info / 工作流）· chat.ts（会话 / SSE）· token.ts
        ├── types/      spec.ts（图 DTO、WorkflowState、会话类型）
        ├── state/      store.tsx
        ├── logic/      workflow / menu / stepActions / chunkActions / fsdPlan / templates / terms …
        ├── views/      GraphView（关系图 + ELK 布局）· WorkflowPane
        ├── panels/     ChatPanel（+ SessionHistory）· FileDetail · ChunkDetail
        ├── components/ WorkflowRail · StageOpbar · ContextMenu · TopBar · SideTree · StatusBar · VersionForm …
        └── console.css / global.css / tokens.css
```

要点（细节与路由见 README「工作流控制面」、接口见 API-PLAN §3.2）：

- **WorkflowState**：`step`（0–10，与 ait-core 10 个 phase 一一对应）/ `sub`（idle / draft / locked）/ `actions` /
  门禁计数 / `chunks`（status + origin）/ `menu`（右键矩阵）/ `gate` / `nextFsd` / `canRevertTo`；每个写动作回执都带新 `state`。
- **自动模式**：PRD 锁定后可开；单循环「取下一个动作 → 执行 → 刷新 → 仍 auto 且未合并则继续」；失败或门禁阻塞停在当前
  阶段并切回手动，不自动重试；设防空转 / 不收敛上限。
- **门禁在服务端再判一次**：前端置灰只是展示；手输的 `/ait <layer> confirm` 在 `router.mjs` 过同一道差集门禁。
- **fail-late 防御**：core 写时门禁不拦「结构上放错位置的目标」（如 FSD split 当 create 目标、草稿夹带其它文件的
  chunk），要到 `version confirm` 才暴露；`workflow-guard.mjs`（发令前）与 agent 的 `draft-guard.mjs`（落盘前）镜像
  validator 规则提前拦截。
- **ait-specgraph/2 项目**（图 DTO 带 `graph_schema`）：一个 PRD 根对应一个顶层 FSD、FSD 锁定附接口评审、
  `version confirm` 是真实终检、代码生成覆盖三类属主、「丢弃」停用——编排规则随图格式切换。

## ADR-06：工作流控制面（v6）

**背景**：v5 之后控制台已能在浏览器走完全流程，但工作流状态由前端自行推导（phase 映射、差集计算、菜单可用性散落在
`web/src/logic`），"看着能点、点了才被拦"；自动执行只存在于编排器的隐藏会话里，用户看不到过程。

**决策**：

1. **服务端是唯一真相**：`workflow-orchestrator.mjs` 由 ait-core 的 state + graph（经 agent）派生 WorkflowState，
   前端不再用差集自算决定能否操作；右键菜单项由服务端矩阵给出（未放行的只显示原因）。
2. **agent 命令面零改动**：auto / manual 的控制只存在于 ait-web server；每个动作复用与手动逐个点击相同的命令序列
   （讨论任务 / `/ait …` / confirm-token 往返），「命令行可独立走完整流程」的契约不破坏。
3. **本地路由而非 agent 端点**：`/api/workflow/status|mode|step|chunk` 由 `router.mjs` 直接交给编排器，
   同样过 token / Origin / JSON 门禁；未登记即 404 的封闭性不变。
4. **无状态可重推导**：除派生标记外不落盘；进程重启后 run 消失但版本工作区无损，所有状态都能从真实 phase / graph 重新推导。
5. **方案设计回到可见对话**（第五版）：「设计 FSD」在右侧对话里发 `/ait fsd create … "<提问>"`（材料来自 `state.nextFsd`），
   草稿由 agent 直写 FSD 文件，用户在草稿卡上「确认锁定 / 丢弃」；服务端 `gen-fsd` 保留给自动模式与命令行。

规格：`docs/plan1-v4-spec.md`；原型：`ui-plan1-v4-demo.html`。

## ADR-07：一条命令面（v7，plan1 第九版本）

**背景**：v6 之后对话区仍封装了 `/ait` 业务动作（草稿卡「确认锁定 / 丢弃 / 写入工作区」、composer 按阶段隐式发命令），
用户无法预期「对话=执行、主图=操作」的一致语义；`fsd decompose` 也缺少按组织架构拆分的引导。

**决策**：

1. **对话区去封装**：删除草稿卡业务按钮与按阶段隐式路由；输入框一律走 `sendChat`，斜杠补全只填文本，草稿只作只读回执。
   唯一保留的对话区交互是 `confirm_required` 安全确认卡（同一命令 + 一次性 token 重发，属安全往返，不是业务封装）。
2. **主图装配命令**：服务端在 `WorkflowState.menu[*].form` / `forms` 下发 `ActionForm`（字段 + `/ait` 模板 + 影响 +
   skill）。右键菜单 / 阶段动作弹 `CommandFormModal` → 填字段 → 实时预览 → `store.submitCommand()` 经 sendMessage
   投递当前可见会话；前端只做 `{{key}}` 替换与引号转义（`web/src/logic/commandForm.ts`），不拼 argv、不复刻白名单。
3. **可见会话优先**：新增 `POST /api/workflow/session` 登记可见会话；编排器 `runCommand` / `discussOnce` / codegen 优先
   投递可见会话（过程与结果经 SSE 进对话），失效或无页面时回退隐藏会话；编排型动作（discard 重放、mark-done、自动链）
   保留 `/api/workflow/step|chunk`。
4. **门禁同源**：表单装配与手输都进 `confirmGate`（messages POST）→ agent `classifyArgs` / 写锁 / confirm-token →
   ait-core phase / validator，不存在第二条写路径。
5. **decompose skill 在 agent**：`ait-agent/src/skills/ait-fsd-decompose`（`fsd-decompose.md` + 最小注册表）按
   `intent.operation === "decompose"` 注入 `[AIT skill · ait-fsd-decompose]` 块；不放开 pi 的 `noSkills:true`，
   不改 ait-core、不改 AAP 事件类型与 `PROTOCOL.md`。

规格：`docs/plan1-v9-spec.md`；原型：`ait-web/ui-plan1-v9-demo.html`。

## 1. 目标与约束

**目标**：做一套 Web SDK，用户在浏览器走完 AIT 全流程（PRD → FSD → TDD → codegen →
version confirm → version merge），形成持续交付迭代工作链。用户只关注需求与设计本身。

**硬约束**：

- 不修改 `Understand-Anything/`（样式蓝本）。
- AIT 核心（`skill/ait/`）**最小增量**：web 是 CLI 的纯消费者；仅新增 2 个只读口子
  （`version list` 命令 + `specgraph export/query --version` flag，见 ADR-02），
  其余零改动。AIT 主线演进不牵连 web。
- 样式核心沿用 `ua-viewer/bin/viewer.mjs` + dashboard：
  暗色 `#0a0a0a` 底、accent `#d4a574`、glass 面板、DM Serif Display /
  JetBrains Mono / Inter、React Flow 图。
- `project-docs/` 为独立 git 仓，web **永不直写** `docs/`、`versions/`、`.meta/`，
  一切持久化经 AIT CLI；只读数据（版本列表/图数据）同样经 CLI，不解析其文件格式。

**已验证的可行性依据**：

- AIT CLI 全命令输出单一 JSON（`{"ok":true,"data"}` / `{"ok":false,"error","code"}`），
  契约见 `ait/cli.py` 头注释 —— 机器友好。
- `prd/fsd/tdd create` 是两阶段契约：无 content 调用返回 `prepare_discussion`
  讨论背景（anchors + 关联 chunk + 上层改动方向 + context_token）；
  带 `--content-file` + `--context-token` 时落盘。这是对话面板的天然挂载点。
- phase gate 表（`new_model_manager.py` gates）：prd ∈ {empty, prd-creating}、
  fsd ∈ {prd-confirm, fsd-creating}、tdd ∈ {fsd-confirm, tdd-creating}。
  右键菜单的可用性直接映射此表。
- 文件/split 结构（`chunk_parser.py` + `new-model-format.md` §2–5b）：**文件名 =
  根 chunk id**（如 `fsd/[FSD]-loan-service.md`）；FSD 文件 = root ＋ N 功能
  split ＋ 恰 1 个 `:TEST`；文件是兄弟依赖边（depends_on）的所有权边界。
  四种关系边（derives/decomposes/details/depends_on）**全部落在 split 上**，
  不是根 chunk 上——web 数据模型必须按「文件 → split → 边」三层建模。
- `prd/fsd/tdd confirm` 与 `revert` 是**层级命令**（只接 `--version`，冻结/解锁
  整层），不接 chunk 参数；`fsd create --parent` 建 derives 边，`fsd decompose
  <父split> <子根id>` 建 decomposes 边，`tdd create <id> --parent <叶split>`
  建 details 边——动作矩阵必须按此挂载。

## 2. 架构（方案 A：Node 单进程壳 + spawn AIT CLI）

```
┌─ 浏览器 SPA（Vite + React + Tailwind v4 + React Flow）─────────────┐
│  版本选择器(baseline/版本) │ Chunk 图+diff高亮 │ 层级树 │ 对话Dock    │
└───────────────┬ REST + SSE（token 鉴权，127.0.0.1 only）────────────┘
┌───────────────▼ ait-web server（Node 单进程，仿 viewer.mjs）───────┐
│ 静态服务+API路由 │ AitBridge(spawn ait) │ ChatService(Agent SDK)    │
│ 危险操作网关(二次确认+审计) │ AgentProvider 接口(claude-sdk 首选)   │
└──┬ spawn(cwd=宿主项目根)──────────────┬ in-process SDK 调用 ────────┘
┌──▼ AIT CLI（最小增量）───────────────┐ ┌▼ Claude Agent SDK ─────────┐
│ version list(新) / specgraph         │ │ @anthropic-ai/claude-      │
│ export --version(新flag) / 其余零改动│ │ agent-sdk: query() 流式 +  │
│ version/prd/fsd/tdd/codegen/...     │ │ session resume + 只读工具   │
└──┬ 单一 JSON 契约 ───────────────────┘ └─────────────────────────────┘
┌──▼ project-docs（独立 git 仓，仅经 CLI 读写）───────────────────────┐
│ docs/{prd,fsd,tdd} │ .meta/specgraph.yaml │ versions/               │
└─────────────────────────────────────────────────────────────────────┘
```

### ADR-01：AIT 接入边界 —— spawn CLI 而非直连 Python 包

- **Status**: Accepted
- **Context**: web 需要稳定边界；CLI 已有单一 JSON 契约。
- **Decision**: AitBridge spawn `ait` 子进程，消费 stdout JSON。
- **Consequences**: 每操作一次 spawn（几百 ms）；换取契约稳定、ait-web 与 AIT 版本解耦。

### ADR-02：版本视图数据出口 —— 新增 2 个只读 CLI 口子（v2 修订）

- **Status**: Accepted
- **Context**: web 需按「baseline / 指定版本」切换图视图。核实：
  `combined_specgraph(root, version=None)` 传 None 即纯 baseline（`specgraph.py:579`），
  但 `specgraph export/query` 硬编码 `current()`；`VersionManager.list_versions()`
  已存在（`version_manager.py:201`）但 CLI 无枚举命令。替代方案是 web 直读
  `.meta/*.yaml` 与 `versions/` —— 只读不违反「不直写」，但把 VersionMeta/
  specgraph 文件格式演进耦合进 web。
- **Decision**: AIT 增量两处（只读、向后兼容，~20 行）：
  1. `ait version list` —— 包装已有 `list_versions()`，返回
     `[{version, status, merged_at, created_at, based_on}]`；
  2. `ait specgraph export --version <v>` 与 `query --version <v>`，
     `--version baseline` 表示纯基线。
- **Consequences**: AIT 需走自身 dogfood 流程合入（version create → … → merge）；
  换来 web 永不感知 project-docs 文件格式。

**方案对比结论**（加权评估过 A/B/C 三案）：

- A. Node 壳 + spawn CLI —— ✅ 侵入最小、契约稳定、单进程部署。
- B. Python FastAPI 直连 ait 包 —— 耦合内部 API，随版本漂移；双运行时。弃。
- C. 纯前端 —— 无对话、无写操作。弃。
- A 的代价：每操作一次 spawn（几百 ms，可接受）；细粒度进度只能靠 SSE 转发 stdout。

**安全性继承 viewer.mjs 模型并升级**（viewer 是只读，本工具可写）：

- 绑定 127.0.0.1；一次性 `?token=`；路径相对化 + 白名单。
- 新增：危险动作（confirm/revert/merge/version confirm/revert）二次确认对话框，
  显示将执行的命令原文 + 影响范围。
- 新增：全量审计日志 `ait-web.audit.jsonl`（时间/命令/参数/结果/耗时）。

**GA 安全模型（2026-09-30 加固，取代上面三条中的对应细节）**：

- **请求门禁**（`server/http-guard.mjs`）：`Host` ∈ `127.0.0.1|localhost:<port>`（防 DNS
  rebinding）；带 `Origin` 必须同源、`Sec-Fetch-Site` ∈ same-origin/none；令牌**只**经
  `x-ait-token` 头、`timingSafeEqual` 比较（`?token=` 仅首次加载页面用，前端转存
  sessionStorage 后 `replaceState` 清除）；写请求强制 `application/json`。自定义头 + JSON 迫使
  跨源请求走预检，服务端不响应 CORS → 浏览器拦截。dev 源须 `AIT_WEB_DEV_ORIGIN` 显式放行，
  vite 代理不再注入令牌。
- **`/api/exec` 白名单**（`guard.mjs COMMAND_SPECS`）：只放行前端实际调用的形状，位置参数/flag
  逐个正则校验，未声明 flag 一律拒绝——`acceptance set`、`init`、`--content-file`、
  `--skip-context` 不可经 Web 注入。chunk 写入只走 `/api/write/chunk` 与 chat commit。
- **写锁 + 开发版本校验**：全部写操作（exec 写类、write/chunk、commit、acceptance run）经单一
  `WriteLock` 串行，忙碌返回 `WRITE_BUSY`；写目标必须 = 当前开发版本（`VERSION_NOT_WRITABLE`）。
- **写命令超时不强杀（关键决策）**：`version_manager` 回滚依赖 `except Exception:
  _restore_state(backup)`；Python 默认 SIGTERM 直接终止、SIGINT 抛 KeyboardInterrupt
  （BaseException），都绕过回滚。故写类硬时限 900s（CLI 内 acceptance 自带 600s），到时返回
  `CLI_STILL_RUNNING` 但不发信号，写锁持有到进程退出；只读类与 acceptance run 超时对进程组
  SIGTERM→5s→SIGKILL（连带 `shell=True` 派生的 shell）。
- **不展示假数据**：删除 mock 回落，CLI 失败/输出超限（`CLI_OUTPUT_TOO_LARGE`，默认 32MB）
  时前端显示错误页 + 原因码 + 重试。
- **审计**：移出宿主工作区（`$AIT_WEB_AUDIT_DIR` 或 `~/.ait-web/audit/<basename>-<hash8>.jsonl`），
  异步追加、5MB 轮转保留 3 份，读写都记（kind 字段），不记正文/令牌/提示词。
- **静态服务**：异步读取、CSP（放行 Google Fonts）、nosniff、`Referrer-Policy: no-referrer`、
  `X-Frame-Options: DENY`，`.map` 一律 404。

### 版本视图模型（决策 ③ 的 UI 落地）

顶栏版本选择器：`[baseline] [v2.83 ●当前 developing] [v2.82 ✓merged] …`
（数据源 `ait version list`；merged 版本默认折叠可展开）。

| 视图 | 数据 | 视觉 |
|---|---|---|
| baseline | `export --version baseline` | 全部节点常态渲染（无 diff 标记） |
| open version | `export --version v2.83`（combined view） | 本版本 changed chunk → 红 `#e05252` 描边；受影响下游 → 黄 `#d4a030`（沿用 dashboard diff token） |
| merged version | 同 open（历史快照，只读） | 节点半透明 + 禁用右键写动作 |

版本切换只影响**图/树视图与右键菜单可用性**；对话面板始终绑定「当前开发版本」，
避免在历史视图里误写。选中版本时右侧可看 `version status` 详情
（working/staged/committed chunk 列表 + by_action 统计）。

## 3. 目录结构（历史：v1–v4 单进程方案）

> 下列文件（`ait-bridge.mjs`、`chat-service.mjs`、`agent/`）已随 ADR-05 迁入 ait-agent / ait-pi 而不存在，
> 高保真原型 `ui-preview.html` 也已删除。**当前目录见 [§0](#0-当前实现快照v6以代码为准)。**

```
ait-web/
├── DESIGN.md               # 本文档
├── bin/viewer.mjs          # 入口壳：--port/--no-open + token 打印（仿原版 391 行结构）
├── server/
│   ├── router.mjs          # /api/* 路由 + 静态 dist 服务
│   ├── ait-bridge.mjs      # spawn ait 子进程，解析 JSON 契约；runtime 探测
│   │                       #   (./skill/ait/.venv/bin/ait vs bin/ait.cmd)
│   ├── chat-service.mjs    # SSE 会话编排：session store(intent+token) / 背景裁剪注入
│   │                       #   / 草稿预览 / 落盘前 re-prepare / 校验回灌循环
│   │                       #   草稿临时文件: os.tmpdir()/ait-web/<sessionId>/*.md
│   │                       #   （绝不落在 project-docs 内，避免污染独立 git 仓）
│   ├── agent/              # AgentProvider 接口 + claude-sdk 实现（见 §5）
│   └── guard.mjs           # 危险操作网关 + 审计日志
└── web/                    # Vite + React + Tailwind v4 + React Flow
    ├── src/tokens.css      # 复制 dashboard @theme（#0a0a0a/#d4a574/glass/三字体）
    ├── views/GraphView/    # 文件图（节点=文件，内含 split 分段）+ diff 高亮（数据：specgraph export --version）
    ├── views/TreeView/     # docs/ 文件树 + 文件内 split 大纲（chunk 操作主界面）
    ├── panels/ChatPanel/   # 对话面板（右侧 Dock，chunk 上下文携带）
    ├── panels/FileDetail/  # 文件大纲：root/功能 split/:TEST 分节 + specgraph 边
    │                       # + TDD target_file + chunk 级 diff
    └── components/
        ├── PipelineBar/    # version 状态机进度条
        └── VersionSelect/  # 版本选择器（baseline / open / merged）
```

### 数据模型（v3：文件 / chunk / 边 三层）

web 端领域模型对齐 `new-model-format.md`，不压扁成根 chunk 平铺图：

| 实体 | 键 | 说明 |
|---|---|---|
| File | `docs/<layer>/<根chunkid>.md` | 一等公民：**文件名 = 根 chunk id**；FSD 文件 = root ＋ N 功能 split ＋ 恰 1 个 `:TEST`；文件 = 兄弟 depends_on 边的所有权边界 |
| Chunk | `@id`（含 split） | root / 功能 split / `:TEST` / PRD 需求 chunk（用户故事＋EARS）/ TDD 根（绑 `target_file`） |
| Edge | derives / decomposes / details / depends_on | **边全部落在 split 上**；specgraph 是唯一权威存储，web 只读消费 |

图视图：**节点 = 文件**（根 chunk 与文件一一对应），节点内分段显示 split 与
`:TEST` 状态，TDD 节点显示 `target_file`；点击节点 → FileDetail 文件大纲。
验收三层判据在 UI 的落点：PRD 需求 chunk（用户级）/ FSD `:TEST`（文件级集成）/
TDD（单测）各有专属标识与详情区块。diff 高亮粒度到 **chunk（split）**，
不整文件标红。

## 4. 右键动作矩阵（v3 修订：对象 = 文件 / split / 层）

**关键修正**：`prd/fsd/tdd confirm` 与 `revert` 是**层级命令**（只接 `--version`，
冻结/解锁整层），不接 chunk 参数——挂在文件/层菜单上，语义是"确认本层"，
确认弹窗需列出本层全部 working chunk 的影响预览。

| 右键对象 | phase 相关动作 | 底层命令 |
|---|---|---|
| 文件（根 chunk） | 发起讨论（两阶段 create 无 content） | `prd/fsd/tdd create <根id> --version v` |
| PRD 需求 chunk（split） | 修改需求 chunk（默认 modify 判据） | `prd create <根id> --action modify --content-file …` |
| FSD 功能 split | 修改 split（含 depends_on 申报块）/ **decompose 拆出子 FSD** | `fsd create <根id> --action modify` / `fsd decompose <父split> <子根id> --content-file …` |
| FSD `:TEST` 或叶 split | details 出 TDD | `tdd create <[TDD]-id> --parent <叶split>` |
| TDD 文件 | codegen 准备（显示 target_file） | `codegen prepare <[TDD]-根id>` |
| 层/版本 | confirm 本层 / revert 本层 / version create·confirm·merge·status | `prd\|fsd\|tdd confirm --version v` / `version *` |
| 任意 split | impact / deps / 搜索引用 / 引用进对话 | `impact` / `deps` / `search` |

`derives` 边由 `fsd create --parent <PRD 根>` 出生；`depends_on` 只能对同文件
兄弟 split 申报（fsd create 内容中的临时 yaml 块，建边后剥离）。不可用动作置灰
并显示 phase gate 原因（如 "FSD_NOT_CONFIRMED: tdd create 需 fsd-confirm"）。
**merged 版本视图下所有写动作禁用**，仅保留分析类。

## 5. 对话闭环（决策 ①④：Agent SDK + chunk 上下文携带）

```
① 右键 chunk → 发起讨论
   prd/fsd/tdd create（无 content）→ prepare_discussion 返回
   anchors + 关联 chunk + 上层改动方向 + context_token
② 上下文注入对话（见 5.2）
   讨论背景 + chunk 定位（file + chunk id）→ Agent SDK 首条消息
   agent 以宿主项目根为 cwd，可用只读工具按需读 docs/ 现状
③ 收敛 → 生成 chunk 草稿
   agent 按 new-model-format 产出完整 chunk markdown，ChatPanel 预览（等宽 + diff）
④ 落盘（用户点击确认）
   ait xxx create --content-file + --context-token → AIT 校验
⑤ 校验失败 → 回灌对话
   error code + details 作为纠错消息注入，agent 修正重试（上限 3 次，转人工）
⑥ confirm 进入下一层
   状态机推进（prd-confirm → fsd-creating → …），图/树视图刷新高亮
```

### 5.1 LLM 接入：Claude Agent SDK（ADR-03，修订原「裸 spawn」决策）

- **Status**: **Superseded（2026-09-30 GA 加固）**——claude-sdk 通道始终只是探测存根、从未
  端到端验证，已删除（`server/agent/claude-sdk.mjs`）；唯一通道为 §5.5 的 stream-json CLI
  （cbc 或 `--agent` 指定的兼容 CLI）。以下保留为历史决策记录。
- **原 Status**: Accepted（替代 v1 的「spawn claude -p 解析 stdout」）
- **Context**: 裸 spawn 需要自行解析 stream-json、自管理会话续接与工具权限，
  脆弱且重复造轮子。
- **Decision**: chat-service 通过 `@anthropic-ai/claude-agent-sdk`（Node in-process）
  驱动对话：`query({ prompt, options })` 异步迭代事件流 → SSE 转发浏览器；
  会话续接用 SDK session id（resume），多轮上下文不重注入全量背景。
- **权限模型**：对话 agent **只读**（Read/Grep/Glob，cwd=宿主项目根），
  allowedTools 白名单收口；一切写操作仍走 ait-bridge + 用户二次确认 ——
  「AI 可以看任何 chunk，但不能自己改」是安全边界。
- **Consequences**: 依赖 Node 侧 SDK 包与本机登录态（启动探测，失败则对话面板
  降级提示，不影响 M1 图/树/右键）；`agent/` 保留 Provider 接口，
  未来可挂 codex / 直连 API 实现。

### 5.2 chunk 上下文携带（决策 ④）

两层机制，注入的都是「定位信息」而非全文 —— agent 自己按需读文件，
与 AIT「按需精确投递」的上下文治理理念一致：

| 层级 | 触发 | 内容 |
|---|---|---|
| 会话锚（隐式） | 右键文件/两阶段 create 发起讨论 | prepare_discussion 背景（anchors/related/upstream/intent）＋ 目标 chunk 的定位对（`file 路径 + chunk id`，id 可含 split，如 `[FSD]-loan-service:quota-check`） |
| 消息引用（显式） | 输入框 `@` 补全，可多个，**支持 split 级** | 被引用 chunk 的定位对，随消息发送 |

**注入格式**（system prompt 首块）：

```
[AIT 上下文]
版本: v2.83 (fsd-creating)
目标: [FSD]-loan-service:quota-check → docs/fsd/[FSD]-loan-service.md
讨论背景: <prepare_discussion JSON 摘要>
引用: [PRD]-loan:quota → docs/prd/[PRD]-loan.md
规则: 产出须符合 skill/ait/references/new-model-format.md 的 chunk 格式
（PRD 需求 chunk 须含用户故事 + EARS 验收标准；FSD 功能 split 须含能力契约）
```

**ChatPanel UI**：上下文条显示已携带 chunk chips（×可移除、@可追加），
每条消息角落显示该轮携带的引用清单；发送时 server 把 chips 合并进注入块。

**背景裁剪策略（v4）**：`prepare_discussion` 返回的 anchors/related/linked/upstream
每项**都带 chunk 全文**（`_context_item_for_spec` 返回 `file/heading/content`），
PRD 形态下 related 可能几十个 chunk。后台按 token 预算裁剪后再注入：
保留 `id/file/heading` 全量，正文按优先级（target > anchor > linked/upstream > related）
截断。裁剪是安全的——context_token 由 CLI 侧对**完整** bundle 计算，与注入量无关。

**两个 doc root（必须告知 agent）**：baseline 在 `docs/`，**本版本工作副本在
`versions/<v>/`**（`new_model_manager.py:_context_item_for_spec`）。只给 `docs/`
会让 agent 误判 chunk 是否已存在。

### 5.3 Agent SDK 接入配置（ADR-03 落地细节）

**依赖**：`npm i @anthropic-ai/claude-agent-sdk`（Node ≥18）。SDK 把 Claude Code
原生二进制作为**可选依赖**捆绑；若包管理器跳过可选依赖会报
`Native CLI binary for <platform>-<arch> not found`，此时用
`options.pathToClaudeCodeExecutable` 指向本机已有的 `claude` 二进制。

**鉴权**：三选一——`ANTHROPIC_API_KEY` 环境变量 / 本机已有 `claude login` 登录态 /
组织网关。**ait-web 不保存、不中转任何密钥**；启动时做一次探测，失败则对话面板降级
（§7）。本机当前未探测到 `ANTHROPIC_API_KEY`，探测步骤不可省。

**options 最小集**（对齐「AI 可以看任何 chunk，但不能自己改」）：

```js
query({
  prompt,                                    // 首轮带注入块；后续轮 resume + 纯用户消息
  options: {
    cwd: hostProjectRoot,                    // 宿主项目根（docs/ 与 versions/ 的父目录）
    systemPrompt: { type: "preset", preset: "claude_code", append: AIT_RULES },
    tools: ["Read", "Grep", "Glob"],         // ← 真正的工具集收口
    allowedTools: ["Read", "Grep", "Glob"],  // 仅"免提示自动批准"，不限制工具集
    disallowedTools: ["Bash", "Write", "Edit", "WebFetch", "WebSearch"],
    permissionMode: "default",               // 绝不用 bypassPermissions
    permissionPrompts: "none",               // 无人值守：会提示的调用直接拒，不挂起
    settingSources: [],                      // 不加载宿主 .claude 设置，避免 CLAUDE.md/hooks 污染
    maxTurns: 8,
    resume: session.sdkSessionId,            // 多轮续接
    env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: "ait-web" },
  },
})
```

> **v4 修正**：原「allowedTools 白名单收口」表述不准确——`allowedTools` 只负责免提示
> 批准，**不限制可用工具集**。收口靠 `tools` 白名单 + `disallowedTools` 黑名单。

**会话续接**：`session_id` 取自首条 `SDKSystemMessage`（`type:"system", subtype:"init"`），
存进 `Session.sdkSessionId`，后续每轮 `resume` 带回，避免重注入全量背景。

**事件 → SSE 归一化**：`stream_event`（需 `includePartialMessages:true` 做打字机）→
`text_delta`；`assistant` → 完整消息（含 tool_use）；`result` → 轮次结束
（`errors` / `permission_denials` / `total_cost_usd`）；`system/permission_denied`
→ 越权被拒提示。取消用 `AbortController` + `query.interrupt()`。

### 5.4 后台会话状态机（v4）

```js
Session = {
  id, version, layer,
  intent: { target_id, parent_id, file, action, overrides, operation }, // 原样回填
  token: "ctx-v1.<sha256>",   // prepare 时取，写时原样带
  background,                 // 裁剪后的 prepare_discussion 返回体
  sdkSessionId,               // Agent SDK resume 用
  draft: { chunkId, markdown } | null,
  retries: 0,                 // 上限 3
  status: "discussing" | "drafting" | "writing" | "committed" | "failed",
}
```

| 端点 | 行为 |
|---|---|
| `POST /api/chat/discussions` | bridge 调两阶段 create（无 content）→ 存 token+intent → 建会话；相位门禁不过时返回 code 供 UI 置灰 |
| `POST /api/chat/:id/messages` | SSE：agent 事件流 + 末尾 draft 事件 |
| `POST /api/chat/:id/draft` | 本地轻量预览校验（不落盘） |
| `POST /api/chat/:id/commit` | 写 `os.tmpdir()` 临时 md → guard 二次确认 → `ait <layer> create --content-file … --context-token …` |

**落盘三条硬规则**：① intent 必须原样回填（token 绑定
`layer/target/parent/file/action/overrides/operation` 与实际背景，改任一即
`CONTEXT_TOKEN_STALE`）——故 `action` 在**发起讨论时锁定**，落盘时不可改；
② 临时文件只在 `os.tmpdir()`；③ 写前**重新 `prepare_discussion` 比对 token**。

**回灌循环（错误码 → 动作）**：`CONTEXT_TOKEN_STALE` → 重注入背景、重出草稿；
`PRD_REQUIREMENT_CONTRACT_VIOLATION` → 补用户故事 + EARS；
`DUPLICATE_BASELINE_CHUNK` → 从 content 剔除未变化的既有 chunk；
`ROOT_CHUNK_REQUIRED` → 补根 chunk 及其自身正文；
`TARGET_FILE_SCOPE_ESCAPE` → 修正 target_file；`*_NOT_CONFIRMED` → 终止转人工。
重试上限 3 次。

### 5.5 多 Provider：CodeBuddy CLI 接入（ADR-04，v4）

- **Status**: Accepted
- **Context**: 需支持非 Claude 客户端（如 CodeBuddy）。实测本机 `codebuddy`/`cbc`
  2.95.0 具备与 Claude Code CLI 同构的 headless 协议：`-p` 打印模式、
  `--output-format stream-json`（实时流）、`--input-format stream-json`（流式输入
  多轮）、`--include-partial-messages`、`-r/--resume <sessionId>`、`--fork-session`、
  `--tools`（工具集收口）、`--allowedTools`/`--disallowedTools`、`--permission-mode`、
  `--setting-sources`、`--json-schema`（结构化输出）、`--model`（claude/gemini/gpt/
  glm/kimi/deepseek…）。但**无官方 Node SDK**（官方文档仅覆盖 IDE/MCP），只能 spawn CLI。
- **Decision**: `server/agent/` 以 AgentProvider 接口承载双实现，
  两者输出**同一 AgentEvent 归一化事件流**，chat-service 不感知差异：

```js
// server/agent/provider.mjs
export const AgentProvider = {
  id,                                  // "claude-sdk" | "codebuddy-cli"
  async probe(),                       // → {ok, reason}；启动探测与降级
  startSession({ systemPrompt, cwd }), // → sessionId
  send(sessionId, text),               // → AsyncIterable<AgentEvent>
  interrupt(sessionId),
};
// AgentEvent: { type: "text_delta" | "tool_use" | "done" | "error", ... }
```

- **会话形态**：codebuddy Provider 用**长驻进程 + `--input-format stream-json`**
  做多轮（stdin 持续写入用户消息），优于每轮 spawn + `--resume`（省冷启动）；
  session_id 取自 init 消息（与 Claude 同构，字段名以登录后实测为准）。
- **鉴权**：CodeBuddy 用自身登录态，**不需要 ANTHROPIC_API_KEY**。本机当前
  session 已过期（实测 headless 返回 `Authentication required. Please use /login`），
  接入前须交互式 `/login` 一次。
- **工具收口**：`--tools "Read,Grep,Glob"` + `--disallowedTools`，与 §5.3 同口径；
  内置工具名是否与 Claude 完全一致需登录后实测（帮助示例以 `Bash` 开头，推测同构）。
- **Consequences**: spawn 方式的脆弱点（自解析 stream-json、自管会话续接）被限制在
  单个 Provider 文件内；模型池扩大（glm/kimi/deepseek 等）。默认 Provider 由启动
  探测顺序决定：claude-sdk → codebuddy-cli → 降级提示。
- **GA 修订（2026-09-30）**：
  - 探测顺序改为 `--agent` 指定 CLI → cbc → 降级（claude-sdk 已移除，见 §5.1）。
  - **Read 范围收口（实测）**：Read 放进 `--allowedTools` 时 `Read /etc/hosts` 会成功（自动放行
    与路径无关）→ Read/Grep/Glob 不再进 allowedTools；default 权限模式下项目（cwd）内读取自动
    放行、项目外 headless 自动拒绝；`control_request` 兜底应答按 realpath 校验路径并即时应答。
  - **system prompt 不经 argv**：`--help` 探测 `--append-system-prompt-file`，支持则写 0600
    临时文件（会话结束删除），否则（cbc 2.95）作为首条 stdin 用户消息的前导块。
  - **会话生命周期**：空闲 30 分钟回收、上限 8（LRU 淘汰）、新开讨论关闭旧会话
    （`POST /api/chat/:id/close`）、服务退出回收全部 agent 进程组。
  - **单轮互斥 + 断连收尾**：同一会话同时只允许一轮（`TURN_IN_PROGRESS`）；SSE 断连时
    服务端继续读取该轮直到 `result`（上限 30s，否则 kill），剩余输出不串到下一轮。
  - **空闲看门狗**：按最后一次 stdout 活动计时（任意字节），持续输出的长轮次不会被误杀。
  - **围栏**：外层 4 反引号 ` ````ait-chunk ` / ` ````code `，`server/fence.mjs` 按行状态机解析
    （闭围栏同字符且长度 ≥ 开围栏，未闭合无效，多个取最长）。

## 6. 分期

| 里程碑 | 范围 | 验证标准 |
|---|---|---|
| M1 壳+双视图+右键执行 ✅（2026-09-20） | viewer 壳、tokens 迁移、版本选择器（含 ADR-02 的 2 个 CLI 口子）、图+树+diff 高亮、右键菜单+二次确认、审计日志 | web 上完成 `version create → prd create(手填) → confirm`，且能切 baseline/v2.83 视图 |
| M2 对话闭环 ✅（2026-09-20，Provider=codebuddy-cli） | Agent SDK 接入、chunk 上下文携带（chips + @ 引用）、背景注入、草稿预览 diff、落盘+回灌 | 对话里携带 2 个 chunk 引用，讨论并生成一个合法 PRD chunk 落盘成功 |
| M0 AIT 侧只读口子 ✅（2026-09-21） | `ait version list` + `specgraph export/query --version`（json 三层契约），dogfood v2.96 合入 | ait-web `source: "cli"`（91 版本/124 文件/209 边），前端零改动 |
| M3 持续交付链 ✅（2026-09-21） | impact 高亮（图黄色描边+影响链明细+缓存）、链式推进向导（ChainWizard，编排既有动作）、PipelineBar 步进可点击、codegen bundle 注入对话（code 围栏草稿+复制采用，不代写文件）、acceptance run（600s 长任务端点） | 演示项目全 HTTP 走通 version create → prd/fsd/tdd → codegen 会话（agent 真实产出 52 行代码草稿）→ acceptance run 通过 |

## 7. 风险与应对

| 风险 | 应对 |
|---|---|
| Web 写独立 git 仓，破坏面大于只读 viewer | 全部写走 CLI（自带 phase gate+校验）+ 二次确认 + 审计日志；web 不直写 docs/ |
| LLM 产出不合格式/校验失败 | 两阶段契约回灌自愈，上限 3 次转人工 |
| context_token 时效 | **写前重新 `prepare_discussion` 并比对 token**（v4：`version status` 检测不到背景漂移——背景变了但版本号不变时它照样通过） |
| Windows ait.cmd / 编码 | ait-bridge runtime 探测；CLI 已强制 UTF-8 stdout |
| Agent SDK 未安装/未登录 | 启动探测 + 对话面板降级提示，不影响 M1 功能 |
| 对话 agent 越权写文件 | SDK allowedTools 只读白名单 + cwd 收口；写操作唯一入口是 ait-bridge |
| merged 版本误操作 | merged 视图只读化：写动作禁用 + 节点半透明 |
| @ 引用过多撑爆上下文 | chips 数量上限（如 8）+ 只注入定位三元组不注入全文 |

## 8. 待办（实现顺序）

> 进度标记（2026-09-21）：✅ = 已交付并验收；全部里程碑（M0–M3）完成。

1. ✅ M0（2026-09-21，AIT 侧，dogfood v2.96 合入）：`ait version list` +
   `specgraph export --version [--format json|dot]`（json = `{files, edges}` 三层契约，
   正文只读解析、版本视图 changed/affected 标注、`--fmt` 别名）+ `specgraph query --version`。
   单测 `tests/test_specgraph_version_hooks.py`（6 用例）；ait-bridge mock 回落自动切换
   真实数据（91 版本/124 文件/209 边，`source: "cli"`）。
1. ✅ M0-2 Agent 准备（2026-09-20）：Provider = **codebuddy-cli**（登录态有效，长驻
   `--input-format stream-json` 进程 + 事件归一化 + `--tools "Read,Grep,Glob"` 收口 +
   control_request 自动应答 + 120s 看门狗）；claude-sdk 为探测存根（探测顺序 claude-sdk →
   codebuddy-cli → 降级不变）。实测协议结论记于 `server/agent/codebuddy-cli.mjs` 头注释。
2. ✅ M1-1（2026-09-20）：`bin/viewer.mjs` 壳 + `server/router.mjs` + ait-bridge（runtime 探测
   repo-venv → PATH；mock fallback）
3. ✅ M1-2（2026-09-20）：`web/` 脚手架（Vite5 + React18 + TS + Tailwind v4 @theme + React Flow）
   + tokens.css + VersionSelect
4. ✅ M1-3（2026-09-20）：TreeView + SideTree + FileDetail（分节/正文/specgraph 边 chips/
   codegen 入口）
5. ✅ M1-4（2026-09-20）：GraphView（React Flow 文件节点 + split 行级 Handle 挂边 +
   四种边样式 + diff 高亮 + MiniMap/Controls 暗色化）
6. ✅ M1-5（2026-09-20）：右键动作矩阵（文件级/split 级 + phase gate 置灰原因码）+
   guard.mjs 危险操作二次确认 + 审计日志 `.ait-web.audit.jsonl`
7. ✅ M1 验收（2026-09-20）：浏览器走通 version create → prd create(手填) → prd confirm
   （真实 CLI）；baseline/开发/merged 三视图切换截图核验通过
8. ✅ M2（2026-09-20）：chat-service 会话状态机（prepare 取 token + 背景裁剪注入 + 草稿
   `ait-chunk` 围栏抽取 + commit 前 re-prepare 比对）+ ChatPanel（chips/@ 引用 split 级、
   打字机流、草稿卡确认落盘）+ 回灌循环（实战：`PRD_REQUIREMENT_CONTRACT_VIOLATION` 与
   `ROOT_CHUNK_REQUIRED` 两次自愈后落盘成功）；验收 = 携带 2 引用生成合法 PRD chunk 落盘
   `versions/v1.0/prd/[PRD]-loan.md`，phase empty → prd-creating
9. ✅ M3-1 impact 高亮（2026-09-21）：`GET /api/impact` 端点 + store 按 (devVersion, target)
   缓存 + GraphView 黄色描边（文件级/行级）+ 影响链明细（FileDetail 可点击跳转）+ 状态横幅。
   修复切换缺陷：CLI 数据可用时 phase 不再回落 mockPhase、developing 判定适配 phase 值。
10. ✅ M3-2 链式推进向导（2026-09-21）：ChainWizard（起点 chunk 的 derives/decomposes/details
   链路推导 + 分步引导，编排既有 editor/confirm 动作，不造第二条写路径）；PipelineBar 九步
   可点击（create 步 → 向导；confirm/merge 步 → guard 确认流）。修复 fsd+parent 误路由 bug
   （parent 为 PRD 根时应为 `fsd create --parent` 而非 `decompose`，三处 buildCreateArgs 同步）。
11. ✅ M3-3 codegen 闭环 + acceptance（2026-09-21）：`POST /api/chat/codegen`（prepare → 读
   bundle（限 os.tmpdir()/ait-codegen/）→ 注入只读 agent 会话，code 围栏草稿 + 复制采用，
   commit 路径按安全边界拒绝）+ `POST /api/acceptance/run`（600s 长任务端点，命令为用户
   CLI 侧自配，web 不碰配置）。
12. ✅ M3 验收（2026-09-21）：演示项目全 HTTP 闭环 version create → prd/fsd/tdd create+confirm
   （含二次确认 confirm:true 流）→ codegen 会话（bundle 2089 bytes 注入，agent 真实产出
   52 行 check_quota 代码草稿）→ acceptance run 通过。验收后演示项目已清理。
