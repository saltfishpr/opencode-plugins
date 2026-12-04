# OpenCode ACP

将运行在 OpenCode Server 上的外部 ACP（Agent Client Protocol）agent 接入为 OpenCode provider 与后台委托工具，支持流式回复、思维链、工具调用卡片、原生权限审批与表单输入。

## 特性

- **接入为原生 Provider**：将已启用的 ACP agent 注册为独立 provider（`acp-<id>`），自动发现模型、思考等级（variant）与会话模式，支持流式文本、思维链、工具调用卡片和图片附件。
- **后台委托与多轮追问**：提供 `acp_agents` 与 `acp_delegate` 工具，可在任意对话中将任务交由外部 ACP agent 在后台执行，并支持按 `taskID` 追问；输入框上方的任务胶囊实时展示进度并支持一键停止。
- **原生权限审批与表单输入**：将外部 agent 发起的权限请求与表单补充输入（Elicitation）转换为 OpenCode 原生审批卡片和交互表单，支持单次允许、始终允许与拒绝。
- **多服务器独立配置**：在 OpenCode Desktop 的 **Settings › ACP** 中按服务器（本机「此电脑」或远端服务器）独立管理 agent、启动参数、环境变量、默认模式与日志级别，并内置 Antigravity（`agy acp --process-per-session`）预设。
- **进程复用与会话保护**：同一 OpenCode Server 共享单个常驻 Agent Connection，避免重复拉起子进程；同时锁定单会话的 provider 绑定，避免跨 provider 切换导致上下文错乱。

## 安装

前置条件：

- OpenCode Desktop / Server：已验证 2.4.x（基于 `@opencode/plugin` 2.4.2 构建；Desktop 设置页与任务胶囊依赖 experimental GUI 插件 API）。
- 目标 OpenCode Server 上已安装并完成登录认证的外部 ACP agent 可执行程序（例如 Antigravity CLI `agy`）。
- 源码构建需 Node `>=22.12.0` 与 pnpm 11。

通过 CLI 安装：

```bash
opencode plugin add @saltfishpr/opencode-acp@latest
```

或在全局配置 `~/.config/opencode/opencode.json(c)` 的 `plugins` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-acp@latest"]
}
```

- Desktop 仅从内置本地服务器加载插件界面，界面插件必须安装到全局配置，不能仅写入项目配置。
- 如需在远端 OpenCode Server 上运行 ACP agent，也必须在对应远端服务器上安装本插件。
- 本地开发时可将 `packages/opencode-acp` 的绝对路径加入全局 `plugins` 数组，并移除同名的 npm 包条目以避免重复加载。

## 快速上手

### 1. 配置并启用 ACP Agent

1. 打开 OpenCode Desktop 的 **Settings › ACP**，在顶部选择目标服务器。
2. 点击 **添加 Agent**，可选择内置的 `Antigravity` 预设，或选择 **自定义** 填写显示名称、Provider ID、可执行文件、启动参数与环境变量。
3. 点击 **保存并启用**。插件会在后台启动 agent 并自动发现可用模型与模式，待状态变为 **可用** 即可使用。

### 2. 使用方式

本插件提供两种使用方式：

- **直接作为模型 Provider 对话**：新建对话，在模型选择器中选中对应 ACP provider（ID 为 `acp-<id>`）下的模型及思考等级后直接发送消息。
- **在普通对话中后台委托（Tool 调用）**：在任意对话中让当前模型调用 `acp_agents` 查看可用 agent 和模型，再调用 `acp_delegate` 将子任务委派给外部 ACP agent 在后台执行。执行期间可在输入框上方的 **ACP 任务** 胶囊中查看状态或停止任务，任务结束后结果会作为队列消息自动回传到当前对话。

使用约束：

- 单个会话在首次发消息后会固定绑定到原生 provider 或某个 ACP provider，中途不能跨 provider 切换（同一 ACP provider 内可以切换模型或思考等级）。
- ACP 会话暂不支持 Fork 或回退历史（Revert）；如需重新开始，请新建会话。

## 配置

本插件不通过 `opencode.json(c)` 的插件 `options` 配置。所有配置保存在对应 OpenCode Server 的持久化存储（`acp/settings`）中，通过 **Settings › ACP** 页面管理。

### Agent 配置项

| 选项          | 类型                     | 默认值 | 说明                                                                                     |
| ------------- | ------------------------ | ------ | ---------------------------------------------------------------------------------------- |
| `id`          | `string`                 | 必填   | Provider ID 后缀，仅支持小写字母、数字和连字符（`^[a-z0-9][a-z0-9-]*$`），保存后不可修改 |
| `name`        | `string`                 | 必填   | 在设置页和模型列表中展示的名称                                                           |
| `command`     | `string`                 | 必填   | 可执行文件名（按 `PATH` 解析）或绝对路径                                                 |
| `args`        | `string[]`               | `[]`   | 传递给可执行文件的启动参数列表                                                           |
| `env`         | `Record<string, string>` | `{}`   | 启动子进程时附加的环境变量；保存后仅向界面回传键名（`envKeys`），不回显明文值            |
| `enabled`     | `boolean`                | `true` | 是否启用该 agent；停用后会等待进行中的轮次结束后回收子进程                               |
| `defaultMode` | `string`                 | `""`   | 新建 ACP 会话时的默认会话模式；留空表示沿用 agent 自身默认模式                           |

### 服务器全局配置项

| 选项       | 类型                                                 | 默认值   | 说明                                          |
| ---------- | ---------------------------------------------------- | -------- | --------------------------------------------- |
| `logLevel` | `"silent" \| "error" \| "warn" \| "info" \| "debug"` | `"info"` | 控制当前服务器上 `[acp]` 服务端日志的输出级别 |

服务端存储结构示例（由设置页自动维护，无需手动编辑）：

```json
{
  "revision": 1,
  "logLevel": "info",
  "agents": [
    {
      "id": "agy",
      "name": "Antigravity",
      "command": "agy",
      "args": ["acp", "--process-per-session"],
      "env": {},
      "enabled": true,
      "defaultMode": ""
    }
  ]
}
```

内置预设：

- **Antigravity**：`id: "agy"`，`command: "agy"`，`args: ["acp", "--process-per-session"]`

## Tools / Commands / Hooks

### Custom Tools（命名空间 `acp`）

#### `acp_agents`

- **用途**：列出当前服务器上已配置的 ACP agent、可用状态、模型与思考等级、会话模式，以及当前会话已启动的 ACP 后台任务。需要为 `acp_delegate` 选择模型时应先调用此工具。
- **参数**：无（`{}`）。
- **示例**：

```json
{}
```

#### `acp_delegate`

- **用途**：在后台向 ACP agent 委派一条指令，调用立即返回 `taskID`，最终结果会在完成后作为队列消息回传到当前对话。省略 `taskID` 会创建新任务；传入已有 `taskID` 会继续追问该任务（若上一轮仍在运行，会先取消当前轮再开始新一轮）。
- **参数**：

| 参数          | 类型     | 必填 | 说明                                                   |
| ------------- | -------- | ---- | ------------------------------------------------------ |
| `instruction` | `string` | 是   | 发送给外部 ACP agent 的具体指令（非空字符串）          |
| `agent`       | `string` | 否   | 目标 agent 的 ID 或名称；仅配置一个可用 agent 时可省略 |
| `taskID`      | `string` | 否   | 已有任务 ID；传入时在原任务上追问                      |
| `model`       | `string` | 否   | 指定模型 ID 或名称                                     |
| `thinking`    | `string` | 否   | 指定该模型支持的思考等级（`thought_level`）            |

- **示例**：

```json
{
  "agent": "agy",
  "instruction": "分析 packages/opencode-acp 的目录结构并总结核心模块职责",
  "thinking": "medium"
}
```

### Provider、Hooks 与其他扩展点

- **Provider 与 AI SDK Hook**：通过 `ctx.provider.transform` 将每个已启用且发现到模型的 agent 注册为 `acp-<id>` provider，并通过 `ctx.aisdk.hook("sdk" / "language")` 绑定到 `AcpLanguageModel`（AI SDK `LanguageModelV3` 适配器）。
- **Session Hooks**：
  - `model.request`：为 ACP 请求注入内部会话头，并校验会话与 provider 的单向绑定及 Fork/Revert 限制。
  - `context`：对 ACP provider 清空宿主注入的 `system` prompt，由外部 agent 自行维护上下文。
  - `title` / `compaction` / `generate`：拦截宿主辅助请求（从首条用户消息本地派生标题；上下文压缩交由外部 agent 管理；拒绝辅助 `generate` 请求）。
- **Permission Hook & Session Events**：通过 `permission.hook("evaluate")` 将外部 agent 的审批说明显示在原生审批卡片上；订阅 `session.model.selected` 自动回退不合法的跨 provider 切换，订阅 `session.revert.committed` 标记回退后的 ACP 会话失效。
- **Server RPC（`acp`）与 Desktop GUI**：注册 `acp` RPC（提供设置读写、agent 启停与能力目录刷新（`refreshAgent`）、任务列表/停止以及 Elicitation 表单查询与提交等方法，并发出 `taskChanged`、`elicitation`、`elicitationCancelled` 事件）；在 Desktop 端挂载 **Settings › ACP** 设置页、输入框上方 **ACP 任务** 胶囊，以及原生 `mcp-elicitation` 表单桥接。

## 工作原理

```mermaid
flowchart LR
  GUI["Desktop GUI (Settings / TaskPill / Form)"] <-->|RPC acp| Server[OpenCode Server 插件]
  Chat[OpenCode 对话 / 模型调用] --> Bridge[ProviderBridge / TaskService]
  Bridge --> Server
  Server <-->|ACP v1 NDJSON stdio| Agent[外部 ACP Agent 子进程]
  Agent -.->|"Reverse Request (Permission / Elicitation)"| Server
  Server -.->|原生审批卡片 / 表单| GUI
```

- **外部程序执行范围**：插件按用户在设置页配置的 `command`、`args` 与 `env`，在 OpenCode Server 上通过 `child_process.spawn(..., { shell: false })` 启动外部 ACP agent 子进程，使用 stdin/stdout 进行 ACP v1 NDJSON 通信，并缓存在内存中的 stderr 片段用于错误诊断。
- **文件与网络访问范围**：插件自身不直接读写项目文件，也不主动发起外部网络请求；实际的代码读写、命令执行与模型调用均由外部 ACP agent 在会话对应的工作目录（Location）内执行。需要用户确认的敏感操作或补充参数，会通过反向请求以 OpenCode 原生权限卡片或表单形式交由用户决定。
- **数据存储与信任前提**：插件仅在 OpenCode Server 的 `ctx.storage` 中保存 agent 配置（`acp/settings`）与后台任务记录（`acp/task/v1/*`），并在会话 `metadata.acpProvider` 中记录绑定关系。请仅配置来源可信的可执行文件与环境变量。

更多核心概念与术语约定可参阅 [GLOSSARY.md](./GLOSSARY.md)。

## 常见问题

| 现象                                    | 解决方法                                                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 插件没有加载或提示「未加载 ACP 插件」   | 确认已安装到全局配置 `~/.config/opencode/opencode.json(c)` 的 `plugins` 数组，并在远端服务器场景下同时在远端安装    |
| 版本不兼容                              | 确认 OpenCode Desktop 与 Server 均为兼容的 2.4.x 版本，并将 `@saltfishpr/opencode-acp` 更新到最新版                 |
| 状态显示「找不到可执行文件」            | 确认 `command` 在目标 OpenCode Server 的 `PATH` 中，或在设置页填写可执行文件的绝对路径，或通过 `env.PATH` 补充路径  |
| 状态显示「启动失败」或提示登录 / 超时   | 先在目标服务器上手动登录并运行该 CLI 确认可正常启动，然后在 **Settings › ACP** 点击 **刷新**                        |
| 无法切换模型或提示不支持 Fork / Revert  | 单个会话不能在原生 provider 与 ACP provider 之间切换，ACP 会话暂不支持 Fork 与回退历史；请新建对话                  |
| 后台任务一直显示「等待审批 / 等待输入」 | 在当前会话中处理弹出的原生权限审批卡片或补充输入表单；若不再需要，可在输入框上方的 **ACP 任务** 胶囊中点击 **停止** |

调试方法：在 **Settings › ACP** 中将 **日志级别** 调整为 `debug`，查看目标 OpenCode Server 日志中带 `[acp]` 前缀的输出（日志仅记录生命周期、方法名和错误，不会输出 prompt、文件内容、环境变量或 token）；界面与表单相关问题可打开 OpenCode Desktop 开发者工具控制台查看日志。

## 开发与贡献

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-acp typecheck
pnpm --filter @saltfishpr/opencode-acp build   # 生成 dist/gui-experimental.cjs
pnpm --filter @saltfishpr/opencode-acp dev     # 监听变更并重新构建
```

本地调试时，将 `packages/opencode-acp` 的绝对路径加入全局 `~/.config/opencode/opencode.json(c)` 的 `plugins` 数组并移除同名的 npm 包条目，重启 OpenCode Server 或在 **Settings › Extensions › Plugins** 中重新加载即可生效。

修改配置、工具或交互行为后请同步更新本 README，并在提交前运行 `pnpm format` 与 `pnpm format:check`。

## License

[MIT](./LICENSE)
