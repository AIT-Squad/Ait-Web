# ait-web ↔ ait-agent 接口规范

> 本文规定**如何定义请求、如何定义接口**，以及现有接口清单与新增流程。
>
> 三份文档的分工：
>
> | 文档 | 作用 |
> |---|---|
> | 本文 `API-PLAN.md` | 规范：选型结论、请求定义约定、接口分类、新增流程 |
> | [`ait-agent/PROTOCOL.md`](https://github.com/AIT-Squad/ait-agent/blob/main/PROTOCOL.md) | 协议细节：AAP v1 的每个端点、事件、错误码、超时 |
> | [`server/api-contract.mjs`](./server/api-contract.mjs) | 可执行路由表：web 对外接口定义的唯一来源（`ROUTES` 转发 + `LOCAL_ROUTES` 本地） |
>
> 现状口径（v2.0 投递 / 订阅模型 + v3 工作流控制面）：早期的旁路端点（`/api/exec`、`/api/write/chunk`、
> `/api/acceptance/run`、`/api/specgraph`、`/api/impact`、`/api/chat/sessions/:id/commit|resume|abort`）已全部下线，
> 能力收编为 `/ait` 会话命令与 `POST /api/info`，访问一律 404。

---

## 1. 通信方式选型

**结论：HTTP/1.1 + JSON（请求-响应）+ SSE（单向流）。不引入 WebSocket。**

| 交互类型 | 选用的传输 | 说明 |
|---|---|---|
| 查询、命令投递、开关会话 | HTTP 请求-响应 | 一问一答，标准 REST 语义 |
| 一轮对话的执行产出 | `GET …/events`（SSE 长连接，按会话订阅） | 服务端→客户端单向推送；投递（POST messages）只回 202 回执，产出走订阅 |
| 工作流状态 | `GET /api/workflow/status` 轮询 | run 处于 `running` 时前端每 1.5s 拉一次，到终态即停（尚未接入 SSE） |

**为什么流式不用 WebSocket**：流式是"服务端→客户端"单向推送，SSE 原生支持、浏览器用 `fetch` 读流即可、就是普通 HTTP
（不受代理/upgrade 影响）。WebSocket 的价值是"双向随时互发"，本场景客户端只在开始时发一次投递，用不上。

**中途控制（如"停止生成"）不复用数据流**：中止是 `/ait abort` 控制命令，经同一条 `POST …/messages` 投递，
用 session id 关联到正在跑的那条流。控制面与数据面分离，双方都不需要在一条连接里做消息分发。

**断线续传**：订阅带 `?afterSeq=N` 时，agent 原子地先回放该游标之后的内存事件再接实时流；首个事件恒为 `ready{lastSeq}`。
浏览器断开只移除该订阅端，不中止进行中的一轮。

**何时重新评估**：出现"服务端在客户端没发起请求时主动推送"（如多标签页同步工作流状态 / 写锁状态）时，
**仍不迁移 WebSocket**，而是新增一条常驻 SSE 广播端点（见 §5）。

---

## 2. 请求定义规范

### 2.1 传输与鉴权

| 项 | 规则 |
|---|---|
| 监听 | 两侧都只绑定 `127.0.0.1`；agent 端口由 `--port 0` 随机分配 |
| web→agent | 上游地址只能是 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`（禁止非 loopback，防转发器变成 SSRF 原语） |
| 密钥 | `x-aap-secret`，由 launcher 生成（32 字节随机），**只经环境变量**，常量时间比较 |
| 浏览器→web | `x-ait-token` 请求头，常量时间比较；令牌不出现在 query 中（页面首次加载后即转存 sessionStorage 并清除地址栏） |
| 请求头转发 | 浏览器的 Cookie / Origin / Sec-Fetch-* / token **一律不转发**给 agent |
| 写请求 | 必须 `Content-Type: application/json`，请求体 ≤ 2MB |

### 2.2 方法与幂等

| 方法 | 语义 | 幂等 |
|---|---|---|
| `GET` | 只读查询，不产生副作用 | 是（可重试） |
| `POST` | 命令投递、会话操作、查询（`/info`）、工作流动作 | 否 |

### 2.3 统一信封

请求与响应都是 JSON 对象：

```jsonc
// 成功
{ "ok": true,  ...业务字段 }
// 失败
{ "ok": false, "code": "WRITE_BUSY", "error": "有写操作进行中" }
```

- 业务结果沿用 ait-core 的 `data` / `code` / `error`，另附 `cmd`（展示用命令原文）、`durationMs`、`stillRunning`
- **`ok:false` 也可能是 HTTP 200**（agent / core 自身业务错误码原样透传，如 `PRD_REQUIREMENT_CONTRACT_VIOLATION`、
  工作流门禁拒绝）；非 JSON 响应由前端归一为 `{ok:false, code:"HTTP_<status>"}`
- 消息投递成功回 `202 {ok:true, accepted:true, seq}`；同一会话已有一轮在进行回 `409 TURN_IN_PROGRESS`
- HTTP 状态码只表达"传输/协议层"语义：409 互斥 / 需确认、404/405 路由未登记、413/415 请求体不合规、502/504 上游问题

### 2.4 参数校验

- `/ait` 命令参数走**白名单注册表**（`ait-agent/src/orchestrator/commands.mjs`）：位置参数与 flag 逐个正则校验，
  未声明的 flag 一律拒绝（`UNKNOWN_COMMAND` 事件）；危险命令额外接受 `--confirm-token`
- 会话 id 必须匹配 `^[\w-]{1,128}$`；客户端传入的 id 只在服务端解析，不作路径使用
- 命令原文不经 shell：纯分词解析（支持引号），杜绝注入
- `/api/info` 的 `type` 走 10 类白名单，参数非法直接 `400 BAD_ARGS`，不触发 core 调用
- 工作流本地路由：动作名查表（`ACTIONS` / `CHUNK_ACTIONS`），`chunkId` 须匹配根 chunk id；chunk 动作还须被当前
  右键菜单矩阵放行，否则 `WORKFLOW_GATE_BLOCKED`

### 2.5 错误码分层

| 层 | 码 | HTTP |
|---|---|---|
| web 自身 | `FORBIDDEN` / `FORBIDDEN_HOST` / `FORBIDDEN_ORIGIN` / `UNSUPPORTED_MEDIA_TYPE` / `BAD_JSON` / `BODY_TOO_LARGE` / `NOT_FOUND` / `METHOD_NOT_ALLOWED` / `AGENT_UNAVAILABLE` / `AGENT_TIMEOUT` / `INTERNAL` | 403 / 415 / 400 / 413 / 404 / 405 / 502 / 504 / 500 |
| web 工作流 | `RUN_ACTIVE` / `AUTO_ACTIVE`（互斥）；`BAD_ACTION` / `BAD_MODE` / `WORKFLOW_GATE_BLOCKED` / `PHASE_MISMATCH` / `NO_VERSION` / `ALREADY_MERGED` / `DISCARD_UNSUPPORTED` / `STATE_UNAVAILABLE` …（业务拒绝） | 409；200 |
| 协议/业务（agent） | `BAD_ARGS` / `CONFIRM_REQUIRED` / `WRITE_BUSY` / `VERSION_NOT_WRITABLE` / `TURN_IN_PROGRESS` / `SESSION_NOT_FOUND` / `ADAPTER_UNAVAILABLE` / `CORE_UNAVAILABLE` / `CORE_TIMEOUT` / `CORE_STILL_RUNNING` … | 400 / 409 / 404 / 503 / 504 / 202 或 200 |
| core（原样透传） | `CONTEXT_TOKEN_STALE`、`NO_ACTIVE_VERSION`、`PHASE_TRANSITION_INVALID`、`INTERFACE_REVIEW_REQUIRED` … | 多为 200 |

启动时 agent 协议版本不是 `aap/1` → web 以 `AGENT_PROTOCOL_MISMATCH` 退出（不进入请求阶段）。
新增 agent 错误码必须同时登记到 `PROTOCOL.md §6`。

### 2.6 超时分级（web 预算必须大于 agent 预算，保证 agent 先回答）

| 类别 | agent（CoreGateway） | web 上游 |
|---|---|---|
| 只读（`/info`、`/commands`、会话列表 / 消息 / 状态、close） | core 读操作 120s，超时 `CORE_TIMEOUT` | 150s |
| 写（`POST /sessions`、`POST …/messages`） | core 写操作 900s，**超时不强杀**（`CORE_STILL_RUNNING`，写锁持有到调用真正结束）；codegen / acceptance 600s | 960s |
| SSE 订阅 | 无总时限，15s 心跳 | 无时限；浏览器断开仅断该订阅（不中止上游轮次） |

### 2.7 SSE 事件契约

- 端点 `GET /api/chat/sessions/:id/events[?afterSeq=N]`，帧格式 `data: <json>\n\n`，心跳 `: ping`（15s）
- 每个事件带会话内单调递增的 `seq`；字段只增不减（向后兼容）
- 事件类型：`ready` / `user_input` / `busy` / `text_delta` / `tool_use` / `tool_denied` / `draft` / `draft_missing` /
  `draft_written` / `code_written` / `done` / `error` / `command_started` / `command_result` / `background` /
  `confirm_required` / `confirm_resolved` / `needs_input` / `progress` / `closed`
- **每轮必须以 `done` 收尾**（被中止除外，此时 `done.aborted:true`）；`error` 之后仍要以 `done` 结束流
- 会话释放时每个订阅端收到 `closed` 后流结束；多端可订阅同一会话
- 字段细节见 [`PROTOCOL.md §5`](https://github.com/AIT-Squad/ait-agent/blob/main/PROTOCOL.md)

---

## 3. 接口清单

全部接口在 `server/api-contract.mjs` 登记，**未登记即 404**。分两类：**转发路由**（原样转到 AAP v1）与
**本地路由**（由 `server/workflow-orchestrator.mjs` 处理，不到 agent）。

### 3.1 转发路由（`ROUTES`，10 条）

| 接口 | 上游（`/aap/v1`） | tier | 说明 |
|---|---|---|---|
| `GET /api/boot` | `/boot` | read | **deprecated**，仅保留给启动握手：版本列表 + `state`（phase / devVersion）+ agentProvider |
| `GET /api/commands` | `/commands` | read | `/ait` 命令目录（补全、help、危险命令影响文案） |
| `POST /api/info` `{type, params}` | `/info` | read | 10 类查询：`state` / `versions` / `version` / `graph` / `relations` / `deps` / `impact` / `search` / `summary` / `validate`；图与影响链都走这里 |
| `POST /api/chat/sessions` `{task?}` | `/sessions` | write | openSession：每个对话框一个新会话；`task` = `{type:"discussion", layer, rootChunkId, version, action, parent?}` 或 `{type:"codegen", tddRootChunkId, version}` |
| `GET /api/chat/sessions?limit=` | `/sessions` | read | 历史会话列表（活动会话 ∪ LLM 会话存储） |
| `GET /api/chat/sessions/:id` | `/sessions/:id` | read | 活动会话状态（已释放 → 404） |
| `GET /api/chat/sessions/:id/messages?afterSeq=` | `/sessions/:id/messages` | read | 无 `afterSeq`：LLM 会话存储的历史消息；带 `afterSeq`：内存事件增量 |
| `POST /api/chat/sessions/:id/messages` `{text}` | `/sessions/:id/messages` | write | **投递**：普通文本或 `/ait …` 命令，回 `202` 回执；产出经 `events` 订阅。先过 web 侧工作流 confirm 门禁（差集未清空的 `<layer> confirm` 被拒，门禁异常时放行） |
| `GET /api/chat/sessions/:id/events?afterSeq=` | `/sessions/:id/events` | read（stream） | SSE 订阅，见 §2.7 |
| `POST /api/chat/sessions/:id/close` | `/sessions/:id/close` | read | 释放运行时，**不删历史**（不读请求体） |

转发时只透传路由表 `query` 白名单内的查询参数（`limit`、`afterSeq`），其余丢弃。

### 3.2 本地路由（`LOCAL_ROUTES`，工作流控制面）

不转发 agent；仍须过 token / Origin / JSON 门禁，由 `server/router.mjs` 直接交给编排器。

| 接口 | 作用 |
|---|---|
| `GET /api/workflow/status` | `mode` + `run` + 执行日志 `log` + `state`（WorkflowState） |
| `POST /api/workflow/mode` `{mode: auto\|manual}` | PRD 锁定后才能开自动，关闭不打断正在执行的动作 |
| `POST /api/workflow/step` `{action, chunkId?}` | 阶段动作：`lock-prd` `gen-fsd` `lock-fsd` `redesign-fsd` `continue` `design-tdd` `lock-tdd` `codegen` `version-confirm` `merge` `discard` `revert` |
| `POST /api/workflow/chunk` `{action, chunkId}` | chunk 动作：`decompose` `mark-done` `design-tdd` `redesign-tdd`（须被当前右键菜单矩阵放行） |
| `POST /api/workflow/session` `{sessionId}` | 第九版本：登记当前可见会话（只存 id，不落盘）；`sessionId` 非法回 `200 + code:BAD_SESSION`。编排器优先把命令投递到该会话，失效自动回退隐藏会话 |

第九版本补充：`WorkflowState` 的菜单项可带 `form?: ActionForm`（`title/description/skill?/fields/template/impact`），
`state.forms` 下发阶段级表单（`gen-fsd` / `design-tdd`）；前端表单弹层填字段 → 替换模板 → 经 `POST /api/chat/sessions/:id/messages`
投递到可见会话（与手输 `/ait …` 同一入口、同一 `confirmGate` 差集门禁）。`GET /api/workflow/status` 的 `run` 增
`sessionId?: string | null`（本次执行投递的可见会话）。

回执约定：每个写动作都带回新的 `state`；业务拒绝 `200 + ok:false` 并带 `code` / `error`；互斥 `RUN_ACTIVE` /
`AUTO_ACTIVE` 回 `409`；真异常 `500 INTERNAL`。编排器经 `agent-client` 的 `call()` / `subscribeEvents()` 复用与手动点击
完全相同的命令序列（讨论任务、`/ait …`、confirm-token 往返）；有登记的可见会话时命令直接投递到该会话（过程与结果经
SSE 显示在对话），无可见会话 / 会话失效时回退隐藏会话。agent 命令面不感知自动模式。

### 3.3 非接口

`/api` 之外的请求只服务 `web/dist` 静态资源与 SPA fallback（`.map` 一律 404；`web/dist` 缺失时返回带构建提示的占位页）。

---

## 4. 新增一个接口的流程

按此顺序改动，**路由表是唯一必须改的"接口定义"文件**：

**A. 转发类（能力在 agent）**

1. `server/api-contract.mjs` → `ROUTES` 增加一行（method / path / upstream / query / stream / tier）
2. `ait-agent/src/http/server.mjs` → `route()` 增加分支，委派给 service
3. `ait-agent/src/core/spec-service.mjs`（查询 / 写操作）或 `orchestrator/session-service.mjs`（会话）→ 实现 `{status, body}`
4. 若新增 `/ait` 命令：先在 `orchestrator/commands.mjs` 登记（kind：`read` / `write` / `dangerous` / `control` / `discussion` / `codegen`；仅对话可用的登记到 `CHAT_COMMANDS`）
5. `web/src/api/client.ts` 或 `api/chat.ts` → 前端调用函数
6. 测试：`ait-web/test/`（转发与门禁）、`ait-agent/test/`（业务）
7. 文档：`ait-agent/PROTOCOL.md` 补端点与错误码；本文 §3 补清单

**B. 本地类（工作流编排）**

1. `server/api-contract.mjs` → `LOCAL_ROUTES` 增加一行，`handler` 为编排器方法名（`router.mjs` 按名分派）
2. `server/workflow-orchestrator.mjs` → 实现同名方法，返回带 `state` 的回执
3. `web/src/api/client.ts` + `web/src/types/spec.ts` → 调用函数与类型
4. 测试：`ait-web/test/workflow-orchestrator.test.mjs`、`test/proxy.test.mjs`、`test/e2e/workflow.test.mjs`
5. 文档：`README.md`「工作流控制面」与本文 §3.2

检查清单：

- [ ] 是否写操作 → 必须走 `WriteLock`，并校验目标是当前开发版本
- [ ] 是否危险操作 → 必须走无状态二次确认（`confirm_required` → `--confirm-token` 重发后重新校验，不得缓存待确认命令）
- [ ] query 参数是否在路由表 `query` 白名单内（不在的会被丢弃）
- [ ] tier 是否正确（写操作必须是 `write`，否则会被 150s 提前掐断）
- [ ] 本地路由是否应在 `confirmGate` 里同步拦截手输命令（写门禁在服务端再判一次）
- [ ] 是否会产生新错误码 → 同步登记（本文 §2.5 与 `PROTOCOL.md §6`）

---

## 5. 演进预案：服务端主动推送

**现状**：按会话的事件订阅已经落地（§2.7）；工作流状态仍靠前端轮询 `status`（仅 run 运行中 1.5s 一次）。

**触发条件**：需要在客户端未发起请求时推送**与会话无关**的状态（多标签页同步工作流 / 写锁 / phase、后台任务完成通知）。

**最小方案（不迁移 WebSocket）**：新增一条常驻 SSE 广播端点，复用现有 SSE 基建与鉴权。

```
GET /api/events                → GET /aap/v1/events     （stream: true）
  data: {"type":"write_lock","busy":true}
  data: {"type":"phase_changed","phase":"fsd-creating"}
```

- web 侧只需在路由表加一行（`stream: true`），转发层已支持透传
- agent 侧新增一个广播源，spec-service 的锁 / phase 变化时推送
- 现有接口**一个都不用改**

---

## 6. 明确不做的事

- **不引入 WebSocket**：流式是单向推送，SSE 已覆盖；WebSocket 需自建消息路由/关联/重连，且会破坏"未登记即 404"的显式路由表模型
- **不做透明代理**：只转发路由表登记的路径与白名单 query，浏览器请求头不外传
- **令牌不放 query**：仅页面首次加载用 `?token=`，之后一律走 `x-ait-token` 头
- **密钥不经 argv**：只经环境变量 `AIT_AGENT_SECRET`
- **web 不保存业务状态**：会话、写锁、审计、LLM 历史全在 agent；唯一的例外是工作流的两个派生标记
  （「方案设计已接受」「FSD 标记设计完成」），落在 ait-web 自己的状态文件（`$AIT_WEB_STATE_DIR/workflow.json`，
  未设置时为 `~/.ait-web/workflow/<项目>-<hash8>.json`），不写 `project-docs`
- **不恢复旁路写端点**：exec / write chunk / commit / acceptance run 一律是 `/ait` 会话命令，浏览器侧唯一的命令写入口是
  `POST /api/chat/sessions/:id/messages`
