# `@saltfishpr/opencode-browser` 设计文档

## 背景与目标

OpenCode Desktop v2.6.6+ 通过内置服务端插件 `opencode.browser` 和客户端 Rust `BROWSER_RPC`（`experimental.browser`），向主会话提供 44 个浏览器工具。但宿主在服务端和桌面端同时限制了子会话的浏览器访问：服务端在 `session.hook("prompt")` 中撤销子会话继承的 `browser` 授权，桌面端只允许根会话附着 `experimental.browser`。结果是原生子会话退回到遗留 `rune` MCP 的 `rune_browser_*` 工具，外部 ACP agent 则完全没有浏览器能力。

`@saltfishpr/opencode-browser` 作为独立的服务端 OpenCode V2 插件，在不修改宿主的前提下解决三个问题：

1. 将根会话已附着的完整 44 项 Desktop Browser 能力开放给原生 subagent（内置 `subagent` 与 `pstack_delegate`）和外部 ACP agent（`acp_delegate`），其中原生 subagent 直接复用 `browser` 命名空间与内置 `browser` skill，同时屏蔽 `rune_browser_*`。
2. 保证并发子会话之间按标签页隔离操作权：兄弟子会话打开同一 URL 时各自获得独立标签页，不能查看或操作对方的标签页；父会话与根会话保持对所有子会话标签页的可见性和操作权。
3. 子会话成功新建标签页时，向父会话及更上层祖先一次性提示该标签页由子 Agent 创建，且不唤醒空闲会话或触发额外模型调用轮次；后续导航、关闭与标签页对账不再更新提示。

生效条件是根会话已附着 Desktop Browser 且安装了本插件，不引入额外配置开关。根会话未附着浏览器时，插件保持静默，不向子会话授予浏览器权限。

## 宿主约束与前置事实

本设计最低兼容 OpenCode v2.6.6+，当前已基于 OpenCode v2.7.0 静态核实以下既有行为；后续升级宿主版本时，需要优先复核这些前提：

| 主题                  | OpenCode v2.7.0 行为                                                                                                                                                                                                                                                                                                     | 对设计的影响                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面端插件限制        | 第三方 GUI 插件调用 `BrowserService` 在附加 `experimental.browser` 或远端服务器时会被拒绝，且锁定为当前前台会话。                                                                                                                                                                                                        | 本插件必须是纯服务端插件，通过代理服务端 `opencode.browser` 工具复用根会话的桌面连接，兼容本地与远端服务器。                                              |
| 工具命名空间与重载    | `Tool.commit` 按工具 ID 覆盖写；每次 `tools.reload()` 会从头重放所有 `ctx.tool.transform`。                                                                                                                                                                                                                              | 原地包装 `browser_*` 工具，并在每次 `tool.transform` 回调中重建未包装的原始工具映射，避免二次包装。                                                       |
| 子会话授权回收顺序    | `opencode.browser` 的 `prompt` hook 撤销子会话继承的 browser 授权，`permission.evaluate` 在 `browser` 放行前复查显式 `deny`；`opencode.browser` 位于宿主内置插件 `post` 阶段，晚于外部插件注册（v2.7.0 起内置 `browser` skill 在 `post` 阶段会保留先注册的同名磁盘/插件覆盖）。                                          | 插件在发现宿主浏览器工具后重新注册 `tool.transform` 与 `prompt` hook，确保包装原始工具并在撤销之后补回授权，同时保留对显式 `browser: deny` agent 的拦截。 |
| 遗留 `rune_browser_*` | 桌面端在 `rune` client MCP 上注册了 12 个 `rune_browser_*` 工具，并附带 `rune_open_file`、`rune_open_diff`、`rune_open_terminal`、`rune_settings_*`、`rune_knobs_*` 等非浏览器工具。                                                                                                                                     | 权限规则必须限定为 `rune_browser_*` 拒绝，不能屏蔽整个 `rune` 命名空间。                                                                                  |
| 同 URL 标签页复用     | 宿主 `tabs.open({ url })` 会复用同会话下空闲且规范化 URL 相同的标签页；空白页 `tabs.open({})` 跳过复用；`tabs.open` 默认 `focus: true`。                                                                                                                                                                                 | 子会话打开页面拆分为空白页 `tabs.open({ focus: false })` 加 `navigate({ tabID, url })`，绕过复用且不抢占焦点。                                            |
| `tabs.close` 返回值   | `browser_tabs_list` 和 `browser_tabs_close` 都会返回根会话全量 `Browser.State`。                                                                                                                                                                                                                                         | 两个接口都必须按归属过滤 `tabs`、隐藏非可见的 `focusedTabID`，并剥离可能含全量摘要的 `content`。                                                          |
| 截图与文件导出        | Desktop `fileID` 绑定在 `(host_id, file_id)` 上；截图解码全局并发上限为 2；`trace.start` 全局单占；导出文件写入 `<cache>/browser-exports/<sha256(rootSessionID)>/`，会触发根会话的 `external_directory` 和 `edit` 权限断言。                                                                                             | `tabID` 隔离即可连带隔离 `fileID`；代理层对截图限流 2 并发、对 trace 做占用追踪，并在 `permission.evaluate` 中定向放行导出目录写入。                      |
| 一次性通知机制        | OpenCode v2.6.7 中，`session.synthetic({ resume: false })` 只跳过 doorbell 与 poke，仍向 `SessionInbox` 写入 steer；忙碌会话在 `BetweenTurns` 仍会 promote 并多执行一步模型调用。`session.hook("experimental.step")` 的 `event.messages` 直接写入历史并在下一步作为用户消息发送，跳过 inbox，不唤醒会话也不计作 prompt。 | 子 Agent 新建标签页的一次性提示通过 `experimental.step` 在祖先会话下一步注入，不使用 `session.synthetic`，也不再写 `instructions.entry` 快照。            |
| Effect Schema 传递    | `ctx.tool.list()` / `ToolEditor` 暴露的 `input` 是 Effect 4.1 `Schema`（含 `Schema.StructWithRest`），不是 JSON Schema；直接调用 `.execute()` 会跳过 `Tool.runtime.decode`。                                                                                                                                             | ACP MCP 侧需加载宿主共享的 `effect` 实例，将 Effect Schema 规范化为标准 JSON Schema，并在调用前显式解码校验入参。                                         |

## 总体架构

```mermaid
flowchart TB
  subgraph Desktop["OpenCode Desktop (宿主)"]
    CEF["CEF 标签页 (Root 会话侧边栏)"]
    RPC["Rust BROWSER_RPC (experimental.browser)"]
    RuneMCP["Legacy rune MCP (rune_browser_*)"]
    CEF <--> RPC
  end

  subgraph Server["OpenCode Server (宿主)"]
    Root["根会话\n(tools.browser.* 直通)"]
    NativeSub["原生子会话 A / B\n(tools.browser.* 透明转发\nrune_browser_* 已屏蔽)"]
    BuiltIn["内置 opencode.browser\n(原始 44 个工具执行器)"]
    Root --> Wrapper
    NativeSub --> Wrapper
    BuiltIn <--> RPC
  end

  subgraph External["外部 ACP 进程"]
    AcpAgent["ACP Agent A / B\n(仅支持 HTTP MCP 时注入)"]
  end

  subgraph Plugin["@saltfishpr/opencode-browser"]
    Wrapper["tool.transform 原地包装"]
    PromptHook["session.hook(prompt/fork)\n+ execute.before"]
    Mcp["Loopback HTTP MCP Server\n(懒启动 127.0.0.1:0/mcp)"]
    Service["BrowserService\n(隔离校验 / 转发 / 并发控制)"]
    PermHook["permission.hook(evaluate)"]
    Store[("ctx.storage (tab 归属)\n+ 内存 ACP Token")]
    Notifier["BrowserNotifier\n(experimental.step 队列)"]
    RpcDef["BrowserRpc\n(reserve / activate / release)"]

    Wrapper -- "根会话透传" --> BuiltIn
    Wrapper -- "子会话转发" --> Service
    Mcp -- "Bearer 鉴权" --> Service
    Service -- "合成根会话上下文" --> BuiltIn
    Service <--> Store
    Service --> Notifier
    Service -. "inFlightExports" .-> PermHook
    RpcDef <--> Store
    RpcDef -. "首次预留时启动" .-> Mcp
  end

  AcpAgent -- "POST /mcp + Task Bearer" --> Mcp
  Notifier -- "下一步一次性注入" --> Root
  PromptHook -. "session.update deny" .-> RuneMCP
```

### 模块职责

| 模块              | 职责                                                                                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`    | 插件入口与进程级引用计数单例（`Symbol.for("opencode-browser/server-state/v1")`），挂载全部 hook、事件订阅与 `BrowserRpc`，负责 Location 卸载与释放。      |
| `src/service.ts`  | 核心业务层：管理各 Location 的原始浏览器工具映射、会话谱系解析、根会话附着检测、标签页隔离与过滤、文件权限校验、导出放行、截图并发限流与 trace 冲突保护。 |
| `src/store.ts`    | 两层状态管理：基于 `ctx.storage` 持久化标签页归属记录（含按根会话懒加载与实时对账），基于内存维护 ACP Bearer token 哈希表。                               |
| `src/notifier.ts` | 子 Agent 新建标签页通知：按祖先会话排队 `experimental.step` 一次性消息，消息 ID 由祖先会话与 `tabID` 幂等派生，分叉与删除时清理待发队列及旧指令条目。     |
| `src/mcp.ts`      | 面向外部 ACP agent 的本地 HTTP MCP 服务，负责鉴权、跨源拦截、请求体限制、浏览器使用指南适配、多模态图片块转换与断连取消传播。                             |
| `src/schema.ts`   | 从宿主共享的 `effect` 运行时加载 `Schema`，将 Effect 4.1 Schema 规范化为标准 MCP JSON Schema，并对 ACP 入参做解码校验。                                   |
| `src/rpc.ts`      | 导出 `./rpc` 协议定义 `BrowserRpc`，供 `@saltfishpr/opencode-acp` 按需调用。                                                                              |

跨包集成边界如下：

- `packages/opencode-pstack` 无需改动，原生子会话由 `tool.transform` 和 `session.hook("prompt")` 自动接管。
- `packages/opencode-acp` 在创建或恢复 ACP 会话时调用 `BrowserRpc`：仅当目标 ACP agent 声明 `mcpCapabilities.http === true` 时发起预留；遇到 `rpc.unavailable`（未安装本插件）或 `{ available: false }`（根会话未附着浏览器）时静默跳过；将预留生命周期绑定到活跃的 `AcpSession`，避免续聊时旧 token 失效，并在会话关闭、替换、删除或销毁时释放。

## 核心机制

### 子 Agent 接入与工具转发

#### 原生 subagent 透明转发与 `rune_browser_*` 屏蔽

在 `ctx.tool.transform` 中，插件遍历当前工具表，筛选满足 `id.startsWith("browser_")` 且 `options.permission === "browser"` 的全部 44 个工具（`Browser.Operations` 中 3 个 tab 生命周期工具 + 41 个带 `tabID` 的工具），保存原始工具信息与 `execute` 函数，再用 `editor.update` 原地替换 `execute`。工具 ID、命名空间（`browser`、`browser.tabs`、`browser.files`、`browser.network`、`browser.trace`、`browser.cpu`、`browser.heap`）、输入输出 Schema 与 `codemode: true` 均保持原样。

运行时按调用会话区分路径：

- 根会话（`session.parentID === undefined`）直接透传调用原始 `execute(input, toolCtx)`，不吞也不改写错误对象，保证 `Tool.Error`、`Permission.DeclinedError` 和 `AbortSignal` 取消语义与无插件时一致。
- 原生子会话（`session.parentID !== undefined`）转入隔离代理层，以 `native:<sessionID>` 作为调用者身份，使用祖先根会话的上下文执行底层工具。由于工具定义未变，子会话继续走原生的输入解码、输出校验、Code Mode `tools.browser.*` 和内置 `browser` skill。

子会话权限在 `ctx.session.hook("prompt")` 中同步。若内置 `opencode.browser` 晚于本插件注册，插件会在宿主浏览器工具出现后重新注册 `tool.transform` 与 `prompt` hook，使执行顺序如下：

```mermaid
sequenceDiagram
  participant Prompt as SessionPrompt.prepare
  participant BuiltIn as opencode.browser prompt hook
  participant Plugin as opencode-browser prompt hook
  participant Session as Session Store

  Prompt->>BuiltIn: 执行内置插件 hook
  BuiltIn->>Session: 若子会话继承了 browser grant，撤销 browser 与 skill:browser
  Prompt->>Plugin: 执行本插件 hook
  Plugin->>Plugin: 沿 parentID 找到根会话（上限 32 跳）
  Plugin->>Plugin: 检查根会话 permissions 并在有授权时调用原始 tabs_list 确认在线
  alt 根会话已附着 Desktop Browser
    Plugin->>Session: 保留已有规则（如 readonly 的 edit:deny），补齐 browser:allow、skill:browser:allow、rune_browser_*:deny
  else 根会话未附着 Desktop Browser
    Plugin->>Session: 保留已有规则，仅确保 rune_browser_*:deny
  end
```

对遗留 `rune_browser_*` 工具采取三层屏蔽：

1. 在所有原生子会话上写入 `{ action: "rune_browser_*", resource: "*", effect: "deny" }`，由宿主 `Tool.snapshot` 从直调工具与 Code Mode 目录中一并隐藏，不波及非浏览器 `rune_*` 工具。
2. 在 `ctx.tool.hook("execute.before")` 中拦截子会话对 `/^rune_browser_/` 的调用，覆盖未经过 `prompt` hook 便被唤醒的场景。
3. 根会话已附着时，子会话持有 `browser: allow` 还会触发桌面端 `suppression.rs` 的遗留接口抑制。

#### 外部 ACP agent 接入与 MCP 协议

外部 ACP agent 通过懒启动的本地 HTTP MCP 服务接入，服务监听 `127.0.0.1:0`（路径 `/mcp` 或 `/`），仅在首次 `BrowserRpc.reserveDelegation` 成功时启动，并在最后一个 Location 卸载后关闭。

接口与安全规则：

- 仅允许 `POST` 请求（其他方法返回 `405` 与 `Allow: POST`），拒绝任何携带 `Origin` 请求头的调用（`403`），请求体按 UTF-8 字节数限制为 1 MiB（兼容 `evaluate` 最大 100,000 字符脚本）。
- 强制 `Authorization: Bearer <token>` 鉴权。每个 ACP 任务在 `reserveDelegation` 时获得独立的 32 字节 `base64url` 随机 token，服务端只存 SHA-256 哈希并绑定对应的 `LocationState`（支持多项目并行运行）。
- 预留采用两阶段状态机：`pending` 状态下允许 `initialize`、`ping` 和 `tools/list`，调用 `tools/call` 返回 `browser_not_ready`；`activateDelegation` 切为 `active` 后才放行工具调用；`releaseDelegation` 立即吊销 token。
- 身份仅由 Bearer token 对应的 `acp:<taskId>` 决定，忽略外部进程传入的任何 `_meta`。任务重启后恢复会话时，重新预留会签发新 token 但复用相同的 `taskId`，从而延续此前打开标签页的归属权。

初始化说明、工具清单与结果转换：

- 每次 `initialize` 时，`BrowserService` 通过 token 所属 Location 的 `ctx.skill.list()` 读取 `browser` skill。MCP 层把 Code Mode 的工具发现方式改为 `tools/list`，把工具引用改为 MCP 名称（如 `tools.browser.tabs.open` 改为 `tabs_open`），将正文附在 `initialize` 响应的 `instructions` 中。skill 缺失、正文为空或读取失败时只返回原有的简短安全说明。是否将 `instructions` 传给模型取决于 ACP 客户端。
- `tools/list` 从对应 Location 的原始 `opencode.browser` 工具动态生成，去掉 `browser_` 前缀（共 44 个工具）。Schema 通过宿主共享的 `effect` 模块转换：执行 `toJsonSchemaDocument`、展平可合并的 `allOf`、内联本地 `$ref`、清理已全部内联的 `$defs`、移除 `Schema.StructWithRest` 产生的 `propertyNames`，并为空结构体补齐 `properties: {}`。
- 仅对 14 个纯读工具设置 `annotations: { readOnlyHint: true }`：`tabs_list`、`frames`、`snapshot`、`find`、`console`、`network_list`、`network_get`、`files_list`、`trace_analyze`、`cpu_analyze`、`heap_summary`、`heap_query`、`heap_object`、`heap_compare`。
- `tools/call` 先用原始 Effect Schema 解码入参，执行后同时返回 `structuredContent` 与 `content`，并将 `ToolResult.content` 中的 `image/*` data URI 转为标准 MCP `{ type: "image", data, mimeType }` 块。

### 标签页隔离与代理执行

```mermaid
sequenceDiagram
  participant SubA as 子 Agent A (native:ses_A)
  participant SubB as 子 Agent B (acp:task_B)
  participant Service as BrowserService
  participant Store as ctx.storage
  participant Host as opencode.browser (根会话)
  participant Parent as 祖先会话

  SubA->>Service: tabs_open({ url: "https://example.com" })
  Service->>Service: 校验 URL / 本地路径权限，拒绝非 HTML 文件
  Service->>Host: 原始 tabs_open({ focus: false })
  Host-->>Service: tab_AAA (about:blank)
  Service->>Store: 写入 tab_AAA 归属 native:ses_A
  Service->>Host: 原始 navigate({ tabID: "tab_AAA", url })
  alt 导航成功
    Host-->>Service: Tab (tab_AAA)
    Service->>Store: 更新 url 与 title
    Service->>Parent: 排队一次性 experimental.step 提示
    Service-->>SubA: Tab (tab_AAA)
  else 导航失败或取消
    Service->>Host: 使用未取消的合成上下文尽力关闭 tab_AAA
    Service->>Store: 删除 tab_AAA 记录
    Service-->>SubA: 透传错误
  end

  SubB->>Service: tabs_open({ url: "https://example.com" })
  Service->>Host: 原始 tabs_open({ focus: false })
  Host-->>Service: tab_BBB (about:blank)
  Service->>Store: 写入 tab_BBB 归属 acp:task_B
  Service->>Host: 原始 navigate({ tabID: "tab_BBB", url })
  Service-->>SubB: Tab (tab_BBB)

  SubB->>Service: snapshot({ tabID: "tab_AAA" })
  Service->>Store: 校验归属失败
  Service-->>SubB: ToolError("Tab not found or not owned by this session.")
```

归属判定与各工具约束：

- 归属规则 `canAccess(caller, tab)` 在满足 `tab.ownerId === caller.ownerId` 或 `tab.ancestorOwnerIds.includes(caller.ownerId)` 时放行。这保证兄弟之间互相隔离，同时嵌套委派 `Root → P → C` 中 `P` 和 `Root` 都能访问 `C` 打开的标签页。
- `tabs_list` 调用根会话原始 `tabs_list` 后，先将桌面端已不存在的标签页从 `ctx.storage` 中清理，再过滤出 `canAccess` 为真的列表；若 `focusedTabID` 不在可见列表内则置为 `null`，并移除未过滤的 `result.content`。对账不触发通知。
- `tabs_close` 校验归属后执行关闭、删除存储记录、释放该页可能持有的 trace 占用，返回前按与 `tabs_list` 相同的规则过滤 `Browser.State`。关闭不触发通知。
- 其余 41 个携带 `tabID` 的工具在调用宿主前统一校验 `canAccess`，不通过时固定返回 `"Tab not found or not owned by this session."`，不暴露该 `tabID` 是否属于其他会话。导航类工具（`navigate`、`back`、`forward`、`reload`）成功后同步更新存储中的 URL 与标题，不触发通知。
- `tabs_open` 在 `focus` 未指定时默认传 `false`，初始导航成功后为 `ancestorSessionIds` 中的每个祖先会话排队一条该标签页的一次性提示；初始导航失败回滚时不通知。对于本地路径参数 `path` 以及 `file:`、`workspace:` 协议 URL，仅允许 `.html` 和 `.htm` 文件，非 HTML 文件直接拒绝，避免在根会话弹出 Files 面板。
- 并发与全局资源保护：`screenshot` 通过容量为 2 的异步信号量排队（支持 `AbortSignal` 取消等待）；`trace_start` 记录全局占用者与 35 秒 TTL，若被其他调用者占用则拒绝，在 `trace_stop`、标签页关闭或会话删除时释放。

### 权限边界与防提权

由于底层代理以根会话上下文执行，必须防止两类权限问题：

1. 避免导出操作卡死在根会话弹窗。`browser_screenshot`、`browser_files_get`、`browser_trace_stop`、`browser_cpu_stop`、`browser_heap_snapshot`、`browser_lighthouse` 这 6 个工具执行期间，代理层将本次合成的 `callID` 与 `sha256(rootSessionID)` 记入 `inFlightExports`（`finally` 中移除）。`ctx.permission.hook("evaluate")` 仅在同时满足以下条件时将 `ask` 放行为 `allow`：`source.type === "tool"`、`source.id` 处于 `inFlightExports`、`sessionID` 等于对应的 `rootSessionID`、`action` 为 `edit` 或 `external_directory`、`effect` 非 `deny`、且所有目标路径规范化后不含 `..` 或 UNC 前缀并严格位于 `.../browser-exports/<sha256(rootSessionID)>/` 内。若用户显式配置了 `deny`，宿主在进入 hook 前已短路拒绝。
2. 禁止子会话借根会话读取越权文件。`permission.evaluate` 绝不放行 `read`。执行 `files_upload`、`files_drop` 以及本地 HTML 的 `tabs_open` / `navigate` 前，原生子会话必须先以自身的 `sessionID` 和 `agent` 对词法路径与 `realpath` 执行 `ctx.permission.assert`（检查 `read` 及工作区外的 `external_directory`）；外部 ACP 任务强制要求所有路径的 `realpath` 严格位于当前 `ctx.location.directory` 内部，拒绝越界路径和符号链接逃逸。

### 一次性子 Agent 标签页通知

通知只在子 Agent 的 `tabs_open` 成功创建并完成初始导航后触发一次，按该标签页记录的 `ancestorSessionIds` 投递给每个受影响的祖先会话；导航、关闭与 `tabs_list` 对账不再更新通知。

- 投递走 `ctx.session.hook("experimental.step")`：通知器按 `ancestorSessionID` 维护待发队列，在祖先会话下一次自然进入模型步骤时把待发消息推入 `event.messages`，由宿主直接写入历史并作为用户消息发送。该路径跳过 `SessionInbox`，不唤醒空闲会话、不触发额外模型调用，也不改写会话系统指令。
- 每条消息只描述一个新建标签页，正文包含归属子 Agent（`ownerLabel`/`ownerId`）、`tabID`、URL、标题与打开时间，并明确说明该提示仅供主 Agent 知情、不要接管或驱动子 Agent 标签页，除非用户要求。`ownerLabel`、URL、标题分别截断至 120、512、120 字符并折叠为单行。
- 消息 ID 由 `ancestorSessionID` 与 `tabID` 经 SHA-256 派生为 `msg_browser_subagent_tab_<digest>`，写入 `metadata.id`；`metadata` 同时标明 `source`、`type`、`tabID`、`ownerId`、`ownerLabel`、`ownerKind`、`ancestorSessionID`、URL、标题与打开时间。待发队列按该 ID 去重，已投递 ID 记入内存集合，重复通知同一祖先会话的同一标签页不会再次注入。
- 待发队列与已投递集合只保存在进程内存中；宿主重启或插件卸载后未投递的提示不会补发，标签页本身仍可在后续自然步骤中通过浏览器工具查看。宿主在步骤边界（包括压缩后）可能多次调用 `experimental.step`，待发消息在首次取走后即清空，不会重复注入。
- 不再写入 `session.instructions.entry`。旧版本留下的 `opencode-browser.subagent-tabs` 指令条目由 `session.hook("prompt")` 按会话一次性 `entry.remove` 清理（每个进程内已检查的会话不重复调用），并继续在 `session.hook("fork")` 与 `session.deleted` 时清理分叉继承条目及会话残留条目；插件不再公开导出该旧键。
- 监听 `session.deleted` 时同时清理该会话的待发通知队列、关联标签页记录、ACP 预留与 trace 占用。

### 状态存储与生命周期

插件不自建 SQLite 文件或外部状态目录，按数据生命周期拆为两层：

- 标签页归属记录持久化在宿主 `ctx.storage`，键名 `tab/<rootSessionID>/<tabID>`。数据结构为 `StoredTabRecord`（`tabID`、`ownerId`、`kind`、`ownerLabel`、`parentSessionID`、`rootSessionID`、`ancestorOwnerIds`、`ancestorSessionIds`、`url`、`title`、`openedAt`、`updatedAt`）。每个根会话在首次访问时分页扫描并缓存在内存中；即使仅重启 OpenCode Server 或热重载插件而桌面端窗口未关闭，续聊的原生 subagent 与恢复后的 ACP 任务仍保留原有标签页归属，并在下次 `tabs_list` 时自动清理已在桌面端关闭的记录。
- ACP Bearer token 与预留状态仅存进程内存。由于 HTTP MCP 监听随机端口且外部 ACP 子进程随服务重启退出，token 无需跨重启留存。ACP 会话解绑、关闭或插件卸载时释放预留并吊销 token，**不强制关闭已打开的标签页**，保留给父会话与用户查看。

## 关键取舍与已知边界

### 设计取舍

- 原生 subagent 采用 `ctx.tool.transform` 原地包装，而不是再通过 `ctx.mcp.transform` 注册一个内部 MCP 服务。原因是后者不能复用 `browser` 命名空间（会覆盖内置工具），还会在桌面端 MCP 列表中暴露内部服务并在随机端口变更后留下缓存记录；原地包装让原生 subagent 的工具名、Code Mode 路径和内置 skill 与主会话保持一致。
- 不支持 HTTP MCP 的外部 ACP agent 直接跳过，不引入 `stdio` 转接子进程，避免额外维护子进程生命周期和转发链路，也与本仓库 `opencode-mailbox` 的 ACP 策略一致。
- 状态只用宿主 `ctx.storage` 加内存，不单独维护 SQLite 库，省去磁盘目录权限管理、表结构迁移和过期数据清理。
- 标签页通知采用 `experimental.step` 而不是 `session.synthetic({ resume: false })`。经核对 OpenCode v2.6.7 实现，`resume: false` 只是不敲响 doorbell 与不 poke，合成消息仍进入 `SessionInbox` 且默认作为 steer；祖先会话正在执行时会在 `BetweenTurns` 被 promote，从而多触发一次模型调用。`experimental.step` 的消息不进入 inbox，能保持零唤醒与零额外轮次；该 hook 不为消息单独提供 ID 参数，因此幂等 ID 放在 `metadata.id` 中并配合通知器内存去重。

### 已知边界

- 页面内通过 `target="_blank"` 或 `window.open` 弹出的新标签页：`Browser.Tab` 协议不含 opener 字段，并发场景下通过标签差集猜测归属存在错配给兄弟会话的风险。因此按 fail-closed 处理，不把未显式由 `tabs_open` 创建的标签页分配给子会话，该页留在根会话中对父会话和用户可见。
- 仅支持 HTTP MCP 的 ACP agent：未在初始化能力中声明 `mcpCapabilities.http === true` 的外部 ACP agent 不会获得浏览器工具。
- 宿主版本耦合：如果未来 OpenCode 调整了 `opencode.browser` 工具前缀或 `permission` 名称、内置插件与用户插件的 `prompt` hook 顺序、导出目录路径规则或 `rune_browser_*` 命名，需要同步更新本插件并重跑单测。
- 一次性通知依赖宿主的 `experimental.step` hook 与 `event.messages` 注入语义；若未来宿主移除或调整该实验接口需要同步迁移。待发提示仅存进程内存，重启或插件重载后不会补发。
