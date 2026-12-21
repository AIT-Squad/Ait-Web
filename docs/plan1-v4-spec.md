# ait-web plan1 第四版本：规格与交互转化文档

对应 `docs/plan1.md` 第四版本。原型：`ait-web/ui-plan1-v4-demo.html`（单文件、零依赖、纯前端模拟）。

本文分两部分：**前三节是原型已经演示的规格**，**第四节起是原型没有覆盖、落地时必须补齐的规格**。最后一节是需要你拍板的问题。

---

## 1. 范围

| 维度 | 内容 |
|---|---|
| 场景 1 | 空白项目：`init` → 版本创建 → 走完一个迭代 → 合并 baseline |
| 场景 2 | 已有 baseline：创建新版本，显示全部 chunk，本次涉及的 chunk 单独标识 |
| 手动模式 | 每个阶段由用户点击执行；阶段内只有「确认锁定 / 丢弃」；chunk 级操作走右键菜单 |
| 自动模式 | PRD 锁定后开启，从当前阶段连续执行到版本合并，中间不询问 |

原型覆盖：两个场景 × 两种模式的主链路、阶段内子状态、chunk 颜色标识、右键菜单（含贴底上翻）、回退上一步、丢弃。

原型未覆盖（均为前端模拟，无真实调用）：真实命令执行、SSE 回执、失败与重试、断线恢复、权限、多用户并发、自动模式的中断与恢复。这些在第 4 节。

---

## 2. 概念模型

### 2.1 阶段链（10 步，与 ait-core phase 一一对应）

```
版本创建 → 需求规划中 → 需求锁定 → 方案设计中 → 方案锁定 → 实现规划中 → 实现锁定 → 代码生成中 → 版本锁定 → 版本合并
```

「确认锁定」类动作一次跨过两个节点：需求规划中的「确认锁定」直接完成需求锁定。

### 2.2 阶段内子状态

阶段是粗粒度，真正的操作权限由子状态决定：

| 阶段 | 子状态 | 含义 | 可用操作 |
|---|---|---|---|
| 需求规划中 | `idle` | 还没有草稿 | 在对话框输入需求 |
| 需求规划中 | `draft` | chunk 草稿已写入工作区，未锁定 | 确认锁定 / 丢弃 |
| 方案设计中 | `idle` | 还没有 FSD | 设计 FSD（以整个 PRD 文件为输入） |
| 方案设计中 | `draft` | FSD 草稿已写入，未接受 | 确认锁定 / 丢弃 |
| 方案设计中 | `locked` | FSD 设计已接受，仍在方案设计中 | 重新设计 / 继续往下走 / 右击 chunk |
| 实现规划中 | `draft` | TDD 草稿已写入 | 确认锁定 / 丢弃 |
| 代码生成中、版本锁定、版本合并 | `idle` | 待执行 | 执行 |
| （已合并） | — | 版本转为历史 | 新建下一个版本 |

### 2.3 chunk 的两个正交属性

**状态（status）**

| 值 | 含义 | 出现在 |
|---|---|---|
| `draft` 草稿 | 已写入工作区，未锁定 | 需求规划中、方案设计中的生成结果；TDD 草稿 |
| `committed` 已锁定 | 已 confirm | 锁定之后 |
| `pending` 未处理 | FSD 设计已接受，但该 chunk 还没做 Decompose / 标记设计完成 | 方案设计中 `locked` |
| `done` 已完成 | 设计定稿，不再拆分 | 方案设计中 `locked`，以及之后的阶段 |
| （展示态）待设计 TDD | 不是独立状态：`done` 的 FSD 在实现规划中还没有本版本的 TDD 草稿 | 实现规划中 |
| `split` 已拆分 | 已 Decompose，子 chunk 接续处理 | 方案设计中 `locked` |

**来源（origin，本版本是否涉及）**

| 值 | 含义 | 标识 |
|---|---|---|
| `baseline` | 基线已有，本版本未涉及 | 淡化显示，只读 |
| `changed` | 基线已有，本版本要改 | 橙色描边 +「变更」标签 |
| `new` | 本版本新增 | 金色描边 +「新增」标签 |

合并后所有 chunk 的 origin 归零为 `baseline`，标识清除。

### 2.4 门禁规则（在 web/server 控制，不在 agent）

| 门禁 | 规则 | 违反时 |
|---|---|---|
| G1 顺序 | 阶段只能按链路前进 | 后续阶段节点置灰，点击提示 |
| G2 FSD 讨论完 | 方案设计中 `locked` 子状态下，所有 origin ≠ baseline 的 FSD chunk 都不是 `pending`（每个都已 Decompose 或标记设计完成） | 「继续往下走」禁用，并显示剩余未处理数 |
| G3 锁定前不可操作 chunk | FSD 处于 `draft` 时，右键菜单只给出提示，不给操作 | 菜单项为说明文字 |
| G4 单工作流 | 同一时间只执行一个工作流板块 | 执行中所有操作禁用，节点显示「执行中」 |
| G5 已合并只读 | 合并后所有写操作禁用 | 菜单项禁用并说明原因 |
| G6 自动优先 | 自动模式开启时，手动操作全部禁用 | 关闭开关后恢复 |
| G7 TDD 设计完 | 实现规划中，所有设计定稿且本版本涉及的 FSD 都有 TDD 草稿 | 「确认锁定」禁用，显示剩余数量 |

---

## 3. 原型已覆盖的交互规格

### 3.1 场景入口

| 场景 | 入口 | 行为 |
|---|---|---|
| 1 | 右上角 Init | 执行 `ait init`，只建目录不建版本；init 期间不显示工作流，完成后显示 STEP 1 |
| 2 | 切换场景 / 合并后「新建下一个版本」 | 已有 baseline，全部 chunk 以 `baseline` 显示；直接进入 STEP 1 |
| 共同 | STEP 1 版本创建 | 弹表填写版本号（`v` + 数字）与名称；基线只读；提交后执行 `ait version create <v>` |

### 3.2 需求规划中

1. 用户在对话框输入需求 → 发送。
2. AI 生成需求 chunk，**直接写入工作区**（状态 `draft`），主图与左侧目录同步出现；场景 2 下已有的 chunk 标 `changed`，新出现的标 `new`。
3. 只有两个操作：
   - **确认锁定** → `ait prd confirm`，需求规划中与需求锁定两个节点同时完成，进入方案设计中。
   - **丢弃** → 回退本次写入（新增的删除、变更的恢复基线），回到 `idle`。

### 3.3 方案设计中

1. 点击「设计 FSD」（或在对话框直接发送）→ 以整个 PRD 文件为输入生成 FSD chunk，状态 `draft`。
2. **确认锁定**：接受本次设计，chunk 变为 `pending`，**仍停留在方案设计中**。这不是 `ait fsd confirm`，见 5.1。
   **丢弃**：回退本次设计。
3. `locked` 子状态下三个选择：
   - **重新设计** → 回退本次 FSD 设计并重新生成。
   - **右击 chunk** → 见 3.5。
   - **继续往下走** → `ait fsd confirm`，方案锁定完成，进入实现规划中；受 G2 约束。

### 3.4 实现规划中之后

| 阶段 | 操作 | 命令 |
|---|---|---|
| 实现规划中 | 进入时待设计的 FSD 标为「待设计 TDD」。点击「设计 TDD」为全部待设计的 FSD 生成 TDD 草稿，或右击单个 FSD；确认锁定 → 实现锁定完成（受 G7 约束）；丢弃 → 删除 TDD 草稿，回到实现规划中的初始状态 | `ait tdd create`、`ait tdd confirm` |
| 代码生成中 | 执行 | `ait codegen prepare <tdd> --version <v>` |
| 版本锁定 | 执行 | `ait version confirm <v>` |
| 版本合并 | 执行 → 版本转为历史，标识清除 | `ait version merge <v>` |

### 3.5 右键菜单

| 规则 | 行为 |
|---|---|
| 打开 | 右击主图任意 chunk |
| 关闭 | 左击任意空白处、按 Esc、滚动画布（打开后 250ms 内的滚动不关，避免惯性滚动导致闪退） |
| 贴底 | 菜单下沿超出可视区时在光标上方弹出；右侧同理收进视口 |
| 头部 | chunk id + 标签 |
| 菜单项（按 chunk 类型与子状态） | 见下表 |
| 禁用原因 | 自动执行中 / 正在执行 / 已合并，显示在菜单项副标题 |

| chunk | 子状态 | 菜单项 |
|---|---|---|
| FSD | `pending`，方案设计中 `locked` | Decompose（拆为 2 个子 FSD，父变 `split`，子为 `pending`）；标记设计完成（本 chunk 变 `done`） |
| FSD | `done`，实现规划中，待设计 TDD | 设计 TDD（生成 TDD 草稿） |
| FSD | `done`，实现规划中，已有 TDD 草稿 | 重新设计 TDD |
| FSD | `done`，方案设计中 | 仅提示「TDD 在实现规划中设计」 |
| FSD | `pending`，但 FSD 还是 `draft` | 仅提示「请先确认锁定或丢弃」 |
| FSD | `split` / `draft` / `committed` | 仅提示 |
| PRD | 方案设计中 `idle` | 设计 FSD（整个 PRD 文件） |
| TDD | `draft` | 重新设计 TDD |
| 其他 | — | 仅提示「只读」 |

### 3.6 自动模式

| 规则 | 行为 |
|---|---|
| 开关位置 | 工作流条右侧，与「模式 手动/自动」并列 |
| 可开启条件 | 当前版本存在且 PRD 已锁定（阶段 ≥ 方案设计中） |
| 起点 | 从当前阶段接着跑，已完成的 chunk 处理不重做 |
| 执行内容 | 方案设计 → 接受 FSD → 逐个处理 `pending` chunk（Decompose 或 标记设计完成）→ 方案锁定 → 为全部待设计的 FSD 设计 TDD → 实现锁定 → 代码生成 → 版本锁定 → 版本合并 |
| 询问 | 不向用户询问 |
| 可见性 | 对话区显示每一步执行记录，带 `[AUTO]` 前缀；首次有记录时自动展开对话框 |
| 关闭 | 任意时刻关掉开关，当前动作执行完后停在手动模式 |
| 结束 | 合并完成后开关自动回到手动 |

### 3.7 回退上一步

| 规则 | 行为 |
|---|---|
| 粒度 | 撤销最近一次「阶段推进」（版本创建、需求锁定、方案锁定、实现锁定、代码生成、版本锁定、版本合并） |
| 按钮 | 顶栏「回退到「某阶段」」，直接显示目标 |
| 范围 | 方案设计中及之后可用；需求规划中用「丢弃」；合并后不可用 |
| 语义 | 阶段级：被回退阶段产生的未合并内容一并撤销 |

---

## 4. 原型未覆盖：落地规格

### 4.1 状态源

原型把状态放在前端 `S` 对象里。落地时**前端不持有真相**，所有状态由服务端给出：

```
WorkflowState {
  version, baselineVersion
  step            // 0..10，由 ait-core phase 推导，前端不硬编码
  sub             // idle | draft | locked
  mode            // manual | auto
  running         // 当前是否有动作在执行
  canRevertTo      // 回退目标，或 null
  pendingCount, involvedCount
}
ChunkView { id, layer, title, status, origin, parentId, targetFile, generated }
```

- `step`、chunk 的 `committed/working` 来自 ait-core 的 `state` 查询；`draft / pending / done / split` 与 `origin` 是 ait-web 自己的派生状态，见 4.5。
- `sub`、`mode`、`running` 由 ait-web 服务端维护。
- 每个动作的回执都要带新的 `WorkflowState`，前端只渲染，不自行推进阶段。

### 4.2 服务端控制（对应 plan1 第三版本第 9 条）

落在 `ait-web/server`，建议放 `workflow-orchestrator.mjs`（编排）和 `workflow-guard.mjs`（门禁），这两个文件已经存在。

| 职责 | 规格 |
|---|---|
| 模式切换 | `POST /workflow/mode {mode}`。设为 `auto` 前校验 PRD 已锁定；设为 `manual` 只置标志，不打断正在执行的动作 |
| 阶段动作 | `POST /workflow/step {action}`，`action` 取值：`lock-prd / gen-fsd / lock-fsd / redesign-fsd / continue / design-tdd / lock-tdd / codegen / version-confirm / merge / discard` |
| chunk 动作 | `POST /workflow/chunk {action, chunkId}`，`action` 取值：`decompose / mark-done / design-tdd` |
| 互斥 | 每个项目一把写锁（原型是 G4）。持锁期间其它写请求返回 409 排队，不并发 |
| 门禁 | 2.4 节 G1–G6 全部在服务端再判一次，前端的禁用只是展示 |
| 自动执行器 | 单个循环：取下一个动作 → 执行 → 刷新状态 → 若仍是 `auto` 且未合并则继续。动作之间没有固定间隔，以回执为准 |
| 事件 | 复用现有 SSE：`command_started → command_result → workflow_state`。自动模式的日志就是这些事件按顺序写入对话区 |

agent 侧只提供「能完整执行一个阶段的 skill 或门禁」。用户在命令行里也能走完全流程，web 只是把它们串起来并加上控制。

### 4.3 对话区草稿的落盘语义（对应第三版本第 5 条）

原型的做法：生成结果直接写成 chunk（状态 `draft`），没有独立的「临时草稿」对象；「确认锁定」执行 confirm，「丢弃」删除。

落地时两种实现，需要选一种：

| 方案 | 确认锁定 | 丢弃 | 优点 | 代价 |
|---|---|---|---|---|
| A 直写 | `ait <layer> confirm` | 逐个删除新 chunk，并恢复被改动的基线 chunk | 与 plan1 描述一致 | ait-core 目前没有 chunk 删除命令；基线 chunk 的恢复需要版本回滚 |
| B 先讨论后落盘 | 把讨论结果提交写入，再 confirm | 只需清空讨论上下文 | 无需删除 | 与「不要形成临时 draft」的字面要求不一致，需要在 UI 上把讨论结果当作 chunk 展示 |

建议 A，前置条件是 ait-core 补 chunk 删除命令，或者丢弃走 `git checkout` 级别的文件回滚。这是 ait-core 的改动，与「ait-core 不做修改」冲突，需要你确认（见 5.4）。

### 4.4 阶段级回退的命令映射

| 从 → 到 | ait-core 命令 | 可行性 |
|---|---|---|
| 方案设计中 → 需求规划中 | `ait prd revert` | 可行：要求当前 phase 为 `prd-confirm` |
| 实现规划中 → 方案设计中 | `ait fsd revert` | 可行：要求 phase 为 `fsd-confirm`；若已生成 TDD 草稿要先清掉 |
| 代码生成中 → 实现规划中 | `ait tdd revert` | 可行：要求 phase 为 `tdd-confirm` |
| 版本锁定 → 代码生成中 | 无 | **缺口**：phase 只能前进，没有从 `version-confirm` 退回的命令 |
| 版本合并之后 | `ait version revert <v> --confirm` | 原型未开放，是否开放待定 |

回退都是阶段级：回到上一个阶段时，本阶段新产生的 chunk 一并撤销。原型的快照恢复只是在模拟这个效果，落地时需要服务端显式编排「先撤产物，再 revert 层」。

### 4.5 场景 2 的变更识别

原型用固定 mock 标出哪些 chunk 是 `changed` / `new`。落地时需要一个真实的判定来源：

| 时机 | 判定方式 | 建议 |
|---|---|---|
| 需求规划中生成草稿后 | 由 AI 在生成结果里标注每个 chunk 对应基线中的哪个 chunk（或声明为新增） | 让 AI 输出结构化字段，服务端校验：引用的基线 chunk 必须存在 |
| 方案设计中生成 FSD 后 | 同上；另外沿 `derives` 边，被 `changed` PRD 派生的 FSD 默认视为 `changed` | 默认标记，允许 AI 结果覆盖 |
| 设计 TDD 后 | 被处理的 FSD 已有的 TDD 标 `changed`，否则 `new` | 确定性规则 |
| 合并后 | 全部归 `baseline` | 确定性规则 |

`status` 里的 `pending / done / split` 是 ait-web 的派生状态，ait-core 不认识。派生规则：

- `pending`：FSD 为 working，尚未 Decompose（无 `decomposes` 出边）也未被标记设计完成。
- `split`：有 `decomposes` 出边。
- `done`：`pending` 的 chunk 被标记设计完成。**这个标记需要持久化**，ait-core 没有对应字段，见 5.6。
- 待设计 TDD：`done`，且没有 `details` 出边指向本版本的 TDD 草稿。

这样不需要在 ait-core 存额外字段，刷新图谱时重新推导即可。

### 4.6 右键菜单组件规格

现有 `ait-web/web/src/components/ContextMenu.tsx` 可以直接复用，需要满足：

1. 触发：`onContextMenu` 于 chunk 卡片；同时把该 chunk 设为选中。
2. 定位：`position: fixed`，以光标坐标为基准；渲染后测量尺寸，下沿超出 `innerHeight - 底栏高度` 时改为在光标上方，左沿超出时右移。
3. 关闭：`mousedown` 落在菜单外、`Escape`、画布 `scroll`（打开后 250ms 内忽略）、`resize`。
4. 菜单项由服务端返回的可用动作决定，前端不写死；禁用项带原因文案。
5. 任何会触发重渲染的操作先关闭菜单（原型里 `render()` 开头统一关闭）。

### 4.7 自动模式未覆盖的情形

| 情形 | 建议规格 |
|---|---|
| 某一步失败 | 停在该阶段，`mode` 自动切回手动，对话区给出失败原因和重试入口；不自动重试 |
| 执行时间过长 | 每个阶段有超时（沿用 `codegen` 等现有的超时），超时按失败处理 |
| 用户中途关闭开关 | 当前动作执行完即停，已完成的 chunk 保留 |
| 页面刷新 / 断线 | 重连后以服务端 `WorkflowState` 为准；`auto` 且 `running` 时继续显示执行中，不重复发起动作 |
| 用户想跳过某个 chunk | 不支持。G2 是硬门禁 |
| 停止 | 只提供「关闭自动」，不提供强杀正在执行的命令（避免留下半写的文件） |

### 4.8 命令映射总表

| 页面动作 | ait-core 命令 | 现状 |
|---|---|---|
| Init | `ait init --name <n>` | 已有 |
| 版本创建 | `ait version create <v>` | 已有 |
| 需求规划（生成草稿） | `ait prd create [PRD]-xxx --content-file <md>` | 已有 |
| 确认锁定（需求） | `ait prd confirm` | 已有 |
| 设计 FSD | `ait fsd create [FSD]-xxx --parent [PRD]-xxx` | 已有 |
| Decompose | `ait fsd decompose <parentSplit> <childRootId>` | 已有；父必须是 FSD split（`root:split`） |
| 设计 TDD | `ait tdd create [TDD]-xxx.ts --parent [FSD]-xxx` | 已有；要求 phase 为 `fsd-confirm`，所以只在实现规划中提供 |
| 标记设计完成 | 无直接命令 | 缺口，见 5.6 |
| 继续往下走（方案锁定） | `ait fsd confirm` | 已有；confirm 后 chunk 冻结 |
| 实现锁定 | `ait tdd confirm` | 已有 |
| 代码生成 | `ait codegen prepare <tdd> --version <v>` | 已有 |
| 版本锁定 | `ait version confirm <v>` | 已有 |
| 版本合并 | `ait version merge <v>` | 已有 |
| 回退 | `ait prd / fsd / tdd revert`、`ait version revert <v> --confirm` | 已有，缺口见 4.4 |
| 丢弃 | 无直接命令 | 缺口，见 4.3 |

### 4.9 安全

- 所有写操作仍走会话命令（`sendMessage` + `confirmToken`），不新增裸 argv 旁路。
- 右键菜单的动作名在服务端做白名单校验，`chunkId` 要校验属于当前版本且属于当前层。
- 对话输入与 AI 回执在渲染时转义；chunk 标题、id 同样转义后再进 DOM（原型里统一走 `esc()`）。
- 自动模式不扩大权限：它执行的命令与手动模式逐个点击时完全相同。

---

## 5. 需要你确认的问题

**5.1（已确认）TDD 在实现规划中设计**

已确认的流程：FSD 讨论设计完毕 → 方案锁定 → 实现规划中 → 在这一步设计 TDD。方案设计中只做 Decompose 和标记设计完成。

这与 ait-core 的相位规则一致（`tdd create` 要求 phase 为 `fsd-confirm`；`fsd confirm` 之后 FSD 层冻结，不能再 `decompose`），不需要改 ait-core。原型和本文已按此修改。

**5.2 方案设计中的「确认锁定」不是 ait 命令**

需求规划中的确认锁定等于 `ait prd confirm`。方案设计中的确认锁定只是接受本次设计，chunk 仍是 working，真正的 `ait fsd confirm` 在「继续往下走」时执行。原因是上面说的冻结规则。原型已按此实现，请确认这与你的预期一致。

**5.3 自动模式的终点**

按「完成本次迭代并合并 baseline 后停止」实现，不会自动开始下一个迭代。如果希望它连着做下一个迭代，需要补充：下一个迭代的需求从哪来。

**5.4「丢弃」需要删除能力**

ait-core 目前没有 chunk 删除命令，丢弃新增的 chunk 没有对应命令。见 4.3。

**5.5 场景 2 首次进入时的工作流**

按第二版本第 2 条，场景 1 在 init 之前不显示工作流；场景 2 一进来就有 baseline，所以直接显示。请确认。

**5.6「标记设计完成」没有持久化位置**

方案设计中，一个未处理的 FSD 怎样才算「讨论设计完毕」：原型用右键菜单里的「标记设计完成」表示。ait-core 没有对应的命令或字段，这个标记落地时需要有一个存放位置：

| 方案 | 做法 | 评价 |
|---|---|---|
| ① 存在 ait-web | 服务端为本版本的 FSD 维护「已定稿」集合 | 不改 ait-core；但状态游离在规格仓之外，命令行单独走流程时看不到 |
| ② 约定字段 | 约定 FSD 定稿时写入某个 frontmatter 字段，ait-web 读它来判定 | 状态随规格仓走；需要 AI 在定稿时稳定输出这个字段 |
| ③ 不需要标记 | 认为「方案设计生成的 FSD 本身就是讨论完毕的」，未处理只指「还需要拆分的」；此时右键只有 Decompose，「继续往下走」始终可用 | 最简单；但失去了「先拆分再往下走」的门禁 |

建议 ②。需要你确认。

---

## 6. 验收清单

原型已通过无头浏览器逐项验证（45 项，全部通过），覆盖：

- 场景 1 手动：init → 版本创建 → 需求草稿 → 确认锁定 → 回退 → 丢弃 → 方案设计 → 确认锁定 → Decompose → 逐个标记设计完成 → 继续 → 实现规划中（右击设计 TDD、批量设计 TDD、门禁、丢弃）→ 两次回退 → 重走到合并 → 新建下一个版本。
- 右键菜单：未处理 FSD 的两项、待设计 TDD 的 FSD 的「设计 TDD」、左击空白关闭、贴底上翻。
- 场景 1 自动：PRD 锁定前开关禁用，开启后自动跑到合并，对话区有 `[AUTO]` 记录。
- 场景 2：baseline 全量显示、2 变更 + 2 新增、基线淡化、重新设计、自动跑到合并后标识清除。

落地时的验收以本文件 2.4 的六条门禁和第 4 节的每张表为准。
