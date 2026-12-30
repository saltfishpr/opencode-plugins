# `@saltfishpr/opencode-acp` 设计文档

## 背景与目标

OpenCode 主会话负责与用户对话，外部 ACP Agent 作为同机子进程在 OpenCode Server 上执行委派任务。本插件把两者关联起来，但不把外部 Agent 当作 OpenCode 子会话，从而让主会话在保留自身权限规则和审批界面的同时异步委派、追问或转向外部 Agent。

插件只支持 OpenCode Desktop。确认会话是子会话后，插件会从模型工具表中移除 `acp_agents` 和 `acp_delegate`；如果瞬时无法读取会话信息，则保留当前工具表避免请求头工具表抖动，但工具执行入口仍严格校验主会话身份（fail-closed）。

## 宿主约束与前置事实

以下行为按 OpenCode Desktop v2.7.0 核实。`gui/plugin.toml` 保持 `contract = "1.22"`，这是 Desktop 插件契约版本而非宿主版本，且本插件不依赖 1.23 的音视频 API。

| 主题                       | OpenCode v2.7.0 行为                                                                                                                                                                      | 对设计的影响                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Location 与存储            | Server 按 Location 调用 `setup`，同一进程可能加载多份插件模块；同一插件的 `ctx.storage` 跨 Location 共享。                                                                                | 服务器配置与写队列放在通过版本化 `Symbol.for` 挂在 `globalThis` 上的 `AcpServer`（日志级别同样跨副本共享）；进程池、审批与任务句柄归属各自 Location。                                                                                                                                                                                                                                                                       |
| 工具表与协作停止           | `ctx.session.get` 提供 `parentID`，`context` / `compaction` / `generate` hook 可修改当次请求的工具表；读取 `toolCtx.signal` 即 opt-in 宿主的协作停止语义。                                | 子会话剔除 ACP 工具，执行入口再校验一次主会话身份；工具说明保持静态，启用 Agent 列表通过 `acp_agents` 按需查询，配置变更不改写请求头工具表。`acp_delegate` 刻意不触碰 `toolCtx.signal`，后台轮次使用独立取消信号。                                                                                                                                                                                                          |
| 上下文注入与结果投递       | 写入 `session.instructions.entry` 会生成系统更新消息破坏前缀缓存；`experimental.step` 可在每步前追加不唤醒会话的合成上下文；`session.synthetic` 的 `delivery: "steer"` 与 `resume` 解耦。 | 任务状态改为通过 `experimental.step` 只追加合成上下文，并清理旧版 `acp-tasks` 指令项。`compaction` 同步标记后，下一步比对 `session.context` 最新已完成压缩 ID 与基线决定是否重发快照。`fork` 清空上下文状态并投递固定 ID 的持久化合成通知（`resume: false`）；会话迁移时各 Location 清除状态，下一步按共享索引重算快照。任务结果通过 `session.synthetic` 一次性投递，手动停止仍送达但 `resume: false`，不因此唤醒空闲会话。 |
| 原生审批与无 Location 事件 | `permission.assert` 按会话规则裁决并在需要时等待用户；`permission.asked` 提供宿主请求 ID 和 `source`；审批与删除事件可能不带 `location`。                                                 | 每次审批分配独立的 `source.messageID`，避免拒绝一次审批时连带取消兄弟任务或原生工具。无 `location` 事件不能一律丢弃，无 Location 的删除事件只清理本目录的任务记录。                                                                                                                                                                                                                                                         |
| GUI RPC 与权限             | Desktop 通过 `Server.RpcAsync` 指定服务器与目录，经 `Server.OnEvent` 接收增量事件。                                                                                                       | GUI 只声明 `server-rpc`，不直接访问服务器存储或 Agent 子进程。                                                                                                                                                                                                                                                                                                                                                              |

## 总体架构与跨包协作

```mermaid
flowchart LR
  GUI["OpenCode Desktop\n设置、Composer Pill、任务面板"]
  subgraph Server["OpenCode Server 进程"]
    Host["OpenCode 主会话与原生审批"]
    Config["AcpServer\n共享配置与写队列"]
    Store[("ctx.storage\n配置与任务索引")]
    subgraph Location["每个 Location"]
      Entry["AcpLocation\n工具、hook 与 AcpRpc"]
      Tasks["TaskManager\n任务、轮次与时间线发布"]
      Bridge["PermissionBridge"]
      Pool["AcpClientPool / AcpClient"]
      Peers["可选插件（同 Location）\nopencode-browser / opencode-mailbox"]
    end
  end
  Agent["同机 ACP Agent 子进程"]

  GUI <-->|AcpRpc 与增量事件| Entry
  Host -->|委派| Entry
  Entry --> Config --> Store
  Entry --> Tasks --> Store
  Tasks -->|结果回注| Host
  Tasks --> Pool
  Pool <-->|ACP v1 · stdio| Agent
  Pool -->|权限反向请求| Tasks --> Bridge --> Host
  Host -.->|permission.asked| Entry -.-> Bridge
  Tasks <-->|预留与绑定 RPC| Peers
  Agent -->|已注入的 HTTP MCP| Peers
```

跨包集成边界：`TaskManager` 只导入两个可选包的 `./rpc` 定义，经 `ctx.rpc` 协作，不导入其内部模块。ACP 只负责把返回的 HTTP MCP 配置传给 Agent，端点鉴权与工具执行归提供方。依赖包存在不代表目标 Server 的对应 Location 已注册 RPC：

| 对接方                             | 触发条件与绑定生命周期                                                                                                                                                                                                                                                                                                                                                   | 不可用或异常时的行为                                                                                                                                                                                                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `opencode-browser`（`BrowserRpc`） | 新建或恢复 ACP 会话时，仅对声明 `mcpCapabilities.http` 的 Agent 发起预留。根会话已附着浏览器时将 MCP 配置随会话请求传入，拿到 ACP 会话 ID 后激活。预留绑定到活跃 ACP 会话并跨轮次复用，解绑时释放。                                                                                                                                                                      | Agent 不支持 HTTP、RPC 未注册或返回 `available: false` 时静默跳过；其他预留或激活异常只记警告，不阻断委派。                                                                                                                                                                                                        |
| `opencode-mailbox`（`MailboxRpc`） | 新任务显式请求 `mailbox: true` 或 `mailbox: { group }` 时调用 `reserveMcp` 预留邮箱（可选透传 `group`），将 `acp.task` 作为非鉴权 `externalRefs` 传入。拿到 ACP 会话 ID 后调用 `activateMcp`（附带 `acp.task` 与 `acp.session` refs），并在首条 prompt 前置邮箱说明。已有任务无邮箱时追问中的邮箱请求会被忽略并返回警告；已有邮箱时传入不同 `group` 会被忽略并返回警告。 | 插件未加载时忽略邮箱请求，返回警告并继续无邮箱委派。其他预留错误（含 group 校验错误）直接拒绝委派；Agent 不支持 HTTP MCP、`newSession`/激活失败，或任务在激活前取消、迁移、删除、卸载时调用 `releaseMailbox` 释放 pending 邮箱，不发送首条 prompt。任务索引不保存邮箱预留或凭据，Server 重启后无法据此重建原绑定。 |

## 核心机制

### 任务轮次、转向与生命周期边界

每个任务同一时间只执行一轮 prompt。运行中收到追问时，运行时先撤销本轮审批再中断当前轮；中断期间到达的多次追问按顺序合并到下一轮，不向主会话投递中间轮次的取消通知。用户手动停止、会话迁移、删除和 Location 卸载永远优先于排队的转向。

- **结果回注**：正常完成时回注本轮 Agent 回复；失败且本轮已产生部分回复文本时，同时回注错误与部分结果；手动取消只回注取消说明，不附带部分输出。超长结果将全文写入 Server 临时文件并回注预览，临时文件写入失败时改回注截断内容与提示。
- **fork、迁移与删除**：OpenCode 会话 `fork` 不复制任务归属。会话迁移时旧 Location 停止本地任务、解除会话绑定并把运行中任务的共享索引状态更新为 `cancelled`，保留索引记录且不投递停止通知。删除会话时取消审批、移除任务索引，并在 Agent 支持时请求关闭 ACP 会话。
- **卸载与重启纠正**：Location 正常卸载时把活跃任务标为 `cancelled` 且不再回注结果。进程异常退出后，按需读取共享任务索引时若发现记录仍为活跃但没有本地运行句柄，直接纠正为 `cancelled`，不重跑旧 prompt。

### 子进程池与权限桥接

每个 Location 按 Agent ID 和启动配置复用 `AcpClient` 子进程。命令、参数或环境变量变更，以及 Agent 停用或移除时，旧客户端退出可分配池（drain-then-dispose），等其不再承载活跃或加载中的会话后再释放，不强杀进行中的会话。

`session/request_permission` 按 ACP 会话 ID 路由，ACP 子会话可沿父链找到所属任务的权限处理器。桥接器只在 Agent 提供 `allow_always` 时才向宿主开放可保存授权；宿主的允许或拒绝严格映射到 Agent 提供的同类选项并优先选择单次选项（永久授权由宿主规则保存），无匹配选项或无任务处理器时返回 `cancelled`。

取消审批不等待宿主审批框生成：桥接器先结束 ACP 一侧的等待并返回 `cancelled`，再按已知请求 ID 拒绝宿主审批。若取消早于 `permission.asked` 到达，桥接器会短期保留该 `messageID`，通过迟到事件与有限次 `permission.list` 轮询查找并撤回对应宿主请求；宿主清理失败绝不转为允许。

### 时间线、历史恢复与 Agent 适配

任务索引只保存状态、ACP 会话 ID 和已知用量等摘要，不存完整时间线。活跃任务由 `AcpSession` 在内存中维护快照与有序时间线；内存历史缺失时，详情查看会先尝试复用进程池中仍活跃的原会话（仍要求原 Agent 已启用），仅在进程池中也无活跃会话（例如 Server 重启后）时才要求原 Agent 支持 `session/load`。追问按「复用活跃会话 → `session/load` → 可回退错误下回退 `session/resume`」顺序降级，且 `session/resume` 不能当作完整历史回放。

时间线同步用 `epoch` 区分不同会话绑定，在同一 `epoch` 内用 `baseRevision` 与 `revision` 衔接快照和增量。GUI 遇到版本缺口或找不到增量目标时必须重新拉取快照，不拼接残缺时间线。

公共运行时只处理标准 ACP 时间线，兼容特定 Agent 的转换（例如将工具调用引用的本地图片占位转为标准图片块，或归一化特定 Agent 的 read 类工具调用）隔离在按 Agent 匹配的适配器层中，目前仅作用于 `tool_call` 条目。未匹配适配器时保持原始协议数据，且绝不读取本地文件。适配器按「协议声明的 Agent 身份 → 配置的启动命令 → 仅前两者均缺失时回退到 Agent ID」顺序匹配，避免改名或复用 ID 时误匹配。同一会话只绑定一个适配器，快照与增量必须经过同一投影；投影失败时保留原始内容，日志不输出文件路径或内容。

协议层不变量见 [ACP 子模块指南](./src/acp/AGENTS.md)；字段映射与更新语义见[协议专题](./src/acp/docs/protocol-semantics.md)，回放隔离与事件顺序见[时间线专题](./src/acp/docs/timeline-and-replay.md)。

### 配置一致性与 RPC 重试边界

同一 Server 的所有 Location 共用 `acp/settings`。写入者在 `AcpServer` 的串行队列中提交所见 `revision`，只有持久化成功后才更新内存配置并通知各 Location 失效探测缓存、调整进程池；版本冲突直接返回当前配置视图，不覆盖他人修改。设置视图只暴露环境变量名，不回显已保存的值。

Desktop 窗口只对只读 RPC 在 `rpc.unavailable` 时做有限重试；保存设置、停止任务等变更类 RPC 绝不自动重发，避免重复执行已经生效的操作。

## 关键取舍与已知边界

### 设计取舍

- **只持久化任务索引，会话历史由 ACP Agent 保管**：主会话即使失去 Agent 连接，仍知道委派过哪些任务；代价是插件不能脱离 Agent 独立提供完整历史归档。
- **子进程按 `(Location, Agent)` 复用，不在每轮结束后销毁**：探测与连续追问可以复用连接；代价是停用 Agent 配置只阻止新的委派和追问，不等同于立即强杀已有进程。

### 已知边界

- **Fail-closed 与外部进程安全边界**：无法确认主会话归属（执行或投递阶段）、审批找不到处理方、Agent 未提供匹配权限选项时，一律按 fail-closed 处理。原生审批只覆盖 Agent 主动发出的反向请求；插件不向 Agent 暴露宿主文件或终端处理器，也不限制 Agent 子进程自身在操作系统权限内的文件与网络访问。
- **宿主升级复核清单**：升级 OpenCode 时应优先复核 `parentID` 与会话 hook 的工具可见性、`toolCtx.signal` 的协作停止语义、`experimental.step` 与 `compaction` / `fork` / `session.moved` 的上下文衔接、审批 `source` 关联语义、无 Location 事件的路由，以及 `session.synthetic` 的投递与唤醒行为。
