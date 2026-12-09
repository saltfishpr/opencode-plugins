# OpenCode ACP

让 OpenCode 把任务异步委派给外部 ACP Agent（如 Antigravity 的 `agy acp`），并在 Desktop 中配置 Agent、查看实时任务时间线。

## 特性

- **异步委派**：模型通过 `acp_delegate` 把任务交给 ACP Agent 后台执行，立即返回 `task_id`；任务结束后结果自动回注到当前会话。已启用的 Agent 列表会自动注入 `acp_delegate` 工具说明，无需每次先调用 `acp_agents`。
- **持续追问与中途转向**：使用 `task_id` 可向同一个 ACP Session 继续发送提示词；对运行中的任务传入 `task_id` 会取消当前轮次并按新提示词继续执行。
- **原生审批**：ACP Agent 发起的 `session/request_permission` 会桥接到 OpenCode 原生权限审批；停止任务时会取消挂起的权限请求。
- **ACP Settings 页**：在 Desktop 中按服务器管理 ACP Agent（预设或自定义）、环境变量与日志级别。
- **任务可视化**：输入框上方的 Composer Pill 显示运行中的任务数；右侧 Session Panel 提供任务列表与实时时间线。
- **任务用量**：任务详情页展示该 ACP 会话的上下文用量（已用 / 窗口大小），悬停可查看完整数值与累计成本。

## 安装

前置条件：

- OpenCode Desktop：最低 2.4.5（仅支持 Desktop）。
- 运行 ACP Agent 的服务器上已安装对应的可执行程序（如 `agy`）。
- 源码构建需 Node `>=22.12.0` 与 pnpm 11。

通过 CLI 安装：

```bash
opencode plugin add @saltfishpr/opencode-acp@latest
```

或在全局配置 `~/.config/opencode/opencode.json(c)` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-acp@latest"]
}
```

- Desktop 仅从内置本地服务器加载插件界面，需安装到全局配置；保存后自动加载，无需重启。
- 本地开发时可将 `packages/opencode-acp` 绝对路径加入全局 `plugins` 数组；可在 **Settings › Extensions › Plugins** 中停用。

## 快速上手

1. 打开 **Settings › ACP**，在页面顶部选择服务器，点击「添加 Agent」，选择预设 `Antigravity`（`agy`，启动命令为 `agy acp --process-per-session`）或「自定义」，保存并启用。
2. 在对话中让模型使用 ACP Agent，例如：「用 agy 帮我审查 `src/` 下的改动」。已启用的 Agent 会自动展示在 `acp_delegate` 的工具说明中，模型可直接后台委派，仅在需要查看可选模型或 Thinking Level 时调用 `acp_agents`。
3. 在输入框上方的 Composer Pill 查看运行中的 ACP 任务数；点击右侧 Session Panel 的「新建标签页」，选择「打开文件」下方的「ACP 任务」查看详情。

### ACP Settings

| 设置项       | 说明                                                                                         |
| ------------ | -------------------------------------------------------------------------------------------- |
| Server       | 各服务器的 Agent 配置与运行状态相互独立；可在 Desktop 内置的「此电脑」与远端服务器之间切换。 |
| Provider ID  | Agent 的唯一标识，仅允许小写字母、数字与连字符，保存后不可修改。                             |
| Display name | 展示名称。                                                                                   |
| Executable   | 可执行文件名或路径。                                                                         |
| Arguments    | 启动参数，可逐项增删。                                                                       |
| Environment  | 环境变量。已保存的值不会回显，界面仅显示「已保存」，输入新值即可替换。                       |
| Log level    | 日志级别：`silent`、`error`、`warn`、`info`（默认）、`debug`。                               |

Agent 支持启用、停用、编辑与移除；移除仅删除配置，不影响已有对话。多处同时修改时会提示配置已变更，需刷新后重试。

打开页面或保存配置后，会自动探测已启用 Agent 的可用状态与模型列表：悬停或聚焦模型数可查看可选模型名称，探测失败时会在行内展示错误原因并支持悬停查看完整信息；也可通过顶部或单项菜单的「重新检测」手动刷新。

### 任务界面

- **Composer Pill**：位于输入框上方，显示当前会话运行中的 ACP 任务数。
- **ACP 任务入口**：右侧 Session Panel「新建标签页」中，位于「打开文件」下方。在单个 Tab 内就地切换任务列表与任务详情，详情页以实时时间线为优先，可手动停止任务。
- **流式回复**：新版 Markdown 排版期间保留已显示的正文，就绪后再替换。无法确认排版就绪时，使用宿主默认渲染。
- **任务状态**：运行中、等待权限、已完成、失败、已取消。

## Tools / Commands / Hooks

### `acp_agents`

- 用途：列出已配置的 ACP Agent；按需探测 Agent 支持的模型、Thinking Level 与模式。
- 参数：
  - `agent`（可选）：要查看的 Agent ID，指定后会自动探测。
  - `probe`（可选，默认 `false`）：为 `true` 时探测所有已启用的 Agent。
  - `refresh`（可选）：为 `true` 时忽略探测缓存并重新探测。
- 说明：默认只返回静态配置，不启动 Agent 进程；探测结果会被缓存。

### `acp_delegate`

- 用途：把任务异步委派给 ACP Agent，向已有任务追问，或中途重定向运行中的任务。
- 参数：
  - `prompt`（必填）：任务指令或追问内容。
  - `agent`（新建任务时必填）：目标 Agent ID（已启用的 Agent 会自动列出在工具说明中）。
  - `task_id`（可选）：已有任务 ID，用于向同一个 ACP Session 追问；若目标任务仍在运行或等待权限，会中断当前轮次并按新提示词继续执行。
  - `title`（可选）：新任务的简短标题。
  - `model`（可选）：模型 ID，取自 `acp_agents` 的探测结果。
  - `thinking_level`（可选）：Thinking Level ID，取自 `acp_agents` 的探测结果。
- 行为：立即返回 `task_id` 与状态，不阻塞对话；任务完成或失败后，结果以 `<background-result>` 自动送回当前会话（`delivery: "steer"`），并同步维护会话内的运行中/近期任务上下文以跨压缩保留 `task_id`。手动停止任务会静默入队，不自动唤醒新一轮回复。
- 超长输出：正文超过 16,000 个 UTF-16 代码单元时，通知中仅包含预览，并标明完整 UTF-8 文件在 OpenCode Server 上的临时路径和总字节数。可在服务器上读取该文件，临时文件可能被系统清理。

示例：

```json
{ "agent": "agy", "title": "审查改动", "prompt": "审查 src/ 下最近的改动并列出风险" }
```

追问：

```json
{ "task_id": "<上次返回的 task_id>", "prompt": "请展开第 2 条风险" }
```

## 工作原理

```mermaid
flowchart LR
  Model["OpenCode 模型"] -->|acp_delegate| TM["Task Manager"]
  TM -->|ACP v1 / stdio| Agent["ACP Agent 子进程"]
  Agent -->|session/request_permission| PB["Permission Bridge"]
  PB --> Native["OpenCode 原生审批"]
  Agent -->|session 事件| TP["Timeline Publisher"]
  TP -->|增量 SSE| GUI["Desktop 任务界面"]
  TM -->|完成 / 失败 / 停止| Model
```

- **外部程序**：插件在 OpenCode Server 所在机器上，按 Settings 中配置的命令、参数与环境变量启动 ACP Agent 子进程。请仅配置你信任的程序；Agent 在其自身环境中执行对话与工具。
- **权限**：Agent 的权限请求逐个桥接到原生审批，拒绝某个 ACP 权限不会影响其他任务或原生工具。
- **存储**：持久化任务元数据（标题、Agent、状态等）；超长结果的正文另存为临时文件。服务器重启后，查看或追问任务时按需通过 `session/load` 从 ACP Agent 恢复时间线（需 Agent 支持）。
- **时间线推送**：运行中的任务以增量 SSE 推送到 Desktop。
- **网络**：插件本身不发起外部网络请求；ACP Agent 子进程的网络行为取决于其自身实现。

## 常见问题

| 现象                       | 解决方法                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------- |
| 插件没有加载 / 没有 ACP 页 | 确认已安装到全局配置，并在 **Settings › Extensions › Plugins** 确认插件已启用。       |
| 版本不兼容                 | 确认 OpenCode Desktop 版本不低于 2.4.5；升级 Desktop 后同步更新插件。                 |
| 模型提示没有可用 Agent     | 在 **Settings › ACP** 添加并启用 Agent，确认所选服务器正确。                          |
| Agent 无法启动             | 确认可执行文件在服务器 `PATH` 中，参数与环境变量正确；将日志级别调为 `debug` 后重试。 |
| 重启后无法查看任务历史     | 历史由 ACP Agent 保存并按需 `session/load`；该 Agent 不支持加载会话时无法恢复。       |
| 服务器离线或不兼容         | 重新连接服务器，并更新该服务器上的 ACP 插件。                                         |

调试方法：在 **Settings › ACP** 把 Log level 调为 `debug`，并查看 OpenCode Server 日志与 Desktop 开发者工具控制台。

## 开发与贡献

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-acp typecheck
pnpm --filter @saltfishpr/opencode-acp build   # 生成 dist/gui-experimental.cjs
pnpm --filter @saltfishpr/opencode-acp dev     # 监听变更并重新构建
```

术语约定见 [GLOSSARY.md](./GLOSSARY.md)。修改行为后请同步更新本 README 并运行 `pnpm format`。

## License

[MIT](./LICENSE)
