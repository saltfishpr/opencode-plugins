# `@saltfishpr/opencode-quota-monitor` 设计文档

## 背景与目标

OpenCode Desktop 的 Performance Meter 只显示会话运行指标，不显示当前 provider 的订阅剩余额度或账户余额。插件在会话标题栏增加一个指示器，在 OpenCode Server 侧使用当前 OpenCode 连接凭据查询额度，再把去掉认证信息的快照返回 Desktop。

1. 用户在当前会话使用受支持的 provider 时，看到该 provider 的订阅额度窗口或账户余额；切换会话、服务器或 provider 时自动切换目标。
2. 订阅默认显示剩余比例最低的窗口，余额默认显示第一种币种；点击可在多个窗口或币种之间切换，选择由 Desktop 插件的全局 store 保存。
3. 查询失败时保留上一次成功结果并标记为过期，永远不把缺失或解析失败当成零额度；无历史数据时显示重试入口。
4. 认证信息只留在 Server 侧，Desktop 只接收额度数值、窗口标签、重置时间和更新时间。

生效条件：OpenCode Desktop 与当前连接的 Server 均启用本插件，当前会话所选 provider 在支持列表中，且服务器上存在对应类型的有效连接。provider 不受支持、登录方式不兼容或返回空额度时，指示器隐藏。

## 宿主约束与前置事实

以下行为按 OpenCode Desktop v2.6.6 与仓库锁定的 `@opencode/plugin` 2.6.6 接口核实。

| 主题               | OpenCode v2.6.6 行为                                                                                            | 对设计的影响                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Server 生命周期    | 插件按 Location 执行 `setup`，同一进程可能加载多份模块副本。                                                    | 额度缓存放在 `globalThis` 的版本化 `Symbol.for` 单例中，跨 Location 共享同一份缓存。            |
| 凭据访问           | `ctx.integration.connection.active()` 返回当前活动连接，`resolve()` 解析为 `Credential.Value`；连接有稳定标识。 | 只使用 OpenCode 已解析的当前连接凭据，不自行读取其他位置的凭据文件；缓存按连接标识隔离。        |
| Provider 标识      | 模型 provider ID 与凭据所属 integration 可以不同，例如 OpenCode Go 使用 `opencode` 连接。                       | Provider 表单独记录 `integrationID`，查询时用模型 provider ID 入口、凭据 integration 查找连接。 |
| Desktop 插件与 RPC | GUI manifest 声明 `contract = "1.22"`、只需 `server-rpc`；`Server.RpcAsync` 可指定服务器和目录。                | 查询 RPC 通过选中的服务器与目录转发；不申请 `server-write`，前端没有写操作。                    |
| 会话标题栏挂载     | `session.header` 内置项使用 `order = 10` 与 `20`；会话和 Composer 服务提供当前 provider。                       | 指示器挂在标题栏 `order = 5`，按当前会话的服务器、目录和 provider 组成查询目标。                |

## 总体架构

```mermaid
flowchart LR
  subgraph Desktop["OpenCode Desktop"]
    Slot["会话标题栏指示器"]
    Store[("selection store")]
    UI["进度环 / 徽标 / 提示浮层"]
    Slot --> UI
    Store --> Slot
  end

  subgraph Server["OpenCode Server 进程"]
    RPC["Quota.read RPC"]
    Cache["QuotaCache（进程级单例）"]
    Resolver["Provider 表与凭据解析"]
    Cred["ctx.integration.connection"]
    RPC --> Cache --> Resolver --> Cred
  end

  Provider["Provider 官方只读接口"]
  Slot -->|Server.RpcAsync| RPC
  Resolver -->|HTTPS| Provider
```

### 模块职责

| 模块                         | 职责                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `src/index.ts`               | 注册 `Quota.read` RPC，读取活动连接、解析凭据并在缓存内执行查询，把错误映射为结构化原因。          |
| `src/providers.ts`           | 维护受支持 provider 表，按凭据类型生成请求地址、认证头和响应解析函数。                             |
| `src/cache.ts`               | 进程级缓存：按 provider 保存快照与待处理请求，按连接标识区分条目，合并并发读取并控制过期时间。     |
| `src/rpc.ts`、`src/types.ts` | 定义额度快照、错误原因、RPC schema 与 provider 适配接口。                                          |
| `gui/init.ts`                | 挂载标题栏指示器，确定查询目标、调度刷新、维护过期标记与选择状态，渲染进度环、余额文案和提示浮层。 |
| `gui/rpc-client.ts`          | 封装 Desktop 到 Server 的 RPC 调用，校验返回结构，并区分服务不可用、方法不存在与普通错误。         |

## 核心机制

### Provider 适配与额度解析

每个 provider 适配器确认凭据类型和元数据是否受支持，构造只读 GET 请求，并把响应解析成订阅窗口或余额列表。解析不到有效数据时按“无额度”处理，不换算成零。

- 订阅类 provider 输出剩余百分比窗口（`0` 到 `100`）和可选重置时间；余额类 provider 输出金额与 ISO 4217 币种。
- 请求固定 `redirect: "error"`，认证头只在 Server 侧构造，不进入 RPC 返回值。

### 缓存、并发与刷新调度

`QuotaCache` 以 provider ID 为键，每个条目记录连接身份、成功快照和正在进行的读取。

- 同一连接上的并发读取合并为一个待处理 Promise；读取完成后写入 60 秒缓存，返回下一次刷新延迟。
- 连接身份变化时替换条目，旧连接的待处理请求只能写回已脱离的旧条目，不能污染新连接。
- 失败结果不写入缓存；Server 返回错误或解析为空时由 Desktop 按 60 秒重试，凭据不适用时停止刷新，成功快照按缓存剩余时间调度下一次刷新。
- 查询请求使用 15 秒超时；错误原因区分 `http`、`timeout`、`network` 与 `credential`。

### Desktop 目标切换与展示

指示器只在当前会话处于活动状态、桌面与服务器连接正常，且 Composer 有可用 provider 时显示。查询目标由服务器、目录和 provider ID 组成；任一维度变化都会取消旧定时器、递增请求序号并立即清空旧快照，未完成的响应按序号丢弃。

- 连接恢复、凭据切换/更新、integration 更新或会话路由失效时重新确定目标或清空查询。
- 成功快照按 `selection` 全局 store 中记住的窗口标签或币种展示；找不到已记住项时，订阅回退到剩余最低的窗口，余额回退到第一种币种。
- 查询失败保留上次成功快照并标记过期，点击可立即重试；没有历史快照时显示可点击的重试入口。不支持的 provider、凭据不适用或成功返回空额度时隐藏指示器。
- 插件卸载或窗口释放时取消定时器并递增请求序号，阻止迟到响应更新界面。

## 关键取舍与已知边界

### 设计取舍

- 查询放在 Server 侧：凭据不离开服务器，Desktop 不需要理解各 provider 的认证格式；代价是每次刷新都要经过 RPC。
- 缓存按 provider 共享而不按客户端隔离：同一服务器的多个窗口共享结果并合并并发请求；代价是各窗口按自己的倒计时刷新，没有主动推送，缓存过期后需要窗口再次请求才会更新。
- 使用 provider 的只读 HTTP 接口而非模型用量元数据：能拿到精确的额度窗口和余额，但这些接口并非全部公开稳定，需要随 provider 变更维护解析器。

### 已知边界

- 不支持的 provider、不兼容的登录方式或空额度时保持隐藏，不尝试猜测额度。
- 失败不显示为零；解析异常返回空结果，网络或认证错误以结构化原因返回。缓存按进程存活，重启后需要重新查询。
- 宿主版本耦合：`ctx.integration.connection` 的连接查询与凭据解析、`Credential.Value` 的字段形状、`Server.RpcAsync` 返回的错误类型、Desktop 的 `Composer.Model` / 会话路由服务和 `session.header` 槽位顺序。升级 OpenCode 或 provider 接口时需要复核凭据解析与响应字段。
