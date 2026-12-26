# `@saltfishpr/opencode-acp` 设计文档

## 背景与目标

OpenCode 主会话负责与用户对话，外部 ACP Agent 在 OpenCode Server 上执行委派任务。插件把两者关联起来，但不把外部 Agent 当成 OpenCode 子会话。调用方可以依赖以下行为：

1. 主会话委派后得到 `task_id`，不必等待 Agent 完成。结果送回发起委派的会话；该会话可以用同一 `task_id` 追问，或中断正在执行的轮次并转向新指令。其他会话不能接管这个任务。
2. Agent 请求权限时，原 OpenCode 会话的权限规则仍然有效；需要用户决定时，审批出现在该会话。等待审批的任务仍可停止，停止一个任务不会连带拒绝其他任务的审批。
3. Desktop 的 Composer Pill 显示当前会话正在运行或等待审批的任务。任务面板可以查看时间线；即使 Agent 无法提供历史，已保存的任务摘要仍可查看。

插件只支持 OpenCode Desktop。只有能确认身份的主会话才获得 ACP 工具；子会话或身份未知的会话不能委派。目标 Agent 必须已启用，且其程序能在所选 Server 上启动。没有启用的 Agent 时，主会话仍可查询配置，工具说明提示没有可用 Agent。Server 离线或不兼容时，Desktop 显示相应状态，不把操作转到另一台 Server。

## 宿主约束与前置事实

核对基线为 OpenCode Desktop **v2.6.6**。包 README 声明最低版本，`package.json` 引用的 `@opencode/plugin` 和 `@opencode/client` 在仓库 catalog 中均锁定为 `2.6.6`。GUI manifest 的 `contract = "1.22"` 是 Desktop 插件契约版本，不是宿主版本。

| 主题            | OpenCode v2.6.6 行为                                                                                                                                          | 对设计的影响                                                                                                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Location 与存储 | Server 按 Location 调用 `setup`，同一进程可能加载多份插件模块；同一插件的 `ctx.storage` 跨 Location 共享。                                                    | 服务器配置和写队列放在进程级 `AcpServer` 中；进程池、审批与任务句柄留在对应的 Location。                                                                                                                                 |
| 会话与工具      | `ctx.session.get` 提供 `parentID`，`context`、`compaction`、`generate` hook 可以修改本次模型请求的工具。读取 `toolCtx.signal` 即选择宿主的协作停止语义。      | 按会话筛选工具，在执行入口再次核验；后台轮次使用自己的取消信号，不沿用委派工具调用的信号。                                                                                                                               |
| 任务提示与结果  | `session.instructions.entry` 支持按键更新会话指令，写入会生成系统更新消息；`session.synthetic` 可以用 `delivery: "steer"` 投递结果，并单独指定是否 `resume`。 | ACP 任务列表以只追加的每步合成上下文投递，任务状态变化不改写会话指令，避免破坏提示缓存；旧的 `acp-tasks` 指令项会被移除，压缩完成后重新投递快照，fork 后清除继承的上下文。手动停止的结果仍可送达，但不因该通知唤醒会话。 |
| 原生审批与事件  | `permission.assert` 按会话规则裁决，必要时等待用户；`permission.asked` 提供宿主请求 ID 和 `source`。审批和删除事件可能没有 `location`。                       | 以每个请求独立的 `source.messageID` 匹配审批。不能一律丢弃无 Location 事件；无 Location 的删除事件只清理本目录对应的任务记录。                                                                                           |
| GUI RPC         | Desktop 通过 `Server.RpcAsync` 指定服务器与目录，通过 `Server.OnEvent` 接收 `rpc.<id>.<event>` 事件。                                                         | GUI 只声明 `server-rpc`，使用 `acp` RPC 获取快照、提交修改和接收增量；不直接访问服务器存储或 Agent 进程。                                                                                                                |

## 总体架构

```mermaid
flowchart LR
  GUI["OpenCode Desktop<br/>设置、Composer Pill、任务面板"]
  subgraph Server["OpenCode Server 进程"]
    Host["OpenCode 主会话与原生审批"]
    Config["AcpServer<br/>服务器配置与写队列"]
    Store[("插件存储<br/>配置与任务索引")]
    subgraph Location["每个 Location"]
      Entry["AcpLocation<br/>工具、hook 与 AcpRpc"]
      Tasks["TaskManager<br/>任务、轮次与时间线发布"]
      Bridge["PermissionBridge"]
      Pool["AcpClientPool / AcpClient"]
    end
    Peers["可选插件<br/>opencode-browser / opencode-mailbox"]
  end
  Agent["同机的 ACP Agent 子进程"]
  GUI <-->|RPC 与事件| Entry
  Host -->|委派| Entry
  Entry --> Config --> Store
  Entry --> Tasks --> Store
  Tasks -->|结果回注| Host
  Tasks --> Pool
  Pool <-->|ACP v1 · stdio| Agent
  Pool -->|权限反向请求| Bridge --> Host
  Tasks <-->|预留与绑定 RPC| Peers
  Agent -->|已注入的 HTTP MCP| Peers
```

### 模块职责

| 模块                                                                                       | 职责                                                                                                    |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `src/index.ts`、`src/server.ts`、`src/config.ts`                                           | 通过 `globalThis` 上的版本化 `Symbol.for` 共享服务器实例，校验、保存并分发已提交的配置。                |
| `src/location.ts`、`src/runtime/tools.ts`                                                  | 把工具、RPC、会话 hook 和宿主事件订阅绑定到 Location；初始化失败或卸载时释放注册与运行时资源。          |
| `src/runtime/task-manager.ts`、`src/runtime/task-store.ts`                                 | 前者管理活跃任务、会话绑定与结果投递；后者只保存可在重启后读取的任务索引。                              |
| `src/runtime/client-pool.ts`、`src/runtime/catalog.ts`、`src/runtime/permission-bridge.ts` | 复用当前目录下的 Agent 进程，按需探测能力，并将反向权限请求交给所属 OpenCode 会话。                     |
| `src/acp/`、`src/runtime/timeline-publisher.ts`                                            | ACP 客户端维护协议会话与时间线；发布器把时间线变化转换为 Desktop 可消费的有序增量。                     |
| `src/runtime/adapters/`                                                                    | 按 Agent 匹配的可插拔适配层，把 Agent 特有的时间线内容转换为标准 ACP 表示。                             |
| `src/rpc.ts`、`gui/`                                                                       | `AcpRpc` 定义设置、任务与时间线的传输契约；Desktop 设置页按 Server 读写，任务视图按 OpenCode 会话路由。 |

### 跨包协作边界

`TaskManager` 只导入两个包的 `./rpc` 定义，通过 `ctx.rpc` 请求服务。ACP 负责把返回的 HTTP MCP 配置交给 Agent；端点、访问凭据的校验及实际工具执行归提供方。依赖包存在，不代表所选 Server 的 Location 已注册对应 RPC。

| 对接方                             | 触发条件与绑定对象                                                                                                                                                                                      | 不可用时的行为                                                                                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `opencode-browser`（`BrowserRpc`） | 新建或恢复 ACP 会话时，仅对声明 `mcpCapabilities.http` 的 Agent 请求预留。根会话已附着浏览器时，将 MCP 配置随会话请求传入，取得 ACP 会话 ID 后激活。预留绑定到活跃的 ACP 会话，跨轮次复用，解绑时释放。 | Agent 不支持 HTTP、RPC 未注册或返回 `available: false` 时静默跳过。其他预留异常记录警告，仍继续委派；激活异常也不使任务失败。                                                                          |
| `opencode-mailbox`（`MailboxRpc`） | 新任务显式请求 `mailbox: true` 才预留邮箱。ACP 传入 MCP 配置，将 `task_id` 和 ACP 会话 ID 绑定到预留，并在首条 prompt 附上邮箱说明。已有任务没有邮箱时，追问中的邮箱请求会被忽略，并返回警告。          | 插件未加载时，ACP 忽略邮箱请求，返回警告并继续无邮箱委派。其他预留错误会拒绝委派；Agent 不支持 HTTP MCP 或绑定失败则不发送首条 prompt。任务索引不保存邮箱预留或凭据，Server 重启后无法据此重建原绑定。 |

## 核心机制

### 任务归属与生命周期

`task_id` 标识一个 ACP 任务，`acpSessionId` 标识 Agent 管理的协议会话。任务在 Agent 启动前就可以有 ID，只有建立 ACP 会话后才有后者。追问、停止和查看详情均匹配所属 OpenCode 会话；追问已绑定的任务不能更换 Agent。任务活动期间出现待批请求时，状态在 `running` 与 `waiting_permission` 间切换。

每个任务同一时间只执行一轮 prompt。运行中收到追问时，运行时撤销本轮审批并中断本轮；中断期间到达的追问按顺序合并到下一轮，不给主会话投递中间轮次的取消通知。用户停止、会话迁移或删除、Location 卸载均优先于排队的转向。

| 生命周期边界                   | 保留或清理的状态                                                                                                                                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 轮次结束                       | 将完成、失败或取消状态写入 `acp/task/<opencodeSessionId>/<taskId>`。正常投递时，只把本轮 Agent 回复或错误回注给主会话。超长结果在 Server 临时文件中保留全文，回注预览；文件写入失败时只回注截断内容和提示。 |
| OpenCode 会话 fork、迁移或删除 | fork 不复制任务归属。迁往其他目录时，旧 Location 停止本地任务、解除会话绑定，保留共享索引，不投递停止通知。删除会话时取消审批、移除任务索引，Agent 支持关闭时请求关闭 ACP 会话。                            |
| Location 卸载或 Server 重启    | 正常卸载时将活跃任务标为 `cancelled`，不再回注结果。异常退出后按需读取任务索引，若记录仍为活跃但没有本地运行句柄，则纠正为 `cancelled`，不重跑旧 prompt。                                                   |

### 子进程与权限桥接

每个 Location 按 Agent ID 和启动配置复用 `AcpClient`。一个客户端对应一个子进程和一条 NDJSON 连接，可以承载多个 ACP 会话。启动命令不经 shell，工作目录取 Location；子进程继承 Server 环境，再叠加 Agent 配置。命令、参数或环境改变，以及 Agent 停用或移除时，旧客户端退出可分配的池，待其不再有活跃或加载中的会话后释放。

`session/request_permission` 按 ACP 会话 ID 路由；ACP 子会话可沿父链找到任务的处理器。桥接器用 `acp.<agent>.<kind>` 和请求涉及的资源调用宿主审批。每次请求分配独立的 `source.messageID`，避免同一宿主消息下的拒绝影响兄弟任务或原生工具。只有 Agent 提供 `allow_always` 时才向宿主传入可保存的授权范围。宿主的允许或拒绝只映射到 Agent 提供的同类选项，优先单次；无匹配选项或无任务处理器时返回 `cancelled`。

取消不必等宿主审批框生成：先结束 ACP 一侧的等待，再按已知请求 ID 向宿主发送拒绝。若取消先于 `permission.asked`，桥接器短期保留消息 ID，通过迟到事件或有限次数的 `permission.list` 查找并撤回对应请求。宿主清理失败不会改成允许。

### 时间线与历史恢复

任务索引保存状态、ACP 会话 ID 和已知用量等摘要，不存完整时间线。活跃时由 `AcpSession` 根据协议更新分别维护会话快照与有序时间线。读取本地快照无需询问 Agent；内存历史缺失时，查看详情要求原 Agent 仍已启用且支持 `session/load`。加载失败时返回任务摘要和原因。追问优先复用活跃会话，其次加载原会话；符合回退条件时可用 `session/resume` 续聊，但不能把它当作完整历史回放。

GUI 获取快照期间暂存增量。服务端用 `epoch` 区分不同会话绑定，在同一 `epoch` 内用 `baseRevision` 和 `revision` 衔接快照与增量。发布器可合并连续的纯文本增量，遇到结构变更则先发送已缓存的文本。GUI 忽略快照已覆盖的版本，遇到版本缺口或找不到增量目标时重新取快照，不拼接不完整的时间线。

公共运行时只处理标准 ACP 时间线。ACP 协议已有原生图片内容块，但部分 Agent 会把本地图片降级为文本占位或文件链接。这类兼容逻辑放在按 Agent 匹配的适配器中，不进入公共运行时。未匹配适配器时，时间线保持原始协议数据，也不读取本地文件。

适配器优先按协议声明的 Agent 身份匹配，其次按配置的启动命令，最后在缺少前两类信息时回退到 Agent ID。一个会话只使用一个适配器。同一会话内的快照和增量必须经过同一投影结果。适配器投影失败时保留原始内容，日志不记录路径或内容。

适配器可以把工具调用引用的本地图片转换为标准图片内容块。图片读取只用于时间线展示，不写入任务索引，也不改变 RPC 契约和 GUI 渲染。读取只接受 Agent 明确引用且符合大小、格式和数量限制的本地文件。失败或超限时保留原始文本。缓存只保留成功结果，避免同一会话重复读取。

协议层不变量见 [ACP 子模块指南](./src/acp/AGENTS.md)；字段映射与更新语义见[协议专题](./src/acp/docs/protocol-semantics.md)，回放隔离与事件顺序见[时间线专题](./src/acp/docs/timeline-and-replay.md)。

### 服务器配置与 GUI RPC

同一 Server 的 Location 共用 `acp/settings`。写入者提交所见的 `revision`；`AcpServer` 在同一队列内比较版本并写入存储。版本冲突返回当前配置视图，持久化成功后才更新内存并通知各 Location 失效探测缓存、调整进程池。设置视图只返回 `envKeys`，不回显已保存的环境变量值。

设置页以选中的 Server 为目标；任务列表、详情与停止操作使用任务所在会话的 Server 和目录。窗口可以跟踪多个会话的轻量摘要，但一次只维护一个详情时间线。重连后重新取快照；只读 RPC 遇到 `rpc.unavailable` 可有限重试，保存设置和停止任务不会自动重发，避免重复执行已生效的操作。

## 关键取舍与已知边界

### 设计取舍

- 插件只持久化任务索引，会话历史由 ACP Agent 保管。主会话即使失去 Agent 连接，仍能知道委派过哪些任务；代价是插件不能独立提供历史归档。
- 将子进程绑定到 Location 和 Agent，而非每轮执行完就销毁。这样探测和追问可以复用连接；停用配置阻止新的委派和追问，但不等同于强杀已有进程。

### 已知边界

- 会话归属未知、审批无法路由、Agent 没有对应权限选项时均按 fail-closed 处理。原生审批只覆盖 Agent 主动发出的反向请求。插件不向 Agent 提供宿主文件或终端处理器，也不限制子进程自身在操作系统权限内的文件与网络访问。
- 宿主升级时应优先复核 `parentID` 和会话 hook 的工具可见性、审批 `source` 的关联语义、无 Location 事件的路由，以及 `session.synthetic` 的投递与唤醒行为。它们分别决定谁能委派、停止会撤回哪条审批，以及结果会不会送错会话或意外触发新一轮对话。
