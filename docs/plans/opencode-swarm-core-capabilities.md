# opencode-swarm 核心能力补齐 High Level Tech Design

## 文档信息

| 项目     | 内容                                               |
| -------- | -------------------------------------------------- |
| 状态     | Draft                                              |
| 范围     | `packages/opencode-swarm` 的 P0/P1/P2 核心能力演进 |
| 目标读者 | 插件维护者、实现者、评审者                         |
| 关联任务 | [P0 可执行任务拆解](./opencode-swarm-p0-tasks.md)  |
| 约束     | OpenCode Plugin SDK 2.5.0                          |

## 1. 背景与问题

`opencode-swarm` 已经具备一套可运行的多 Agent 协同主循环：

- `/swarm` 激活 Coordinator
- 共享消息板与 `@mention` 非阻塞唤醒
- `swarm_wait` 零 token 挂起
- Worker 派生、权限转发、worktree、持久化与重启恢复

当前主要问题不在于“能不能跑”，而在于：

1. **交接不可靠**：消息、目标接收人和唤醒动作没有形成一个可恢复的提交单元。
2. **状态不可信**：已读游标会被发帖和定点读取推高，导致 Monitor 误判“结果没人接收”。
3. **停滞不可解释**：只有通用 stall 通知，不能区分无人接收、`@mention` 未回、链式等待、Coordinator 停住和 quota 故障。
4. **扩展性不足**：缺少显式分组、频道隔离、热启动和写隔离语义。
5. **用户不可观察**：没有 Board UI，用户只能依赖 Coordinator 的文字汇报。
6. **配额恢复缺失**：quota 失败后成员停在 `waiting`，没有结构化的识别、展示和受控恢复。

本设计的目标是把这套机制从“能跑”推进到“稳定、可扩展、可观察、可恢复”。

## 2. 目标与非目标

### 2.1 目标

1. **可靠交接**：消息先落盘，再投递；投递失败、重启和不确定状态都可追踪。
2. **可信诊断**：区分已读取、已投递、已回应；`status` 能说明成员正在做什么、是否有人需要行动、证据是什么。
3. **可解释自愈**：Monitor 只在有证据时定点唤醒能推进局面的成员，并避免重复提醒。
4. **合理并行**：按任务独立性决定 1 个还是 2-5 个 Worker；每个交付有唯一 owner、边界和验证者。
5. **可扩展隔离**：显式分组、频道可见性、fork 热启动、`share`/`branch` 工作区语义。
6. **用户可观察**：Desktop Board/Members/Overview 面板与工具共享同一份状态定义。
7. **受控配额恢复**：识别 quota 故障，展示来源和范围，只在明确授权下切换模型并继续。

### 2.2 非目标

| 非目标                       | 原因                                                                    |
| ---------------------------- | ----------------------------------------------------------------------- |
| 跨机器 Remote Board          | OpenCode 当前以单 server + 多 location 为模型，跨机同步需要新的传输层。 |
| 自动合并冲突、自动批准权限   | 属于用户或 Coordinator 的授权决策，插件不代替。                         |
| 把路径约定宣传为文件系统沙箱 | owned/off-limits 是协作约定，不是安全边界。                             |
| 无损事件回放                 | SDK 的事件订阅不提供完整游标回放，缺口必须显式标注。                    |
| 恰好一次唤醒                 | 需要宿主提供幂等投递能力；当前按 best-effort + uncertain 处理。         |
| 常驻 Narrator LLM            | 默认用 `plan` + 遥测派生 Overview，避免每条消息触发模型。               |

## 3. 设计原则

1. **先事实，后推断**：Board、宿主事件、投递结果是事实；`stuck`、`unread`、`responded` 是推断，必须标注依据和可信度。
2. **先落盘，再产生副作用**：消息、接收人、投递意图提交成功后，才调用 `session.synthetic`。
3. **P0 内聚演进**：不引入 GUI、cron、fork、quota 插件依赖；先修复语义和诊断。
4. **旧行为零侵入**：不创建频道时，单 board 行为、消息序号、唤醒目标保持不变。
5. **能力缺失时不伪装**：无法实现的 fork/branch/clone/quota 明确返回 unsupported 或 unknown，不静默弱化。
6. **不探测未承诺接口**：只使用插件公开契约；上游未暴露的 `fork` 不做运行时反射调用。

## 4. 总体架构

```mermaid
flowchart TB
  subgraph Host["OpenCode Server 2.5.0"]
    Events["ctx.event.subscribe"]
    SessionAPI["ctx.session / hooks"]
    WorktreeAPI["ctx.worktree / ctx.vcs"]
    StorageAPI["ctx.storage"]
    AutoAPI["ctx.experimental.automation"]
    RpcServer["ctx.rpc.register(SwarmRpc)"]
  end

  subgraph ServerPlugin["packages/opencode-swarm"]
    Tools["tools.ts<br/>swarm / post_message / read_board / swarm_wait"]
    Runtime["runtime.ts<br/>Orchestration Facade"]
    Channels["channels.ts<br/>visibility / mention engine (P1)"]
    Store["store.ts<br/>snapshot + delivery records"]
    Telemetry["telemetry.ts<br/>in-memory activity / steps / failure"]
    Monitor["monitor.ts<br/>timer + root-cause classifier"]
    Prompts["prompts.ts<br/>role protocols + roster summary"]
    Forker["fork.ts<br/>handoff / native capability (P1)"]
    Quota["quota.ts<br/>error classifier + optional quota RPC"]
    RpcBridge["rpc-server.ts<br/>snapshot + revision events (P2)"]
  end

  subgraph GuiPlugin["Desktop GUI (P2)"]
    Panel["gui/SwarmPanel.tsx<br/>Board / Members / Overview"]
    Entry["gui/index.tsx<br/>Panel / slot / command / link"]
  end

  Tools --> Runtime
  Runtime --> Channels
  Runtime --> Store
  Runtime --> Telemetry
  Runtime --> Monitor
  Runtime --> Prompts
  Runtime --> Forker
  Runtime --> Quota
  Runtime --> RpcBridge

  Events --> Telemetry
  Events --> Runtime
  Store --> StorageAPI
  Runtime --> SessionAPI
  Runtime --> WorktreeAPI
  Monitor --> AutoAPI
  RpcBridge --> RpcServer
  RpcServer <-->|"typed RPC + revision events"| Panel
  Entry --> Panel
```

### 4.1 模块边界

| 模块                      | 负责                                                           | 不负责                                 |
| ------------------------- | -------------------------------------------------------------- | -------------------------------------- |
| `runtime.ts`              | 成员生命周期、消息提交、接收人选择、唤醒、权限、Hook、模块编排 | 不解析模型输出是否算验收               |
| `store.ts`                | 快照读写、delivery/incident 持久化、P2 分页与迁移              | 不决定叫醒谁                           |
| `telemetry.ts`            | 消费会话事件，维护内存 activity/steps/usage/failure/retry      | 不落盘，不因流式事件触发 `storage.set` |
| `monitor.ts`              | 确定性预检、根因分类、告警去重、休眠/恢复                      | tick 不默认调用模型                    |
| `channels.ts`             | 频道可见性、`@#channel`、历史可见性回放                        | 不负责宿主权限                         |
| `prompts.ts`              | 五类角色协议、roster 摘要、brief 模板                          | 不执行任务                             |
| `quota.ts`                | 错误分类、冷却表、可选 quota RPC                               | 不擅自替用户换模型                     |
| `rpc-server.ts` / `gui/*` | 只读快照、分页、用户操作代理、面板渲染                         | 不扫描插件私有文件，不自行解释成员状态 |

### 4.2 单 swarm 串行段

单个 swarm 内，只把**短暂的状态变更与存储提交**串行化：

```text
append message
→ compute targets
→ write delivery intents
→ store.save
→ send synthetic (by delivery ID)
→ record delivery result
```

不要在串行段中等待模型、Git 或慢 RPC。不同 swarm 可以独立执行。

## 5. 核心机制

### 5.1 Board 提交与投递

#### 问题

当前 `postMessage` 先调用 `wakeMember`，最后才 `store.save`（`runtime.ts:606-619`）。如果 synthetic 发出后、保存前进程崩溃，重启后 `head` 回退，已经发出的 `#seq` 引用可能失效。同时，投递失败没有持久记录。

#### 设计

1. `postMessage` 在一次提交中完成：
   - 分配 `seq`
   - 写入 `BoardMessage`
   - 计算接收人
   - 为每个接收人写入 `DeliveryRecord`
   - `store.save`
2. 提交成功后，按 `DeliveryRecord` 逐个调用 `session.synthetic`。
3. `synthetic.id` 使用确定性键：`swarm:<swarmID>:<seq>:<target>`（具体格式可调整，但必须稳定）。
4. 订阅 `session.inbox.enqueued`、`session.inbox.delivered`、`session.inbox.delivery.changed`，把投递从 `sending` 推进到 `accepted`。
5. 投递失败记录 `lastError`，状态为 `failed`；恢复时保留失败原因，不静默吞掉。
6. 重启后看到 `sending` 只能标记为 `uncertain`，优先等待目标出现新活动或可核实凭据，不自动重放旧命令。

#### Delivery 状态

```mermaid
stateDiagram-v2
  [*] --> pending: message committed
  pending --> sending: synthetic called
  sending --> accepted: inbox delivered / synthetic accepted
  sending --> failed: explicit send error
  sending --> uncertain: restart before result
  failed --> pending: explicit retry
  uncertain --> accepted: target activity proves delivery
  uncertain --> failed: grace period expires
  accepted --> [*]
```

说明：

- `session.synthetic` 的输出和 `session.inbox.*` 事件都是证据；如果两者不一致，以可核实的事件为准，并记录差异。
- `SessionDomain` 没有 `inbox.list` 等方法，插件只能通过事件观察，不能轮询。
- `synthetic.id` 的幂等行为需要在真实宿主验证；验证前，`uncertain` 不做自动重放。

### 5.2 已读、未读、已投递、已回应

#### 问题

当前发帖会把发帖者自己的 `lastReadSeq` 推到自己的 seq（`runtime.ts:600-602`），`readBoard` 按 `seqs` 读取又会把游标推到最大值（`runtime.ts:635-651`）。这会让 Monitor 误判“Coordinator 已经读过结果”。

#### 设计

成员读取状态分为四个不同的量：

| 量                                 | 含义                                          | 来源                                         |
| ---------------------------------- | --------------------------------------------- | -------------------------------------------- |
| `readThroughSeq`                   | 连续已读高水位：该 seq 及之前的可见消息都已读 | `read_board` 默认读取、`swarm_wait` 返回消息 |
| `readSeqs`                         | 高水位之上显式读取的 seq 集合或区间           | `read_board({ seqs })`、跳读                 |
| `lastDeliveredSeq` / delivery 记录 | 已经投递给该成员的 seq                        | `DeliveryRecord`                             |
| `responded`                        | 目标在收到交接后是否产生新帖子或新执行活动    | Board + 遥测推断，不作为持久事实             |

规则：

1. 发帖不推进自己的 `readThroughSeq`。
2. 定点 `read_board({ seqs:[50] })` 只确认 `#50`，不把 `#1..#49` 标记为已读。
3. `unread` 计算为：`可见消息 && seq > readThroughSeq && !readSeqs.has(seq) && agent !== self && !control`。
4. `readSeqs` 需要有界：建议最多保留 512 个离散 seq；连续区间合并进 `readThroughSeq`，避免无限增长。
5. 新成员加入时 `joinedAtSeq = briefMessage.seq`，初始 `readThroughSeq = joinedAtSeq`；显式 `read_board({ since: 0 })` 仍可回溯全历史。
6. 兼容字段 `lastReadSeq` 保留，等于 `readThroughSeq`；旧客户端仍可读取，但不再用于诊断真相。

#### 为什么不是每个频道一个游标

P0 只有单 board。P1 引入频道后，仍保留一个全局读取基线，但 `read_board({ channel })` 只浏览该频道，不推进其它频道的读取状态。`read_board({ channel:"*" })` 表示调用者可见频道的并集，不是越权读取所有频道。精确的 per-channel 未读在 P1 通过可见性过滤计算，不引入 `Map<channel, lastReadSeq>` 的同步复杂度。

### 5.3 遥测与状态诊断

#### 事件订阅

P0 订阅以下事件，**不订阅** `session.text.delta`、`session.reasoning.delta`、`session.tool.input.delta` 等逐 token 事件：

| 事件                                                | 维护状态                                                         |
| --------------------------------------------------- | ---------------------------------------------------------------- |
| `session.status`                                    | `working` / `waiting` / `retry`；retry 时记录 attempt 和错误分类 |
| `session.idle`                                      | 会话 idle；结合 background 判断是否真正停止                      |
| `session.execution.started`                         | 本轮开始时间；清理上一轮瞬时失败                                 |
| `session.execution.succeeded`                       | 本轮成功；准备回落 `waiting`                                     |
| `session.execution.failed`                          | 终态失败；记录 `failure`、quota 分类、`lastError`                |
| `session.execution.interrupted`                     | 中断；清理 activity 和活跃工具                                   |
| `session.step.started`                              | `stepsObserved += 1`；更新 activity 时间                         |
| `session.step.ended` / `session.step.failed`        | 更新 activity；失败分类                                          |
| `session.tool.input.started`                        | 建立 `callID → toolName` 映射；`tool.called` 本身不带工具名      |
| `session.tool.called`                               | 用 callID + input 生成简短 activity，如 `bash: pnpm test`        |
| `session.tool.progress`                             | 刷新 activity 时间，避免长工具被误判 stuck                       |
| `session.tool.success`                              | 移除活跃工具，切换到剩余工具或 thinking                          |
| `session.tool.failed`                               | 记录瞬时失败；60 秒仍为最后一步且已 idle 才沉降为 `failure`      |
| `session.reasoning.started` / `ended`               | `thinking` activity；结束后可提取首行摘要                        |
| `session.shell.started` / `ended`                   | 维护后台 shell；运行中保持 `working`                             |
| `session.retry.scheduled`                           | 记录 retry 时间和错误；连续重试时预警                            |
| `session.usage.updated`                             | 最近用量；累计快照用替换，不重复相加                             |
| `session.model.selected` / `session.agent.selected` | 同步成员模型和 agent                                             |
| `permission.asked` / `permission.replied`           | 保持现有转发；记录超时用于状态展示                               |
| `session.deleted`                                   | 清理成员、delivery、telemetry                                    |
| `session.inbox.*`                                   | 推进 delivery 状态                                               |
| 连接恢复信号                                        | 触发重连校准；具体事件名以宿主实际枚举为准                       |

#### Telemetry 结构

`telemetry.ts` 维护纯内存结构，按 `sessionID` 索引：

```ts
interface MemberTelemetry {
  stepsObserved: number;
  activity?: string;
  activityKind: "tool" | "thinking" | "shell" | "subagent" | "retry" | "idle";
  activityUpdatedAt: number;
  turnStartedAt?: number;
  activeTools: Map<string, { name: string; summary?: string; startedAt: number }>;
  activeShells: Map<string, { command: string; startedAt: number }>;
  backgroundCount: number;
  lastToolFailed?: { id: string; toolName?: string; message: string; at: number };
  retry?: { attempt: number; nextAt: number; message: string; isQuota: boolean };
  usage: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
    costUsd: number;
  };
}
```

约束：

- 遥测不落盘。重启后 steps/activity 从零重建，okay；持久化的 Board、成员和 delivery 不丢。
- 不保存工具原始参数、输出或流式 token。
- 高频事件只更新内存，并按 250ms 合并推送给 GUI（P2）。
- `stepsObserved` 表示已观察到的 step 数，不声称是完整历史；重连缺口标记为 `partial`。

#### `status` 输出

P0 在现有字段上增量扩展，不删除或改名已有字段：

```json
{
  "swarmID": "ses_xxx",
  "title": "parser rewrite",
  "you": "coordinator",
  "head": 42,
  "round": { "id": "r1", "status": "open" },
  "summary": {
    "working": 1,
    "waiting": 2,
    "stopped": 0,
    "killed": 1,
    "stalled": false,
    "idleSinceMs": 12000,
    "observability": "live"
  },
  "monitor": {
    "mode": "active",
    "memberName": "monitor",
    "lastTickAt": 1733750000000
  },
  "members": [
    {
      "name": "parser",
      "role": "worker",
      "owner": "coordinator",
      "group": null,
      "sessionID": "ses_yyy",
      "state": "working",
      "model": "openai/gpt-6.2-astra",
      "workspace": "inherit",
      "channels": [],
      "readThroughSeq": 38,
      "unread": 2,
      "posts": 4,
      "lastPostSeq": 37,
      "lastPostTime": "2026-12-09 14:20:11",
      "stepsObserved": 14,
      "activity": "bash: pnpm test parser",
      "activityKind": "tool",
      "activityAgeSec": 8,
      "backgroundCount": 0,
      "stuck": false,
      "failure": null,
      "retry": null,
      "pendingAction": { "kind": "mention", "seq": 40 },
      "pendingPermissions": []
    }
  ]
}
```

`read_board({ status: true })` 返回同样的成员状态表，减少 Monitor 的工具往返。

### 5.4 Monitor 自愈

#### 调度方式

P0 使用插件进程内的 timer，默认不使用 `ctx.experimental.automation` cron：

- cron 可能在用户关闭 automation 时无法创建。
- cron + prompt 每次到点都会唤醒会话，正常 tick 白烧 token。
- timer 可以做零成本确定性预检，只在命中异常时唤醒成员或发 `[stall]`。
- timer 随插件生命周期销毁，不会留下孤儿 automation。

恢复后只评估一次当前事实，不补发离线期间的 tick。

#### 判定顺序

```text
1. 排除已关闭、观测不可信、人工暂停、权限审批中、正常忙碌
2. 硬失败（execution.failed / quota / delivery failed）立即记录并定点通知
3. 普通 stall：所有相关行动者已 idle/stopped，且实际工作安静 >= 90s
4. 每次只处理一个根因，发最多一条提醒
```

#### 根因分类

| 根因                | 判据                                                                          | 第一次动作                                                     |
| ------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 结果无人接收        | `[checkpoint]`/`[done]` 没有解析出行动者，且无后续处理证据                    | 叫该 slice 的管理者，默认 Coordinator，引用原帖                |
| `@mention` 未回     | 已投递或已读，但目标无后续帖子/交接/成果，且目标已停止                        | 定点提醒目标一次；仍无响应升级给 Coordinator                   |
| 链式等待            | 从未完成的定向交接和显式 `#seq` 引用能构出 A 等 B、B 等 C                     | 有唯一可运行末端则唤醒末端；成环或证据不足只叫 Coordinator     |
| Coordinator 停住    | 仍有未关闭工作，但所有作者已停、没有下一接收人，或 Coordinator 没接收最终结果 | 只叫 Coordinator；若明确在等用户，转为用户可见状态，不反复唤醒 |
| Quota/执行错误/权限 | 终止事件、投递错误或未决权限有明确证据                                        | 记录分类；通知能处理的人。权限等待不重复通知                   |

#### 告警去重与休眠

- 指纹：`(roundID, cause, target, evidenceSeq 或 failure event ID)`。
- 不使用一直变化的 `head` 作为指纹；Monitor 自己的提醒不重置指纹。
- 首次直达；约 10 分钟后最多升级一次；同一事件累计最多 3 次。
- 关闭本轮、无任务成员、或约 15 分钟无新事实且无待重试动作时休眠。
- 真实新交接、权限回复、显式 `@monitor resume` 可重新激活。
- 旧轮关闭后不能被迟到事件重新打开；新任务显式开新轮。

### 5.5 编排协议

#### 角色

| 角色             | 职责                                                                |
| ---------------- | ------------------------------------------------------------------- |
| Coordinator      | 边界判断、派工、裁决、授权范围内 land、对用户收口；不亲自做具体实现 |
| Worker           | 按 brief 完成一个 vertical slice；调查、实现、验证自己负责的部分    |
| Verifier         | 只读验证；按 `#seq` 反馈给作者；不修改产品代码                      |
| Monitor          | 只做停滞诊断和定点唤醒；不做业务工作                                |
| Narrator（可选） | 只读观察者，维护受控 Overview 快照；默认由 `plan` + 遥测替代        |

#### Sizing

- **1 个 Worker**：单 bug、1-3 文件、串行依赖、共享同一编辑路径、或后一步依赖前一步结论。
- **2-5 个 Worker**：至少两个独立 package/module/service/dataset/question 可以并行推进，且不共享同一编辑循环。
- 每个 slice 从调查做到可验收交付，不把“调研、编码、测试”拆成串行三站。
- 后续 slice 排队给 warm `waiting` worker，不无限新建。

#### Brief 必填

- 交付物与唯一 owner
- owned / off-limits 路径或研究范围
- 共享接口、类型、约定
- 验证命令或检查方法
- 停止条件
- 完成后 `@mention` 谁

#### 标记

- `[checkpoint]`：产物或契约已可供他人使用，附版本/路径、证据、未完成部分。
- `[done]`：作者报告完成，不代表验证通过或全组结束。
- 只有 Coordinator 在 `main` 发出无接收人的 `[done]` 才关闭本轮。
- 只识别正文起始位置或开头寻址之后的标记，忽略引用和代码块。

#### 消息礼仪

- `@mention` 是唤醒门铃，不是抄送。
- 只 `@` 下一个行动者。
- 用 `#seq` 引用历史，不复制粘贴别人的报告。
- Verifier 缺陷直达原作者；作者修复后重新验证。
- 全部完成后清理临时文件、kill 已完成 task worker，发一条不含 `@` 的 `[done] <summary>`。

### 5.6 Channels 与分组

#### 零频道不变量

P0 不启用频道。P1 引入频道时，必须满足：

- 不创建频道时，不写频道注册表、不生成 control 消息、不要求旧消息补 `channel`、不改变 seq、不改变唤醒目标。
- `main` 是虚拟默认值；所有成员天然可见 `main`。
- 旧 `post/read/wait` 和 `@all` 保持单 board 行为。
- 不因为成员恰好叫 `parser-1` 就让旧 `@parser` 多唤醒一人；分组只认显式 `group` 字段。

#### 频道模型

- 普通成员看 `main` + 自己订阅的频道。
- Coordinator、显式授权的 Monitor/Narrator 可以看全区；授权按角色，不按名字。
- 第一订阅是默认发帖频道；`main` 只放跨区约定、决策和总结果。
- `channel` 的 create/list/subscribe/unsubscribe/archive 由 Coordinator 管理；Worker 只能调整自己和自己的 helper。
- `@#channel` 唤醒该频道订阅者及全区角色；`@#main` 拒绝并提示用 `@all`；未知/归档频道不唤醒。
- `read_board({ channel:"*" })` 是调用者可见区的并集，不是越权查看所有区。
- 单频道读取不推进其它频道的读取状态；新订阅可以主动翻阅历史，但不回放入组前的门铃。
- 归档只读，保留序号和历史访问规则。

#### 分组

- `add({ name, tasks:[...] })`：一项一人，生成 `<name>-1..<name>-k`。
- `add({ name, n, brief })`：同质副本，生成 `<name>-1..<name>-n`。
- `tasks` 和 `n` 互斥。
- 显式写入 `group` 字段；`@group` 和组 kill 只解析预留成员。
- 批量派生带 `requestID`，支持部分失败重试；重复请求继续未完成项，不重建已开始工作的成员。
- 组 kill 先检查所有成员的管理权限和未落地 workspace，再逐人返回结果。

### 5.7 Fork

#### 约束

- `SessionDomain` 的 Pick 不包含 `fork`；底层 `SessionApi` 有 `fork`，但 `SessionForkInput` 只有 `sessionID`/`before`，不能指定父级、目标 workspace 和权限。
- 不允许运行时反射探测未承诺的接口，也不调用私有 HTTP 端点。

#### 设计

1. `add({ fork:"coordinator" | "<member>", requireFork? })`
2. 检查来源是否在同一 swarm、调用方是否有权读取该来源。
3. 只有公开 API 能完成并验证目标 location、权限和新成员身份时，才启用原生 fork。
4. 原生 fork 时：先清理继承的 `swarm/roster`，挂新身份，再发 brief；不继承源成员的读位、角色、待批权限或唤醒记录。
5. 不可用时使用 handoff：
   - 新 child session
   - 用 `ctx.session.context` 提取可见上下文摘要（文件路径、关键结论、失败命令、相关 `#seq`）
   - 生成 `<forked_context>`，附在 brief 前
   - 返回 `contextMode:"handoff"` 和原因
6. `requireFork:true` 时，无法原生 fork 就在创建资源前失败，不静默降级。

### 5.8 Workspace

| 模式                 | 语义                                              | 备注                                                                  |
| -------------------- | ------------------------------------------------- | --------------------------------------------------------------------- |
| `inherit`            | 共享当前目录，可见未提交修改                      | 适合单作者、只读成员、严格不相交文件                                  |
| `share` / `worktree` | Git linked worktree，独立文件与 index，共享对象库 | 记录 base SHA；不声称包含 Coordinator 未提交改动                      |
| `branch`             | fully isolated clone，独立仓库/refs               | 没有经过验证的 clone 适配时返回 unsupported，不伪装成 linked worktree |

规则：

- `worktree` 保留为 `share` 的兼容入口。
- 创建 `share` 时检查 Coordinator 工作区是否有未提交修改；有则告警，不私自 stash。
- 同一 projectID 的 `worktree.create` 串行化，避免 `.git/index.lock` 竞争。
- 作者在自己的 workspace 提交 owned 改动，报告 base/head 和验证证据；Coordinator 只从固定 revision land。
- `kill` 与清理分开：有脏文件、未落地提交或无法证明安全时保留 workspace，并列出原因。
- 无默认 push。

### 5.9 Quota

#### 分类

```text
quota_exhausted
rate_limited
capacity
auth
execution
delivery
unknown
```

优先使用 provider 错误码和结构化响应；单独一个 429、`retryAfterMs`、余额低或字符串含 `limit` 都不证明硬 quota。

#### 展示

`models[].quota` 返回：

```ts
{
  scope: "provider" | "model" | "account";
  source: "error" | "quota-monitor" | "config";
  asOf: number;
  state: "ok" | "low" | "exhausted" | "unknown";
  windows?: Array<{ label: string; remaining: number; resetsAt?: number }>;
  balance?: { remaining: number; currency: string };
}
```

- 可选调用 `opencode-quota-monitor` 的 RPC。
- 按 provider/location 缓存，一次列表请求不对同一 provider 查多次。
- provider 级数据明确标 scope；失效显示 stale；不支持返回 unknown。
- 没有适配器时，只根据当前会话已证实的失败做有限诊断，不推算余额。

#### 恢复

1. 只在确定的终止 quota 故障、会话已 idle、未被用户暂停、且有显式有序 fallback 白名单时自动换模。
2. 尊重固定模型要求、可用能力和 provider 范围。
3. 同一事件、同一候选最多尝试一次；限制每轮切换次数。
4. 先在原会话 `switchModel`，确认实际模型。
5. 未有运行进展时才发送一条 synthetic，引用原任务/最后 checkpoint，请先核实外部工具是否已完成；不重放提交、上传或 shell 命令。
6. 记录旧/新模型、原因和恢复结果；候选用尽或证据含糊时停止自动动作，等待人工切换或 `resume`。

### 5.10 Board UI

P2 引入 Desktop GUI，保持只读和用户观察不产生 Agent 副作用。

#### 视图

| 视图     | 内容                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------ |
| Board    | `#seq` 分页、关键字、频道、作者、交接类型过滤；点击结果跳回原帖；新帖只增加“跳到最新”提示              |
| Members  | activity、steps、观测可信度、unread、最近发帖、工作区、权限、错误、下一个待处理 `#seq`；可打开成员会话 |
| Overview | 无 Narrator 时展示由 brief、checkpoint、结果和故障构成的事实时间线；可选 `plan` / `view.json`          |

#### 数据流

- GUI 先取带 `revision` 的快照。
- 后续只接收 revision 变更通知，再拉取内容。
- 错过通知按 revision 重拉；可见时低频刷新兜底，关闭面板停止订阅。
- 面板已读独立于成员游标；打开面板不替 Worker 消除未读。
- `open_board` 只在有真实客户端入口时返回（如 Desktop `/swarm-board` 命令）；未知时返回 `null` 并给出 `status/read_board` 文本入口。
- 不伪造 deep link；自定义 scheme 需实测后再启用。
- Narrator `view.json` 只允许受限发布入口写入；校验 64KB、schema、refs 和 actions；坏文件保留 last good。
- 截图按 `seq`、`time`、`caption`、`artifactRef` 加入时间线，只读取经授权的本 swarm 图片产物。

## 6. 数据模型

### 6.1 P0：保持 `version: 1`

P0 继续使用 `swarm/v1/<coordinatorSessionID>` 单 key 快照，保持 `version: 1`，只增加可选字段。这样旧插件仍能读取核心字段，回滚不会立刻丢数据。

```ts
interface SwarmRecord {
  version: 1;
  schemaRevision?: 2; // 新字段标记，不改变旧插件读取
  id: string;
  coordinatorSessionID: string;
  directory: string;
  title?: string;
  createdAt: number;
  updatedAt: number;
  lastBoardActivityAt: number;
  head: number;
  round: SwarmRound;
  monitor: MonitorState;
  members: Record<string, MemberRecord>;
  messages: BoardMessage[];
  deliveries: DeliveryRecord[];
  incidents: IncidentRecord[];
  channels?: Record<string, ChannelRecord>; // P1
  plan?: SwarmPlan; // P2
}
```

### 6.2 MemberRecord 增量

```ts
type MemberRole = "coordinator" | "worker" | "verifier" | "monitor" | "narrator";
type WorkspaceMode = "inherit" | "worktree" | "share" | "branch";
type FailureKind = "quota" | "rate_limit" | "capacity" | "auth" | "execution" | "delivery" | "unknown";

interface MemberFailure {
  kind: FailureKind;
  message: string;
  status?: number;
  retryAfterMs?: number;
  at: number;
  settled: boolean;
}

interface MemberRecord {
  name: string;
  role: MemberRole;
  sessionID: string;
  owner: string;
  group?: string; // P1
  forkedFrom?: string; // P1
  forkMode?: "native" | "handoff"; // P1
  state: WorkerState;
  model?: ModelSpec;
  agent?: string;
  workspace: WorkspaceMode;
  worktree?: WorkerWorktree;
  channels?: string[] | null; // P1
  joinedAtSeq: number;
  readThroughSeq: number;
  readSeqs?: number[]; // 有界离散读集合或区间编码
  lastReadSeq: number; // 兼容字段 = readThroughSeq
  lastWakeSeq: number;
  parked?: ParkState;
  lastPostSeq?: number;
  lastPostAt?: number;
  postCount: number;
  lastError?: string;
  failure?: MemberFailure;
  pendingPermissions: PendingPermission[];
  createdAt: number;
  updatedAt: number;
}
```

### 6.3 BoardMessage 增量

```ts
type BoardMessageKind = "message" | "brief" | "system" | "control";
type MessageTag = "done" | "checkpoint" | "stall" | "quota" | "feedback";

interface BoardMessage {
  seq: number;
  agent: string;
  text: string;
  time: string; // 兼容现有格式
  createdAt: number;
  kind: BoardMessageKind;
  channel?: string; // P1
  mentions: string[];
  channelMentions?: string[]; // P1
  tags?: MessageTag[];
  refs?: number[];
  screenshots?: Array<{ path: string; caption: string }>; // P2
  control?: ChannelControl; // P1
}
```

### 6.4 Delivery / Incident / Monitor

```ts
type DeliveryState = "pending" | "sending" | "accepted" | "failed" | "uncertain";

interface DeliveryRecord {
  seq: number;
  target: string;
  state: DeliveryState;
  attempts: number;
  syntheticID: string;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

interface IncidentRecord {
  id: string;
  roundID: string;
  cause:
    "unaddressed_result" | "unanswered_mention" | "chain_wait" | "coordinator_stuck" | "quota" | "error" | "permission";
  target?: string;
  evidenceSeq?: number;
  firstAt: number;
  lastAlertAt?: number;
  alertCount: number;
  status: "open" | "resolved" | "dormant";
}

interface MonitorState {
  mode: "disabled" | "active" | "dormant" | "closed";
  memberName?: string;
  lastTickAt?: number;
  lastAlertKey?: string;
  lastAlertAt?: number;
  alertCountForKey: number;
  consecutiveIdleTicks: number;
  lastObservedHead: number;
}
```

### 6.5 P2：manifest + 不可变分页

P2 才切换到分片存储：

- `swarm/v2/meta/<id>`：manifest，包含 head、页列表、成员、delivery、incident。
- `swarm/v2/pages/<id>/<pageID>`：不可变消息页，建议每页最多 128 条或 256 KiB，取先到者。
- 写入流程：写新页 → 写 manifest（最后提交）→ 保留旧 manifest 供恢复。
- 迁移：从 v1 读 → 写 v2 → 校验消息数量/seq/head/成员 → 提交 manifest；未完成继续读 v1。
- 迁移后保留 v1 作为回滚快照，不直接删除。
- 归档不等于删除：冷页可按 `#seq` 读取；返回 `earliestAvailableSeq / archived / expired`，序号不复用。

## 7. 工具 API

### 7.1 `swarm`

| 动作         | P0                                                                      | P1                                                                        | P2                  |
| ------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------- |
| `title`      | 保持                                                                    |                                                                           |                     |
| `add`        | `name`, `brief`, `model`, `agent`, `workspace inherit/worktree`, `role` | `tasks`, `n`, `channels`, `fork`, `requireFork`, `workspace share/branch` |                     |
| `status`     | 增加诊断、可信度、`pendingAction`、`open_board`                         | 增加 channels/group                                                       |                     |
| `models`     | 保持                                                                    |                                                                           | 增加 quota          |
| `agents`     | 保持                                                                    |                                                                           |                     |
| `model`      | 保持                                                                    |                                                                           |                     |
| `interrupt`  | 保持                                                                    | 支持组                                                                    |                     |
| `kill`       | 保持                                                                    | 支持显式 group；脏 worktree 默认保留                                      |                     |
| `channel`    |                                                                         | `create/list/subscribe/unsubscribe/archive`                               |                     |
| `plan`       |                                                                         |                                                                           | 更新 Overview       |
| `open_board` |                                                                         |                                                                           | 广播打开面板        |
| `resume`     |                                                                         |                                                                           | 唤醒 Monitor 并校准 |

### 7.2 `post_message`

```ts
{
  text: string;
  channel?: string; // P1
}
```

返回：

```ts
{
  status: "posted";
  seq: number;
  channel: string;
  mentions: string[];
  channelMentions?: string[];
  tags: MessageTag[];
  deliveries: Array<{ target: string; state: DeliveryState }>;
}
```

- 消息提交成功即返回 `posted`；投递是后续状态，不阻塞工具返回。
- 不把“已入队”说成“已唤醒”。

### 7.3 `read_board`

```ts
{
  since?: number;
  seqs?: number[];
  limit?: number;
  channel?: string; // P1
  status?: boolean; // P0
}
```

返回：

```ts
{
  head: number;
  archivedThroughSeq?: number;
  truncated?: boolean;
  messages: BoardMessage[];
  statusTable?: MemberStatus[];
}
```

- `status:true` 返回紧凑成员状态表。
- `channel:"*"` 是可见区并集，不是越权。
- 定点 `seqs` 只推进精确已读，不推高高水位。

### 7.4 `swarm_wait`

保持 `{ since, mentions_only? }`；P1 增加可选 `channel` 过滤。

## 8. 状态机

### 8.1 成员生命周期

```mermaid
stateDiagram-v2
  [*] --> working: add + brief
  working --> waiting: idle / execution succeeded
  working --> waiting: execution failed (record failure)
  working --> waiting: interrupted
  waiting --> working: mention / wait wake / model switch resume
  working --> stopped: restart (unreconciled)
  waiting --> stopped: restart
  stopped --> working: new progress / explicit resume
  working --> killed: kill / session deleted
  waiting --> killed: kill / session deleted
  stopped --> killed: kill / session deleted
  killed --> [*]
```

正交状态：

- `parked`：Agent 声明的唤醒条件，不等同于宿主 idle。
- `failure`：宿主/投递事实。
- `stuck`：根据事实和交接推断的结论。
- `quotaBlocked`：禁止普通唤醒重试的原因。
- `observability`：`live` / `reconciling` / `partial`。

### 8.2 Monitor

```mermaid
stateDiagram-v2
  [*] --> disabled: 1-worker 或未启用
  disabled --> active: 扩展到 2+ task workers 或显式 add monitor
  active --> active: tick 无异常 -> 0 token 跳过
  active --> active: 命中根因 -> 定点提醒
  active --> dormant: [done] / 无 task worker / 5 tick 无变化
  dormant --> active: 新交接 / 权限回复 / resume
  active --> closed: 本轮完成
  dormant --> closed: 本轮完成
```

## 9. 分阶段计划

### P0：正确性、诊断、Monitor、协议

交付：

1. 先落盘再投递 + delivery 状态 + `synthetic.id` + inbox 事件。
2. 修正已读/未读/已投递/已回应语义。
3. 重启恢复只删除明确 not-found；重连校准。
4. `telemetry.ts` 与 status/`read_board({status:true})`。
5. `monitor.ts`：plugin timer、根因分类、去重、休眠、resume。
6. Prompt 五角色协议、sizing、verifier、checkpoint/done。
7. 单 key 快照扩展；遥测不落盘。

验收：

- 同时发帖不重号；模拟唤醒失败后结果仍可读、可追踪。
- 发帖后不产生虚假已读；定点读取不吞掉中间未读。
- 无人接收、提及未回、等待链、Coordinator 停住、quota/error 各有不同目标与证据。
- 长构建、权限等待、重连不误叫。
- tick 无模型调用；重复 tick/事件不重复唤醒。
- 重启后 delivery 状态可区分 accepted/failed/uncertain。

### P1：分组、频道、Fork、Workspace

交付：

1. `channels.ts` + control 消息 + 历史可见性回放。
2. `add{tasks/n}`、显式 group、`requestID`、组 kill。
3. `fork` 公开 API / handoff / `requireFork`。
4. `share` / `branch` 语义；脏 worktree 保留；worktree 创建串行化。
5. `channel` 工具动作、`post_message/read_board/swarm_wait` 频道参数。

验收：

- 不建频道时旧工具调用行为不变。
- 跨区点名只见该条；订阅/退订/归档不重播旧门铃。
- 批量创建部分失败可重试，不重复开人。
- fork 不可用时明确 handoff 或严格失败。
- `branch` 不冒充 clone；脏 worktree kill 后仍可找回。

### P2：UI、规模、Quota

交付：

1. manifest + 不可变分页 + 归档。
2. Desktop Board/Members/Overview 面板。
3. `open_board`、`plan`、可选 narrator、截图时间线。
4. Quota L2/L3：可选 quota-monitor RPC、白名单 fallback、证据门槛。

验收：

- 迁移中断可继续；长 board 单次发帖不重写冷历史。
- Desktop 断线/切换会话后补齐可见内容；打开面板不推进成员游标。
- 坏 `view.json` 或缺图不遮住 Board。
- 硬 quota 只切换一次；裸 429、无余额数据、无授权、所有候选耗尽都不无限重试。

## 10. 验证与证据缺口

### 10.1 已核实的代码事实

| 事实                                          | 证据                                         |
| --------------------------------------------- | -------------------------------------------- |
| 当前发帖先唤醒后保存                          | `runtime.ts:606-619`                         |
| 发帖推进自己的 `lastReadSeq`                  | `runtime.ts:600-602`                         |
| 定点读取推高游标                              | `runtime.ts:635-651`                         |
| 重启恢复对任何 `session.get` 失败都删除 swarm | `runtime.ts:1016-1022`                       |
| `SessionDomain` 不包含 `fork`                 | `@opencode/plugin/dist/promise/session.d.ts` |
| `SessionSyntheticInput` 有可选 `id`           | `@opencode/client` `SessionSyntheticInput`   |
| `session.inbox.*` 事件存在                    | `@opencode/client` event API                 |
| `ctx.storage` 无事务/CAS/append               | `@opencode/plugin/dist/promise/storage.d.ts` |
| `worktree.create` 创建 linked worktree        | `@opencode/client` `WorktreeCreateInput`     |
| automation 关闭时无法创建                     | `@opencode/schema` automation + plugin types |

### 10.2 仍需实验

1. `synthetic.id` 是否幂等，`session.inbox.delivered` 能否作为投递回执。
2. `steer` 与 `queue` 对正在工作的 worker 的实际行为。
3. 单 key 快照在 2000 条消息、单次 50-200KB 时的写入耗时。
4. `session.wait` 在 idle/busy 下的返回时机；`server.connected` 在共享订阅上的重连表现。
5. `opencode-swarm://` 自定义 scheme 能否稳定经过 Markdown 和 `LinkHandler`。
6. `ctx.session` 运行时是否实际暴露 `fork`；未承诺前不做探测。

## 11. 上游依赖与降级

| 诉求                                                        | 当前降级                                             |
| ----------------------------------------------------------- | ---------------------------------------------------- |
| server 插件公开 `fork`，可指定目标 location、权限、成员绑定 | 新 child + handoff 摘要；`requireFork` 严格失败      |
| 持久事件按游标回放、synthetic 幂等键、投递回执              | 事件 ID 去重、`uncertain` 状态、恢复校准             |
| 跨 location 的事务/CAS/append 存储                          | 单服务单写者；P2 manifest 最后提交                   |
| 可验证的完整 clone / workspace 生命周期                     | `share` 用 worktree；`branch` 无法验证则 unsupported |
| 统一 quota / rate-limit 元数据                              | 可选 quota-monitor RPC + 错误分类 + unknown          |
| 跨客户端 panel / deep link                                  | Desktop 命令打开；无入口返回 `null`                  |

## 12. 开放问题

1. P0 是否需要在同一轮内同时实现 `queue` 投递，还是先保留 `steer` 并做实验？
2. `readSeqs` 用离散集合还是区间编码？建议先用区间 + 小集合，超过阈值再压缩。
3. `branch` 是否值得实现真正的 clone 适配？取决于独立 Git 元数据需求和磁盘成本。
4. P2 的 Board 分页阈值、热页大小、归档策略需要实测。
5. `open_board` 的客户端能力发现方式需要与 OpenCode Desktop 实际 API 对齐。
6. 是否引入可选 LLM Monitor？建议 P0 只用确定性 Monitor，复杂链式诊断先通过显式 `replyTo/waitingFor` 增强，而不是默认上模型。
