# 时间线语义、状态机与回放时序

本文档记录 `TimelineState` 的切段规则、乐观用户消息状态机、事件派发顺序以及四类会话入口的回放隔离时序。公开类型定义见 `../types/public.ts`。

## 1. 切段与原位更新规则

每条时间线条目拥有会话内从 `1` 开始严格单调递增、首次插入即固定且永不复用的 `seq`，以及从 `1` 开始的轮次号 `turn`（首条用户消息之前出现的条目 `turn = 0`）。

### 消息 chunk 切段（`user_message` / `agent_message` / `agent_thought`）

- **携带 `messageId`**：按 `(type, messageId)` 索引。
  - 已存在：原位追加内容块并派发 `timeline-delta`（即使期间穿插了其他消息或后台工具更新也不拆段）。
  - 不存在：在时间线尾部新建条目（`user_message` 递增 `turn`），置 `activeSegment = null`（避免后续无 `messageId` 的 chunk 混入带 ID 条目），派发 `timeline-append`。
- **不携带 `messageId`（`null`/`undefined`）**：依赖尾部活动段 `activeSegment`。
  - 仅当 `activeSegment` 存在且与当前 `type` 一致时，原位追加并派发 `timeline-delta`。
  - 否则在尾部新建条目（`user_message` 递增 `turn`），更新 `activeSegment` 指向该新条目，派发 `timeline-append`。

### 尾部追加 vs 历史原位更新对 `activeSegment` 的影响

- **尾部追加任意新条目**（新 `tool_call`、乱序新建的 `tool_call_update`、新建的 `plan` / `plan_update`、新建的 `compaction`、新建的 `session_message`、角色切换或带新 `messageId` 的消息）都会清空或切换 `activeSegment`，确保交错发生的 `thought → tool_call → thought`、`agent_message → tool_call → agent_message` 与跨轮 `user_message` 正确切段。
- **原位更新已有条目**（对已存在 `tool_call` 的 `tool_call_update`、已有 `planId` 的 `plan_update`、`plan_removed`、已有 `compactionId` 的更新）以及任何会话状态/`notice` 更新均**不清空 `activeSegment`**，避免后台进度更新将正在流式输出的文本撕裂成两条相邻条目。

> [!NOTE]
> **无 `messageId` 的协议边界**：
>
> 1. 若 Agent 不发 `messageId`，在一段文本之后更新了更早存在的旧 `tool_call`，随后继续发同角色文本，两段文本会归并为同一条目。
> 2. 回放阶段若两轮无 `messageId` 的 `user_message_chunk` 之间没有任何非用户时间线条目（例如首轮未产出任何回复即取消），wire 层与单条多块用户消息不可区分，按单条合并。需要区分此类场景的 Agent 须下发 `messageId`。

### 计划与流式内容块规则

- **`plan_update(planId)`**：按 `planId` 在会话内索引，首次出现固定 `seq`，后续同 `planId` 原位全量替换（支持 `items` 与 `markdown` 形态切换）；`plan_removed(planId)` 删除对应条目，未知 `planId` 静默忽略。
- **Legacy `plan`（无 `planId`）**：`planId = null`，按 `turn` 原位覆写。同一轮内 Agent 每次进度更新都会全量重发条目，同 `turn` 原位覆写可避免刷屏；跨 `turn` 新建条目则保留各轮最终计划，不会把新轮计划覆写回旧位置。
- **流式内容块合并与保序**：适用于全部 5 类携带 `ContentBlock[]` 的条目。仅当新块与末尾块均为 `type === "text"` 且两者均无 `annotations` 与 `_meta` 时合并文本；携带元数据或非文本块（`image` / `audio` / `resource` / `resource_link`）一律按到达顺序保留为独立块。

## 2. 乐观用户消息（`pendingUser`）状态机

```mermaid
stateDiagram-v2
  [*] --> AwaitingEcho: beginPrompt(blocks)<br/>turn+=1, append(optimistic=true)<br/>activeSegment=null
  AwaitingEcho --> Echoing: user_message_chunk (非历史 messageId)<br/>替换内容, optimistic=false<br/>绑定 messageId(若有), emit timeline-update
  Echoing --> Echoing: 后续同消息 user_message_chunk<br/>emit timeline-delta
  Echoing --> Closed: 收到不同 messageId 或 ID 不匹配的 chunk<br/>关闭 pendingUser 后按常规路由新建条目
  AwaitingEcho --> Confirmed: 收到本轮回复类条目<br/>(agent_message / agent_thought / 本轮 tool_call / session_message)<br/>optimistic=false, emit timeline-update
  Echoing --> Confirmed: 收到本轮回复类条目<br/>pendingUser=null
  AwaitingEcho --> RolledBack: endPrompt(failed=true)<br/>且未产生回显或回复条目<br/>移除该条目, emit timeline-remove
  AwaitingEcho --> Confirmed: endPrompt(failed=false)<br/>optimistic=false, emit timeline-update
  Echoing --> Confirmed: endPrompt()<br/>pendingUser=null, activeSegment=null
  Confirmed --> [*]
  RolledBack --> [*]
```

关键约束：

1. **独立回显通道**：`pendingUser` 独立承接乐观用户消息回显，`beginPrompt()` 会清空 `activeSegment`，两者互不共用。
2. **仅由本轮回复类条目或 `endPrompt` 确认**：`compaction`、`plan`、会话状态更新以及**更早轮次已有条目的原位更新**（如 Turn 1 遗留后台工具在 Turn 2 回显前收到 `tool_call_update`）均不抢先确认 `pendingUser`，防止后续回显变成重复用户消息。
3. **迟到历史 `messageId` 保护**：处于 `AwaitingEcho` 时若收到一个已存在于历史索引中的 `messageId`，按既有条目原位追加，不覆盖当前乐观消息。
4. **Echoing 阶段 ID 一致性**：若 `pendingUser` 已绑定 `messageId`，仅同 `messageId` 的后续 chunk 可追加，无 ID 或不同 ID 均关闭 `pendingUser` 并切新段；若尚未绑定 `messageId`，无 ID chunk 继续追加，首次带新 `messageId` 则补绑定。
5. **立即失败自动回滚**：若 `prompt()` 抛错且期间从未收到回显或本轮回复条目，`endPrompt(true)` 移除该未送达的乐观条目并发射 `timeline-remove`，避免重试产生重复用户消息。
6. **轮次封闭**：`endPrompt()` 总是清空 `activeSegment`，防止本轮末尾段与下一轮意外粘连。

## 3. 事件派发顺序与职责边界

- **单次 `SessionUpdate` 派发顺序**：先同步归约状态 → 非回放期派发结构化事件（`timeline-*` / `snapshot` / `notice`）→ 最后派发原始 `update`（附带 `replay`、`revision`、`timelineRevision`）。
- **`subagent_update` 刷新顺序**：依次执行 `AcpClient.revision` 递增 → 父会话快照更新与 `snapshot` 事件 → 新建子会话时派发 `client` 的 `session.created`（否则在子会话有效字段变更时更新子会话快照），确保所有监听器回调都能读到最新快照且各版本号仅递增一次。
- **Turn 结束收敛边界**：`endPrompt` 仅结束本轮 prompting 状态并结算乐观用户消息，保持其余条目的协议原态；未完结条目的 UI 收敛由上层消费方结合 `prompt-end` / `error` 以及本轮事件实际涉及的条目 `seq` 自行处理（跨 `turn` 活跃的 `plan_update(planId)` 或后台 `tool_call` 不能仅靠 `item.turn === currentTurn` 过滤）。

## 4. 会话入口回放隔离与时序

### 四条会话入口对照

| 入口            |    是否进入 `replaying`    | 完成后是否派发 `timeline-replayed` | 行为说明                                                              |
| --------------- | :------------------------: | :--------------------------------: | --------------------------------------------------------------------- |
| `loadSession`   |      是（预注册阶段）      |           是（始终派发）           | 回放完整历史后，调用方直接读 `session.getTimeline()`（O(1) 命中缓存） |
| `resumeSession` |      是（预注册阶段）      |      仅当期间收到时间线条目时      | 协议不回放历史；静默隔离加载期间零散事件                              |
| `forkSession`   | 是（`drainStaged()` 期间） |           是（始终派发）           | 对暂存的回放更新做隔离归约后一次性交付                                |
| `newSession`    |             否             |                 否                 | `drainStaged()` 按实时流派发                                          |

### `loadSession` / `forkSession` 回放与级联时序

```mermaid
sequenceDiagram
  participant Caller as 调用方
  participant Client as AcpClient
  participant Session as AcpSession (root & subagents)
  participant Agent as ACP Agent

  Caller->>Client: loadSession / forkSession
  Client->>Session: 置 replaying = true
  Client->>Agent: session/load 或 session/fork
  loop 回放阶段 (新建子会话继承 replaying = true)
    Agent-->>Session: 历史 SessionUpdate 流
    Note over Session: 同步归约状态与时间线<br/>抑制逐条 timeline-* 与 snapshot 事件<br/>仅透传 update(replay: true) 与 notice(replay: true)
  end
  Agent-->>Client: Response
  Client->>Session: finishLoading / finishReplay
  Note over Session: 1. 写入响应 configOptions / modes<br/>2. 应用加载期缓冲的 config/mode 更新<br/>3. 置 lifecycle = "active", 封闭 activeSegment, replaying = false<br/>4. 级联完成全部后代 subagent 的 finishReplay()<br/>5. 一次性构建 TimelineSnapshot 缓存<br/>6. 发射 timeline-replayed (+ 合并的 snapshot 事件)
  Client-->>Caller: resolve(session)
  Caller->>Session: session.getTimeline()
```

### 失败清理

`loadSession` / `resumeSession` 失败时，`removeSessionTree` 对根会话调 `markFailed`、对子会话调 `markClosed`；两者均清除 `replaying = false` 并丢弃未完成回放状态。
