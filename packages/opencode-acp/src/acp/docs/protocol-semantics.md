# ACP v1 协议映射与 Patch 语义

本文档记录 `src/acp/` 对 ACP v1 协议事件的分流规则、字段更新（patch）语义以及面向实测 Agent 的兼容约定。具体类型定义见 `../types/public.ts`。

## 1. `SessionUpdate` 分流与版本号规则

`src/acp/` 维护三个相互解耦的单调版本号：`SessionState.revision`（驱动 `SessionSnapshot`）、`TimelineState.revision`（驱动 `TimelineSnapshot`）和 `AcpClient.revision`（驱动 `ClientSnapshot`）。

| `sessionUpdate`                                                      | 归属          |       `SessionState.revision`       | `TimelineState.revision` |         `AcpClient.revision`          | 触发条件与协议依据                                                                                   |
| -------------------------------------------------------------------- | ------------- | :---------------------------------: | :----------------------: | :-----------------------------------: | ---------------------------------------------------------------------------------------------------- |
| `user_message_chunk` / `agent_message_chunk` / `agent_thought_chunk` | 时间线        |                 否                  |            是            |                  否                   | 仅更新 `TimelineState`                                                                               |
| `tool_call` / `tool_call_update`（含 `request_permission` 合成）     | 时间线        |                 否                  |            是            |                  否                   | 仅当新建条目或字段实际变更时递增                                                                     |
| `plan` / `plan_update`                                               | 时间线        |                 否                  |            是            |                  否                   | 统一归并到 `TimelinePlanItem`                                                                        |
| `plan_removed`                                                       | 时间线        |                 否                  |    仅 `planId` 存在时    |                  否                   | ACP v1 要求忽略未知 `planId`，无副作用且不推版本                                                     |
| `compaction_update` / `compaction_summary_chunk`                     | 时间线        |                 否                  |            是            |                  否                   | 首次通知固定时间线位置，后续原位更新                                                                 |
| `session_message` / `session_message_chunk`                          | 时间线        |                 否                  |            是            |                  否                   | 跨会话消息归属时间线                                                                                 |
| `available_commands_update`                                          | 会话状态      |                 是                  |            否            |                  否                   | 替换当前可用命令列表                                                                                 |
| `current_mode_update`                                                | 会话状态      |     仅 `modes != null` 且值变化     |            否            |                  否                   | 无旧 `modes` 或同值更新时不空推版本                                                                  |
| `config_option_update`                                               | 会话状态      |                 是                  |            否            |                  否                   | 刷新 `configOptions` 及派生 `mode` / `model` / `thoughtLevel`                                        |
| `session_info_update`                                                | 会话状态      |   仅 `title` 或 `updatedAt` 变化    |            否            |            仅 `title` 变化            | `ClientSnapshot` 不包含 `updatedAt`，避免无谓失效                                                    |
| `usage_update`                                                       | 会话状态      |                 是                  |            否            |                  否                   | 全量替换并深拷贝 `cost`                                                                              |
| `subagent_update`                                                    | 会话状态      | 父：meta 变化；子：自身有效字段变化 |            否            | 仅新建子会话或子会话摘要 `title` 变化 | 先刷新 `AcpClient.revision` 与父快照，再发 `session.created`                                         |
| `notice`                                                             | 瞬时通知      |                 否                  |            否            |                  否                   | ACP v1 定义为 fire-and-forget 实时事件而非会话历史；仅调 `host.notice` 并派发 `SessionEvent: notice` |
| `prompt_suggestions_update` / `cursor_update` / 未知类型             | 未启用 / 未知 |                 否                  |            否            |                  否                   | 静默忽略，不推任何版本                                                                               |

### 本地操作对版本号的影响

- `beginPrompt()`：置 `isPrompting = true`（推 `SessionState.revision`）并追加乐观用户消息（推 `TimelineState.revision`），不推 `AcpClient.revision`。
- `endPrompt(failed)`：置 `isPrompting = false`（推 `SessionState.revision`）；仅当乐观用户消息被确认或失败回滚移除时推 `TimelineState.revision`。
- `setMode` / `setModel` / `setThoughtLevel` / `setConfigOption` / `applyAgentStatus`：仅推 `SessionState.revision`。
- `applyTitle`（值变化）：推 `SessionState.revision` 并通知 `AcpClient` 推 `AcpClient.revision`。

## 2. ACP v1 Patch 语义规范

### 字段存在性判别规则

`@agentclientprotocol/sdk` v1 的 Zod schema 对可选字段使用 `defaultOnError(..., () => undefined)`。当字段解析失败或遇到未知扩展值时，解析结果会包含 `{ key: undefined }`（此时 `Object.prototype.hasOwnProperty.call(update, key)` 为 `true`，但值为 `undefined`）。

JSON 传输层不存在 `undefined`，运行时 `undefined` 始终表示“未提供/忽略”，`null` 表示协议显式下发了 `null`。因此字段判别统一按值判断，而不按属性存在性（如 `Object.hasOwn` / `in`）判断，具体分为三类语义：

- **语义 A（省略或 `null` 均不变）**：判断 `update.field != null`（`!== undefined && !== null`）。
- **语义 B（省略不变，`null` 清空）**：判断 `update.field !== undefined`（`null` 清空，具体值替换）。
- **语义 C（全量替换）**：不保留旧值。

### 逐协议字段对照表

| 协议类型                              | 字段                                                                                        |           语义            | 处理规则与协议依据                                                                                                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------------- | :-----------------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ToolCallUpdate`                      | `name`, `kind`, `status`, `title`                                                           |           **A**           | `!= null` 才更新。ACP v1 规范明确省略与 `null` 均表示保持原值（部分 Agent 会把未修改的可选字段序列化为 `null`，尤其在 `session/request_permission` 合成的更新中）                  |
| `ToolCallUpdate`                      | `content`, `locations`, `rawInput`, `rawOutput`                                             |           **A**           | `!= null` 才更新；在 ACP v1 中 `null` 表示不变，`[]` 才表示替换为空数组                                                                                                            |
| `ToolCall`                            | 全部可选字段                                                                                | 首次创建 vs 已存在 upsert | 首次创建按默认值初始化；若此前已因乱序 `tool_call_update` / `request_permission` 创建条目，仅覆盖必填 `title` 及非 `null`/`undefined` 的可选字段，不抹掉已有信息                   |
| `SessionInfoUpdate`                   | `title`, `updatedAt`                                                                        |           **B**           | `!== undefined` 时覆盖，`null` 清空                                                                                                                                                |
| `CompactionUpdate`                    | `summary`, `error`                                                                          |           **B**           | `!== undefined` 时处理；`summary` 为 `null` 或 `[]` 均清空为 `null`；`error` 为 `null` 时清空                                                                                      |
| `SubagentUpdate`                      | `title`, `description`, `capabilities`, `state`, `cwd`, `additionalDirectories`             |           **B**           | `!== undefined` 时覆盖，`null` 清空。其中 `additionalDirectories` 为 `null` 表示清空并恢复继承父会话，`[]` 表示明确无附加目录（不继承父会话）；父 `meta` 与子 `state` 独立拷贝数组 |
| `SessionMessage`                      | `senderSessionId`, `recipientSessionId`, `senderMessageId`, `recipientMessageId`, `content` |           **B**           | `!== undefined` 时处理；`content` 为 `null` 或 `[]` 均清空                                                                                                                         |
| `UsageUpdate`                         | `used`, `size`, `cost`                                                                      |           **C**           | 全量替换并拷贝 `cost` 对象                                                                                                                                                         |
| `Plan` / `PlanUpdate` / `PlanRemoved` | `entries` / `plan` / `planId`                                                               |           **C**           | `PlanMarkdown.path` 省略与 `null` 均归一化为 `null`；`plan_removed` 对未知 `planId` 静默忽略                                                                                       |
| `CursorUpdate`（unstable 备忘）       | `anchor`, `capabilities`                                                                    |           A / B           | `anchor` 属语义 A（首次固定后省略或 `null` 不变）；`capabilities` 属语义 B（省略不变，`null` 清空）                                                                                |

## 3. 实测兼容与语义约束

- **`configOptions` 类别兜底**：ACP v1 定义了标准类别 `"mode"`、`"model"`、`"thought_level"`，但部分 Agent 会省略 `category` 仅设置同名 `id`。查找 `select` 配置项时采用受限两级匹配：优先匹配 `option.type === "select" && option.category === category`；未命中时仅对 `option.category === null && option.id === category` 兜底，绝不覆盖已显式声明其他 `category` 的配置项。
- **`SessionSnapshot.updatedAt` 语义**：直接映射协议 `SessionInfoUpdate.updatedAt`（ISO 8601），仅随协议 `session_info_update` 更新。
- **`resumeSession` 非完整历史语义**：ACP v1 `session/resume` 协议明确不回放历史消息；通过 `resumeSession()` 恢复的会话，其 `getTimeline()` 仅包含恢复之后产生的新增条目，消费方不得将其视作完整历史。
