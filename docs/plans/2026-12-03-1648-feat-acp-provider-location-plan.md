---
title: Location-Scoped ACP Provider - Plan
type: feat
date: 2026-12-03
topic: acp-provider-location
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-brainstorm
execution: code
---

# Location-Scoped ACP Provider - Plan

## Goal Capsule

- **Objective:** 用户在 OpenCode Desktop 中选择一个已启用的 ACP Agent 后，能像用原生模型一样完成一段连续对话：回复流式出现，工具调用与 diff 正常展示，权限与表单在原位响应，停止立即生效；关闭再打开会话时连接会被主动恢复，恢复不了时会话明确只读，而不是静默失败。
- **Means:** 按 Location 注册 Provider，绑定写入会话元数据，回合只发送尚未发送的输入，恢复按 resume → load → 只读。见 KTD1、KTD3、KTD5、KTD7。
- **Product authority:** 本计划只覆盖 ACP Provider。ACP Task 委托、会话列表与导入、`/acp:` 斜杠命令、跨 Provider 切换与工具桥都不是本计划的活动范围。
- **Execution profile:** 一个 PR；仓库没有测试框架，按 Verification Contract 的场景手动验证。
- **Open blockers:** 无。
- **Who finishes:** 实现者（`ce-work` 或人工）完成 U1–U6，并跑通 Verification Contract。

---

## Product Contract

### Summary

把外部 ACP Agent 接成 OpenCode 的模型 Provider：模型与模式按 Location 目录发现，首次发送时绑定会话，每轮只发送尚未发送的输入，GUI 只增加一个状态与模式胶囊。打开已绑定会话即主动恢复连接；恢复不了就只读，不重写本地历史。

### Problem Frame

当前保留的底座已经能在设置页管理 Agent、启动进程并发现模型，但 Provider 注册、流式投影、反向请求和恢复都没有接线。用户能看到模型列表，却发不出一条完整对话，只能退回 Zed 或其他 ACP 客户端。

上一版实现过完整链路，却因为状态面过大、关键行为不可靠、范围失控被整体删除。这次要避免的不是功能不够，而是同一个会话在重启、并发和失败路径上给出互相矛盾的结论。

### Key Decisions

- **每个启用的 Agent 是一个 Provider。** 与现有术语表和设置页一致；停用后从选择器移除，已有会话保留。Governs R1, R4.
- **模型与模式按 Location 目录发现。** 同一 Agent 在不同目录可以给出不同能力，不能用服务器进程的 cwd 冒充会话目录。Governs R2, R3, R28.
- **会话在第一次被接受的发送时绑定，绑定跨重启持久化。** ACP 会话创建成功即写临时绑定；空会话不预建 ACP Session。Governs R7, R8, R33.
- **每轮只发送尚未发送的输入与附件。** ACP Session 是上下文唯一真源，本地历史不回放；一次有多条未发送消息时按顺序合并。Governs R9, R10, R22, R38.
- **恢复顺序为活句柄 → resume → load → 只读。** 优先不重放的 resume，load 只在必要时使用。Governs R19, R20.
- **打开已绑定会话即主动初始化。** 用户在发送前就能看到连接中、已连接或只读。Governs R18, R25.
- **只读按每次打开推导，发送可以再试一次。** 发送会先触发同一次恢复；恢复失败才拒绝，保留输入与原因。终态原因提示新建会话，不提供单独按钮。Governs R20, R21, R39.
- **单入口不变量。** 一个 ACP Session 只由绑定的 OpenCode 会话推进；插件不提供旁路入口。Governs R23.
- **绑定带归属与启动身份。** 目录、可执行文件、启动参数或所属会话变化后，旧会话只读，避免两个会话写同一个 ACP 会话。Governs R40.
- **不改写、不导入、不删除重建本地历史。** 宿主没有原地改写能力，import 对已存在 ID 返回 409。Governs R22.
- **不向 Agent 注入 OpenCode 工具或系统提示。** Agent 使用自身工具，插件只投影结果。Governs R14.
- **会话固定 Provider，同 Provider 内可切模型与 Thinking Level。** 这是既有规则；跨 Provider 切换阻断。Governs R10, R11.
- **Fork 在 Agent 支持时两侧各自继续。** Agent 支持 `session/fork` 且从最新消息分叉时，为子会话新建并绑定 ACP 会话；其余情况子会话只读。Governs R36.
- **Agent 的标题与压缩事件用于展示。** 标题写回 OpenCode；压缩作为时间线卡片，不伪装成本地压缩记录。Governs R35.
- **Steer 与 Queue 都在下一轮按序送达。** 不在回合中并发发送第二次 prompt；不丢补充输入。Governs R38.

<!-- ce-section: work-relationships -->

### How This Work Fits Together

本计划只覆盖 ACP Provider。下面是对周边工作的当前理解，不是已承诺的路线图；后续计划可以重新拆分、合并或放弃。

- ACP Task 委托
  - Depends on 本计划的会话绑定、回合路由与反向请求归属。
  - Can proceed independently of 本计划的模型注册与 GUI 胶囊。
- 会话列表与导入
  - Depends on ACP 侧的会话列举与历史投影；本计划已明确不重写本地历史。
- `/acp:` 斜杠命令
  - Depends on 本计划建立的 Location 级目录归属；命令本身不在本次范围。
- 跨 Provider 切换与文本 handoff
  - Shares 会话绑定与回合状态；本计划固定 Provider，不实现切换。
- Code Mode 工具桥
  - Still to decide。它和本计划的“不注入工具”相反，需要单独论证。

### Actors

- A1. OpenCode Desktop 用户：配置 Agent、选择模型、发送消息、响应审批与表单。
- A2. OpenCode Server 的一个 Location：按目录承载会话、插件实例与 Provider 列表。
- A3. 外部 ACP Agent 进程：维护 ACP Session、执行工具、发起反向请求。
- A4. 插件桥接层：注册 Provider、转发输入、投影更新、路由反向请求、维护绑定。

### Requirements

**Provider 与目录**

- R1. 每个已启用的 Agent 注册为一个 Provider；Provider 的 ID 与显示名来自 Agent 配置，停用后不再出现在模型选择器，已有会话保留；ID 与已有非 ACP Provider 冲突时不注册，并在设置页说明原因。
- R2. Provider 的模型来自该 Agent 在当前 Location 目录下的发现结果；每个模型的 Thinking Level 映射为该模型的 variant。
- R3. 目录发现以 Location 目录为作用域；同一 Agent 在不同目录的模型与模式结果互不覆盖，并可分别刷新。
- R4. 发现自己经完成并处于可用状态前，该 Location 不展示该 Agent 的模型，并在设置页显示状态与原因；不得以缓存或其他目录的结果顶替。
- R5. 注册 ACP Provider 不得改变原生 Provider 的模型、默认模型或请求路径；ACP 专用钩子必须只作用于 ACP Provider。
- R6. 在 Agent 报告之前，成本与上下文上限使用保守默认值并标注为估算；收到 Agent 的 usage 后可以替换为实测值，不得凭空展示精确值。

**会话绑定与回合**

- R7. 会话在第一次被接受的发送时建立绑定；绑定包含 Agent、ACP Session、cwd、所属会话、已发送边界与回合状态，跨重启持久化且可被界面读取。
- R8. ACP 会话创建失败时不写入绑定，会话保持未绑定且可重试。
- R9. 每轮只向 Agent 发送自上一轮以来尚未发送的用户输入与附件；一次有多条时按顺序合并，不回放已发送内容或 OpenCode 本地历史。
- R10. 同一会话的后续轮次复用同一 ACP Session；切换模型或 Thinking Level 只对齐 Agent 的模型与配置选项，不改变绑定。
- R11. 会话一旦固定到某个 Provider，不允许切换到原生或其他 ACP Provider；尝试时阻断并提示新建会话。
- R12. 停止或中断必须立即取消当前 ACP 回合并结束流式投影；取消后若 Agent 未在限定时间内结算，按中断收敛并释放锁，下一次发送先确认空闲或重新恢复。
- R13. 自动标题与压缩等辅助请求不得发送到 ACP Session；压缩由宿主的短路结果处理。
- R14. Agent 的工具由 Agent 自身执行；插件只投影工具卡、diff、plan 等更新，不向 Agent 注入 OpenCode 工具或系统提示。
- R33. 首轮状态：ACP 会话创建成功后写入临时绑定并标记进行中；prompt 成功标记完成；prompt 失败保留绑定，但已派发未确认的输入不自动重发，下一轮只发送新输入并提示上一条可能已被接受；会话创建失败不写入绑定。
- R38. 宿主以 steer 或 queue 投递的补充输入都不得丢失；不在回合中并发发送第二次 prompt。

**反向请求**

- R15. 权限审批回到发起该回合的 OpenCode 会话的原生审批卡；“始终允许”按宿主既有规则保存。
- R16. 表单补充输入回到原生请求区；关闭窗口不取消，停止回合、删除会话或插件关闭时取消。
- R17. Agent 派生的子会话发起的反向请求沿父链回到父会话；子会话不得单独发送输入或修改配置。

**恢复与降级**

- R18. 打开已绑定会话即主动初始化连接，不等用户再次发送。
- R19. 初始化顺序为复用活句柄 → resume → load；不得跳过 resume 直接重放。
- R20. 所有恢复手段失败时会话立即只读并显示具体原因，并区分可重试与终态：进程未启动、暂时不可用可重试；缺少 resume/load、远端会话不存在、目录或启动身份不一致属于终态，界面提示新建会话。不得自动新建 ACP Session。
- R21. 只读会话保留本地历史可读；一次发送会先触发同一次恢复，成功则发送，失败则拒绝并保留输入与原因。
- R22. 不重写、不导入、不删除重建 OpenCode 会话或其消息；本地历史只反映通过本插件流式写下的内容。
- R23. 一个 ACP Session 只允许由它绑定的 OpenCode 会话推进；插件不提供会话列表、外部继续或其他旁路入口。
- R24. 回合开始时把绑定标记为进行中；回合结束时按完成、取消、中断、失败四种终态收敛；只有进程或宿主崩溃才留下未完成的进行中标记，打开会话时提示“上一回合可能未完整落盘”，但不修改历史。
- R34. 同一会话的恢复只发起一次；恢复期间到达的发送等待同一次恢复；恢复超过限定时间或失败转只读，不并发发起第二次恢复。
- R39. 只读是每次打开推导出的状态，不是永久标记；Agent 启动中或暂时未连上不算只读；下一次打开或下一次发送会重新尝试恢复。
- R40. 绑定与当前 cwd、可执行文件、启动参数或所属 OpenCode 会话不一致时，会话只读并说明原因；仅环境变量变化不使绑定失效。

**Fork 与选项对齐**

- R36. Agent 支持 `session/fork` 且宿主从最新消息分叉时，为子会话创建并绑定新的 ACP 会话，原会话与子会话都可继续；Agent 不支持或分叉点早于最新消息时，子会话只读并说明原因。
- R37. 模型不在活会话选项中时阻断本轮并说明；Thinking Level 不在时保留该模型默认；Mode 不在时保留 Agent 默认。

**GUI 与输入**

- R25. ACP 会话输入框上方显示 Composer Pill；胶囊本身显示短状态与只读类别，菜单显示完整原因、Agent Mode 与选项；模型与 Thinking Level 不出现在 Pill 中。
- R26. Pill 的 Mode 切换只作用于当前会话；未绑定会话的选择保存为待应用值，首次创建 ACP 会话时优先应用；回合进行中的切换排队到下一轮；只读时显示最后应用的 Mode 并禁用切换。
- R27. 附件在创建 ACP 会话之前完成能力与大小预检；图片不超过 5 MB、音频不超过 20 MB、文本文件在 Agent 支持时附带内容，否则以引用方式传递；不支持的类型明确告知，不静默丢弃；预检后没有任何可发送内容时不创建会话。
- R28. 设置页继续管理 Agent 的增删启停、启动参数、环境变量与默认 Mode；模型数量按目录发现结果显示为聚合或近似值。
- R29. 新增或修改的用户可见文案同时提供 `en` 与 `zh`。
- R35. 标题优先使用 Agent 报告的标题并在回合结束时写回 OpenCode 会话，缺失时用本地文本；Agent 的压缩事件作为当前回合时间线卡片展示，不生成 OpenCode 原生压缩记录。

**失败与生命周期**

- R30. Agent 进程崩溃或退出时，当前回合以可读错误收尾；后续轮次可以重新拉起进程并重新走恢复顺序。
- R31. 删除 OpenCode 会话时取消该会话的活跃回合、清理待处理请求与句柄，不删除远端 ACP Session。
- R32. 停用、移除或修改启动参数遵循现有 busy 语义：有活跃回合时拒绝；停用后旧会话只读，但不删除历史；移除 Agent 时保留绑定并标记为不可用，而不是清空绑定。

### Key Flows

- F1. 首次对话建立绑定
  - **Trigger:** 用户在一个 Location 的新会话中选择某个已启用 Agent 的模型并发送第一条消息。
  - **Actors:** A1, A2, A3, A4
  - **Steps:** 预检附件与可发送内容 → 读取该目录的模型发现结果 → 创建 ACP Session（cwd 为 Location 目录）→ 写临时绑定、进行中与固定标记 → 应用待应用 Mode 或默认 Mode → 发送尚未发送的输入与附件 → 流式投影 → 成功后标记完成。
  - **Covers:** R1, R2, R7, R8, R9, R14, R33.
  - **Outcome:** 会话可以继续多轮，绑定在重启后仍然存在。

- F2. 打开已绑定会话
  - **Trigger:** 用户切换或打开一个已绑定的 ACP 会话。
  - **Actors:** A1, A2, A3, A4
  - **Steps:** 读取绑定 → 有活句柄则复用 → 否则 resume → 失败则 load → 全部失败或超时则只读并显示原因 → 更新 Pill 状态。
  - **Covers:** R18, R19, R20, R21, R24, R25, R34, R39.
  - **Outcome:** 用户在发送之前就知道这个会话能否继续。

  恢复判定顺序：

  ```mermaid
  flowchart TB
    A[打开已绑定会话] --> B{存在活跃句柄}
    B -->|是| C[复用并显示已连接]
    B -->|否| D{是否支持 resume}
    D -->|是| E{resume 成功}
    E -->|是| C
    E -->|否| F{是否支持 load}
    D -->|否| F
    F -->|是| G{load 成功}
    G -->|是| C
    G -->|否| H[只读并显示原因]
    F -->|否| H
  ```

- F3. 多轮与模型或 Thinking Level 切换
  - **Trigger:** 同一会话内切换到同 Provider 的另一个模型或 variant 后发送消息。
  - **Actors:** A1, A2, A3, A4
  - **Steps:** 校验 Provider 未变 → 对齐 Agent 的模型与配置选项 → 只发送尚未发送的输入与附件 → 流式投影。
  - **Covers:** R9, R10, R11, R26, R37.
  - **Outcome:** 上下文不丢，绑定不变。

- F4. 反向请求与中断
  - **Trigger:** 回合中 Agent 请求权限或表单，或用户点击停止。
  - **Actors:** A1, A3, A4
  - **Steps:** 按回合归属把请求路由到父会话的原生位置 → 用户响应 → 结果回传 Agent；停止则取消回合并收尾流；取消未结算时按上限收敛。
  - **Covers:** R12, R15, R16, R17, R24.
  - **Outcome:** 请求不会串到其他会话，停止不会留下悬挂的流。

- F5. 失效与只读
  - **Trigger:** 恢复失败、Agent 进程崩溃，或 Provider 被停用。
  - **Actors:** A1, A2, A4
  - **Steps:** 把会话标记为只读并记录原因 → Pill 展示 → 发送先触发一次恢复，失败则拒绝并保留输入 → 历史仍可读 → 终态原因提示新建会话。
  - **Covers:** R20, R21, R30, R32, R39, R40.
  - **Outcome:** 用户看到明确原因，不会发生静默的上下文丢失。

- F6. Fork 已绑定会话
  - **Trigger:** 用户从一条已绑定的 ACP 会话分叉。
  - **Actors:** A1, A2, A3, A4
  - **Steps:** 在 `session.forked` 的第一行、任何 await 之前把子会话登记为 `forking` 并写入只读原因 → Agent 支持 `session/fork` 且分叉点是最新消息时创建 ACP 子会话并绑定 → 原会话与子会话各自继续；否则清除 `forking` 并保持只读。
  - **Covers:** R23, R36, R40.
  - **Outcome:** 支持时得到两条独立可继续的会话；不支持时不会出现两个写者。

- F7. 回合中的补充输入
  - **Trigger:** 用户在当前回合进行中发送 steer 或 queue。
  - **Actors:** A1, A2, A4
  - **Steps:** 宿主暂存输入 → 当前回合结束 → 下一次模型调用从尚未发送队列按顺序取出全部输入与附件交给 Agent。
  - **Covers:** R9, R38.
  - **Outcome:** 补充输入不丢失，也不会在回合中并发第二次 prompt。

### Acceptance Examples

- AE1. 目录隔离
  - **Covers R2, R3, R4.**
  - **Given:** 同一个 Agent 在 Location A 与 Location B 都启用。
  - **When:** A 的发现结果是 `m1`、`m2`，B 的发现结果只有 `m2`。
  - **Then:** A 的模型选择器显示 `m1` 与 `m2`，B 只显示 `m2`；B 发现未完成或失败时不会回退到 A 的结果或旧缓存。

- AE2. 首次绑定与输入边界
  - **Covers R7, R8, R9, R33.**
  - **Given:** Location A 中一个尚未绑定的会话已选中 ACP 模型。
  - **When:** 用户发送第一条带图片的消息。
  - **Then:** 只创建一个 cwd 为 A 的 ACP Session；创建成功后写入临时绑定、进行中与固定标记；只发送这一条消息与图片；第二条消息不会重发第一条。

- AE3. 重启恢复失败
  - **Covers R19, R20, R21, R34, R39.**
  - **Given:** 一个已绑定会话，Agent 进程已重启，resume 返回不存在，且 Agent 不支持 load。
  - **When:** 用户打开该会话。
  - **Then:** 会话立即转为只读，原因指出可用的恢复路径都不可用；不创建新的 ACP Session，不发送任何消息，本地历史仍可读；再次打开或发送会重新尝试一次，仍失败则保留输入并提示新建会话。

- AE4. 回合终态
  - **Covers R24.**
  - **Given:** 一个回合正在进行。
  - **When:** 用户点击停止，或 Agent 进程退出。
  - **Then:** 用户停止记为“已取消”，不会留下“上一回合可能未完整落盘”；进程退出或会话删除记为“已中断”，并在下次打开时提示；两种情况下本地历史都不被改写。

- AE5. 跨 Provider 切换
  - **Covers R11.**
  - **Given:** 会话已经固定到 ACP Agent X。
  - **When:** 用户选择原生模型或其他 ACP Agent 的模型。
  - **Then:** 切换被阻断并提示新建会话；不产生任何模型请求。

- AE6. 子会话权限
  - **Covers R15, R17.**
  - **Given:** ACP Agent 派生出子会话，子会话请求权限。
  - **When:** 请求到达插件。
  - **Then:** 审批卡出现在父 OpenCode 会话；“允许一次”只影响该请求。

- AE7. 只带附件的消息
  - **Covers R27.**
  - **Given:** 用户发送一条只有文本附件、没有正文的消息。
  - **When:** 插件在创建 ACP 会话之前预检附件。
  - **Then:** 文本文件在 Agent 支持时附带内容，否则以引用方式传递；只有预检后没有任何可发送内容时，才在创建 ACP 会话之前阻断并说明原因。

- AE8. Fork 支持
  - **Covers R36.**
  - **Given:** Agent 声明支持 `session/fork`，用户从最新消息分叉。
  - **When:** 插件收到 `session.forked`。
  - **Then:** 先登记子会话为 `forking`，再调用 ACP fork 创建子会话并写入绑定；原会话与子会话都能继续对话。

- AE9. Fork 不支持或分叉点过早
  - **Covers R36.**
  - **Given:** Agent 不支持 `session/fork`，或用户从中间某条消息分叉。
  - **When:** 插件收到 `session.forked`。
  - **Then:** 子会话只读并说明原因；不创建第二个写者，也不静默共享父 ACP 会话。

- AE10. Steer 与 Queue
  - **Covers R9, R38.**
  - **Given:** Agent 正在回复，用户又发送一条补充输入。
  - **When:** 当前回合结束。
  - **Then:** 补充输入从尚未发送队列按顺序发送；不会在回合中并发第二次 prompt，也不会只取最后一条丢掉前面的消息。

- AE11. 启动身份、目录或归属变化
  - **Covers R40.**
  - **Given:** 一个已绑定会话。
  - **When:** 用户修改可执行文件或启动参数、移动会话目录，或 fork 复制了绑定。
  - **Then:** 会话只读并指出具体变化；不向 Agent 发送任何消息。Fork 在 R36 条件成立时走 AE8，不适用本条。

- AE12. 标题与压缩同步
  - **Covers R13, R35.**
  - **Given:** Agent 在回合中报告了新标题或压缩事件。
  - **When:** 回合结束。
  - **Then:** 标题写回 OpenCode 会话；压缩以卡片出现在当前回合时间线；宿主的自动标题与压缩请求没有发往 Agent。

### Success Criteria

- 一段多轮对话可以在 Desktop 内完成，包含流式文本、工具卡或 diff、权限审批、表单补充和停止，不需要切到 Zed。
- 打开已绑定会话时，一次交互内就能看到可继续或只读；只读必须带具体原因，终态原因直接提示新建会话。
- 同一个 Agent 在两个目录的模型与模式列表按各自目录发现，互不污染。
- 重启后，Agent 支持 resume 或 load 时能继续原上下文；不支持时立即只读，不产生新的 ACP Session。
- Fork 在 Agent 支持且从末尾分叉时产生两条独立可继续的会话；其他情况不会出现两个写者。
- 跨 Provider 切换、历史导入、删除重建在 v1 中都没有可用入口。
- 所有降级路径都有用户可见文案，没有静默失败。

### Scope Boundaries

**Deferred for later**

- ACP Task 委托。
- 会话列表与导入，包括从 Agent 侧打开已有会话。
- `/acp:` 斜杠命令。
- 跨 Provider 切换与纯文本 handoff。
- 恢复失败时的文本 handoff。
- Code Mode 或任何工具桥。
- 真正的回合中 steer：在 Agent 回复期间并发发送第二次 prompt。
- Agent 不支持 fork 时用文本 handoff 重建子会话。
- 凭据轮换后用一个显式操作重建 ACP 会话。
- 预热、空闲会话 LRU、配额熔断。
- 反向索引与多窗口去重之外的并发优化。

**Outside this product's identity**

- 不做通用 ACP 调试器或代理。
- 不提取 OAuth、不模拟私有 HTTP API、不伪造 IDE 头。
- 不让插件代替 Agent 执行工具，或向 Agent 注入 OpenCode 系统提示与工具 schema。
- 不做本地历史镜像或双向同步。

### Dependencies / Assumptions

- OpenCode 2.4.x 提供 Provider、模型、AISDK、会话 hook、Composer Pill、表单与会话 metadata 所需接口。
- `session.update` 的 metadata 是整体替换，没有 patch 语义；绑定写入必须串行合并。
- `provider.transform` 是同步回调；目录发现必须在后台完成，再通过 `provider.reload()` 发布。
- `experimental.session.import` 对已存在的会话返回 409，且没有消息写入端点，因此“原地重建历史”不是可选方案。
- 保留底座是一个 Agent 一个进程，同一进程可以承载多个 Location 与会话。
- Agent 是否持久化会话由 Agent 决定；它的 resume 与 load 能力决定重启后能否继续。
- ACP 的 `session/fork` 是 unstable，且当前客户端不接受 cursor；只能从 Agent 的当前末尾分叉。
- 既有的 Provider 固定规则、`defaultMode`，以及“模式不可用则保留 Agent 默认”的行为继续有效。
- 目录发现必须改用 Location 目录；保留底座目前使用 `process.cwd()`。
- 仓库没有测试框架，本计划不新增单元测试；验证以隔离 Desktop 和真实 Agent 的场景为准。
- `model.request` 的 header 是否到达 `LanguageModelV3CallOptions.headers` 需要在 Desktop 实测；`providerOptions` 是后备通道。
- 停用或移除 Provider 后，宿主仍能打开已绑定会话并显示只读，这一点需要实测；如果不成立，只读入口需要另设。
- 同一 Agent 在两个 Location 的 Provider/模型缓存是否按 Location 隔离需要实测；目录隔离依赖这一点。

### Outstanding Questions

**Deferred to Planning**

- 每目录 catalog 缓存键的具体格式与刷新 TTL。
- 绑定 metadata 的字段命名与 zod 校验细节。
- 只读原因与 Pill 状态的 `en`、`zh` 文案键名。
- 恢复、取消等待与 prompt 收尾的具体超时值。

### Sources / Research

- 保留底座：`packages/opencode-acp/src/acp/`、`src/agents.ts`、`src/interaction/`、`src/projector/`、`src/location.ts`、`src/rpc.ts`、`src/gui/`。
- Host 类型与实现：`@opencode/plugin@2.4.2`、`@opencode/client@2.4.2`、`@opencode/protocol@2.4.2`、`@opencode/schema@2.4.2`、`@agentclientprotocol/sdk@2.12.0`。
- 外部对照：`https://github.com/system1970/opencode-antigravity-acp`。它把单个 Agent 接成 ACP Provider，使用按会话进程、resume 优先、恢复失败时纯文本 handoff；本计划只借鉴其恢复顺序与失败可见性，不复制其工具桥或跨 Provider 切换。
- 已验证的宿主限制：`POST /api/experimental/session/import` 对已存在 ID 返回 409；消息端只有只读接口；`session.update` 接受 metadata；`SessionInbox.Delivery` 为 `steer | queue`；`session.fork` 是 unstable 且当前客户端不接受 cursor。

---

## Planning Contract

**Product Contract preservation:** changed: R1, R9, R12, R13, R20, R21, R24, R25, R26, R27, R40; added R33–R40 and refined R33 in place. The changes are user-directed clarifications from the plan dialogue and the review: read-only send retry, first-turn dispatch boundaries, input batching, title/compaction sync, read-only reason classes, turn terminal states, attachment preflight, fork behavior, option alignment, delivery modes, and binding validity. Product scope remains ACP Provider v1; ACP Task, session import, and slash commands remain out of scope.

### Key Technical Decisions

- KTD1. **目录发现按 `(agentID, directory)` 存储，只有就绪状态才发布模型。** `provider.transform` 是同步的，发现是异步的；单份 `entry.catalog` 加 `process.cwd()` 会直接违反 R2–R4。缓存只用于继续发现，不用于填充模型选择器；发现完成并标记 `ready` 后由 `onProviderChange` 触发 `provider.reload()`。
- KTD2. **Provider 注册放在 `AcpLocation` 内，并带插件代际标记。** 每个 Location 的 `provider.transform` 只注册本目录的模型，随 Location 销毁；模型条目带一个代际标记，避免插件重载后命中旧的 `LanguageModelV3` 缓存。Provider 条目显式设置 `activation: "enabled"` 与 `package: "aisdk:acp"`；冲突 ID 与 `native` 保留值直接跳过。见 R1、R5、R6。
- KTD3. **会话 metadata 是唯一绑定存储，写入按会话串行 read-merge-write。** `session.update` 是整体替换；如果 pill 改 Mode 与回合完成标记并发写入，会互相覆盖。所有绑定、回合、标题、Provider 标记的写入走同一个队列。见 R7、R33、R40。
- KTD4. **首轮状态机为 unbound → provisional → bound，并记录已派发边界。** ACP 会话创建成功后写临时绑定并标记进行中；prompt 成功标记完成；prompt 失败保留绑定，但把已派发消息记入边界，不自动重发；会话创建失败不写绑定。这样既满足 R7、R8、R24、R33，也避免超时或断连后被 Agent 执行两次。见 R33。
- KTD5. **恢复是一个单飞状态机，不是 try/catch 链。** 由独立的恢复服务承载活句柄 → resume → load、超时与只读原因；同一会话只有一个 in-flight 恢复；`load` 的重放只进入客户端快照，不投影到 UI；超时或失败转只读，不新建会话。见 R18、R19、R20、R21、R34、R39。
- KTD6. **回合锁从 prompt 之前持有到 prompt RPC 真正结算，取消有上限。** 取消后 prompt 可能仍在 Agent 侧收尾；锁提前释放会让下一轮撞上 `isPrompting`。取消超过上限即用 generation fence 丢弃迟到更新、释放锁并标记 `interrupted`；下一次发送先确认空闲或重新恢复。回合终态按 completed / cancelled / interrupted / failed 收敛。见 R12、R24。
- KTD7. **会话身份通过 `model.request` 的 header 传入，并有后备通道。** `doStream` 自身没有 sessionID；在 `session.hook("model.request")` 写 `x-opencode-session-id`、`x-opencode-request-kind`、`x-opencode-variant`，adapter 从 `options.headers` 读回，`providerOptions` 作为后备。两者都缺失时本地失败，绝不猜会话。先在 Desktop 实测这一契约。见 R7、R9。
- KTD8. **所有 ACP 专用钩子按 `providerID` 注册，辅助请求只作用于 ACP。** `model.request`、`title`、`compaction`、`context` 与 `aisdk` 钩子都必须带 `providerID` 或在回调内按模型过滤；否则原生会话的标题、压缩与 generate 会被改变。`title` 用本地文本短路，回合结束后再把 Agent 快照标题写回；`compaction` 返回本地摘要，若宿主持久化它，那是新增的本地记录，不是历史重写；`generate` 与其他非 primary 请求失败关闭。Agent 的压缩更新投影为当前回合的卡片。见 R5、R13、R35。
- KTD9. **绑定有效性由归属、可执行文件、启动参数与 cwd 判定；Pinning 只走 `context`。** 绑定记录所属 OpenCode 会话、可执行文件与启动参数指纹、cwd；env 变化不使绑定失效。Pinning 在第一次被接受且尚未发出 prompt 时写入；`prompt` 钩子无法看到模型，不作为防线；`context` 带 `providerID` 并在模型请求前抛出可读错误，GUI 的模型选择器只做即时纠正。Fork 在 `session.forked` 的第一行登记 `forking`，避免子会话在 ACP fork 完成前走首轮绑定。见 R11、R23、R36、R40。
- KTD10. **模型 adapter 不缓存 Agent 句柄或 Catalog。** 每次 `doStream`/`doGenerate` 都按 `agentID + directory` 重新解析；模型不在活会话选项中时阻断本轮，Thinking Level 缺失时保留模型默认，Mode 缺失时保留 Agent 默认。见 R2、R10、R37。
- KTD11. **Eager init 由 GUI 的当前会话监听触发，Pill 订阅状态事件。** 只在会话已连接、服务器兼容、确实是 ACP 会话且有绑定时调用 `ensureSession`；服务端单飞并复用同一把会话锁。Pill 状态为 `unbound / connecting / ready / readonly / incomplete / unavailable`，`readonly` 携带原因类别；`notAcp` 不是渲染状态，非 ACP 会话直接返回 `undefined`。胶囊显示短状态与只读类别，菜单显示完整原因、Mode 与选项。见 R18、R25、R26、R34、R39。
- KTD12. **Steer 与 Queue 都进入尚未发送队列，不在回合中并发。** `session.hook("prompt")` 逐条记录 sessionID、messageID、文本与附件；`doStream` 从队列按顺序取出全部未发送项，构建文本与资源块，成功后才清空；不使用只取最后一条的 `lastUserPrompt` 处理多消息轮次。见 R9、R38。

### High-Level Technical Design

组件与调用拓扑：

```mermaid
flowchart TB
  subgraph GUI["OpenCode Desktop"]
    G_PILL["Composer Pill\n状态 / Mode / 只读原因"]
    G_EFFECT["当前会话监听\nensureSession"]
  end

  subgraph LOC["AcpLocation（每个目录）"]
    L_PROV["Provider 注册\nprovider.transform"]
    L_LM["LanguageModelV3\n回合适配"]
    L_BIND["绑定与 Pinning\nmetadata 读写"]
    L_RESTORE["恢复服务\nresume → load → 只读"]
    L_REQ["反向请求\n权限 / 表单"]
    L_RPC["AcpRpc\nensureSession / state"]
  end

  subgraph SERVER["AcpServer（进程级）"]
    S_AGENT["AgentManager\n进程 / 目录 Catalog / 锁 / Turn"]
    S_SET["SettingsService"]
  end

  subgraph ACP["ACP 客户端"]
    A_CLIENT["AcpClient"]
    A_SESSION["AcpSession"]
  end

  G_PILL <--> L_RPC
  G_EFFECT --> L_RPC
  L_RPC --> L_RESTORE
  L_RESTORE --> L_BIND
  L_PROV --> S_AGENT
  L_LM --> L_BIND
  L_LM --> S_AGENT
  L_LM --> A_SESSION
  L_REQ --> S_AGENT
  S_AGENT --> A_CLIENT
  A_CLIENT --> A_SESSION
```

绑定与回合状态：

```mermaid
stateDiagram-v2
  [*] --> Unbound
  Unbound --> Provisional: ACP 会话创建成功
  Provisional --> Bound: prompt 完成
  Provisional --> Provisional: prompt 失败，保留已派发边界
  Bound --> Bound: 下一轮复用
  Bound --> Readonly: 目录 / 启动身份 / 归属变化
  Provisional --> Readonly: 恢复失败
  Readonly --> Restoring: 再次打开或发送
  Restoring --> Bound: resume / load 成功
  Restoring --> Readonly: 全部失败或超时
```

回合终态：

```mermaid
stateDiagram-v2
  [*] --> Running: 接受 prompt
  Running --> Completed: PromptResponse 正常结束
  Running --> Cancelled: 用户停止
  Running --> Interrupted: 进程退出 / 会话删除 / 取消超时
  Running --> Failed: 协议或请求错误
  Cancelled --> Running: 下一轮
  Interrupted --> Running: 下一轮重试恢复
  Failed --> Running: 下一轮重试恢复
```

### Assumptions

- OpenCode 2.4.x 会把 `model.request` 设置的 header 传入 `LanguageModelV3CallOptions.headers`；如果实测不成立，改用 `providerOptions` 承载 sessionID 与 variant。
- `session.update` 的 metadata 是整体替换；实现必须按会话合并后写入。
- `provider.transform` 在每个 Location 的 setup 中同步执行，`provider.reload()` 会重新执行它。
- 一个 Agent 一个进程；同一进程可以承载多个 Location 与多个 ACP Session。
- ACP 的 `session/fork` 是 unstable 且不支持 cursor；只能在 Agent 当前末尾分叉。
- 宿主对 `steer` 的定义是“下一次模型调用前送达”，不会在 Provider 的当前 `doStream` 中再次调用 adapter。
- `compaction.auto` 是用户配置；插件不修改它，只短路 ACP 请求。
- `Provider.Info` 需要显式 `activation: "enabled"` 与 `package` 才能在模型选择器可见；`Provider.Info.empty` 的默认值不足。
- 仓库没有测试框架，按项目约定不新增单元测试。

### Deferred to Implementation

- 每目录 catalog 缓存键的具体格式与刷新 TTL。
- 绑定 metadata 的字段命名与 zod 校验细节。
- 恢复、取消等待与 prompt 收尾的具体超时值。
- Pill 状态与只读原因的 `en`、`zh` 文案键名。
- 是否增加一个仅用于本地验证的 fake ACP agent 脚本。

---

## Implementation Units

**Cross-cutting:** every unit that adds user-visible copy (U2, U3, U4, U5, U6) owns R29 for its own strings.

### U1. Per-directory catalog discovery

- **Goal:** Agent 的模型与模式按 Location 目录发现、缓存与刷新，不再共用进程 cwd 或单份 catalog。
- **Requirements:** R2, R3, R4.
- **Dependencies:** 无。
- **Files:** `packages/opencode-acp/src/agents.ts`, `packages/opencode-acp/src/settings.ts`, `packages/opencode-acp/src/server.ts`, `packages/opencode-acp/src/rpc.ts`, `packages/opencode-acp/src/location.ts`.
- **Approach:**
  - 把 `AgentEntry.catalog` 改为按目录索引的 `catalogs`，并为每个目录记录 `status`、`failure`、`updatedAt`。
  - 新增 `ensureCatalog(agentID, directory)`：单飞、先读缓存、再后台发现；缓存键包含 Agent ID 与目录哈希，指纹包含 command/args/env 与目录。
  - 缓存只用于继续发现；只有该目录状态为 `ready` 时才向 Provider 暴露模型（R4）。
  - `startAgent` 不再自行发现；`AcpLocation.start` 对每个启用的 Agent 触发本目录发现。
  - 发现失败时该目录不暴露模型，缓存保留供下一次尝试；`settingsView` 的模型数量与模式使用已发现目录的并集，状态按目录聚合。
- **Patterns to follow:** 现有 `discoverCatalog`、`loadCatalog`、`saveCatalog`、`availability`、`settingsView`。
- **Test scenarios:**
  - Covers AE1. 同一 Agent 在 A 与 B 目录发现出不同模型；A 的失败不影响 B。
  - 缓存指纹随 command/args/env 或目录变化而失效。
  - 发现进行中或失败时，模型选择器不展示该目录的模型，也不回退到旧缓存。
  - 设置页的模型数量是已发现目录的并集。
- **Verification:** `pnpm --filter @saltfishpr/opencode-acp typecheck`；在隔离 Desktop 中切换两个目录，确认模型选择器按目录变化。

### U2. Provider registration and reload

- **Goal:** 每个已启用的 Agent 在当前 Location 注册为 Provider，模型/变体/能力来自该目录的 Catalog，并在目录发现变化时刷新。
- **Requirements:** R1, R5, R6, R2, R3, R4, R28, R29.
- **Dependencies:** U1.
- **Files:** `packages/opencode-acp/src/provider.ts`（新增）, `packages/opencode-acp/src/location.ts`, `packages/opencode-acp/src/server.ts`, `packages/opencode-acp/src/index.ts`, `packages/opencode-acp/src/agents.ts`, `packages/opencode-acp/src/rpc.ts`.
- **Approach:**
  - 在 `AcpLocation.start` 注册 `provider.transform`，只读取 `SettingsService.current` 与本目录 catalog；先移除再添加 Provider，避免重复。
  - 用 `Provider.Info.empty` 作为基础，但显式设置 `activation: "enabled"` 与 `package: "aisdk:acp"`；用 `Model.Info.default` 构造模型；模型名、Thinking Level 变体、输入模态来自 catalog 与 Agent 能力；`limit` 使用保守默认值。
  - 给每个模型写入插件代际标记，插件重载后强制丢弃旧的语言模型缓存。
  - `AcpServer` 构造 `AgentManager` 时接上 `onProviderChange`，向所有已 attach 的 Location 扇出 `provider.reload()`；失败只记录日志。
  - 跳过与原生 Provider 冲突的 ID 与保留值 `native`；保存设置时也拒绝冲突 ID，运行期冲突在设置页显示失败状态。
  - 设置页的模型数量与模式使用已发现目录的并集；`dispose` 统一释放注册。
- **Patterns to follow:** 现有 `ProviderDomain`、`ModelDomain`、`ProviderEditor` 类型；`settingsView` 的状态映射。
- **Test scenarios:**
  - 两个目录的模型列表分别出现，互不覆盖。
  - 停用 Agent 后 Provider 从选择器消失，已有会话仍可读。
  - 与原生 Provider 同名时不注册，并在设置页看到冲突原因。
  - 目录发现完成后模型出现，不需要重启插件。
  - Covers AE1. 一个目录发现失败时，另一个目录的模型不受影响。
- **Verification:** 隔离 Desktop 中确认模型选择器、Provider 名称与停用行为；`pnpm build` 通过。

### U3. Binding, pinning, and binding lifecycle

- **Goal:** 会话绑定可跨重启读取，Provider 固定生效，fork/move/启动身份变化不会产生两个写者。
- **Requirements:** R7, R8, R11, R23, R29, R33, R36, R40.
- **Dependencies:** U2.
- **Files:** `packages/opencode-acp/src/session-binding.ts`（新增）, `packages/opencode-acp/src/location.ts`, `packages/opencode-acp/src/provider.ts`, `packages/opencode-acp/src/event.ts`, `packages/opencode-acp/src/rpc.ts`.
- **Approach:**
  - 在会话 metadata 中保存 `acp` 绑定：Agent、ACP Session、cwd、所属 OpenCode 会话、可执行文件与启动参数指纹、已发送/已派发边界、待应用 Mode、回合状态；另存 Provider 固定标记。
  - 所有写入走按会话串行的 read-merge-write；读取使用容错解析，坏数据视为未绑定。
  - 第一次被接受且尚未发出 prompt 时写 Provider 固定标记；`context` 钩子带 `providerID`，在模型请求前抛出可读错误阻断跨 Provider；`prompt` 钩子不承担这条校验。
  - 未绑定会话的 Mode 选择写入 `pendingMode`；F1 创建会话时优先应用，成功后清除。
  - `session.forked`：第一行、任何 await 之前把子会话登记为 `forking` 并写只读原因；Agent 支持 `session/fork` 且分叉点是最新消息时创建 ACP 子会话并绑定，成功后清除 `forking`；否则保持只读。
  - `session.moved`：目录与绑定 cwd 不一致时只读；可执行文件或启动参数变化时只读；仅 env 变化不使绑定失效。
  - 移除 Agent 时保留绑定并标记不可用，不清空绑定。
- **Patterns to follow:** 现有 `AgentManager.lock`、`session.get`、`session.update`；容错 zod 解析。
- **Test scenarios:**
  - Covers AE2. 首轮创建成功后写入临时绑定与固定标记；创建失败不写。
  - Covers AE5. 固定后切原生或其他 ACP Provider 时不产生模型请求。
  - Covers AE8/AE9. Fork 支持且从末尾分叉时子会话可继续；不支持或从中途分叉时子会话只读。
  - Covers AE11. 修改可执行文件或启动参数、移动目录后旧会话只读；只改 env 不使绑定失效。
  - 两个并发写入不会丢掉对方的字段。
  - 首条消息前切换 Mode，首次创建 ACP 会话时应用的是用户选择而不是默认值。
- **Verification:** 隔离 Desktop 中执行首轮、切换 Provider、fork、移动目录、修改命令与 env；确认只读原因可见。

### U4. Language model adapter and turn state machine

- **Goal:** `LanguageModelV3` 把一轮 OpenCode 请求映射成一次 ACP 回合，正确处理输入、锁、取消、终态、标题与压缩。
- **Requirements:** R9, R10, R12, R13, R14, R22, R24, R27, R29, R35, R37, R38.
- **Dependencies:** U2, U3.
- **Files:** `packages/opencode-acp/src/provider.ts`, `packages/opencode-acp/src/projector/stream.ts`, `packages/opencode-acp/src/projector/media.ts`, `packages/opencode-acp/src/agents.ts`, `packages/opencode-acp/src/session-queue.ts`（新增）.
- **Approach:**
  - 注册 `sdk` 与 `language` 钩子，返回按 `agentID + directory` 解析的 adapter；adapter 不缓存 Agent 句柄或 Catalog。所有 session 钩子都带 `providerID` 或在回调内按模型过滤，避免影响原生 Provider。
  - `session.hook("prompt")` 把每条被接纳的输入（messageID、文本、附件）写入按会话的尚未发送队列；`doStream` 从队列按顺序取出全部未发送项，构建文本与资源块，成功后清空；不使用只取最后一条的 `lastUserPrompt` 处理多消息轮次。
  - `doStream` 从 `model.request` header 取 sessionID、请求类型与 variant；缺少 header 时尝试 `providerOptions`，两者都没有则本地失败。预检附件与可发送内容；确保绑定/恢复；拿会话锁；对齐模型、Thinking Level 与 Mode；注册回合；调用 `streamSessionTurn`；结束时写入终态。
  - `session/prompt` 之前把已派发边界写入绑定；失败时保留该边界，不自动重发同一批输入；下一次只发送新输入，并在回合卡片或 Pill 提示“上一条输入可能已被接受”。
  - 锁持有到 `session/prompt` 真正结算；取消超过上限即用 generation fence 丢弃迟到更新、释放锁并标记 `interrupted`；`doGenerate` 复用同一流并收集文本。
  - `title` 钩子用本地文本短路；回合结束后把 Agent 快照里的标题写回会话；`compaction` 钩子返回本地摘要；`generate` 与其他非 primary 请求失败关闭。Agent 的压缩更新投影为当前回合的卡片。
  - 宿主解绑或插件重载时不要在流里发可重试错误，避免原生重试循环；以普通完成或可读错误收尾。
- **Patterns to follow:** `streamSessionTurn`、`toStream`、`buildResourceBlocks`、`AcpSession.prompt` 的 abort→cancel。
- **Test scenarios:**
  - Covers AE10. 回合中两条补充输入在下一轮按顺序发送，不丢消息。
  - 第二轮只发送新输入，不重发第一轮；prompt 超时或断连后不自动重发已派发输入。
  - 切换模型与 Thinking Level 后上下文不丢；模型不在活会话选项中时本轮被阻断。
  - 用户停止后回合记为“已取消”，锁在 prompt 结算或取消上限后释放。
  - Covers AE12. Agent 标题写回会话；压缩以卡片出现；原生会话的标题、压缩与 generate 不受影响。
  - Covers AE7. 只有附件的消息能发送资源块或引用；没有可发送内容时不创建 ACP 会话。
  - 取消后 Agent 不结算时，超过上限仍能继续下一轮或转只读。
- **Verification:** 隔离 Desktop 中完成多轮、停止、模型切换、附件、标题/压缩与取消超时场景。

### U5. Reverse requests and turn cleanup

- **Goal:** 权限与表单始终回到正确的父会话；停止、删除、停用与进程退出不会留下悬挂请求或旧注册。
- **Requirements:** R15, R16, R17, R29, R30, R31, R32.
- **Dependencies:** U4.
- **Files:** `packages/opencode-acp/src/location.ts`, `packages/opencode-acp/src/agents.ts`, `packages/opencode-acp/src/interaction/permission.ts`, `packages/opencode-acp/src/interaction/elicitation.ts`, `packages/opencode-acp/src/event.ts`.
- **Approach:**
  - 回合注册时绑定本 Location 的权限与表单处理函数；结束时注销。
  - 子会话请求沿父链路由；找不到祖先时返回 cancelled/decline 并记录原因。
  - `session.deleted`：取消活跃回合并记为 `interrupted`，清理 broker、注销回合、关闭句柄，不删除远端 ACP Session。
  - `stopAgent` 清理该 Agent 的回合与能力缓存；Location 销毁时注销自己的注册。
  - 停用/移除在初始化或回合进行中返回 busy；初始化持锁，避免中途 dispose。
  - 移除 Agent 时保留会话绑定并标记不可用，不清空绑定。
- **Patterns to follow:** `AgentManager.registerTurn`、`ancestorTurnFor`、`PermissionBroker`、`ElicitationBroker`。
- **Test scenarios:**
  - Covers AE6. 子会话权限回到父会话；允许一次只影响该请求。
  - 两个并发回合的权限不会串会话。
  - 回合中删除会话：远端回合被取消并记为中断，本地请求被清理，远端 ACP Session 不被删除。
  - 初始化期间停用 Provider：返回 busy，不会把客户端拆到一半。
  - 移除 Agent 后旧会话仍能看到绑定并只读，不会变成未绑定后新建 ACP 会话。
- **Verification:** 隔离 Desktop 中触发权限、表单、停止、删除、停用与移除。

### U6. Eager restore and Composer Pill

- **Goal:** 打开已绑定会话即恢复，Pill 显示连接状态、Mode 与只读原因，并允许切换 Mode。
- **Requirements:** R18, R19, R20, R21, R25, R26, R29, R34, R39.
- **Dependencies:** U3, U4.
- **Files:** `packages/opencode-acp/src/session-restore.ts`（新增）, `packages/opencode-acp/src/location.ts`, `packages/opencode-acp/src/rpc.ts`, `packages/opencode-acp/src/gui/index.tsx`, `packages/opencode-acp/src/gui/pill/acp-pill.tsx`（新增）, `packages/opencode-acp/src/gui/session-sync.ts`（新增）, `packages/opencode-acp/src/gui/definition.ts`, `packages/opencode-acp/src/gui.css`, `packages/opencode-acp/src/gui/shared/location.ts`.
- **Approach:**
  - 新增恢复服务：活句柄 → resume → load → 只读，单飞、超时与原因分类；`ensureSession` RPC 与 U4 的发送路径共用它。
  - 新增 RPC：`ensureSession`、`sessionState`、`setSessionOption`，以及 `sessionStateChanged` 事件。
  - GUI 监听 `ctx.sessions.current()`，在会话切换时按 `pending`、服务器连接、兼容性、是否 ACP、是否有绑定依次判断后调用 `ensureSession`；用 `waitForLocation`/`retryUnavailable` 处理目录启动。
  - Pill 对非 ACP 会话返回 `undefined`；状态为 `unbound / connecting / ready / readonly / incomplete / unavailable`；胶囊显示短状态、图标与色调，`readonly` 用警示色并显示原因类别；菜单显示完整原因、Mode 与选项。
  - 只读状态下一次发送先触发同一次恢复；失败则保留输入并拒绝。终态原因（缺少 resume/load、远端不存在、目录/身份不一致）直接提示新建会话。
  - Mode 切换：未绑定时写 `pendingMode`；回合进行中排队到下一轮；只读时显示最后应用的 Mode 并禁用；RPC 失败时恢复最后确认值并显示错误。
  - `incomplete` 状态用于打开时发现未完成的进行中标记，提示“上一回合可能未完整落盘”。
  - 新增 `en` 与 `zh` 文案。
- **Patterns to follow:** 现有 `Settings` 的 `createResource`/`createEffect`、`gui/shared/location.ts`、`SessionPillMenu`。
- **Test scenarios:**
  - 打开已绑定会话触发一次恢复；两个窗口同时打开只发起一次。
  - Pill 依次显示连接中、已连接；恢复失败显示只读与原因；终态原因提示新建会话。
  - 非 ACP 会话不显示 Pill。
  - Mode 切换只影响当前会话；未绑定时排队到首次创建；回合中切换排队到下一轮；只读时不可切换。
  - 只读状态下发送先重试一次；失败保留输入。
  - 打开发现未完成回合时显示 `incomplete` 提示。
- **Verification:** 隔离 Desktop 中切换 tab、开两个窗口、停用 Agent、只读发送与 Mode 切换。

---

## Verification Contract

**Automated checks**

- `pnpm --filter @saltfishpr/opencode-acp typecheck`
- `pnpm --filter @saltfishpr/opencode-acp build`
- `pnpm format:check`

**Manual scenarios**

用 `scripts/desktop-test.mjs --watch --plugins opencode-acp` 启动隔离 Desktop，并连接一个真实的 ACP Agent（如 `agy acp`）与一个不支持 fork/load 的 Agent（可用假 agent 或第二个 CLI）。按以下顺序验证：

1. 两个目录的模型列表按目录发现；发现未完成时列表为空；失败目录不回退。
2. 原生会话的标题、压缩与 generate 不受 ACP 钩子影响。
3. 首轮发送建立绑定与固定标记；第二轮只发送新输入；只有附件的消息能发送或明确阻断；首条前切换 Mode 会生效。
4. 打开已绑定会话触发一次恢复；双窗口同时打开只发起一次；恢复中发送会等待而不是报 busy。
5. 重启 Agent 后 resume 成功继续；resume 失败且无 load 时只读并给出原因，不新建会话；只读发送会再试一次。
6. 重启后确认 `model.request` header 到达 `doStream`；如果不到达，确认 `providerOptions` 后备通道可用。
7. 用户停止后重开不出现“上一回合可能未完整落盘”；进程崩溃后才出现；取消后 Agent 不结算时，超时后仍能继续或只读。
8. 权限、表单、子会话权限回到正确会话；停止与删除清理请求。
9. 跨 Provider 切换被阻断且不产生模型请求；`context` 抛错确实中止请求。
10. 修改可执行文件或启动参数、移动目录后旧会话只读；只改 env 不使绑定失效；Agent 支持 fork 且从末尾分叉时两侧都能继续；不支持时子会话只读。
11. Agent 标题写回会话；压缩显示为卡片；宿主标题/压缩请求没有到达 Agent。
12. 回合中发送 steer 与 queue 都不丢消息，下一轮按顺序送达；prompt 超时后不自动重发已派发输入。
13. 停用或移除 Provider 后，已绑定会话仍能打开并显示只读；如果宿主无法解析未注册的 Provider，记录实际情况并调整只读入口。
14. 同一 Agent 在两个 Location 的模型与语言模型缓存互不污染。

**Scope of automated coverage**

仓库没有测试框架，且项目约定不新增单元测试。上述场景不依赖自动化测试；实现者需要在隔离 Desktop 中留下可复现的验证记录。如果实现过程中增加临时 fake agent，只用于本地验证，不进入发布产物。

---

## Definition of Done

- U1–U6 全部完成，依赖顺序没有被绕过。
- `pnpm --filter @saltfishpr/opencode-acp typecheck`、`build` 与 `pnpm format:check` 全部通过。
- Verification Contract 的手动场景全部跑通，且失败路径有可见文案。
- 没有引入历史导入、会话删除重建、ACP Task、会话列表或 `/acp:` 命令。
- 绑定、回合与 Pill 状态没有出现两套互相矛盾的来源；所有写入走同一个会话队列。
- 原生 Provider 的标题、压缩、generate 与模型列表不受 ACP 钩子影响。
- 临时调试代码、未使用的分支与旧实现残留已清理；README 中与 v1 行为不一致的描述同步更新。

---

## Deferred / Open Questions

These entries are review items left for the author; they do not block implementation.

### From 2026-12-03 review

- **Session identity transport is not yet verified** — U4 — Language model adapter (P1, feasibility, confidence 75)

  `doStream` has no session ID of its own. If `model.request` headers do not reach the language-model call options, the fallback through provider options becomes the only path, and every turn fails closed without it. Confirm the transport in Desktop before relying on either path.

  Change: Verify the header path first; keep the provider-options fallback and record which one worked.

- **Disabled or removed providers may not resolve in the host** — U6 — Eager restore and Composer Pill (P2, adversarial, confidence 50)

  A bound session whose provider is disabled or removed may not open at all if the host cannot resolve an unregistered provider model. R20/R39 promise a read-only view with a reason, but that depends on host behavior the plan has not verified.

  Change: Test opening a bound session after disabling or removing its provider; if the host cannot resolve it, add a separate read-only entry point.

- **Credential rotation has no way back** — U3 — Binding and lifecycle (P2, adversarial, confidence 75)

  Rotating an environment variable no longer invalidates the binding under this plan, but if the agent restarts and cannot resume, the session becomes read-only with no explicit way to rebuild it. The user can only start a new conversation, losing the agent-side context.

  Change: Decide whether v1 adds a user-confirmed "rebuild ACP session with current config" action, or accepts starting a new conversation.

- **Per-location provider and language-model cache isolation is unverified** — U2 — Provider registration (P2, adversarial, confidence 50)

  The plan assumes the host keeps provider/model and `LanguageModelV3` caches scoped by Location. If it does not, two directories can overwrite each other's model entries and stale language models.

  Change: Verify with two directories showing different model lists and a plugin reload; if the cache is shared, add a location component to the model generation marker.
