# OpenCode ACP

让 OpenCode 把任务异步委派给外部 ACP Agent（如 Antigravity 的 `agy acp`），并在 Desktop 中配置 Agent、查看实时任务时间线。

## 特性

- **异步委派**：模型通过 `acp_delegate` 把任务交给 ACP Agent 后台执行，立即返回 `task_id`，完成后结果自动回注当前会话。
- **持续追问与中途转向**：用 `task_id` 可向同一 ACP Session 继续发送提示词；对运行中的任务传入 `task_id` 会中断当前轮次并按新提示词继续执行。
- **原生审批**：ACP Agent 的权限请求会桥接到 OpenCode 原生权限审批；停止任务时会取消挂起的权限请求。
- **ACP Settings**：按服务器管理 ACP Agent（预设或自定义）、启动参数、环境变量与日志级别。
- **任务可视化**：输入框上方的 Composer Pill 显示运行中的任务数；右侧 Session Panel 提供任务列表与实时时间线。
- **任务用量**：任务详情展示 ACP 会话的上下文用量（已用 / 窗口大小），悬停可看完整数值与累计成本。

## 安装

前置条件：

- OpenCode Desktop `>= 2.6.6`（仅支持 Desktop）。
- 运行 ACP Agent 的服务器上已安装对应可执行程序（如 `agy`）。

```bash
opencode plugin add @saltfishpr/opencode-acp@latest
```

## 快速上手

1. 打开 **Settings › ACP**，在页面顶部选择服务器，点击「添加 Agent」，选择预设 `Antigravity`（`agy`，启动命令为 `agy acp --process-per-session`）或「自定义」，保存并启用。
2. 在对话中让模型使用 ACP Agent，例如：「用 agy 帮我审查 `src/` 下的改动」。模型先通过 `acp_agents` 查看可用 Agent，再调用 `acp_delegate` 后台委派。
3. 在输入框上方查看运行中的任务数；在右侧 Session Panel「新建标签页」中选择「ACP 任务」查看列表与详情。详情页显示实时时间线并可手动停止任务，状态包括运行中、等待权限、已完成、失败、已取消。

## 配置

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

Agent 支持启用、停用、编辑与移除；移除不会删除已有任务记录，但旧任务无法继续追问，重启后也无法再加载该 Agent 的时间线。多处同时修改时会提示配置已变更，需刷新后重试。

打开页面或保存配置后会自动探测已启用 Agent 的可用状态与模型列表：悬停或聚焦模型数可查看可选模型，探测失败时在行内展示原因并支持悬停查看完整信息；也可通过「重新检测」手动刷新。

## 可用工具

- `acp_agents`：查看已配置的 ACP Agent，按需探测可用模型与 Thinking Level。
- `acp_delegate`：把任务委派给 ACP Agent，支持用 `task_id` 追问或转向运行中的任务。委派前先用 `acp_agents` 查看当前启用的 Agent 与默认模式。

## 数据与隐私

插件在 OpenCode Server 所在机器上启动你配置的 ACP Agent 程序，请仅配置可信程序。Agent 子进程会继承 OpenCode Server 的进程环境变量，并叠加此处配置的环境变量；配置值保存在服务器插件存储中。Agent 的权限请求会进入 OpenCode 原生审批；任务记录保存在服务器上，超长输出会另存为临时文件，临时文件可能被系统清理。为在时间线中展示工具读取的图片，内置 Agent 适配器会在 Server 本机读取工具调用引用的图片文件（仅常规文件，按魔数识别 PNG / JPEG / GIF / WebP / BMP，单张不超过 4 MiB，单会话最多缓存 64 张且总计不超过 32 MiB）。插件本身不发起外部网络请求，ACP Agent 的网络行为取决于其自身实现。

## 常见问题

| 现象                   | 解决方法                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| 模型提示没有可用 Agent | 在 **Settings › ACP** 添加并启用 Agent，确认所选服务器正确。                                              |
| Agent 无法启动         | 确认可执行文件在服务器 `PATH` 中，参数与环境变量正确；将日志级别调为 `debug` 后重试。                     |
| 重启后无法查看任务历史 | 确认原 Agent 配置仍存在且已启用；历史由 ACP Agent 保存并在需要时加载，该 Agent 不支持加载会话时无法恢复。 |
| 服务器离线或不兼容     | 重新连接服务器，并更新该服务器上的 ACP 插件。                                                             |

调试方法：在 **Settings › ACP** 把 Log level 调为 `debug`，并查看 OpenCode Server 日志与 Desktop 插件运行日志。

## License

[MIT](./LICENSE)
