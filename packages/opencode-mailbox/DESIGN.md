# `@saltfishpr/opencode-mailbox` 设计文档

## 背景与目标

OpenCode 的原生 subagent 和 ACP task 默认只能通过委派器向父会话返回最终结果，平行任务之间没有可寻址的消息通道。`opencode-mailbox` 在不修改 OpenCode 核心的前提下，为委派出去的 Agent 提供可选邮箱。

1. 主 Agent 在委派时通过 `pstack_delegate({ mailbox: true })` 或 `acp_delegate({ mailbox: true })` 决定是否为子任务分配邮箱。未开启的委派保持原有行为。
2. 获得邮箱的 Agent 可以查看自己的地址、发现联系人、向联系人发送消息、读取邮件并确认收信。正文只在收件人调用 `read` 时进入上下文。
3. 邮箱在会话树内隔离。原生 subagent 通过 `toolCtx.sessionID` 识别身份，ACP task 通过独立 Bearer 凭据识别身份，跨树、未授权或已关闭的目标不能收发邮件。
4. 邮件不会自动启动新的模型回合，也不会改变原委派器的完成报告边界。

插件安装后不自动生效。只有委派工具调用方显式传入 `mailbox: true`，并且对应委派器插件完成对接时，子任务才会获得邮箱。未安装 `opencode-mailbox` 时，`pstack_delegate` 和 `acp_delegate` 的 `mailbox: true` 返回明确错误；不传该参数时不需要邮箱插件参与。

## 宿主约束与前置事实

以下行为按 OpenCode v2.6.6 和仓库内 `@opencode/plugin` 2.6.6 类型核实。

| 主题           | OpenCode v2.6.6 行为                                                                                                                       | 对设计的影响                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| 插件间调用     | Server 插件通过 `ctx.rpc.register(Rpc.define(...))` 注册 RPC，其他插件通过 `ctx.rpc(Definition)` 调用，输入输出支持 Zod 等 Standard Schema | 邮箱插件暴露 `MailboxRpc`，`pstack_delegate` 和 `acp_delegate` 通过 plugin RPC 调用，不依赖内部模块导入或进程全局变量 |
| 工具注册范围   | `ctx.tool.transform` 注册的工具对整个位置可见                                                                                              | `mailbox` 静态注册一次；执行时按调用者身份鉴权，未分配邮箱返回 `not_enrolled`                                         |
| Skill 注册     | `ctx.skill.transform` 可注册带路径和内容的 Skill                                                                                           | 插件注册内置 `mailbox` Skill，说明使用方法                                                                            |
| 原生会话指令   | `ctx.session.instructions.entry.put` 可给会话写入静态 session instruction                                                                  | 原生子会话通过 session instruction 获得邮箱地址和 Skill 提示，不改动其他会话前缀                                      |
| 原生子会话创建 | `ctx.session.create` 创建带 `parentID` 的子会话；`ctx.session.get` 返回父会话、项目和目录信息                                              | 邮箱树沿父会话链定位根会话，并绑定项目、目录和根会话                                                                  |
| ACP 会话配置   | ACP client 的 `session/new`、`session/load`、`session/resume` 接受 `mcpServers`，HTTP 配置包含 `url` 和 `headers`                          | ACP task 通过 `mcpServers` 接入插件进程内的 MCP HTTP 端点                                                             |
| 外部进程边界   | OpenCode 插件运行在 OpenCode server 进程内，外部 ACP Agent 不运行插件代码                                                                  | 插件间使用 plugin RPC，外部 ACP Agent 使用 HTTP MCP                                                                   |
| 运行时能力     | 插件运行在 Node.js 22 环境，可使用 `node:http` 和 `node:sqlite`                                                                            | 插件直接监听 loopback 临时端口并提供 SQLite 存储，不需要额外守护进程                                                  |

## 总体架构

```mermaid
flowchart TB
  subgraph Host["OpenCode Server 进程"]
    subgraph Core["OpenCode Core"]
      Parent["父会话"]
      Child["原生子会话"]
    end

    subgraph Plugins["OpenCode 插件运行时"]
      PStack["opencode-pstack<br/>pstack_delegate"]
      ACP["opencode-acp<br/>acp_delegate"]
      Mailbox["opencode-mailbox<br/>src/index.ts"]
      Mailbox --> RPC["MailboxRpc<br/>reserve / activate / release"]
      Mailbox --> Tools["mailbox 工具<br/>内置 mailbox Skill"]
      Mailbox --> Service["MailboxService<br/>ACL / 限额 / 状态机"]
      Mailbox --> MCP["进程内 HTTP MCP server"]
      Service <--> Store[("mailbox.sqlite")]
    end

    Parent --> PStack
    Parent --> ACP
    PStack --> Child
    PStack <--> RPC
    ACP <--> RPC
    Child --> Tools
  end

  subgraph External["OpenCode Server 进程之外"]
    ACPAgent["外部 ACP Agent"]
  end

  ACP <-->|ACP JSON-RPC| ACPAgent
  ACPAgent <-->|MCP HTTP + Bearer| MCP
  MCP --> Service
  Tools --> Service
```

### 模块职责

| 模块                      | 职责                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------ |
| `src/index.ts`            | 插件入口，管理模块级单例 `MailboxService`、每位置注册和引用计数，注册工具、Skill 与 `MailboxRpc` |
| `src/rpc.ts`              | 定义 `MailboxRpc` 的方法、输入输出 schema 和错误 schema                                          |
| `src/service.ts`          | 邮箱分配、身份绑定、联系人维护、邮件操作、MCP 端点生命周期和清理检查                             |
| `src/store.ts`            | SQLite schema、事务、幂等、配额、TTL 清理和消息查询                                              |
| `src/tools.ts`            | 注册模型可见的 `mailbox` 工具和内置 `mailbox` Skill                                              |
| `src/mcp.ts`              | 在插件进程内实现 Streamable HTTP MCP 端点，校验 Bearer 凭据并转发到 `MailboxService`             |
| `skills/mailbox/SKILL.md` | 给 Agent 的操作指引和信任规则                                                                    |

跨包协作：

- `opencode-pstack` 在 `src/delegate.ts` 调用 `MailboxRpc`，在 `pstack_delegate` 的 schema 中增加 `mailbox`，并在创建或恢复子会话后写入静态 session instruction。未开启邮箱时该路径不调用 RPC。
- `opencode-acp` 在 `src/runtime/task-manager.ts` 调用 `MailboxRpc`，在新建 ACP task 时注入 `mcpServers`，在首条 prompt 前追加静态常量块。未开启邮箱时不修改 ACP 会话配置。
- 两个插件通过 workspace 依赖导入 `MailboxRpc` 类型定义，不导入 `MailboxService` 或邮箱内部实现。
- `opencode-mailbox` 不依赖 `opencode-pstack` 或 `opencode-acp`；其他委派器可以复用同一 `MailboxRpc` 接入。

## 核心机制

### 委派接入

原生 subagent 由委派插件在创建或恢复会话后激活邮箱，并在首次 `session.prompt` 前写入静态 session instruction。指令只包含邮箱已启用、地址和加载 `mailbox` Skill 的提示，不包含邮件正文、未读计数或联系人列表。

恢复已有会话时，委派插件传入 `sessionID`。如果同一棵树内仍有未过期的活跃邮箱，插件直接复用原地址与 `constantBlock`，保留联系人和未读邮件。`activateDelegation` 对同一会话的活跃邮箱保持幂等。宿主会去重相同的 session instruction，不产生通知。没有可复用邮箱时，插件分配新邮箱，并写入追加通知告知地址变化。创建、恢复或 prompt 失败时，`releaseDelegation` 只关闭处于 pending 状态的预留。它不会关闭活跃邮箱。

fork 会话不绑定父会话邮箱。插件通过 `session.hook("fork")` 移除继承的 `opencode-mailbox` session instruction。

ACP task 流程：

```mermaid
sequenceDiagram
  participant P as 父 Agent
  participant AD as acp_delegate
  participant MBX as opencode-mailbox
  participant A as 外部 ACP Agent

  P->>AD: acp_delegate({ prompt, mailbox: true })
  AD->>MBX: RPC reserveDelegation
  MBX-->>AD: reservationId, URL, Bearer token, constantBlock
  AD->>A: session/new(mcpServers=[HTTP URL + Authorization])
  A->>MBX: MCP initialize / tools/list
  A-->>AD: ACP sessionId
  AD->>MBX: RPC activateDelegation
  AD->>A: session/prompt，首条追加 constantBlock
  A->>MBX: MCP tools/call
  MBX-->>A: 工具结果
```

`acp_delegate` 只在新建任务时接受 `mailbox: true`。邮箱在 `session/new` 返回前处于 `pending`，MCP 只允许初始化和列出工具，`tools/call` 返回 `mailbox_not_ready`。绑定 ACP session 后邮箱变为 `active`。同一进程内恢复 ACP 会话时沿用原预留与 `mcpServers` 配置；进程重启后不恢复邮箱预留，恢复失败保留 ACP 返回的具体原因。

### 隔离、权限与安全边界

邮箱地址格式为 `mbx:<tree>/<path>`。`<tree>` 是随机树短 ID；`<path>` 从 `root` 开始，子邮箱路径为父路径加别名。别名清洗为小写字母、数字和连字符，重名时追加数字后缀，地址不复用。

```mermaid
flowchart TD
  Tree["树：服务实例 + projectID + 目录 + 根会话"] --> Root["mbx:t7f9/root"]
  Root --> A["mbx:t7f9/root/schema"]
  Root --> B["mbx:t7f9/root/client"]
  A <-->|父子联系人| Root
  B <-->|父子联系人| Root
  A <-.->|激活时建立兄弟联系人| B
```

隔离规则：

- 树由服务实例、`projectID`、目录和根会话 ID 共同决定。不同根会话、项目和目录建立不同的树。
- 每个邮箱绑定一个身份：原生会话绑定 `session_id`，ACP task 绑定 `acp_task_id`、`acp_session_id` 和凭据哈希。
- 邮箱激活时与父邮箱建立双向联系人，并与同父下已激活的兄弟邮箱建立双向联系人。发送前同时检查发件人状态、收件人状态、树是否相同和联系人关系。
- 原生工具只信任 `toolCtx.sessionID`。模型不能通过参数指定 `from`。
- ACP 请求只信任 Bearer 凭据解析出的邮箱。凭据只绑定一个邮箱，SHA-256 哈希保存到 SQLite，不写入日志。
- `inbox`、`read`、`ack`、`close` 只作用于调用者自己的邮箱；`status` 只允许发件人查询自己发出的邮件。
- 目标不存在、跨树、未授权、已关闭和已过期统一返回 `recipient_unavailable` 或 `mailbox_unavailable`，不暴露其他树是否存在。

安全规则：

- MCP HTTP server 只绑定 `127.0.0.1`。带 `Origin` 头的请求返回 `403`，不提供跨域访问。
- 每个 MCP 请求校验 Bearer 凭据。无效或已关闭凭据返回 `401`。pending 凭据只允许 `initialize`、`tools/list`、`ping` 等只读协议方法。
- MCP 请求体按字符串长度限制为 131072 个字符；单封邮件正文上限为 8 KiB。
- 邮件正文附带 `origin: "peer_mail"` 和真实发件地址，作为不可信同伴文本交给模型。正文不能授予权限、修改任务范围或代表用户批准操作。
- 同一 `(sender_id, key)` 且收件人、类型、正文、优先级和确认标志相同的重试返回原回执；上述字段变化返回 `idempotency_conflict`。`reply_to` 不参与幂等比较。
- 服务日志不记录邮件正文、prompt 或 ACP 凭据。

### 邮件协议与投递语义

模型使用静态工具 `mailbox`，通过 `action` 区分操作。工具描述和 Schema 在会话内不变。

| action      | 关键参数                                                            | 行为                                          |
| ----------- | ------------------------------------------------------------------- | --------------------------------------------- |
| `directory` | 无                                                                  | 返回自己的地址、状态和联系人列表              |
| `send`      | `to`, `key`, `body`, `kind`, `priority`, `ack_required`, `reply_to` | 单收件人发信，支持幂等键、线程回复和 hop 计数 |
| `inbox`     | `after_seq`, `limit`                                                | 按收件箱序号返回未确认信封，不返回正文        |
| `read`      | `id`                                                                | 返回发件地址和正文，记录已读但可重复读取      |
| `ack`       | `id`                                                                | 收件人幂等确认，不唤醒发送方                  |
| `status`    | `id`                                                                | 发件人查询投递、已读、确认和过期时间          |
| `nudge`     | `id`                                                                | 返回 `pull_only` 和 `requires_owner_resume`   |
| `close`     | 无                                                                  | 关闭自己的邮箱，返回丢弃的未确认邮件数量      |

投递采用 pull 模式。`send` 成功返回 `queued` 只表示消息已写入 SQLite，正文不会随通知进入模型上下文；`reply_to` 必须引用本人收到的邮件，服务继承 `thread_id` 并把 `hop` 加一。插件不提供广播、群聊、附件、同步问答、自动回复和自动转发。

当前版本不注入步间提示，也不调用 `session.synthetic` 唤醒空闲会话。`nudge` 只返回 `requires_owner_resume`，由拥有委派关系的父级或用户决定是否通过原委派工具恢复会话。

### 状态存储与生命周期

```mermaid
stateDiagram-v2
  [*] --> pending: reserveDelegation 创建预留
  pending --> active: activateDelegation 绑定身份
  pending --> closed: releaseDelegation 或 10 分钟过期
  active --> closed: close / 撤销 / 过期 / 删除
  closed --> [*]
```

SQLite 是唯一事实来源。数据库启用 WAL、`synchronous=FULL`、外键和 5 秒 `busy_timeout`。

| 表             | 内容                                                                            |
| -------------- | ------------------------------------------------------------------------------- |
| `trees`        | 服务实例、项目、目录、根会话和过期时间                                          |
| `mailboxes`    | 地址、路径、状态、会话或 ACP 绑定、凭据哈希、父邮箱、深度、收件箱序号和过期时间 |
| `contacts`     | 邮箱之间的双向联系人关系                                                        |
| `messages`     | 信封、正文、发件人、收件人、序号、线程、幂等键、hop、来源和读写确认时间         |
| `audit_events` | 邮箱创建、预留、激活和关闭事件                                                  |

发送操作在同一个 `BEGIN IMMEDIATE` 事务中完成状态检查、联系人检查、配额检查、幂等检查、序号分配和消息写入。提交成功后才返回回执。

插件在预留、工具调用和凭据检查前执行机会式清理。清理关闭过期的 pending 预留和活跃邮箱，删除过期消息，并移除已关闭邮箱的联系人。

`src/index.ts` 按 Location 注册工具、Skill、fork 清理 hook 和 `MailboxRpc`，用引用计数共享一个 `MailboxService`。最后一个 Location 卸载时关闭 MCP HTTP server 和 SQLite 连接。

## 关键取舍与已知边界

### 设计取舍

- 选择 OpenCode plugin RPC，不采用模块内部导入或 `globalThis` 服务注册表：RPC 是官方插件间接口，提供 schema 校验、结构化错误和注册生命周期，也不要求两个插件共享同一份模块实例。
- 选择插件进程内的 HTTP MCP server，不采用 stdio MCP 子进程加本地 socket 转发：少一个进程和一条转发链路，生命周期与插件一致；外部 ACP Agent 直接访问 loopback 端口。
- 选择 SQLite，不采用纯内存、文件邮箱或 `ctx.storage`：内存无法跨进程和重启保留状态，文件邮箱缺少事务，`ctx.storage` 没有跨记录事务和多键查询。
- 选择 pull 模式和静态工具，不采用步间系统提示或自动唤醒：动态改 system prompt 或工具表会破坏 prompt cache，自动唤醒空闲子会话还可能产生额外完成报告。
- 选择单收件人邮件和受限联系人关系，不提供广播或群发：减少噪音、循环消息和跨树泄露风险。
- 选择公开 `mailbox` 工具并在执行时鉴权，不按会话动态增删工具：工具表在会话内保持稳定，非成员调用得到 `not_enrolled`。

### 已知边界

- 邮箱是纯 pull 模式。空闲子 Agent 或 ACP task 不会因为收到邮件启动新回合；需要继续交互时由父级重新委派或恢复会话。
- 插件进程重启后，ACP task 的运行时凭据和内存预留不会恢复；SQLite 中的邮箱记录按 TTL 清理。
- ACP 恢复会话时使用原凭据，不在进程内轮换 token。
- MCP 端点只绑定 loopback。远程 ACP、跨机任务或无法访问宿主 loopback 的容器默认不支持。
- 数据库和凭据按同一操作系统用户隔离。拥有同一用户文件读写权限的进程不在隔离范围内。
- 当前没有管理 CLI。
- SQLite 使用 Node 内置 `node:sqlite`，当前运行时仍输出实验特性警告。
- 宿主版本耦合：`ctx.rpc.register` 和 `ctx.rpc(Definition)`、`ctx.tool.transform`、`ctx.skill.transform`、`ctx.session.instructions.entry.put`、`ctx.session.create` / `prompt` / `get`、ACP `mcpServers` 的 HTTP 配置格式。升级 OpenCode 或 ACP SDK 时需要复核这些接口。
