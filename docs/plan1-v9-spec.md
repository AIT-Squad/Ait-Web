# ait-web plan1 第九版本：产品操作一致性 + FSD decompose skill 设计方案

> 对应 `docs/plan1.md` 第九版本。原型：`ait-web/ui-plan1-v9-demo.html`（单文件、零依赖、纯前端模拟）。
> 前序规格：`docs/plan1-v4-spec.md`；实现基线：`ait-web/DESIGN.md` §0（v6）与 `docs/agent-web-plan.md`（AAP v2.0 统一命令面）。
> 约束沿用第三版设计原则：**ait-core 不做修改**；页面控制留在 `ait-web/server`，agent 负责完整流程的 skill / 门禁。

---

## 0. 结论摘要

| 决策 | 内容 |
|---|---|
| D1 一条命令面 | `/ait …` 是唯一执行入口，唯一投递口是 `POST /api/chat/sessions/:id/messages`（sendMessage）；右侧对话是「会话视图」，不是「操作面板」 |
| D2 主图装配 | 主图/工作流条封装命令：右键菜单 → 命令表单弹框 → 由**服务端下发的模板**装配出 `/ait …` 文本 → 投递当前可见会话；对话框显示全过程与结果 |
| D3 可见会话 | 编排器不再为手动动作新开隐藏会话（现 `ensureCmdSession` / `discussOnce`），改为投递当前可见会话 id；无页面时（自动链/命令行）保留隐藏会话回退 |
| D4 门禁等价 | 手输与 GUI 走同一 messages 路径，`router.mjs` 的 `confirmGate` 差集门禁自动覆盖两者，不再存在「按钮绕门禁」与「手输绕门禁」两套规则 |
| D5 skill 在 agent | 新增 `ait-agent` 内的 `ait-fsd-decompose` skill（按组织架构拆分 → 合理 FSD tree），按 `intent.operation === "decompose"` 注入讨论上下文；不改 ait-core、不改 pi 的 `noSkills:true` 安全设置 |
| D6 保留 | 服务端是唯一真相（WorkflowState / 菜单矩阵）、自动模式、二次确认令牌、写锁、幂等等待转圈、ait-core 结构校验全部保留 |

---

## 1. 需求解读与判定标准

### 1.1 第九版本原文

1. 产品操作一致性
   - 右边就是对话，**不要封装「/ait」的任何操作**；用户想通过对话执行，自己输入 `/ait prd xxx` 之类。
   - **主图是封装命令操作**：例如右击「设计 PRD」→ 弹框输入要设计的内容 → 执行；**对话框中显示的应该是执行的过程和结果**。
2. agent 中要有 skill：做 `fsd decompose` 时提示用户按**组织架构拆分**，形成合理的 **FSD tree**。

### 1.2 什么算「封装 /ait」

判断口径（本次以代码为准）：**一条 UI 操作如果会隐式生成或触发一条 `/ait` 命令（或等价的编排动作），且入口在对话区，就是被禁的封装**。

| 允许的对话区交互 | 说明 |
|---|---|
| 纯文本输入 + Enter 发送 | 用户自己敲 `/ait prd create … "意图"` |
| `/ait` 斜杠补全 / `Tab` 补全 | 只往输入框**填文本**，不发送、不执行 |
| `confirm_required` 的安全确认卡 | AAP v2.0 的**同一条命令**带一次性 token 重发，不是新命令、不是业务动作 |
| 只读展示：命令卡、text_delta、tool_use、draft_written、command_result、错误 | 执行过程与结果 |

| 禁止的对话区交互 | 现状位置 |
|---|---|
| 草稿卡「确认锁定 / 丢弃 / 写入工作区 / 重新生成草稿」 | `panels/ChatPanel/ChatPanel.tsx:81-85,199-295`（`draftLock` / `draftAct` / `commitChatDraft`） |
| composer 按阶段隐式路由到 `/ait prd create` / `ait fsd create` | `state/store.tsx:1812-1833` `composerSend`；`1766-1782` `designFsd` |
| 阶段按钮直接派发编排命令 | `state/store.tsx:1789-1793` `workflowStep` 的 `gen-fsd/design-fsd` 特例、`components/StageOpbar.tsx`、`WorkflowRail` 节点点击 |
| 对话区出现「执行 / 设计 / 锁定」类业务按钮 | 任何新增组件 |

对话区提示语改为「输入补充说明，或手输 `/ait …` 命令（输入 `/ait` 查看补全）」，不再写「描述需求生成草稿」这类暗示 UI 会代发命令的文案。

---

## 2. 现状差距（代码证据）

| # | 位置 | 现状 | 第九版本要求 | 处理 |
|---|---|---|---|---|
| 1 | `ait-web/web/src/panels/ChatPanel/ChatPanel.tsx:81-85,231-295` | 草稿卡渲染「确认锁定 / 丢弃」，`draftAct()` 调 `workflowStep('lock-*'/'discard')`，即一条 UI 按钮隐式跑编排 → `/ait <layer> confirm` / 整版 revert 重放 | 右边就是对话 | 删除业务按钮；草稿只作为**只读回执**展示（文件、行数、状态），状态动作移到主图操作栏 |
| 2 | `ait-web/web/src/state/store.tsx:1812-1833` | `composerSend`：`step===1 && sub==='idle'` 的普通文本 → `startDiscussionAndAsk(...)` 隐式发 `prd create`；`step===3 && sub==='idle'` → `designFsd` 隐式发 `fsd create` | 用户想执行应自己手输 `/ait prd xxx` | `composerSend` 收敛为 `sendChat(text)`，删阶段路由；`designFsd` 删除 |
| 3 | `ait-web/web/src/state/store.tsx:1769-1793` | `designFsd()` 用 `state.nextFsd` 拼 `commandText([...plan.args, ask])` 投递到可见会话 | 命令装配应在主图 | 装配逻辑移到「服务端模板 + 主图表单」；`nextFsd` 继续由服务端下发，作为模板参数来源 |
| 4 | `ait-web/server/workflow-orchestrator.mjs:887-893,938-964` | `ensureCmdSession()` `openSession(null)`、`discussOnce()` `openSession({task:…})` 都是**隐藏会话**；过程只在 `run.log` 里，靠 `store.tsx:1717-1743` `mirrorLog` 镜像成文本 | 对话框显示执行的过程和结果 | 编排器复用可见会话，SSE 事件（`command_started` / `text_delta` / `draft_written` / `command_result`）直接进对话；日志镜像降为断线补齐/未读计数 |
| 5 | `ait-web/server/workflow-orchestrator.mjs:575-623` | 菜单矩阵 `menu[f.id]` 只有 `{label, desc, act, dis, why}`，点即执行，无输入环节 | 主图右击 → 弹框输入内容 → 执行 | 菜单项增加 `form` 描述符（字段、模板、影响说明）；`ContextMenu` 遇 `form` 打开 `CommandFormModal` |
| 6 | `ait-web/server/workflow-orchestrator.mjs:439-473,873-883` | `buildFsdAsk` / `buildDecomposeAsk` 在 **web server** 里生成设计提问；`buildDecomposeAsk` 只讲结构（root + N split + :TEST），没有组织架构 | skill 要在 agent 中 | 提问模板里的「设计要点」保留作表单默认值；「按组织架构拆分」的规则落进 agent skill，注入讨论上下文 |
| 7 | `ait-agent/src/orchestrator/prompts.mjs:80-96` | 只有一份固定 `buildChatSystemPrompt()`；`session-service.mjs:140,422,564` 没有 skill 读取点 | agent 中要有 skill | 新增 skill 注册表 + 条件注入（§5） |
| 8 | `ait-pi/src/adapters/pi.mjs:231-242` | `DefaultResourceLoader({noSkills:true, …})`，skill 自动发现关闭 | 不破坏安全边界 | **保持关闭**；skill 文本由 agent 自己读并作为上下文块注入，不经 pi 资源发现 |
| 9 | `ait-agent/src/orchestrator/commands.mjs:209-214`、`command-parser.mjs:135-146`、`session-service.mjs:299-310` | 已有 chat-only 命令 `fsd decompose`、已解析、`intent.operation:"decompose"` 已推导 | — | 无需改注册表；这是 skill 的天然触发点 |
| 10 | `ait-agent/src/orchestrator/prompts.mjs:146-207` | `buildEvolutionContext` 已含 decomposes / `child_tests` / 模块 TEST 覆盖规则 | — | skill 只补「组织语义」，不重复结构协议 |

---

## 3. 总体设计

### 3.1 ADR-07：一条命令面、两个命令来源

```
                        ┌── 来源 A：用户手输（纯对话）
                        │     "/ait fsd decompose <parent:split> <child> "意图""
                        │
   POST /api/chat/sessions/:id/messages  ◀── 唯一投递口 ───┐
                        ▲                                  │
                        │                   来源 B：主图装配（表单）
                        │                   右键 → CommandFormModal → buildCommand(template, values)
                        ▼
   ait-web server：http-guard → confirmGate（差集硬门禁）→ agent.call(POST /sessions/:id/messages)
                        ▼
   ait-agent：command-parser.toIntent → commands 白名单 → session-service（skill 注入 / 两阶段 / 写锁）
                        ▼
   ait-core：phase gate + validator（decomposes / child_tests / 唯一父 / 模式统一）
                        ▼
   SSE /aap/v1/sessions/:id/events：command_started → text_delta / tool_use → draft_written
                                  → command_result | confirm_required → confirm_resolved
                        ▼
   右侧对话区渲染全过程与结果；主图由回执触发 refreshWorkflow() 刷新（不自行推进阶段）
```

**关键不变式**：来源 A 与来源 B 产出的是**同一种文本、同一个会话、同一套白名单与门禁**。GUI 不是第二条执行路径，只是命令的「填表 + 预览」前端。

### 3.2 命令装配协议（服务端下发，前端不写死命令）

扩展 `WorkflowMenuItem`（`ait-web/web/src/types/spec.ts:129-146`）与 `deriveWorkflowState`（`workflow-orchestrator.mjs:575-623`）：

```ts
interface ActionForm {
  title: string;                 // "设计 PRD" / "Decompose（按组织架构拆分）"
  description: string;           // 动作说明、影响范围
  skill?: string;                // 仅展示：'ait-fsd-decompose'
  fields: Array<{
    key: string; label: string; kind: "text" | "textarea" | "readonly";
    placeholder?: string; required?: boolean; defaultValue?: string;
  }>;
  /** 参数模板：由服务端按真实 phase / graph / nextFsd 填好，占位符只留给表单字段 */
  template: string;              // '/ait fsd create [FSD]-borrow-service --parent [PRD]-borrow --action add "<intent>"'
  impact: string[];              // 二次确认时展示的影响清单
}
interface WorkflowMenuItem =
  | { label: string; desc: string; act: WorkflowMenuRef; dis: boolean; why: string | null; form?: ActionForm }
  | { note: string };
```

- `template` 由服务端 `nextFsdPlan` / `buildDecomposeAsk` 等现有纯函数产出，**前端只做 `{{key}}` 替换 + 引号转义**（对齐 `command-parser.mjs:28-63` 的分词与 `\"`/`\\` 转义规则），绝不自行拼 argv。
- `CommandFormModal`（新组件，仿 `ModalHost.tsx` 的 `ChildDesignView`）展示：目标 chunk、字段、skill 提示、**实时命令预览**、影响清单；提交 = `store.sendChat(preview)`，随后关闭弹框并展开右栏。
- `act.kind:"step"|"chunk"` 保留给**编排型动作**（无单条 `/ait` 命令的 `discard` 重放、`redesign-fsd`、自动链），仍走 `/api/workflow/step|chunk`；服务端把这些动作的每一条底层命令投递到可见会话，对话区照样看到过程与结果。

### 3.3 可见会话注册（D3）

| 项 | 规格 |
|---|---|
| 新本地路由 | `POST /api/workflow/session {sessionId}`（`api-contract.mjs` 的 `LOCAL_ROUTES`，handler `session`），只登记 id，不存数据、不落盘 |
| 注册时机 | `store.newChat()` / 首次 `openSession` 成功后；切换会话重新登记 |
| 编排器 | `runCommand()` / `discussOnce()` 优先用 `visibleSessionId`；该会话已被关闭或不可投递时（命令行、自动链无页面）回退到现有隐藏会话，行为不变 |
| confirm 往返 | 危险命令的 `confirm_required` 由**前端**在同一会话带 token 重发（现有 `store.tsx:993-1010` 的 `confirmModalFor`），编排器只发起不代确认；`confirmGate` 继续在 messages 路径上拦层 confirm 差集 |
| 断线/刷新 | 以 SSE `afterSeq` 补齐 + `GET /workflow/status` 的 `log` 兜底；`run.sessionId` 随状态回执带出，便于前端显示「本次执行所属会话」 |
| 幂等 | 沿用第八版 `runOnce` / `isBusy` / `Spinner`：投递到 `command_result` 之前按钮转圈并禁用，重复点击不发第二条 |

### 3.4 状态与门禁归属

不变：`step / sub / chunks / actions / menu / gate / nextFsd` 全由 `deriveWorkflowState` 从 ait-core 的 state + graph 派生，前端只渲染。变化只在**动作的发起位置**：

| 动作类别 | 发起位置 | 通道 |
|---|---|---|
| PRD / FSD / TDD 讨论、Decompose、设计 TDD | 主图右键（表单）或对话手输 | sendMessage（可见会话） |
| 层 confirm / revert、codegen、version confirm / merge | 主图工作流条 / 操作栏（表单或一键装配）或对话手输 | sendMessage（可见会话，dangerous 走确认卡） |
| discard 重放、重新设计、自动链 | 主图工作流条 / 操作栏 | `/api/workflow/step|chunk`，服务端逐条投递可见会话 |
| 门禁 | `router.mjs confirmGate` + `workflow-guard.mjs` + agent `classifyArgs` + ait-core phase gate | 同一链路，四处都不区分来源 |

---

## 4. 详细改动清单

### 4.1 `ait-web/web`（前端）

| 文件 | 改动 |
|---|---|
| `panels/ChatPanel/ChatPanel.tsx` | 删除 `draftLock` / `draftAct` / `draftBusy`、草稿卡全部业务按钮、`draftMissing` 的「重新生成草稿」按钮、`codeWritten` 的复制/放弃（改为只读回执）；`placeholder` / `composerTip` 改为「输入补充说明，或 `/ait …` 命令」；保留 `CommandCard`、text_delta 气泡、slash 补全（只填文本）、确认卡 |
| `state/store.tsx` | `composerSend` → 一律 `sendChat(text)`；删 `designFsd`、`workflowStep` 的命令特例、`commitChatDraft`、`startDiscussionAndAsk` 的 GUI 调用方；新增 `submitCommand(text, key)`（= `runOnce(key, sendChat(text))` + 展开右栏 + 记录 pending）；新增 `registerVisibleSession()`；`mirrorLog` 保留但只补断线缺口与未读计数，避免与 SSE 事件重复（按 `seq` / run id 去重） |
| `components/ContextMenu.tsx` | `act.form` 分支 → 打开 `CommandFormModal`；无 `form` 的编排型动作仍调 `workflowStep` / `workflowChunk`；关闭规则（左击空白 / Esc / scroll / resize）不变 |
| `components/CommandFormModal.tsx`（新） | 表单渲染、实时命令预览、skill 说明条、影响清单、幂等转圈、提交 |
| `components/ModalHost.tsx` | 注册新弹层；`ModalState` 增 `command` |
| `components/StageOpbar.tsx` / `WorkflowRail.tsx` | 阶段动作改为「装配命令 → `submitCommand`」；编排型动作保留 `workflowStep`；节点不再展开对话去发命令 |
| `types/spec.ts` | 增 `ActionForm`、`WorkflowMenuItem.form?`、`WorkflowStatus.run.sessionId?` |
| `api/client.ts` | 增 `registerWorkflowSession(sessionId)`；`POST /workflow/step|chunk` 保持 |
| `console.css` | 命令预览（mono）、skill 提示条、只读草稿回执样式；沿用第八版 spinner |

### 4.2 `ait-web/server`

| 文件 | 改动 |
|---|---|
| `api-contract.mjs` | `LOCAL_ROUTES` 增 `POST /api/workflow/session {sessionId}`（handler `session`，tier read）；封闭性不变 |
| `router.mjs` | 无需改分派（本地路由已透传 body）；`confirmGate` 保持并作为**唯一**差集门禁入口，注释更新为「GUI 装配与手输同源」 |
| `workflow-orchestrator.mjs` | ① `deriveWorkflowState` 菜单项增 `form`（模板来自 `nextFsdPlan` / `designStage` / `decompose` 的现有纯函数）；② `visibleSessionId` 注册与失效检测；③ `runCommand` / `discussOnce` 优先复用可见会话并保留隐藏会话回退；④ `buildDecomposeAsk` 保留结构要点，组织架构提示改由 skill 注入（避免双份规则）；⑤ `step()` 日志仍写，供 status 兜底 |

### 4.3 `ait-agent`（skill）

| 文件 | 改动 |
|---|---|
| `src/skills/fsd-decompose.md`（新） | skill 正文（§5.2） |
| `src/skills/index.mjs`（新） | 最小注册表：`SKILLS = {"ait-fsd-decompose": …}`，`resolveSkills(intent)` 纯函数；只做「按 intent 选文本」，不引入加载器/插件机制 |
| `src/orchestrator/prompts.mjs` | 增 `buildSkillContext(skills)`，输出带标记块 `[AIT skill · ait-fsd-decompose]`，挂在讨论上下文之前（`composeTurn` 已有 refs 拼接点，可复用）；`buildChatSystemPrompt` 增一句「存在 skill 块时以 skill 规则为准」 |
| `src/orchestrator/session-service.mjs` | `contextBlock(s.task, phase, bundle)` 在 `s.task.intent.operation === "decompose"` 时附 skill 块；`activateDiscussion` 的 `task.intent.operation` 已是现成判定（`:303`），不新增字段 |
| `src/orchestrator/commands.mjs` | `CHAT_COMMANDS` 里 `fsd decompose` 的 description 标注「触发 ait-fsd-decompose skill」（仅 help/补全文案） |
| `test/` | 新增 `test/skills.test.mjs`：手输 intent 与 GUI 装配 intent 解析出相同 `operation` 且注入同一 skill 块；`test/prompts.test.mjs` 断言 skill 块不泄漏 context_token |

**不改**：`ait-core`（第三版原则）、`ait-pi/src/adapters/pi.mjs`（`noSkills:true` 安全边界）、AAP 协议事件类型、`commands.mjs` 的 `COMMAND_SPECS` 白名单、`command-parser.mjs`。

---

## 5. Skill 规格：`ait-fsd-decompose`

### 5.1 触发与注入

```
触发（唯一判定，不区分来源）：session-service 激活讨论任务时
  intent.operation === "decompose"   （由 layer==="fsd" && parent 推导）
  ⇐ /ait fsd decompose <parent:split> <child> "<意图>"   （手输 或 GUI 表单装配）
注入：本轮用户消息前的标记块 [AIT skill · ait-fsd-decompose] + 讨论上下文块
不注入：fsd create / tdd create / codegen / 普通文本
```

### 5.2 Skill 正文要点（组织结构语义，不重复 ait-core 结构协议）

1. **先问组织，再画树**：拆分前必须确认 ① 该功能 split 目前归属哪个团队/小组；② 拆分后的每个子模块是否对应一个可独立负责的小组；③ 小组之间的接口/交接边界（谁提供什么、谁消费什么）。信息不足时**停下来提问**，不得直接产出草稿（对齐 `buildChatSystemPrompt` 的「讨论任务必须收敛」）。
2. **Conway 映射**：一次 `fsd decompose` = 一个父功能 split → 一个子 FSD 根；子模块边界与组织边界对齐，禁止把两个小组的职责混进同一子 FSD，也禁止为一个小组拆出多份重叠模块。
3. **给出对照表**：回复里先展示「组织单元 → 职责边界 → 子 FSD 根 id → 父 split」对照表，说明当前树深度与下一步要拆的 split；用户确认后再产出草稿。
4. **命名与深度**：子 FSD 根 id 按组织/职责单元命名（`[FSD]-<team>-<duty>`），不按人名或任务编号；避免无收益的过深树（没有独立小组时优先合并到既有功能块）。
5. **收敛产出**：结论后用唯一一个 ````ait-chunk 围栏给出子 FSD 文件（root + N 功能 split + 恰 1 个 `:TEST`）；`ait-specgraph/2` 项目再附 ````ait-decisions 围栏，按 `buildEvolutionContext:199-205` 提交 `decomposes` 边与父模块 TEST 的 `child_tests` 追加。
6. **结构红线**（提示语，实际校验在 ait-core）：`decomposes` 必须 FSD split → FSD 根；子根恰一个父；同一 FSD 文件不混用 `decomposes` 与 `details`；非叶 responsibility 必须有子模块分解；父模块 `:TEST` 覆盖记录要追加新子模块 `child_tests`。对应 `ait-core/src/new-model/validator.ts:506-525,1576-1583,1662-1682,2512-2533`。

### 5.3 交互时序（手输与 GUI 完全同构）

```
[用户/GUI]  /ait fsd decompose [FSD]-borrow-service:lending [FSD]-lending-team "按借阅组拆分"
   → command_started（对话区 $ 命令卡）
   → [AIT skill · ait-fsd-decompose] 注入（对话区可见的 skill 提示条）
   → AI：组织架构三问 + 「组织 → FSD tree」对照表（text_delta 流式）
   → 用户：在对话里用自然语言回答（或 GUI 把建议文本填入输入框，不代发命令）
   → AI：确认树形合理 → ait-chunk 围栏
   → draft_written：草稿直写 versions/<v>/fsd/[FSD]-lending-team.md
   → command_result ok；主图出现子 FSD + decomposes 边，父 FSD 变「已拆分」
```

---

## 6. 接口与事件契约（增量）

| 类别 | 内容 |
|---|---|
| 新增本地路由 | `POST /api/workflow/session {sessionId: string}` → `{ok:true, state?}`；`sessionId` 校验 `[\w-]{1,128}` |
| 状态回执 | `GET /api/workflow/status` 的 `run` 增 `sessionId?: string`；`WorkflowState.menu[*].form?` |
| 执行投递 | **复用** `POST /api/chat/sessions/:id/messages {text}`；`text` 为 `/ait …` 命令原文 |
| SSE 事件 | **复用** `command_started / text_delta / tool_use / confirm_required / confirm_resolved / draft_written / command_result / error / done`；skill 作为消息内的标记块，不新增事件类型、不改 `PROTOCOL.md` |
| 安全 | 模板由服务端下发 → agent `classifyArgs` 白名单再校验 → `http-guard` → `confirmGate` 差集门禁 → agent 写锁 + 二次确认 token → ait-core phase/validator；命令文本渲染统一转义（原型 `esc()`） |

---

## 7. 验收清单

1. 对话区除「文本框 / 斜杠补全 / 安全确认卡」外**没有任何业务按钮**；普通文本不再隐式触发 `prd create` / `fsd create`。
2. 手输 `/ait prd create [PRD]-borrow --action modify "…"`，对话区出现 `$` 命令卡 → 过程 → 结果，主图对应 chunk 标记变化。
3. 右击 PRD chunk「设计 PRD」→ 弹框输入内容 → 命令预览与手输格式一致 → 提交后与第 2 条产生**相同命令文本、相同会话、相同事件序列**。
4. 右击 pending FSD「Decompose（按组织架构拆分）」→ 弹框显示 skill 提示与组织字段 → 执行后对话区出现 skill 注入、组织架构提问、tree 对照表、`draft_written`；主图新增子 FSD 与 `decomposes` 边。
5. 对话里直接敲同一条 `/ait fsd decompose …`，命中同一 skill 注入与同一结果（一致性主验收项）。
6. 层 confirm 差集未清空时，GUI 装配与手输都被 `confirmGate` 拒，错误原因显示在对话区。
7. 危险命令（`/ait version merge`）的 `confirm_required` → 确认卡 → 带 token 重发原文 → `confirm_resolved` → 结果；不新增第二条写路径。
8. 编排型动作（discard / 自动模式）每步的底层命令也出现在对话区；失败停在当步、切回手动、不自动重试。
9. 第八版幂等保持：执行中按钮转圈禁用，重复点击不产生第二条命令。
10. `ait-core` 零改动；`ait-pi` 的 `noSkills:true` 未放开；单测/e2e：`ait-web/test/workflow-orchestrator.test.mjs`（菜单 form / session 注册）、`test/e2e/ui.test.mjs`（表单→命令→对话）、`ait-agent/test/skills.test.mjs`（注入判定）、`test/session-service.test.mjs`（decompose intent 回归）。

---

## 8. 分期与风险

| 阶段 | 范围 | 验证 |
|---|---|---|
| P1 | 前端去封装 + `CommandFormModal` + 服务端 `form` 模板 + `registerWorkflowSession` | 验收 1–3、6、7、9 |
| P2 | agent skill（注册表 + 注入 + 单测） | 验收 4、5 |
| P3 | 编排器可见会话改造 + 自动链事件可见 + e2e | 验收 8、10 |

| 风险 | 缓解 |
|---|---|
| GUI 模板与命令白名单漂移 | 模板只在服务端由现有纯函数产出；agent `classifyArgs` 与 `command-parser` 二次校验；e2e 断言「GUI 文本 == 手输文本」 |
| skill 文本挤占上下文预算 | skill 只在 `decompose` intent 注入（约 1–2KB），沿用 `MAX_BODY_BUDGET` 裁剪；不进固定 system prompt |
| 可见会话与自动链/命令行并发 | 可见会话仅作投递目标，串行闸门仍是 agent 的 `TURN_IN_PROGRESS` 与编排器 `RUN_ACTIVE`；会话失效回退隐藏会话 |
| 对话区重复消息（SSE 事件 + `mirrorLog`） | 按 run id / seq 去重；`mirrorLog` 只补断线缺口 |
| 二次确认卡被误读为「封装操作」 | 卡片明确标注「安全确认 · 重发同一命令」，且不改变命令原文，仅追加 `--confirm-token` |

---

## 9. 原型 demo 说明

`ait-web/ui-plan1-v9-demo.html`：单文件零依赖纯前端模拟，**不发请求、不落盘**，命令名与分层对齐真实代码。

- 默认：已有 baseline `v0.3`、当前 `v0.4`、阶段「需求规划中」；左侧 chunk 树与右侧对话**默认最小化**（沿用第一版第 3 条）；图书馆管理系统 mock 数据。
- 布局：顶栏 / 左 rail / 工作流条（10 步）+ 主图 / 右 rail 对话 / 状态栏 / 右键菜单 / 命令表单弹框 / 说明弹层。
- 两条来源共用同一个 `deliver(text)`：GUI 表单 `buildCommand()` → `deliver()`；对话输入 → `deliver()`；再模拟 SSE 事件序列渲染到对话区并刷新主图状态。
- 可演示：右击「设计 PRD」、右击「设计 FSD」、右击「Decompose（skill：组织架构拆分）」、手输 `/ait …`（含与 GUI 完全相同的 decompose 命令）、危险命令确认卡、差集门禁 `WORKFLOW_GATE_BLOCKED`、编排型动作（丢弃 / 标记设计完成）、执行中转圈、工作流阶段推进、说明弹层里的第九版本规则与示例命令（只填入输入框，不执行）。
- 原型已用无头 Chrome（CDP）逐项验证 23 项、无 JS 异常：初始渲染与默认最小化、菜单矩阵、表单装配出的命令原文、`draft_written` 回执、对话区零业务按钮、`confirm_required` → 确认卡 → 阶段推进、derives / decomposes 边、差集门禁、skill 注入与组织架构提问 / tree 对照表、手输同命令命中同一注入点、说明弹层等。

---

## 10. 落地结果（2026-12-15）

按本方案 P1–P3 完成实现，`ait-core` / `ait-pi` / AAP 协议零改动。

### 10.1 改动清单

| 层 | 文件 | 内容 |
|---|---|---|
| server | `ait-web/server/api-contract.mjs` | `LOCAL_ROUTES` 增 `POST /api/workflow/session`（handler `session`，tier read） |
| server | `ait-web/server/router.mjs` | 更新 `confirmGate` 注释为「GUI 装配与手输同源」 |
| server | `ait-web/server/workflow-orchestrator.mjs` | 菜单 `form` / `state.forms`（`designPrdForm` / `designFsdForm` / `decomposeForm` / `designTddForm`，模板来自现有 `nextFsdPlan` 等纯函数）；`session()` 登记可见会话（`BAD_SESSION` 校验）；`runCommand` / `discussOnce`（新增 `discussHidden` 保留原逻辑 + `discussInVisible`）/ `codegenStage` 优先可见会话并在 `SESSION_NOT_FOUND` / `DELIVER_FAILED` / `NOT_FOUND` 时遗忘并回退隐藏会话；`run.sessionId` 带出可见会话 |
| 前端 | `ait-web/web/src/components/CommandFormModal.tsx`（新）、`logic/commandForm.ts`（新） | 服务端 `ActionForm` 表单：字段、skill 提示、实时命令预览、影响清单、幂等转圈；`buildCommand` 只做 `{{key}}` 替换 + `\\` / `\"` 转义 |
| 前端 | `state/store.tsx`、`api/client.ts`、`types/spec.ts` | 删 `composerSend` / `designFsd` / `commitChatDraft` / `clearDraft`；新增 `submitCommand` 与 `registerVisibleSession` effect；`handleChatEvent` 来源标签（`/ait` 命令来自主图/自动执行）与 `confirm_resolved` 清 `pendingConfirm`（避免编排器 auto-token 后弹过期确认卡）；`ActionForm` / `WorkflowRun.sessionId` 类型 |
| 前端 | `panels/ChatPanel/ChatPanel.tsx` | 删草稿卡业务按钮、`draftMissing` 的「重新生成草稿」按钮；草稿只作只读回执；`send` 统一走 `store.sendChat`；文案改为「输入补充说明，或手输 /ait …」 |
| 前端 | `components/ContextMenu.tsx`、`ModalHost.tsx`、`StageOpbar.tsx`、`WorkflowRail.tsx`、`logic/workflow.ts`、`console.css` | `it.form` → 命令表单弹层，无 `form` 的编排型动作仍走 `workflowStep/Chunk`；阶段动作 / 节点点击走同一装配入口；说明弹层补 v9 与 skill 说明；新增表单预览 / skillbox 样式 |
| agent | `ait-agent/src/skills/fsd-decompose.md`（新）、`src/skills/index.mjs`（新） | `ait-fsd-decompose` skill 正文与最小注册表（`SKILLS` / `skillText` / `resolveSkills`） |
| agent | `src/orchestrator/prompts.mjs`、`session-service.mjs`、`commands.mjs` | `SKILL_MARK` / `buildSkillContext`；系统提示声明 skill 块优先级；`contextBlock` 按 `resolveSkills(intent)` 追加 skill 块；**修正 `operation` 判定**：只有 FSD 层且 parent 以 `[FSD]` 开头才是 `decompose`（与 `spec-service.documentOp` 对齐，`fsd create --parent [PRD]-…` 不误注入 skill）；`CHAT_COMMANDS` 描述标注触发 skill |
| 测试 | `ait-web/test/workflow-orchestrator.test.mjs`、`proxy.test.mjs`、`e2e/workflow.test.mjs`、`e2e/ui.test.mjs`、`ait-agent/test/skills.test.mjs`（新）、`session-service.test.mjs` | 菜单 form 模板、可见会话复用 / token 续投 / 失效回退 / decompose 命令同形；`/workflow/session` 路由；主图表单 → 预览 → 提交 → 对话回执（浏览器）；对话区零业务按钮；skill 注入与不泄漏 `context_token`；`fsd create --parent [PRD]` 不注入 skill |
| 文档 | `ait-web/README.md`、`API-PLAN.md`、`DESIGN.md`（ADR-07） | 工作流控制面第九版增量、路由表与状态字段、决策记录 |

### 10.2 落地时的两处补充修正

1. **`intent.operation` 判定收紧**：原 `layer === "fsd" && parent` 会把顶层 `fsd create --parent [PRD]-…` 误判为 decompose。已改为 `parent.startsWith("[FSD]")`，并加 `session-service` 回归用例（`skills.test.mjs` + `session-service.test.mjs`）。
2. **过期确认卡**：编排器在可见会话里自动完成 `confirm_required → --confirm-token` 后，前端 `done` 时仍可能弹出 token 已消费的确认卡；`handleChatEvent` 收到 `confirm_resolved` 时清除 `turnCtx.pendingConfirm`。

### 10.3 验证

| 项 | 结果 |
|---|---|
| `ait-agent` 全量单测 | 151 / 151 通过（含新增 `skills.test.mjs`、`session-service.test.mjs` decompose 注入回归） |
| `ait-web` 单测 | 103 / 103 通过（`workflow-orchestrator` 62 例含 5 例第九版本新增、`proxy` 含 session 路由） |
| `ait-web` e2e（`npm run test:e2e`） | 22 / 22 通过（workflow、ui 新增「右击设计 PRD 弹框装配命令」、spec-evolution、real-core、protocol 等） |
| `npm run typecheck` / `npm run build` | 通过（dist 已重建） |
| 约束核对 | `ait-core` 无改动；`ait-pi/src/adapters/pi.mjs` 仍 `noSkills:true`；`ait-agent/PROTOCOL.md` 未改；`router.mjs confirmGate` 未新增分支（手输与 GUI 同源） |

