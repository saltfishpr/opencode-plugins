# `@saltfishpr/opencode-browser` 设计文档

## 背景与目标

OpenCode Desktop v2.6.6+ 通过内置服务端插件 `opencode.browser` 和桌面端 Rust `BROWSER_RPC`（`experimental.browser`），向主会话提供桌面浏览器工具。但宿主在两端同时限制了子会话访问：服务端在 `session.hook("prompt")` 中撤销子会话继承的 `browser` 授权，桌面端只允许根会话附着 `experimental.browser`。结果是原生子会话退回到遗留 `rune` MCP 的 `rune_browser_*` 工具，外部 ACP Agent 则完全没有浏览器能力。

`@saltfishpr/opencode-browser` 作为纯服务端插件，在不修改宿主的前提下解决三个问题：

1. 将根会话已附着的完整 Desktop Browser 能力开放给原生 subagent（内置 `subagent` 与 `pstack_delegate`）和支持 HTTP MCP 的外部 ACP Agent（`acp_delegate`），让原生子会话直接复用 `browser` 命名空间与内置 `browser` skill，同时屏蔽 `rune_browser_*`。
2. 保证并发子会话之间按标签页隔离操作权：兄弟子会话打开同一 URL 时各自获得独立标签页，不能查看或操作对方的标签页；父会话与根会话保持对所有子会话标签页的可见性和操作权。
3. 子会话成功新建标签页时，向所有祖先会话一次性提示该标签页由子 Agent 创建，且不唤醒空闲会话或触发额外模型调用轮次；后续导航、关闭与标签页对账不再更新提示。

插件零配置生效：只要根会话已附着 Desktop Browser 且安装了本插件即自动工作。根会话未附着浏览器时插件保持静默，不向子会话授予浏览器权限。

## 宿主约束与前置事实

本设计最低兼容 OpenCode v2.6.6+，基于 OpenCode v2.7.0 静态核实以下行为（一次性通知机制同时核实了 v2.6.7 实现）。后续升级宿主时应优先复核这些前提：

| 主题                    | OpenCode 宿主行为                                                                                                                                                                                                                                                                 | 对设计的影响                                                                                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面端插件限制          | 第三方 GUI 插件在附加 `experimental.browser` 或远端服务器时调用 `BrowserService` 会被拒绝，且锁定为当前前台会话。                                                                                                                                                                 | 必须做成纯服务端插件，通过代理服务端 `opencode.browser` 工具复用根会话的桌面连接，兼容本地与远端服务器。                                                         |
| 工具命名空间与重载      | `Tool.commit` 按工具 ID 覆盖写；每次 `tools.reload()` 会从头重放所有 `ctx.tool.transform`。                                                                                                                                                                                       | 原地包装 `browser_*` 工具，并在每次 `tool.transform` 回调中重建未包装的原始工具映射，避免二次包装。                                                              |
| 内置插件阶段与授权顺序  | `opencode.browser` 位于宿主内置插件 `post` 阶段（晚于外部插件注册），其 `prompt` hook 撤销子会话继承的 `browser` 与 `skill:browser` 授权；`permission.evaluate` 在放行前复查显式 `deny`；v2.7.0 起内置 `browser` skill 会保留先注册的同名覆盖。                                   | 插件在发现宿主浏览器工具后重新注册 `tool.transform` 与 `prompt` hook，确保在撤销之后补回授权，同时尊重子会话显式配置的 `browser: deny`。                         |
| 遗留 `rune` MCP 共存    | 桌面端 `rune` client MCP 注册了 `rune_browser_*` 工具，同时也包含 `rune_open_file`、`rune_open_diff`、`rune_open_terminal`、`rune_settings_*`、`rune_knobs_*` 等非浏览器工具。                                                                                                    | 拒绝规则必须限定为 `rune_browser_*`，不能屏蔽整个 `rune` 命名空间。                                                                                              |
| 同 URL 标签页复用       | 宿主 `tabs.open({ url })` 会复用同会话下空闲且规范化 URL 相同的标签页；空白页 `tabs.open({})` 跳过复用；`tabs.open` 默认 `focus: true`。                                                                                                                                          | 子会话打开页面必须拆分为空白页 `tabs.open({ focus: false })` 加 `navigate`，绕过复用且不抢占焦点。                                                               |
| `tabs.close` 返回值     | `browser_tabs_list` 和 `browser_tabs_close` 都会返回根会话全量 `Browser.State`。                                                                                                                                                                                                  | 两个接口都必须按归属过滤 `tabs`、隐藏不可见的 `focusedTabID`，并剥离可能包含全量摘要的 `content`。                                                               |
| 桌面资源与导出权限      | Desktop `fileID` 绑定在 `(host_id, file_id)` 上；截图解码全局并发上限为 2；`trace.start` 全局单占；导出文件写入 `<cache>/browser-exports/<sha256(rootSessionID)>/`，会触发根会话的 `external_directory` 和 `edit` 权限断言；打开非 HTML 本地文件会在根会话弹出 Files 面板。       | `tabID` 隔离可连带隔离 `fileID`；代理层对截图限流 2 并发、对 trace 追踪占用、拒绝子会话打开非 HTML 本地文件，并在 `permission.evaluate` 中定向放行导出目录写入。 |
| 一次性通知与 Inbox 行为 | `session.synthetic({ resume: false })` 只跳过 doorbell 与 poke，仍向 `SessionInbox` 写入 steer，忙碌会话在 `BetweenTurns` 仍会 promote 并多跑一轮模型。`session.hook("experimental.step")` 的 `event.messages` 跳过 inbox 直接写入历史并在下一步发送，不唤醒会话也不计作 prompt。 | 一次性提示走 `experimental.step`，不走 `session.synthetic`，也不写 `instructions.entry`。                                                                        |
| Effect Schema 传递      | `ctx.tool.list()` / `ToolEditor` 暴露的 `input` 是 Effect 4.1 `Schema`（含 `Schema.StructWithRest`），直接调用 `.execute()` 会跳过 `Tool.runtime.decode`。                                                                                                                        | ACP MCP 侧必须加载宿主共享的 `effect` 实例，将 Effect Schema 规范化为标准 JSON Schema，并在调用前显式解码校验入参。                                              |

## 总体架构与跨包边界

```mermaid
flowchart TB
  subgraph Desktop["OpenCode Desktop（宿主）"]
    CEF["CEF 标签页（根会话侧边栏）"]
    RPC["Rust BROWSER_RPC"]
    RuneMCP["遗留 rune MCP（rune_browser_*）"]
    CEF <--> RPC
  end

  subgraph Server["OpenCode Server（宿主）"]
    Root["根会话"]
    NativeSub["原生子会话（复用 browser 工具，屏蔽 rune_browser_*）"]
    BuiltIn["内置 opencode.browser"]
    Plugin["@saltfishpr/opencode-browser\n代理转发 / 隔离校验 / 导出放行 / 本地 HTTP MCP"]
    Store[("ctx.storage（标签页归属）\n+ 内存 ACP Token")]

    Root --> Plugin
    NativeSub --> Plugin
    Plugin -- "根会话直通 / 子会话合成根上下文" --> BuiltIn
    Plugin <--> Store
    Plugin -- "experimental.step 一次性提示" --> Root
    Plugin -- "experimental.step 一次性提示" --> NativeSub
    BuiltIn <--> RPC
  end

  subgraph External["外部 ACP 进程"]
    AcpAgent["ACP Agent（仅支持 HTTP MCP 时注入）"]
  end

  AcpAgent -- "POST /mcp + Bearer Token" --> Plugin
  Plugin -. "session.update deny" .-> RuneMCP
```

跨包集成边界：

- `@saltfishpr/opencode-pstack` 无需改动，原生子会话由 `tool.transform` 和 `session.hook("prompt")` 自动接管。
- `@saltfishpr/opencode-acp` 只通过 `./rpc` 导出的 `BrowserRpc` 协作：仅当目标 ACP Agent 声明 `mcpCapabilities.http === true` 时发起预留；遇到 `rpc.unavailable`（未安装本插件）或 `{ available: false }`（根会话未附着浏览器）时静默跳过；预留生命周期绑定到活跃 `AcpSession` 并在会话关闭、替换、删除或销毁时释放。任务重启恢复会话时重新预留会签发新 token，但复用同一 `taskId` 延续原有标签页归属。

## 核心机制

### 原生 subagent 透明代理与遗留工具屏蔽

插件动态捕获所有 `browser_*` 且权限归属为 `browser` 的宿主工具并原地替换其 `execute`，保持工具 ID、命名空间、Schema、`codemode` 和内置 `browser` skill 与主会话一致。运行时根会话直接透传原始执行器，不改写错误对象或取消信号；子会话转入隔离代理层，以祖先根会话的上下文执行底层工具。

针对遗留 `rune_browser_*` 采取三层防线：在 `prompt` hook 中为所有原生子会话写入 `rune_browser_*: deny`，从直调工具与 Code Mode 目录一并隐藏；在 `execute.before` 中拦截对 `rune_browser_*` 的调用，覆盖未经过 `prompt` hook 便被唤醒的场景；根会话已附着时，子会话获得的 `browser: allow` 还会触发桌面端 `suppression.rs` 的遗留接口抑制。

### 外部 ACP Agent 的本地 HTTP MCP 接入

本地 HTTP MCP 服务按需懒启动（首次预留成功时监听 loopback 随机端口，最后一个 Location 卸载后关闭），面向外部进程执行以下安全与协议边界：

- **鉴权与防跨源**：只允许 `POST`，拒绝任何携带 `Origin` 请求头的访问以防止浏览器跨源调用；请求体按 UTF-8 字节数限制为 1 MiB，以兼容 `evaluate` 最大 100,000 字符脚本。服务端只存每个任务随机 Bearer token 的 SHA-256 哈希；调用者身份完全由 token 对应的 `acp:<taskId>` 决定，忽略外部进程传入的任何 `_meta`。
- **两阶段预留**：预留后在 `activateDelegation` 之前处于 `pending` 状态，放行初始化、心跳和只读列表类协议方法，调用 `tools/call` 则返回 `browser_not_ready`；激活后才放行工具执行，释放后立即吊销 token。
- **能力与说明适配**：工具清单从对应 Location 的原始宿主工具动态生成，通过宿主共享的 `effect` 模块转换 JSON Schema 并在调用前显式解码入参。`initialize` 时读取当前 Location 的 `browser` skill，将其中 Code Mode 调用写法与焦点语义改写为 MCP 工具名后附在 `instructions` 中；是否将 `instructions` 传给模型取决于 ACP 客户端自身实现。

### 标签页隔离与代理执行

调用者只能访问自己创建或后代会话创建的标签页，从而在兄弟子会话之间隔离操作权，同时让嵌套委派中的父会话和根会话保持全局可见性。越权访问与 `tabID` 不存在统一返回同一条错误，避免暴露其他子会话的标签页 ID。

打开带 URL 或本地路径的页面时，代理层先创建后台空白页再执行初始导航；初始导航失败或被取消时，使用未取消的合成上下文尽力关闭空白页并清除存储记录。`tabs_open` 与 `navigate` 对本地路径和 `file:` / `workspace:` URL 都只允许 `.html` 和 `.htm` 文件，避免在根会话弹出桌面端 Files 面板。`tabs_list` 在过滤返回前顺带清理已在桌面端关闭的持久化记录。

全局资源保护方面，`screenshot` 在进程级通过容量为 2 的信号量排队（与桌面端解码上限对齐，支持取消等待）；`trace_start` 按 Location 追踪当前占用者与 35 秒 TTL，被其他调用者占用时拒绝，并在 `trace_stop`、启动失败、标签页关闭、`tabs_list` 对账发现标签页消失，以及根会话或持有者原生子会话删除时释放。

### 权限边界与防提权

底层代理以根会话上下文执行，必须同时守住两条权限红线：

1. **定向放行导出写入，避免卡死在根会话弹窗**：导出类工具执行期间，代理层将本次合成的 `callID` 与 `sha256(rootSessionID)` 登记进 `inFlightExports`（结束后移除）。`permission.evaluate` 仅在匹配该在途 `callID`、对应根会话、动作为 `edit` 或 `external_directory`、且原有结果不是 `deny` 时，才会把 `ask` 放行为 `allow`。目标路径在规范化**之前**就拒绝任何原始 `..` 段（防止经由符号链接穿越）与非法通配符，确保严格落在对应根会话的 `browser-exports` 目录内。
2. **禁止借根会话读取越权文件**：`permission.evaluate` 绝不放行 `read`。执行文件上传、拖放以及本地 HTML 访问前，原生子会话必须先以自身的 `sessionID` 和 `agent` 对词法路径与 `realpath` 做权限断言；外部 ACP 任务强制要求所有路径的 `realpath` 严格位于当前 `ctx.location.directory` 内部，拒绝越界路径和符号链接逃逸。

### 一次性子 Agent 标签页通知

通知只在子 Agent 的 `tabs_open` 成功完成（若指定了 `url` 或 `path`，则在其初始导航成功）后触发一次，投递给该标签页记录的所有祖先会话；初始导航失败回滚、后续导航、关闭与对账均不触发。

通知器在进程内存中按祖先会话维护待发队列，在 `experimental.step` 触发时推入 `event.messages` 并立即清空队列。由于该 hook 不为消息单独提供 ID 参数，且宿主在步骤边界或压缩后可能多次触发，通知器用 `(ancestorSessionID, tabID)` 派生幂等 ID 写入 `metadata.id`，配合内存已投递集合防止同一标签页重复注入。

为兼容旧版本遗留数据，插件会在 `prompt` hook 中按会话一次性清理旧版写入的 `opencode-browser.subagent-tabs` 指令条目，并在 `fork` 和 `session.deleted` 时清理相关残留。

### 状态存储与生命周期

插件不自建 SQLite 或外部状态目录，按生命周期把状态拆为两层：

- **标签页归属持久化在 `ctx.storage`**：按根会话首次访问时懒加载到内存。即使只重启 OpenCode Server 或热重载插件而桌面端窗口未关闭，续聊的原生 subagent 与复用 `taskId` 的 ACP 任务仍能保留原有标签页归属，并在下次 `tabs_list` 时自动清理已在桌面端关闭的记录。
- **ACP Bearer token 仅存进程内存**：HTTP MCP 监听随机端口且外部 ACP 子进程随服务退出，token 无需跨重启保留。ACP 会话释放、关闭或插件卸载时吊销 token，但**故意不强制关闭已打开的标签页**，保留给父会话和用户查看。

监听 `session.deleted` 时，会清理该会话的待发通知队列与关联 ACP 预留；由于标签页记录按根会话建键，只有删除**根会话**时才会清空整棵会话树的标签页记录，删除单个子会话不会移除其标签页记录，父会话与根会话仍可继续查看。

## 关键取舍与已知边界

### 设计取舍

- **原地包装工具而不是注册内部 MCP 服务**：通过 `ctx.mcp.transform` 建内部 MCP 无法复用 `browser` 命名空间，还会在桌面端 MCP 列表中暴露内部服务并在随机端口变化后留下缓存记录；原地包装让原生 subagent 与主会话共享同一套工具名、Code Mode 路径和内置 skill。
- **只接入支持 HTTP MCP 的 ACP Agent，不做 stdio 转接子进程**：省去额外子进程的生命周期管理和转发链路，也与 `opencode-mailbox` 的 ACP 策略一致。
- **使用宿主 `ctx.storage` 加内存，不自建 SQLite**：避免管理磁盘目录权限、表结构迁移和过期数据清理。
- **使用 `experimental.step` 而不是 `session.synthetic({ resume: false })`**：`resume: false` 仍会向 `SessionInbox` 写入 steer，在祖先会话忙碌时触发额外模型轮次；`experimental.step` 跳过 inbox，保证零唤醒与零额外轮次。

### 已知边界

- **页面内弹出的新标签页（`target="_blank"` / `window.open`）**：`Browser.Tab` 协议不含 opener 字段，并发场景下通过标签差集猜测归属存在错配给兄弟会话的风险。插件按 fail-closed 处理，不把未显式经 `tabs_open` 创建的标签页分配给子会话，该页留在根会话中对父会话和用户可见。
- **不支持 HTTP MCP 的外部 ACP Agent**：未在初始化能力中声明 `mcpCapabilities.http === true` 的 Agent 不会获得浏览器工具。
- **待发通知的持久性与实验接口依赖**：待发提示仅存进程内存，宿主重启或插件重载后不会补发（标签页本身仍可通过浏览器工具查看）。`experimental.step` 属于实验 hook，未来宿主移除或变更语义时需要同步迁移。
- **trace 互斥作用域**：当前 `activeTraceOwner` 维护在 Location 级别而非进程全局；若同一宿主下多个 Location 并发触发 `trace_start`，跨 Location 冲突由桌面端本身兜底。
- **宿主升级复核清单**：升级 OpenCode 时应重点复核 `opencode.browser` 工具前缀与 `permission` 名称、内置 `post` 阶段与外部插件的 `prompt` hook 顺序、导出目录路径规则、`rune_browser_*` 命名以及 `experimental.step` 契约。
