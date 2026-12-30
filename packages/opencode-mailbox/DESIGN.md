# `@saltfishpr/opencode-mailbox` 设计文档

## 背景与目标

OpenCode 的原生 subagent 和外部 ACP task 默认只能通过委派器向父会话返回最终结果，平行子任务之间没有可寻址的消息通道。`opencode-mailbox` 在不修改 OpenCode 核心的前提下，为委派出去的 Agent 提供会话树内隔离的可选邮箱、显式通信小组和组内公告板。

插件安装后不自动生效，只有委派调用方显式传入 `mailbox: true` 或 `mailbox: { group: "<name>" }` 时才参与。目标服务器未安装或未加载本插件（`rpc.unavailable`）时，委派器记录并返回告警后继续无邮箱委派；其他预留错误（如配额、深度、group 权限或 MCP 端点不可用）直接返回错误中断委派。

## 宿主约束与前置事实

以下行为按 OpenCode v2.7.0 与 `@opencode/plugin` 2.7.0 类型核实。

| 主题                     | OpenCode v2.7.0 行为                                                                                                                                                                | 对设计的影响                                                                                                                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 插件间调用与外部进程边界 | Server 插件通过 `ctx.rpc.register` / `ctx.rpc(Definition)` 交互；外部 ACP Agent 运行在 Server 进程外，不执行插件代码。                                                              | 插件间协作走 `MailboxRpc`，不依赖内部模块导入或跨插件全局变量；外部 ACP Agent 走进程内 loopback HTTP MCP。                                                                 |
| 多 Location 与模块副本   | Server 按 Location 执行 `setup`，同一进程可能加载多份模块副本。                                                                                                                     | 通过 `globalThis` 上的版本化 `Symbol.for` 与引用计数共享单个 `MailboxService`，最后一个 Location 卸载时关闭 MCP HTTP Server 和 SQLite 连接。                               |
| 工具与 Skill 可见性      | `ctx.tool.transform` 对整个 Location 可见；v2.7.0 起磁盘与 MCP Skill 早于外部插件加载。                                                                                             | `mailbox` 工具静态注册一次，执行期按身份鉴权（未注册返回 `not_enrolled`）。检测到已有同名 `mailbox` Skill 时跳过内置注册以保留覆盖，静态常量块仍引导加载 `mailbox` Skill。 |
| 会话指令与谱系           | `ctx.session.instructions.entry.put` 对相同内容去重且不发通知；`session.hook("fork")` 与 `instructions.entry.remove` 可清理分叉继承指令；`session.get` 提供父会话、项目和目录信息。 | 原生子会话用静态 session instruction 注入邮箱地址，恢复时幂等写入不扰动缓存；fork 时移除继承指令；沿 `parentID` 链定位根会话界定邮箱树。                                   |
| 运行时能力               | 插件运行在 Node.js 22 环境，可使用 `node:http` 和 `node:sqlite`。                                                                                                                   | 直接监听 loopback 临时端口并使用内置 SQLite 存储，不需要外部守护进程。                                                                                                     |

## 总体架构与跨包边界

```mermaid
flowchart TB
  subgraph Host["OpenCode Server 进程"]
    subgraph Core["OpenCode Core"]
      Parent["父会话"]
      Child["原生子会话"]
    end

    subgraph Plugins["OpenCode 插件运行时"]
      Delegators["委派插件\nopencode-pstack / opencode-acp"]
      Mailbox["opencode-mailbox\nMailboxRpc / mailbox 工具 / MailboxService / 本地 HTTP MCP"]
      Store[("mailbox.sqlite")]
      Mailbox <--> Store
    end

    Parent --> Delegators
    Delegators --> Child
    Delegators <-->|MailboxRpc| Mailbox
    Child -->|mailbox 工具| Mailbox
  end

  subgraph External["OpenCode Server 进程之外"]
    ACPAgent["外部 ACP Agent"]
  end

  Delegators <-->|ACP JSON-RPC| ACPAgent
  ACPAgent <-->|MCP HTTP + Bearer| Mailbox
```

跨包边界：委派插件只通过工作区依赖导入 `@saltfishpr/opencode-mailbox/rpc` 导出的定义与类型，不导入 `MailboxService` 或内部实现；`opencode-mailbox` 不反向依赖任何委派器，新委派器可以复用同一 `MailboxRpc` 接入。

## 核心机制

### 委派接入与生命周期

```mermaid
stateDiagram-v2
  [*] --> active: 首次按需创建根（父）邮箱
  [*] --> pending: reserveSession（未复用）/ reserveMcp
  pending --> active: activateSession / activateMcp
  pending --> closed: releaseMailbox / 启动失败 / 10 分钟过期 / 树过期
  active --> active: reserveSession 复用 / 重复激活 / 收信刷新 TTL
  active --> closed: close / 取代旧绑定 / 过期 / 树过期
  closed --> [*]
```

- **原生 subagent**：委派器在创建或恢复子会话后激活邮箱，并在首次 prompt 前写入只含邮箱地址、所属 group（如有）与加载 `mailbox` Skill 提示的静态 session instruction（不含邮件正文、未读计数或联系人列表），避免破坏 prompt cache。恢复已有会话时，若同一棵树内存在未过期且父邮箱仍为 `active` 的活跃邮箱，且未传入不同的 `group`（传入不同 `group` 时返回 `group_mismatch`），直接复用原地址、`group` 与 `constantBlock`，刷新 TTL，保留未读邮件与公告已读回执；否则分配新邮箱，并在激活新邮箱时自动关闭该会话的旧活跃邮箱。`activateSession` 对同一会话幂等，并拒绝覆盖已绑定到其他会话的活跃邮箱。fork 会话不绑定父邮箱，`fork` hook 会清除继承的邮箱指令。
- **外部 ACP task**：仅在新建任务时接受 `mailbox: true` 或 `mailbox: { group }`；追问已有任务时不会启用新邮箱或更换 `group`，并返回告警。预留阶段返回本地 HTTP MCP 配置与静态常量块（含所属 group 与可用动作），委派器将 MCP 配置随 `session/new` 传入，激活后再把静态常量块前置拼接到首条 prompt 中。激活前邮箱处于 `pending` 状态，MCP 放行初始化、心跳及只读列表类协议方法，但 `tools/call` 返回 `mailbox_not_ready`；激活后才放行工具调用，`acp.task` 与 `acp.session` 仅作为非鉴权外部引用记录。进程内恢复 ACP 会话沿用原凭据、不轮换 token；进程重启后不恢复预留。
- **回滚不变量**：`releaseMailbox` **只关闭处于 `pending` 状态的邮箱，绝不关闭 `active` 邮箱**，确保创建、恢复或 prompt 失败时的统一回滚路径不会误关已激活或复用的活跃邮箱。任何路径关闭 `pending` 邮箱（启动失败、`releaseMailbox` 或 TTL 过期）都会回收该预留新建且无历史帖子的空 group。

### 隔离、鉴权与安全边界

- **树范围与联系人拓扑**：树由服务实例、`projectID`、目录与根会话 ID 派生的不透明 `scope_key` 界定，同一 `scope_key` 同时至多存在一棵活跃树；树按 24 小时 idle TTL 过期并级联关闭其邮箱、清理 `groups` / `board_posts` / `board_receipts`。邮箱地址形如 `mbx:<tree>/<path>`，全历史唯一，关闭后不复用；激活时校验父邮箱仍为 `active`。通信关系不落表物化，由 `resolveContactRelation` 在 `directory` 和 `send` 查询时实时判定：同树且双方 `active` 未过期时，直接父子、同属一个显式 `group`、或双方均无 `group` 且同父（默认兄弟）可通信；显式 `group` 会替换默认兄弟关系，一个邮箱最多属于一个 `group`，不提供跨树寻址、广播或群发。
- **Group 权限与公告板**：每个显式 `group` 自带一块 append-only 公告板，支持 `post` / `board` / `read(post_)`，不进入 `inbox`，不占用单邮箱未确认邮件配额，也不自动唤醒会话。新成员可读取历史帖子，作者关闭邮箱或过期后历史帖子保留。group 名称按小写字母、数字和连字符规范化，长度上限 32，单树上限 8，同名复用、首次隐式创建；`group` 归属在预留时确定，生命周期内不可换组，`resumeSession` 传入不同 `group` 返回 `group_mismatch`。只有经宿主会话链确认为本树根会话（`isConfirmedRoot`；父链无法读取或确认时 fail-closed 返回 `group_forbidden`）的邮箱标记 `is_root = 1`，可在委派时指定 `group` 并跨 group 读写本树公告板，但不会因此成为该组成员点对点联系人；非根子会话即使再委派子任务而获得 `depth = 0` 邮箱（`is_root = 0`），也不能指定 `group` 或访问其他 group 的公告板。pending 邮箱不可见也不可访问公告板；活跃邮箱正常关闭或过期后退出 `group`。
- **身份锚点与存储解耦**：持久化层不保存宿主产品字段，只记录通用 `auth_mode`（`principal` 或 `credential`）、可选 `group_id` 与 `is_root`。原生工具只信任 `toolCtx.sessionID` 派生的不可逆 `ownerKey`，模型不能通过参数指定 `from`；外部 MCP 只信任单邮箱 Bearer 凭据的 SHA-256 哈希，邮箱关闭或过期时立即撤销。外部关联引用（`role='ref'`）不参与鉴权，并拒绝保留前缀 `opencode.` 以防止伪造宿主鉴权绑定。
- **越权与防探测**：`directory`、`inbox`、`read(msg_)`、`ack`、`close` 只作用于调用者自己的邮箱；`status` 与 `nudge` 只允许发件人操作自己发出的邮件；`post`、`board`、`read(post_)` 按所属 `group` 或根会话身份鉴权。目标不存在、跨树、未授权、已关闭、已过期或不满足可达关系统一折叠为 `recipient_unavailable` 或 `mailbox_unavailable`；无权限或不存在的 group 返回 `group_unavailable`（默认模式省略 `group` 返回 `no_group`）；不可访问或已过期的帖子返回 `post_unavailable`。
- **传输与 Prompt Injection 防线**：MCP HTTP Server 只绑定 `127.0.0.1`，拒绝任何携带 `Origin` 请求头的访问以防跨源调用。每个 MCP 请求校验 Bearer 凭据，JSON-RPC batch 后续项逐项重新认证，执行层也会重读邮箱与树状态。邮件正文与公告正文只在调用 `read` 时进入模型上下文，并附带 `origin: "peer_mail"` / `origin: "peer_board"`、不可信同伴文本标记与真实发件地址，不能用于授予权限、修改任务范围或代替用户批准操作。审计事件与诊断快照均不记录正文、prompt 或凭据哈希。

### 私信提醒、幂等与事务持久化

回复与普通私信共用发送事务。确认收件人可达后先检查幂等键，已投递的回复即使原信已清理也可取回原回执。仅创建新回复时才查询原信，校验有效期与通信双方，并从原信推导线程和回复深度。

`send` 落库后返回 `queued`。原生父子会话在 `session.hook("experimental.step")` 中按活跃身份绑定查找邮箱，按邮箱 ID 在共享 Store 内存中记录已检查的最大 `seq`。新增且未读、未确认、未过期的私信（含回复）合并为一条合成消息，通过 `event.messages` 追加到会话历史，标记 `metadata.source = "mailbox"`。提醒只披露总数和高优先级数量，不改变回执或 TTL。Store 重建后未读私信可能再次提醒。ACP 收件人和公告板仍按需拉取。

`nudge` 只返回 `requires_owner_resume`，由拥有委派关系的父级或用户决定是否恢复会话。`status` 向发件人返回已读与确认的布尔状态及创建与过期时间。`send` 与 `post` 均必填 `title`（最多 120 字符）与 `body`（最多 8 KiB UTF-8），`inbox` 信封、`read` 与 `status` 返回私信标题。

同一 `(sender_id, key)` 在收件人、标题、类型、正文、优先级、确认标志和 `reply_to` 一致时返回原回执，不一致则返回幂等冲突。同一 `(author_id, key)` 的未过期公告在 group、标题、类型、优先级、正文一致时返回原回执，不一致返回 `idempotency_conflict`；已过期公告不再命中幂等，同键重试会清理过期记录并创建新帖。`send` 在校验 `reply_to`、幂等冲突或标题长度前先校验可达关系，避免探测跨树或跨组活跃邮箱是否存在。回复邮件必须引用本人收到的邮件并发给原发件人，服务端继承线程并递增 hop 计数。

SQLite 是唯一事实来源。发信与发帖均在单个 `BEGIN IMMEDIATE` 事务内重读调用者、目标或 group 与 `next_seq`，原子完成状态、过期、可达性/成员、配额、幂等校验与序号分配。树按 24 小时 idle TTL 过期并级联关闭其下全部邮箱，同步撤销绑定与凭据并删除该树的 `groups` / `board_posts` / `board_receipts`。插件在预留和诊断检查时执行全量清理，在工具调用与凭据认证时按节流间隔清理并内联校验目标与所属树过期；清理同时删除过期私信与过期公告。检测到旧 schema（当前 `user_version = 6`）时**直接 drop 旧表按新 DDL 重建，不做旧数据迁移**。

## 关键取舍与已知边界

### 设计取舍

- **使用 OpenCode plugin RPC，而不是模块内部导入或跨插件 `globalThis` 注册表**：RPC 是官方插件间接口，提供 schema 校验、结构化错误和注册生命周期，也不要求调用双方共享同一份模块副本。
- **使用进程内 loopback HTTP MCP，而不是 stdio MCP 子进程加本地转发**：减少一层子进程和转发链路，生命周期与插件一致。
- **使用内置 SQLite，而不是纯内存、文件邮箱或 `ctx.storage`**：纯内存无法跨重启保留状态，文件邮箱缺少事务，`ctx.storage` 不支持跨记录事务与多键查询。
- **按需提醒**：在自然执行步骤的末尾追加消息，保持已有请求的消息前缀不变。查询失败时跳过提醒，避免阻断模型调用。
- **只支持单收件人私信和显式 group 公告板，不提供广播或群发**：公告板采用 append-only 共享流，单组有效帖子上限 64，发帖共享单发件人每分钟 12 次和单树每天 256 次配额，控制上下文噪音、循环消息和跨树泄露风险。
- **静态公开 `mailbox` 工具并在执行期鉴权，不按会话动态增删工具**：保持会话内工具表稳定，非成员调用直接返回 `not_enrolled`。

### 已知边界

- 收信不会自动开启新回合。空闲原生会话在恢复后才能看到提醒。
- 插件进程重启后，进程内 HTTP MCP 的临时端口会变化，委派方未持久化的明文 Bearer 凭据与预留引用也不会恢复；SQLite 中的旧记录按 TTL 清理。
- 进程内恢复 ACP 会话沿用原凭据，不轮换 token。
- MCP 端点仅绑定 loopback，不支持远程 ACP、跨机任务或无法访问宿主 loopback 的容器。
- 数据库与凭据按同一操作系统用户隔离，不防御拥有同一用户文件读写权限的本地进程；当前不提供管理 CLI；Node 22 内置 `node:sqlite` 仍会输出实验特性警告。
- 固定 `OPENCODE_MAILBOX_SERVICE_KEY` 且仓库触发宿主 Git `projectID` 归一化迁移时，升级后同一根会话会新建树，旧树未过期记录按 TTL 清理，不并入新树。
- **宿主升级复核清单**：升级 OpenCode 或 ACP SDK 时需复核 `ctx.rpc.register`、`ctx.rpc(Definition)`、`ctx.tool.transform`、`ctx.skill.transform`、`ctx.session.hook("fork")`、`ctx.session.hook("experimental.step")`、`ctx.session.instructions.entry.put` / `remove`、`ctx.session.get` 以及 ACP `mcpServers` 的 HTTP 配置格式。
