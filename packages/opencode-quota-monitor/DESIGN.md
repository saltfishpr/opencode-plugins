# `@saltfishpr/opencode-quota-monitor` 设计文档

## 背景与目标

OpenCode Desktop 内置的 Performance Meter 只显示会话运行指标，不显示当前 provider 的订阅剩余额度或账户余额。本插件在会话标题栏增加一个额度指示器，在 OpenCode Server 侧使用当前活动连接的凭据查询只读额度接口，再把剥离认证信息的快照返回给 Desktop。

插件需要保证以下核心契约：

- **凭据不出 Server**：只使用 OpenCode 已解析的活动连接凭据，不自行读取本地其他位置的凭据文件；Desktop 只接收额度数值、窗口标签、重置时间和更新时间。
- **不把异常伪造为零额度**：缺失数据、响应无法解析出有效额度或查询失败时，永远不折算为零。有历史快照时保留旧值并标记过期，无历史快照时展示可点击的重试入口；遇到不支持的 provider、不兼容的登录方式或空额度时保持隐藏。
- **生效条件**：OpenCode Desktop 与当前连接的 Server 均启用本插件，当前会话所选 provider 在支持列表中，且 Server 上存在对应类型的有效连接。

## 宿主约束与前置事实

以下行为按 OpenCode Desktop v2.7.0 与仓库锁定的 `@opencode/plugin` 2.7.0 接口核实。

| 主题                         | OpenCode v2.7.0 行为                                                                                                                                  | 对设计的影响                                                                                                                                                                                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Server 生命周期              | 插件按 Location 执行 `setup`，同一进程可能加载多份模块副本。                                                                                          | 额度缓存挂在 `globalThis` 的版本化 `Symbol.for` 单例上，跨 Location 共享同一份缓存。上游查询不绑定单次 RPC 的取消信号，改用独立超时，避免一个 Location 取消时中断其他正在等待同一共享请求的 Location。 |
| 凭据访问                     | `ctx.integration.connection.active()` 返回带稳定标识的活动连接，`resolve()` 解析为 `Credential.Value`。                                               | 缓存按连接标识隔离，且不自行读取外部凭据文件。                                                                                                                                                         |
| Provider 与 integration 标识 | 模型 `providerID` 与凭据所属 `integrationID` 可以不同，例如 `opencode-go` 复用 `opencode` 连接。                                                      | Provider 表单独记录 `integrationID`，按模型 ID 路由入口、按 `integrationID` 查找活动连接。                                                                                                             |
| Desktop RPC 与权限           | GUI 只需 `server-rpc`，不申请 `server-write`；`Server.RpcAsync` 可指定目标服务器与目录。                                                              | 前端没有任何写操作，查询通过当前会话对应的服务器和目录转发。                                                                                                                                           |
| 会话标题栏与上下文来源       | `session.header` 宿主内置项占用 `order = 10` 与 `20`；当前 `providerId` 来自 `Composer.Model()`，目标服务器与目录来自会话路由与 `Servers.Current()`。 | 指示器挂载在标题栏 `order = 5`，由服务器、目录与 `providerId` 共同构成查询目标。                                                                                                                       |

## 核心机制

### 凭据隔离与请求边界

Server 侧按 provider 和凭据类型构造只读 HTTPS GET 请求，并显式设置 `redirect: "error"`，避免带认证头的请求在服务端重定向时泄露凭据，或把登录跳转页误当作接口响应。针对不适用额度查询的凭据形态（例如 GitHub Copilot 带企业域名元数据的企业凭据），适配器直接视为不适用而不发起请求。

响应 JSON 合法但缺少有效额度字段时，Server 返回空结果而非零额度；如果上游返回非 2xx 状态、请求超时、响应体不是合法 JSON 或解析抛出异常，Server 则返回结构化错误，同样不会把失败折算为零。

### 进程级缓存与刷新控制

`QuotaCache` 以 provider 为键保存成功快照并合并同一连接上的并发读取；空结果与失败结果都不写入缓存。

当活动连接的标识发生变化时，缓存会用新条目替换旧条目。旧连接上尚未结束的请求只能写回已脱离的旧条目，不会污染新连接的缓存。

刷新节奏由 Server 返回的 `refreshAfterMs` 驱动：命中或写入成功快照时按缓存剩余时间调度下一次刷新，响应解析为空时延迟重试，不支持的 provider、无活动连接或凭据不适用时返回 `null` 停止轮询。遇到 `rpc.unavailable` 或 `rpc.method_not_found` 时，Desktop 静默停止刷新；其他网络或服务端错误由 Desktop 按固定间隔重试。

### 目标切换与选择状态

查询目标由服务器、目录与 `providerId` 三者共同确定。任一维度变化，以及服务器断连或重连时，Desktop 都会取消旧定时器、递增请求序号并清空旧快照，迟到响应按序号丢弃。收到凭据切换、凭据更新或 integration 更新事件时，仅当事件属于当前查询目标所在的服务器，才重置状态并重新拉取。

用户点击切换的窗口标签或币种保存在单个全局 `selection` store 中，跨所有 provider 与服务器共享。新快照中找不到已记住项时，订阅类型回退到剩余比例最低的窗口，余额类型回退到第一种币种。

## 关键取舍与已知边界

### 设计取舍

- **查询放在 Server 侧而非 Desktop**：凭据不离开服务器，Desktop 不需要理解各 provider 的认证格式；代价是每次刷新都需要经过一次 RPC。
- **进程级按 provider 共享缓存并由客户端轮询，而不是按窗口隔离或服务端推送**：同一服务器的多个窗口可以共享结果并合并并发请求；代价是各窗口按自己的倒计时拉取，没有主动推送，缓存过期后需要窗口再次请求才会更新。
- **调用 provider 的只读 HTTP 额度接口，而不是复用模型响应中的用量元数据**：可以拿到精确的额度窗口和账户余额，但这些接口并非全部公开稳定，需要随上游变动维护解析器。

### 已知边界

- 缓存只随 Server 进程存活，进程重启后需要重新查询。
- 宿主与上游升级时需要重点复核：`ctx.integration.connection` 的查询与解析行为、`Credential.Value` 的字段形状、`Server.RpcAsync` 的错误类型、Server 事件名（`credential.switched`、`credential.updated`、`integration.updated`）、Desktop 的 `Composer.Model` 与会话路由服务、`session.header` 槽位顺序和 props，以及各 provider 非稳定额度接口的响应结构。
