# OpenCode ACP

在 OpenCode Desktop 中接入外部 ACP（Agent Client Protocol）agent，让模型对话、思考和工具执行在 agent 自身环境中完成，并在 OpenCode 内统一展示流式回复、工具卡片、代码 diff、权限审批和会话历史。

## 特性

- **开箱预设与自定义**：内置 Antigravity（`agy`）预设，支持接入任意自定义 ACP agent。
- **完整交互承载**：支持流式回复、图片/音频/文件附件、权限审批、原生请求区的表单补充输入、计划清单与中断取消。
- **会话与命令集成**：支持 `/acp:<name>` 斜杠命令、输入框上方会话模式/选项菜单，以及打开和继续已有 ACP 会话。
- **多服务器支持**：支持在本机和远端 OpenCode 服务器上分别管理 agent 配置与运行状态。

## 安装

前置条件：

- OpenCode Desktop：最低 2.4.0，已验证 2.4.x（插件设置页与打开 ACP 会话仅支持 Desktop，Web 与 TUI 不完整支持）。
- 目标 Agent CLI：使用 Antigravity 时需在目标服务器安装 `agy` 并完成登录；源码构建需 Node `>=22.12.0` 与 pnpm 11。

在 OpenCode Desktop 所在机器执行：

```bash
opencode plugin add @saltfishpr/opencode-acp@latest
```

或在全局配置 `~/.config/opencode/opencode.json(c)` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-acp@latest"]
}
```

- Desktop 仅从内置本地服务器加载插件界面，因此必须安装到全局配置，不要只加入项目配置。
- 如需在远端服务器运行 agent，也需在对应远端服务器上执行上述安装命令。
- 固定版本时可将 `@latest` 改为精确版本号（如 `@0.1.0`）；本地开发可将包目录绝对路径写入全局 `plugins` 数组。

## 快速上手

1. 打开 OpenCode Desktop，进入 **Settings › ACP**（多服务器时先在右上角选择「此电脑」或目标服务器）。
2. 点击 **添加 Agent**：选择 **Antigravity** 预设（自动填入 `agy acp --process-per-session`，让每个 ACP Session 使用独立 Worker）或填写自定义可执行文件、参数和环境变量（如 `HTTPS_PROXY`）。
3. 点击 **保存并启用**，等待模型发现完成。
4. 在模型选择器中选择该 agent 下的模型并发送消息。

日常使用要点：

- **切换模型与思考等级**：同一对话中可随时切换该 agent 下的模型或 thinking level，上下文不会丢失。对话开始后 provider 会固定为第一条消息使用的 provider：ACP 对话不能切换到原生模型或其他 ACP provider，原生对话不能切换到 ACP 模型；需要更换时请新建对话。若该 ACP provider 之后被停用或移除，旧对话会保持只读，不能继续发送消息。
- **发送附件**：支持图片（上限 5 MB）、音频（上限 20 MB）和文件（1 MB 以内文本文件且 agent 支持时自动附带内容，其余以链接传递）。agent 返回的图片或音频会保存在服务器临时目录并在回复中列出路径。
- **权限审批与中断**：需要确认的操作会弹出权限卡片（允许一次 / 始终允许 / 拒绝）；回复中点击停止按钮可立即取消任务。
- **会话选项**：使用 ACP 模型时，输入框上方会显示 ACP 菜单，可切换模式（Mode）、从 agent 重新加载历史、查看子任务状态。
- **打开 / 继续已有会话**：通过命令面板运行 **打开 / 继续 ACP 会话**，按目录或关键词筛选并打开已有远端会话，也支持从 agent 侧删除未绑定的历史会话。

### 表单请求的行为

- ACP 的表单请求会出现在当前会话的原生请求区，标题带 agent 名称，ACP `message` 作为详情。
- 请求归属于会话：关闭或刷新创建它的窗口不会取消；另一个窗口打开同一会话即可继续回答。
- 同一会话一次只显示一个请求，后续请求排队；请求跟随回合生命周期，没有固定超时。
- 停止回合、删除会话或插件关闭时，请求会取消；已创建的 ACP 表单会在下次窗口 attach 时清理。
- 原生请求区只提供提交和关闭。关闭会以 ACP `cancel` 结束，`decline` 只用于插件无法表达的 schema。
- URL 模式和没有 OpenCode session 的请求会被拒绝。

## 配置

在 OpenCode Desktop 的 **Settings › ACP** 中管理配置，数据保存在 OpenCode 插件存储键 `acp/settings` 中。

全局设置：

| 选项       | 类型   | 默认值   | 说明                                                              |
| ---------- | ------ | -------- | ----------------------------------------------------------------- |
| `logLevel` | string | `"info"` | 日志级别，可选 `debug`、`info`、`warn`、`error`，便于排查运行问题 |

单个 Agent 配置项：

| 选项          | 类型     | 默认值 | 说明                                                                  |
| ------------- | -------- | ------ | --------------------------------------------------------------------- |
| `id`          | string   | 必填   | Provider ID（`native` 为保留值），保存后不可修改                      |
| `name`        | string   | 必填   | 在模型选择器与设置页展示的显示名称                                    |
| `command`     | string   | 必填   | ACP agent 可执行文件名或绝对路径（Antigravity 预设为 `agy`）          |
| `args`        | string[] | `[]`   | 启动参数列表（Antigravity 预设为 `["acp", "--process-per-session"]`） |
| `env`         | object   | `{}`   | 传递给 agent 进程的环境变量键值对                                     |
| `enabled`     | boolean  | `true` | 是否启用该 agent；停用会保留配置，移除会删除配置但保留已有对话        |
| `defaultMode` | string   | `""`   | 新建会话的默认模式；留空则沿用 agent 自身默认模式，不影响旧会话       |

完整配置结构示例（由设置页维护，无需手写文件）：

```json
{
  "revision": 1,
  "logLevel": "info",
  "agents": [
    {
      "id": "antigravity",
      "name": "Antigravity",
      "command": "agy",
      "args": ["acp", "--process-per-session"],
      "env": {
        "HTTPS_PROXY": "http://127.0.0.1:7890"
      },
      "enabled": true,
      "defaultMode": ""
    }
  ]
}
```

环境变量：在每个 agent 的 `env` 字段中按需配置（常见如 `HTTPS_PROXY`、`HTTP_PROXY`），仅作用于该 agent 子进程。

## Tools / Commands / Hooks

### 命令面板命令：`open-session`（打开 / 继续 ACP 会话）

- **用途**：打开 ACP 会话列表弹窗，浏览、搜索、导入或删除外部 ACP agent 保存的会话。
- **参数**：无。
- **示例**：打开全局命令面板，执行 **打开 / 继续 ACP 会话**。

### 动态斜杠命令：`/acp:<name>`

- **用途**：转发当前 ACP agent 在会话中报告的斜杠命令，即使与 OpenCode 内置命令重名也统一带 `acp:` 前缀。
- **参数**：`[参数]`，可选，保留 `/` 后的完整文本发送给 agent。
- **示例**：`/acp:web`、`/acp:compact`。

### GUI 扩展点与 RPC

- **Settings Page (`acp`)**：在 **Settings › ACP** 提供多服务器 agent 管理与日志级别配置。
- **Composer Pill**：在 ACP 会话输入框上方提供模式切换、历史重建与子任务状态查看。
- **Server RPC (`AcpRpc`)**：提供设置读写、agent 启停/重试、会话列表/加载/删除、斜杠命令执行及表单交互桥接。

## 工作原理

```mermaid
flowchart LR
  Desktop[OpenCode Desktop GUI] -->|RPC / 事件流| Server[OpenCode Server + opencode-acp]
  Server -->|stdio / ACP 协议| Agent[外部 ACP Agent 子进程]
  Agent -->|工具执行 / 模型请求| Env[本地环境与远端模型服务]
```

- **外部程序执行与信任前提**：插件会在 OpenCode 服务器上启动配置好的 agent 可执行文件，子进程以 OpenCode 服务器的系统账号运行。**请只在自己或受信任管理员控制的服务器上启用此插件。**
- **文件读写范围**：读写 OpenCode 插件存储（`acp/settings`）保存配置；将 agent 返回的图片/音频附件写入服务器临时目录；其他代码与文件修改均由外部 agent 在其自身环境中执行（OpenCode 自带的 revert / snapshot 对其无效，回退改动请使用 `git`）。
- **网络与配置隔离**：网络请求由外部 agent 自行发起；OpenCode 本身的 agent、skill、MCP 和自定义指令不会传递给远端 ACP agent，它们沿用各自 CLI 的配置。
- **会话恢复与能力差异**：OpenCode 重启后会自动尝试恢复远端上下文，过期或不支持时开启新会话并提示；图片/音频输入、计划卡片、历史重建和删除会话依赖对应 agent 的能力支持。

## 常见问题

| 现象                                  | 解决方法                                                                                                                   |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 插件没有加载 / 看不到 Settings › ACP  | 确认已安装到全局配置而非仅项目配置，且已安装在 Desktop 内置本地服务器上；在 **Settings › Extensions › Plugins** 确认未停用 |
| 版本不兼容 / 提示无法加载会话历史     | 将本地与远端服务器的 OpenCode 升级至已验证的 2.4.x 版本后重试                                                              |
| 模型选择器里看不到新添加的 agent 模型 | 首次启用后等待数秒完成模型发现；在 **Settings › ACP** 检查状态，确认可执行文件已安装且在 `PATH` 中                         |
| 切换模型后又被自动切回                | 对话已开始，provider 已固定；请新建对话后再切换                                                                            |
| 模型列表为空、启动失败或首轮超时      | 在 **Settings › ACP** 查看失败提示，检查目标服务器网络或配置 `HTTPS_PROXY` / `HTTP_PROXY`，再从 **⋯** 点击 **重试**        |
| 提示尚未登录或找不到可执行文件        | 在目标服务器终端运行对应 CLI（如 `agy`）完成登录，或将「可执行文件」改为绝对路径                                           |
| 发送图片或音频后提示被忽略            | 确认当前 agent 与模型支持该媒体类型，且图片不超过 5 MB、音频不超过 20 MB                                                   |
| `/` 菜单里没有 agent 的命令           | 确认当前会话已使用 ACP 模型；切换模型后需发送下一条消息才更新命令列表，重名命令使用 `/acp:<name>`                          |
| 会话列表为空                          | 切换为「全部目录」，确认 agent 正在运行、支持列出/加载会话且原工作目录在服务器上仍存在                                     |

调试方法：在 **Settings › ACP** 将「日志级别」调整为 `debug`，然后查看目标服务器的 OpenCode 日志。

## 开发与贡献

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-acp typecheck
pnpm --filter @saltfishpr/opencode-acp build   # 生成 dist/gui-experimental.cjs
pnpm --filter @saltfishpr/opencode-acp dev     # 监听变更并重新构建
```

本地调试时可将 `packages/opencode-acp` 绝对路径加入全局 `~/.config/opencode/opencode.json(c)` 的 `plugins` 数组。更多开发与发布前验证细节见 [DEVELOPMENT.md](./DEVELOPMENT.md)。修改行为或配置后请同步更新本 README 并运行 `pnpm format`。

## License

[MIT](./LICENSE)
