# opencode-swarm P0 可执行任务拆解

本文把 [核心能力补齐 HLD](./opencode-swarm-core-capabilities.md) 中的 P0 拆成可执行任务。P0 的目标是修正交接语义、补足诊断、引入确定性 Monitor，并升级协作协议；不引入 GUI、automation cron、fork 或 quota 插件依赖。

## 0. 执行约束

- P0 保持 `SwarmRecord.version = 1`，只增加可选字段，确保旧插件仍能读取核心数据。
- 不新增运行时依赖；不引入 GUI/SolidJS/Vite。
- 遥测只放内存，不因高频事件触发 `ctx.storage.set`。
- 不写单元测试，除非用户明确要求；每个任务用真实会话和 `swarm` 工具做手动/集成验证。
- 每个任务完成后运行：

```bash
pnpm --filter @saltfishpr/opencode-swarm typecheck
pnpm format:check
```

- 涉及行为的改动同步更新 `packages/opencode-swarm/README.md`。
- 所有验证结果记录在任务说明或 PR 描述中，不声称未执行的检查通过。

## 1. 任务总览

| ID     | 任务                     | 主要文件                                           | 依赖     |
| ------ | ------------------------ | -------------------------------------------------- | -------- |
| P0-T01 | Board 提交与投递原子化   | `types.ts`, `runtime.ts`, `tools.ts`, `index.ts`   | 无       |
| P0-T02 | 已读/未读/已投递语义     | `types.ts`, `runtime.ts`, `tools.ts`               | T01      |
| P0-T03 | 重启恢复与重连校准       | `runtime.ts`, `index.ts`                           | T01, T02 |
| P0-T04 | 会话遥测                 | `telemetry.ts`（新增）, `runtime.ts`               | T01      |
| P0-T05 | status / read_board 诊断 | `runtime.ts`, `tools.ts`                           | T02, T04 |
| P0-T06 | Monitor 自愈             | `monitor.ts`（新增）, `runtime.ts`, `index.ts`     | T03, T05 |
| P0-T07 | 五角色 Prompt 协议       | `prompts.ts`, `types.ts`, `tools.ts`, `runtime.ts` | T01      |
| P0-T08 | P0 验收与文档            | `README.md`, 本文档                                | T01–T07  |

建议顺序：

```text
T01 → T02 → T03 → T04 → T05 → T06
        └──── T07（可在 T01 后并行）
T08 在 T01–T07 全部完成后
```

T03 与 T04 都会改 `runtime.ts`；如果多人并行，先把事件订阅与 restore 的改动面拆清楚，避免合并冲突。

## 2. 任务详情

### P0-T01：Board 提交与投递原子化

**目标**

消息、接收人和投递意图先持久化，再调用 `session.synthetic`；投递失败、重启和不确定状态可追踪。

**改动**

- `src/types.ts`
  - 新增 `DeliveryState`、`DeliveryRecord`。
  - `SwarmRecord` 增加可选 `deliveries?: DeliveryRecord[]`。
- `src/runtime.ts`
  - `postMessage` 改为：追加消息 → 计算目标 → 写 delivery intent → `store.save` → 逐个 `wakeMember` → 回写 delivery 状态。
  - `wakeMember` 失败时写入 `lastError` 和 `failed`，不吞错。
  - `synthetic.id` 使用稳定键，例如 `swarm:<swarmID>:<seq>:<target>`。
- `src/index.ts`
  - 事件订阅增加 `session.inbox.enqueued`、`session.inbox.delivered`、`session.inbox.delivery.changed`。
  - 注意 `SessionDomain` 没有 inbox 查询方法，只能通过事件观察。
- `src/tools.ts`
  - `post_message` 返回 `deliveries` 状态，不把“已入队”说成“已唤醒”。

**验收**

1. 正常发帖：消息落盘、delivery 记录存在、synthetic 被调用、状态最终为 `accepted`。
2. 模拟 synthetic 抛错：消息仍存在，delivery 为 `failed`，`status` 能查到失败原因。
3. 模拟 synthetic 成功后、回写前进程退出：重启后 delivery 为 `uncertain`，不自动重放。
4. 同一 `(seq,target)` 重复投递时，不产生重复的 inbox 项（如果 `synthetic.id` 幂等实验成立）；如果不成立，记录为 `uncertain` 并暴露在 status。
5. `post_message` 返回结构包含 `seq`、`tags`、`mentions`、`deliveries`。

**验证**

- 用本地临时分支加调试日志或断点模拟“发送后崩溃”，不要提交调试代码。
- 重启后调用 `swarm({ action: "status" })` 检查 delivery 状态。
- 运行 typecheck 和 format。

**风险**

- `synthetic.id` 的幂等语义未验证；先按 best-effort 处理，不承诺恰好一次。
- inbox 事件可能乱序或缺失；状态机保留 `uncertain`，不强行推断成功。

---

### P0-T02：已读/未读/已投递语义

**目标**

发帖不再推进自己的已读；定点读取只确认指定 seq；`unread` 基于可见消息计算。

**改动**

- `src/types.ts`
  - `MemberRecord` 增加 `readThroughSeq`、`readSeqs?`、`joinedAtSeq`、`lastPostAt`、`postCount`。
  - 保留 `lastReadSeq` 作为兼容字段，等于 `readThroughSeq`。
- `src/runtime.ts`
  - `postMessage` 不再更新发帖者的 `readThroughSeq`。
  - `readBoard` 默认读取推进连续高水位；`seqs` 只记录精确读取，不推高高水位。
  - `waitBoard` 返回消息时按同一规则推进。
  - 新 worker 初始化 `joinedAtSeq = brief.seq`、`readThroughSeq = joinedAtSeq`。
- `src/tools.ts`
  - `read_board` 返回 `readThroughSeq` 或诊断字段；保持旧字段兼容。
- `src/prompts.ts`
  - worker prompt 说明“读过不等于做过”“定点读取只确认指定 seq”。

**验收**

1. worker 发帖后，自己的 `unread` 不减少；coordinator 发帖后也不会吞掉未读结果。
2. `read_board({ seqs:[50] })` 只确认 `#50`，`#1..#49` 仍是未读。
3. `read_board({ since: N })` 推进连续高水位，但不会跳过中间未返回的可见消息。
4. 新 worker 不会因为 `lastReadSeq:0` 而把全部历史算作未读。
5. `status` 的 `unread` 与 `read_board` 的可见消息一致。

**验证**

- 手动构造 3 个成员、10 条消息，分别发帖、定点读取、默认读取，检查 `status.unread`。
- 运行 typecheck 和 format。

**风险**

- `readSeqs` 可能无限增长；用有界集合 + 区间合并，超过阈值压缩。
- 旧 `lastReadSeq` 高水位不能还原跳读，迁移时标记为基线，从升级后精确记账。

---

### P0-T03：重启恢复与重连校准

**目标**

只在明确 not-found 时删除 swarm；重连后校准成员、权限和 delivery，不把临时错误当成资源不存在。

**改动**

- `src/runtime.ts`
  - `restorePersistedSwarms`：区分 not-found、超时、临时错误；只有 not-found 才 `store.remove`。
  - 恢复时把 `sending` 的 delivery 标为 `uncertain`；保留 `failed` 和 `accepted`。
  - `runEventLoop` 重连后先暂存事件，再加载快照、校准成员/权限、应用较新事件，最后开始 stall 检测。
  - 事件 ID 去重；乱序 terminal 事件不覆盖更晚的执行活动。
  - `handleHostEvent` 不再丢弃所有无 `sessionID` 的连接/重连信号；按宿主实际事件名处理。
- `src/index.ts`
  - 注册重连/连接恢复事件（以 SDK 实际枚举为准）。

**验收**

1. 模拟 coordinator `session.get` 超时：swarm 记录保留，状态标记 `partial` 或 `reconciling`。
2. 模拟明确 not-found：才删除 swarm。
3. 重启后 `sending` delivery 变为 `uncertain`，不会自动重放。
4. 断线重连后，`observability` 从 `partial` 回到 `live`；重复事件不重复唤醒。
5. 乱序的旧 terminal 事件不会覆盖新执行状态。

**验证**

- 用临时调试代码模拟 `session.get` 抛错和事件乱序，验证后移除。
- 运行 typecheck 和 format。

**风险**

- `session.get` 返回的 `time.busy` / `time.idle` 可以帮助判断 idle，但不能单独证明；必须结合 `session.wait`、idle/status 事件。
- 事件订阅没有完整 since/after 回放；缺口必须保留为 `partial`，不能假装完整。

---

### P0-T04：会话遥测

**目标**

用宿主事件维护 activity、steps、usage、retry、failure，不读 transcript，不写磁盘。

**改动**

- 新增 `src/telemetry.ts`
  - `MemberTelemetry`：steps、activity、activeTools、activeShells、backgroundCount、lastToolFailed、retry、usage。
  - `TelemetryStore`：按 sessionID 索引；提供 `observe(event)`、`get(sessionID)`、`clear(sessionID)`。
- `src/runtime.ts`
  - `runEventLoop` 订阅 HLD 中的事件表。
  - 只改内存 telemetry；不因 `tool.*`、`step.*`、`usage.*` 调用 `store.save`。
  - `experimental.idle` 的 `background` 和 `session.shell.*` 共同维护“后台工作中”。
  - 工具失败 60 秒沉降；`execution.failed` 立即写 failure。
- `src/index.ts`
  - 如需要，注册新的 hook 或事件类型；保持现有 `context` / `experimental.idle` / `fork`。

**验收**

1. worker 执行 `bash: pnpm test`、`read: src/runtime.ts`、`edit: src/tools.ts` 时，`status.activity` 显示工具名和摘要。
2. `stepsObserved` 随 `session.step.started` 增加，重复事件不重复计数。
3. 后台 shell 运行期间成员保持 `working`，不被 Monitor 误判 stall。
4. 工具失败后 60 秒仍是最后一步且已 idle，才显示 `failure`；期间修复则不报。
5. `usage` 按快照替换，不重复累加。
6. 高频事件不产生 `storage.set`。

**验证**

- 用真实 worker 跑一个长命令和一个失败命令，观察 `status`。
- 用日志确认 `store.save` 调用次数没有随 tool/step 事件增长。
- 运行 typecheck 和 format。

**风险**

- `session.tool.called` 不含工具名，必须依赖 `tool.input.started` 的 callID 关联。
- 事件可能乱序；telemetry 容忍缺失，标记 `partial`，不因缺失推断失败。

---

### P0-T05：status / read_board 诊断

**目标**

让 Coordinator 和 Monitor 一次调用拿到完整成员状态，不靠猜。

**改动**

- `src/runtime.ts`
  - `getStatus` 增加 `summary`、`monitor`、`round`、`members[].role/group/readThroughSeq/unread/posts/lastPostAt/stepsObserved/activity/activityKind/backgroundCount/stuck/failure/retry/pendingAction`。
  - 保持现有字段不删除、不改名。
- `src/tools.ts`
  - `read_board` 增加 `status?: boolean`，返回紧凑成员状态表。
  - `swarm status` 返回 `open_board` 字段：有 GUI 能力时给真实入口，否则 `null`。
- `src/prompts.ts`
  - 在 roster/status 说明中告诉 Coordinator 如何读 `pendingAction` 和 `stuck`。

**验收**

1. `swarm({ action:"status" })` 返回 `summary`、`members[]`、`monitor`、`round`。
2. `read_board({ status:true })` 返回同样口径的成员表。
3. 旧字段 `swarmID/title/you/head/members[].state/model/parked/pendingPermissions` 仍存在。
4. `pendingAction` 能指出“谁该处理哪个 `#seq`”。
5. `stuck` 附原因、开始时间、证据 seq；没有证据时不乱报。

**验证**

- 启动 3 个 worker，分别处于 working/waiting/parked，调用 status 和 read_board status 对比。
- 运行 typecheck 和 format。

**风险**

- 状态字段过多会增加 token；`status` 保持结构化 JSON，`read_board({status:true})` 用紧凑表。
- `pendingAction` 是推断，必须带证据 seq，不能伪装成事实。

---

### P0-T06：Monitor 自愈

**目标**

用确定性预检 + 根因分类替代当前通用 stall 通知；只在有证据时定点唤醒，避免重复提醒。

**改动**

- 新增 `src/monitor.ts`
  - `Monitor` 类或函数：`tick(swarm)`、`classify(swarm, status)`、`fingerprint(...)`、`shouldAlert(...)`。
  - 根因：结果无人接收、`@mention` 未回、链式等待、Coordinator 停住、quota/error/权限。
  - 指纹 `(roundID, cause, target, evidenceSeq/eventID)`。
  - 去重：首次直达、约 10 分钟升级一次、同一事件最多 3 次。
  - 休眠：`[done]`、无 task worker、约 15 分钟无新事实。
  - 恢复：新交接、权限回复、`@monitor resume`。
- `src/runtime.ts`
  - 删除或替换 `checkStalledSwarms`。
  - 保留 `setInterval`，但只在有活跃 swarm 时设下一次检查。
  - 恢复后只评估一次当前事实，不补发离线 tick。
- `src/index.ts`
  - 注册 `swarm({ action:"resume" })` 或等价的 Monitor 恢复入口（如果 P0 需要）。
- `src/types.ts`
  - 增加 `MonitorState`、`IncidentRecord`、`round`。

**验收**

1. 结果没有 `@`：Coordinator 收到一条引用原帖的 `[stall]`。
2. `@mention` 未回：目标收到一次提醒；仍无响应后升级给 Coordinator。
3. 链式等待：有唯一末端时只唤醒末端；成环或证据不足时只叫 Coordinator。
4. Coordinator 停住：只叫 Coordinator；明确在等用户时不反复叫醒。
5. 长构建、权限等待、重连中不误报。
6. 重复 tick 不重复提醒；Monitor 自己的帖子不改变指纹。
7. Coordinator 发 `[done]` 后 Monitor 进入 dormant；迟到事件不重开旧轮。

**验证**

- 用真实 2-3 worker swarm 构造上述场景，记录每次 `synthetic` 次数和目标 seq。
- 运行 typecheck 和 format。

**风险**

- 根因推断依赖 board 文本和状态；无法可靠判定时只展示证据，不自动调度。
- 阈值 90s/10min/15min 是默认值，需要用长构建和真实并发校准。

---

### P0-T07：五角色 Prompt 协议

**目标**

把交接、sizing、验证配比和消息礼仪写进角色协议，而不是只靠用户临时提醒。

**改动**

- `src/prompts.ts`
  - `coordinator`：不亲自做具体工作；sizing；brief 必填；verifier 1:2-4；复用 warm waiting；`#seq` 引用；`@mention` 只叫下一个行动者；`[done]` 收口。
  - `worker`：立即开工；owned/off-limits；`[checkpoint]`/`[done]`；简洁汇报；不贴大段日志；清理自己的 helper。
  - `verifier`：只读；按 `#seq` 反馈；不修改产品代码；覆盖边界和集成。
  - `monitor`：不做业务；只发一条带证据的 `[stall]`；不回复、不 `@all`。
  - `narrator`（可选）：只读；不 `post_message`；只更新受控 plan/view。
- `src/types.ts`
  - `MemberRole` 增加 `verifier`、`monitor`、`narrator`。
- `src/tools.ts`
  - `add` 增加可选 `role`；默认 `worker`；不按名字隐式授予全区可见性。
- `src/runtime.ts`
  - `addWorker` 记录 role；status/roster 显示 role；verifier/monitor 不计入普通 task worker 数。

**验收**

1. 1-worker 任务：Coordinator 不额外派生 explorer/verifier/monitor。
2. 3-worker 任务：有明确 owned/off-limits、verifier 配比和 checkpoint。
3. worker 完成时发 `@next [done]`，Coordinator 发无 `@` 的 `[done]` 才关闭本轮。
4. `add({ role:"verifier" })` 能在 status 中显示 verifier；不会被 Monitor 当作 task worker。
5. 旧 `add({name,brief})` 仍可用，默认 worker。

**验证**

- 用真实任务跑 1-worker 和 3-worker 两轮，观察 prompt 行为和 board 帖子。
- 运行 typecheck 和 format。

**风险**

- Prompt 过长会占上下文；保持高信噪比，动态 roster 控制在 15-30 行。
- 角色只是协议，不是安全边界；权限仍由工具校验。

---

### P0-T08：P0 验收与文档

**目标**

完成 P0 的端到端验收，更新文档，记录未验证项。

**改动**

- `packages/opencode-swarm/README.md`
  - 更新工具参数、status 字段、Monitor 行为、delivery 状态、已读语义。
  - 标注 `queue`/`steer`、`synthetic.id`、quota 等未验证项。
- 本文档
  - 勾选已完成任务；记录实际验证命令和结果。
- 如涉及用户可见行为变化，补充简短迁移说明。

**验收**

1. `pnpm --filter @saltfishpr/opencode-swarm typecheck` 通过。
2. `pnpm format:check` 通过。
3. P0 场景全部手动验证并记录：
   - 同时发帖不重号
   - 唤醒失败结果仍可读
   - 发帖不产生虚假已读
   - 定点读取不吞未读
   - 重启/断线校准
   - 五类 Monitor 根因
   - 长构建/权限/重连不误报
   - `[done]` 休眠与 resume
4. 未验证项明确列出，不写成“已验证”。

**验证**

```bash
pnpm --filter @saltfishpr/opencode-swarm typecheck
pnpm format:check
```

## 3. P0 Definition of Done

- 交接、投递、已读、重启恢复的语义与 HLD 一致。
- `status` / `read_board({status:true})` 能支撑 Monitor 和用户诊断。
- Monitor 在真实场景中只发有证据的提醒，不重复、不误报。
- Prompt 协议覆盖 sizing、ownership、verifier、checkpoint/done、#seq、warm reuse。
- P0 不依赖 GUI、automation cron、fork、quota 插件。
- `version: 1` 快照兼容旧插件；遥测不落盘。
- 文档、验证记录和未验证项齐全。

## 4. P0 之后的入口

P0 完成后，再进入 [HLD 的分阶段计划](./opencode-swarm-core-capabilities.md#9-分阶段计划) 中的 P1：

- `channels.ts` 与零频道回归
- 显式 group 与批量派生
- fork 能力协商与 handoff
- `share` / `branch` 工作区语义

P1 的实现不应回改 P0 的已读、delivery 和 Monitor 语义；如果需要修改，先更新 HLD 和 P0 验证记录。

## 5. P0 实施与验收记录（2026-12-11）

### 交付状态

- [x] T01：普通帖子、brief 和 Monitor 通知复用同一条按 swarm 串行的提交路径。投递在快照成功后开始，inbox 事件按目标、ID 和事件序号关联。
- [x] T02：连续已读与跳读分开，保留 `lastReadSeq`；单点集合之外使用区间表示。`read_board` 与 `swarm_wait` 共用确认逻辑。
- [x] T03：订阅期间暂存校准事件；校准成员与权限，仅在明确的会话 not-found 错误时清除不存在的会话。当前可观测性与历史缺口分别展示。
- [x] T04：会话遥测独立于快照；订阅非 delta 活动、重试、用量、模型与 Agent 事件，结合 idle hook 的后台任务清单。
- [x] T05：`status` / `read_board({status:true})` 共用成员诊断。`open_board:null`。
- [x] T06：按证据分类，提醒与指纹一起提交；仅在有活跃 Monitor 时安排下一次定时检查。轮次关闭后需要显式新任务。
- [x] T07：五角色指令、显式 `add.role`、作者和只读验证者的分工以及 warm worker 复用。
- [ ] T08：README、迁移说明、静态检查和以下验证记录已完成。尚未达到“所有宿主行为场景均通过端到端验收”。T01–T07 的勾选表示实现已完成，验证范围以下表为准。

### 真实宿主：OpenCode 2.5.1，插件按 SDK 2.5.0 开发

| 场景                       | 操作、证据与结果                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 名 Worker                | `ses_d9c8815e2ffeu4GOTn6opnkPs5`：用不带 `role` 的 `add` 创建 `proof`，Coordinator 挂起并收到 `#2 @coordinator [done] pong`。`read_board({seqs:[2],status:true})` 返回高水位 2、未读 0、两名成员分别观察到 6 和 3 步；`#3 [done]` 无接收人。另一次 Gemini 会话在工具调用前遇到区域限制，不计为通过。                                                                                                                         |
| 3 名作者、1 名 Verifier    | `ses_d9c843c2effeMCkcWpjlIUoySM`：显式创建 `role:"verifier"` 的 `audit`，并行派发三个互不重叠的只读题目。`#8` 验证结论引用了三条作者报告；status 报 3 名 Worker、1 名 Verifier、Monitor `active`、8 条 `accepted`；Coordinator 提交无接收人的 `#9 [done]`。这是指定配比的实验，不证明模型总会自行选择该配比。                                                                                                                |
| 真实权限和忙碌 Worker      | `ses_d9c7f9983ffeOV36r3HTQjswJO`：临时插件调用本包 runtime 和真实权限 API，为测试子会话请求无副作用的 `p0-review-inert`。同一请求产生一条通知；待批时 `summary.stalled:true`，拒绝后 pending 归零。随后 Worker 正在前台 `sleep 12` 时给它发 `#3`，实际 `session.inbox.enqueued` 的 delivery 为 `queue`，最后为 `accepted/session.inbox.delivered`。此夹具将 synthetic 的 `resume` 固定为 `false`，单独用 prompt 启动子会话。 |
| `queue`、`steer` 和重复 ID | `ses_d9c817ac6ffeifRAZqwILIkXRk`：前台工具调用期间先提交 `queue` 再提交 `steer`，均为 `resume:true`；两者均入队，`steer` 先 delivered，之后才是 `queue`，两者均发生在同一 execution 的 succeeded 之前。独立空闲会话重复提交同一 ID（`queue/resume:false`），两次回执的 ID、创建时间相同。未据此推断并发或崩溃下的幂等性。                                                                                                    |
| 上一轮可复核的回执         | `opencode session export` 复核：`ses_d9cb2a743ffe6LwoYrCnPSF3yA` 含两条并发发帖 `#11/#12` 和 delivered 记录；`ses_d9cb19e8fffe4FpuX12AtvdYKT` 含 `#5 unaddressed_result` 引用 `#4`、`#6 [done]`；`ses_d9ca1f6f1ffemtyYQmxxRFqUE2` 的注入实验含 `failed`、`uncertain`、`attempts:1` 和 `partial` 回执。历史会话没有证明实际进程被强杀。                                                                                       |

**长工具观察：** `ses_d9c7c4105ffeIpVZmzFLbiEpKs` 中，一名 Worker 发出没有接收人的 `#3 [checkpoint]`，另一名保持前台 `sleep 100`。子会话工具回执为 exit 0，`completed - ran = 100046 ms`。Coordinator 在 `#4` 结果到达后查到 Monitor 为 `active`，`lastTickAt` 落在该工具执行期间，`incidents:[]`；随后 `#5 [done]` 收口。此实验覆盖前台长工具，没有验证系统构建工具或后台进程的所有行为。

复核方法：在装有本包的临时项目创建会话，通过公开的 `opencode api post /api/session/<ID>/command --data '{"name":"swarm","text":"…"}'` 派工。使用 `opencode session export <ID>` 查看工具结果和实际进入会话的 synthetic。权限和顺序实验额外订阅了 `session.inbox.*` 事件；工具回执 `posted` 本身不证明目标收到消息。

### 本地手动故障注入（非宿主端到端）

本机复跑命令：`bun "$TMPDIR/opencode/swarm-review.mH0dtT/replay.ts"`（临时验收目录，不属于插件包）。脚本加载本包的 `registerSwarmToolsAndCommands` 和 `SwarmRuntime`，使用文件保存 v1 快照、可中断的事件流和可推进的时钟。通过实际工具执行器调用 `add/post_message/read_board/swarm_wait`；注入端记录 `synthetic` 的目标与发出前的快照。

| 操作                                                                                                                                   | 观察结果                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Promise.all` 并发提交 32 帖；在一次写入暂停时并发登记 `mentions_only:false` 的 wait                                                   | 32 个唯一 seq；每次发送前文件中已经有原帖和 `sending` 记录。并发等待者拿到新消息。发送异常保留原帖和 `failed`；无关 inbox ID 和较旧的取消事件不能覆盖更新的回执。                                                     |
| 发完自己的帖子，仅定点读最新的一条外部消息；对 1,400 条消息只读偶数，再补读除 `#1` 外的其余消息                                        | 前者 32 条未读变为 31，两条工具返回的成员表相同。后者有 512 个单点和 188 个溢出区间；补读后只剩 `#1` 未读，最后读 `#1` 才把高水位推进到 1,400。                                                                       |
| 重新载入 `sending` 快照；查询抛出含 404 的无标签错误；关闭订阅并在下一次校准期间注入重复 step 和更早的 terminal                        | `uncertain`，零重放；无标签错误保留记录并显示 `partial`；重连后 `live/historyPartial:true`，只计一步且维持 `working`。显式 `Session.NotFoundError` 删除记录。SDK 插件订阅不提供 `server.connected`。                  |
| 输入 `tool.input.started` 和相同 call ID 的 `tool.called`、不同 usage 快照、工具失败和 idle；提供后代 shell 背景清单                   | activity 为 `bash: pnpm test`，usage 输入为最后的 3，59 秒无 failure、超过 60 秒才有。这批 step/tool/usage 及成功终态没有 storage 写入。前台 idle 但后代 shell 尚在运行时显示 `working`，收到后代结束事件后计数归零。 |
| 分轮构造无接收人的结果、给 Coordinator 的 `[done]`、未回提及、显式引用的等待链/环/分支、无下一行动者、`[waiting-user]`、权限及终态错误 | 分类分别保留源帖或请求/事件 ID；定向结果未被判成无人接收。链提醒唯一末端，环和分支通知 Coordinator。结构化 `insufficient_quota` 与裸 429 分类不同。                                                                   |
| 对同一证据重复 tick，推进时钟至 10 分钟和 15 分钟；调用 `@monitor resume`，随后关闭并投递迟到事件                                      | 首次直达、10 分钟后最多再通知 Coordinator 一次，共 2 次，满足累计不超过 3 次；权限只通知 1 次。到休眠条件后 dormant，可恢复；`[done]` 后 closed、无 timer，显式 resume 不能重开旧轮。                                 |

另注入一次 board 写入失败，未分配可见 seq，也没有调用 synthetic；宿主返回不匹配的回执时为 `uncertain`。名为 `monitor` 的普通 Worker 仍计入 `summary.taskWorkers`，单独发 `@monitor resume` 不产生 synthetic。断线前已知的后台 shell 在重连后未能重新确认时为 `partial`，收到结束事件后回到 `live`。

将旧格式快照（去掉 P0 可选字段）载入当前 runtime，游标保持 37、旧帖补发次数为 0。反向用本次改动前的 `SwarmStore.loadAll` 读新快照，读出 `version:1`、head 76 和 5 名成员。未在旧宿主上完整回滚运行。

本轮运行 `pnpm --filter @saltfishpr/opencode-swarm typecheck`、`pnpm format:check`、`git diff --check`，均通过。未增加单测或运行时依赖。

### 仍待验证

- 强杀真实宿主、真实订阅中断并重订阅、故意制造乱序/重复事件；旧插件实际回滚读取，以及各 provider 的终态硬 quota。此前并发读曾瞬时报“不是活跃 Swarm 成员”，此次真实会话未复现，根因未确认。
- 跨重启的后台清单无法由现有 API 完整重建。真实长构建或后代后台任务、60 秒工具故障沉降期间的宿主写入次数、长链/环和 10/15 分钟真实墙钟的持续观测，尚未完成全套端到端验收。
- 忙碌时的对照仅覆盖一次前台工具；不同执行阶段、高并发和多个宿主版本的投递、`session.wait` 精确时序仍未验证。
