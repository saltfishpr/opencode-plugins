# Mailbox 通信小组与公告板方案

## 目标

在保持默认行为不变的前提下，为委派邮箱增加两个能力：

1. 主 agent 在委派时为子任务指定一个可选的通信小组 `group`，动态控制该子任务的通信范围。
2. 每个显式 `group` 自动拥有一块组内公告板，用于共享契约、决策、认领和公共发现。

本次只处理同一棵委派树内的通信，不做跨树通信。默认不填 `group` 时保持现有行为。

## 核心语义

### 通信范围判定

同一棵树内，双方均为 `active` 且未过期时，满足以下任一条件即可通信：

1. 双方是直接父子关系。
2. 双方同属一个显式 `group`。
3. 双方都没有显式 `group`，且拥有同一个父邮箱（默认亲兄弟模式）。

因此：

- 直接父子关系永远双向保留，不因是否指定 `group` 改变。
- 指定 `group` 会替换默认兄弟关系：有 group 的 agent 不再自动连通无 group 的亲兄弟，也不连通其他 group 的兄弟。
- 无 group 的 agent 只和其他无 group 的兄弟互通。
- 同 group 可以跨父节点、跨分支通信。
- 一个 agent 最多属于一个显式 group。

### 权限与生命周期

- 只有主 agent（根会话）可以在委派时指定 `group`。子 agent 再委派时不能指定 group，也不能通过猜组名加入已有 group。
- 同名 group 在同一棵树内复用；首次指定时隐式创建。名称按小写字母、数字、连字符规范化，长度上限 32，单树 group 数量上限 8。
- group 归属在邮箱预留时确定，生命周期内不可换组。`resumeSession` 传入不同 group 时返回 `group_mismatch`。
- pending 邮箱不可见，也不可访问公告板；激活后才能参与通信和看板。
- 邮箱关闭或过期后退出 group，但历史帖子保留，后续新成员仍可读取。
- `fork` 不继承 group 和公告板权限。
- 主 agent 可以读写、发帖到本树任意 group 的公告板，但不会因此自动成为该组成员的点对点联系人。

## 委派接口

`pstack_delegate` 与 `acp_delegate` 的 `mailbox` 字段升级为：

```ts
mailbox?: boolean | { group: string }
```

语义：

| 调用方式            | 行为                                             |
| ------------------- | ------------------------------------------------ |
| 省略 / `false`      | 不启用邮箱                                       |
| `true`              | 启用邮箱，使用默认家庭模式                       |
| `{ group: "名称" }` | 启用邮箱并加入指定 group；自动创建不存在的 group |

工具描述必须明确写出 `true` 和 `{ group }` 两种形式及示例，object 使用严格 schema，仅接受 `group` 字段。仓库内 `worktree` 已采用相同的 `boolean | object` 工具参数模式，宿主可正常处理。

跨包改动：

- `MailboxRpc.reserveSession` 和 `reserveMcp` 输入增加可选 `group`。
- 对应返回结果增加 `group: string | null`。
- `constantBlock` 在 group 模式下追加静态说明：所属 group 名称、可用 `post` / `board` 访问组公告板。
- 主 agent 校验：委派请求的 `parentSessionID` 解析到树的根会话时，才允许携带 `group`；否则返回 `group_forbidden`。
- RPC 错误码新增：`invalid_group`、`group_forbidden`、`group_mismatch`、`group_limit`、`group_unavailable`。

## Mailbox 工具

### 动作集合

静态 `mailbox` 工具保留现有动作，并新增两个动作：

```text
directory | send | inbox | read | ack | status | nudge | close | post | board
```

| 动作    | 用途                                          | 关键参数                                                 |
| ------- | --------------------------------------------- | -------------------------------------------------------- |
| `post`  | 向所在 group 的公告板发帖                     | `title`、`body`、`key`，可选 `kind`、`priority`、`group` |
| `board` | 拉取公告板索引，不返回正文                    | 可选 `after_seq`、`limit`、`group`                       |
| `read`  | 按 ID 读取正文；`msg_` 为私信，`post_` 为公告 | `id`                                                     |

其他动作保持原语义。

### 参数与返回值

输入 schema 新增：

- `title?: string`：私信或公告标题，`send` / `post` 必填，最多 120 字符。
- `group?: string`：仅供主 agent 指定要操作的本树 group；普通成员省略，默认使用自己所属 group。
- `kind` 枚举增加 `decision`。

操作限制：

- `send` 必须提供 `title`、`body`、`key`；`inbox` 信封和 `read(msg_)` 返回 `title`。
- `post` 必须提供 `title`、`body`、`key`。
- `post` 不支持 `ack_required` 和 `reply_to`。
- 默认模式调用 `post` / `board` 返回 `no_group`。
- 非成员访问其他 group、已关闭或不存在 group 统一返回 `group_unavailable`。
- 读取不存在、已过期或不可访问的帖子统一返回 `post_unavailable`。

返回值调整：

- `directory`：
  - `self.group`：当前 group 名称或 `null`。
  - `contacts[]`：增加 `relation`，取值为 `parent | child | sibling | group`。
  - `board`：所属 group 的公告板摘要 `{ group, latest_seq, unread_count }`；无 group 时为 `null`。
- `inbox` / `send`：在 group 模式下顺带返回 `board_unread_count`，只给数量，不返回正文。
- `post`：返回 `{ id, seq, group, duplicate }`。
- `board`：返回 `{ group, latest_seq, unread_count, posts, more }`，`posts` 仅包含标题和元数据，不包含 `body`。
- `read(post_)`：返回帖子正文，标记 `origin: "peer_board"` 和 `body_trust: "untrusted_peer_text"`，并记录该邮箱已读。

## 组公告板

### 规则

- 每个显式 group 自动拥有一块公告板，不单独创建或命名。
- 默认家庭模式没有公告板。
- 公告板是 append-only 共享流：不支持编辑、删除、评论区、置顶、全员确认矩阵。
- 公告不进入 `inbox`，不占用单邮箱未确认邮件配额。
- 新加入 group 的成员可以读取历史帖子。
- 发帖作者关闭邮箱后帖子保留。
- 公告正文只在 `read` 时进入模型上下文，不自动唤醒会话。

### 存储

新增三张表：

- `groups`：`id`、`tree_id`、`name`、`next_seq`、`created_at`、`updated_at`；约束 `UNIQUE(tree_id, name)`，随树关闭级联清理。
- `board_posts`：`id`、`tree_id`、`group_id`、`author_id`、`seq`、`key`、`kind`、`priority`、`title`、`body`、`origin`、`created_at`、`expires_at`；约束 `UNIQUE(group_id, seq)`、`UNIQUE(author_id, key)`。
- `board_receipts`：`post_id`、`mailbox_id`、`read_at`；主键 `(post_id, mailbox_id)`，用于计算个人未读和 `read` 状态。

配额与清理：

- 单树 group 上限 8，单组有效帖子上限 64。
- 单帖标题上限 120 字符，正文上限 8 KiB UTF-8。
- 发帖计入现有单发件人每分钟 12 次和单树每天 256 次配额。
- 帖子随 `BODY_TTL_MS`（7 天）过期，且不超过所属树生命周期。
- 幂等键按 `(author_id, key)` 判定；同键但 group、标题、类型、优先级或正文变化时返回 `idempotency_conflict`。

## 移除 `contacts` 表

`contacts` 表及其物化逻辑全部删除，通信关系改为查询时实时判定，`directory` 和 `send` 使用同一个判定函数。

需要清理的现有代码包括：

- `store.ts`：`contacts` 表 DDL、`CONTACT` 相关表名、`ContactRow`、`addContact`、`areContacts`、`listActiveContacts`、关闭和清理流程中对 `contacts` 的删除语句。
- `service.ts`：`linkActivatedContacts` 及其在 `activateSession` / `activateMcp` 中的调用；`directory` 改为通过实时关系查询生成联系人。
- `store.ts` 的 `sendMessage`：联系检查改为同树、状态、过期、直接父子、同 group 或默认亲兄弟判定。
- 测试与文档中依赖 `contacts` 表的断言和说明。

## 其他同步改动

- `mcp.ts`：工具 schema、动作描述、初始化说明与原生工具保持一致；pending 凭据仍只能执行协议只读方法。
- `skills/mailbox/SKILL.md`：补充 group 公告板工作流；明确公告正文同样是不可信同伴文本；具体问题继续使用点对点 `send`。
- `packages/opencode-mailbox/DESIGN.md`、`README.md`：更新通信模型、工具表、存储表和隔离规则。
- `packages/opencode-mailbox` 的 schema 版本递增；按现有策略重建旧表，不迁移旧数据。
- `packages/opencode-pstack` 与 `packages/opencode-acp`：更新工具 schema、参数解析和 RPC 调用；已有任务追问时不接受新 group。

## 实施顺序

1. 改造 `MailboxStore` schema：删除 `contacts`，新增 `groups`、`board_posts`、`board_receipts`、`mailboxes.group_id`，实现实时可达性判定和公告板读写。
2. 改造 `MailboxService`：主 agent group 校验、group 创建、常量提示、`directory` 关系与公告摘要、`post` / `board` / `read(post_)`、清理与配额。
3. 扩展 `MailboxRpc`、`pstack_delegate` 和 `acp_delegate` 的 `mailbox` 参数与返回结构。
4. 扩展原生 `mailbox` 工具与 ACP MCP 工具 schema，更新 Skill 与工具描述。
5. 更新测试、`DESIGN.md`、`README.md` 和 changeset，运行类型检查、单测与格式检查。

## 验证重点

- 默认 `mailbox: true` 的通信对象与现有行为一致。
- 指定 group 后不再连通无 group 兄弟和其他 group 兄弟，但仍连通直接父子与同组成员。
- 子 agent 委派时指定 group 被拒绝；主 agent 可指定并可访问任意本树 group 公告板。
- `directory` 与 `send` 判定一致；被禁止目标不出现在目录中，发送返回 `recipient_unavailable`。
- 公告板支持历史读取、增量拉取、幂等、未读统计、过期清理；不进入 `inbox`，不影响 `pending_count`。
- `resumeSession` 换组失败，`fork` 无 group 权限，ACP pending 状态不能调用公告板。
- `contacts` 表和相关代码完全移除。

## 不在本次范围

- 跨树通信。
- 一个 agent 加入多个 group。
- 运行时加组、退组、换组。
- 公告板评论、回复楼、置顶、删除、全员确认和搜索。
- 默认家庭模式的公告板。
- 子 agent 自行创建或加入 group。
