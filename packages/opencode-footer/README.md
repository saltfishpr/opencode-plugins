# OpenCode Footer

在 OpenCode Desktop 窗口底部显示当前会话的服务器连接状态、工作区路径和 Git 分支。

## 效果展示

```text
● Local · ~/repos/opencode-plugins · main
```

## 特性

- **一目了然的状态栏**：内置服务器健康状态指示器与名称、折叠主目录为 `~` 的工作区路径（采用与 OpenCode Desktop 一致的本地规则，同时兼容本地与远程 macOS/Linux/Windows 服务器）以及当前 Git 分支。
- **快捷交互**：点击服务器段可跳转至 **Settings › Servers**，点击路径或 Git 分支可一键复制。
- **按需自动避让**：首页与新建会话页默认隐藏，非 Git 仓库自动隐藏分支段，路径过长自动省略。
- **可视化自定义**：在 **Settings › 页脚（Footer）** 中开关页脚与各内置项、切换停靠侧（`left` / `right`）、拖拽或点击上下移按钮调整顺序、调节字号与高度，并实时预览效果。

## 安装

前置条件：

- OpenCode Desktop：`>= 2.6.0`（纯只读 GUI 插件，无需服务端安装，不包含 TUI）。
- 源码构建需 Node `>= 22.12.0` 与 pnpm 11。

通过 CLI 安装：

```bash
opencode plugin add @saltfishpr/opencode-footer@latest
```

或在全局配置 `~/.config/opencode/opencode.json(c)` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-footer@latest"]
}
```

## 快速上手

安装完成后自动生效，打开任意已有会话即可在窗口底部看到页脚：

| 内置项   | 内容                                                     | 来源                                                      |
| -------- | -------------------------------------------------------- | --------------------------------------------------------- |
| `server` | 服务器连接状态指示器（`ui.serverIndicator`）与服务器名称 | `Servers.List()` / `Servers.Health()`                     |
| `path`   | 会话工作区目录，位于用户主目录下时折叠为 `~`             | `props.directory`（与 Desktop 一致的本地 `~` 路径折叠）   |
| `branch` | 当前 Git 分支，前面带分支图标                            | `GET /api/vcs`（`Server.Resource`）+ `vcs.branch.updated` |

首页和新建会话页（输入框旁已显示项目、路径与分支）不显示页脚。

## 配置

进入 OpenCode Desktop 的 **Settings › 页脚（Footer）** 进行配置，设置保存在插件全局 Store `display`，支持在 Settings 中搜索定位：

- **显示页脚**：一键开关整个底部状态栏。
- **左侧 / 右侧**：独立开关 `server`、`path`、`branch`，通过「显示位置」切换左右侧，按住拖拽手柄上下或跨侧拖动排序（也提供上移 / 下移按钮）。
- **尺寸**：字号支持 `10`、`11`、`12`、`13 px`，高度支持 `24`、`28`、`32`、`36 px`。
- **恢复默认**：设置页右上角一键还原全部配置。

## 权限与工作原理

- **零特权纯只读**：纯 Desktop GUI 插件，无需服务端安装，`plugin.toml` 不声明任何 `capabilities`（`contract = "1.15"`）。
- **路径折叠**：按与 OpenCode Desktop 一致的本地规则识别 `/Users/<user>`、`/home/<user>`、`/root` 与 `<D>:\Users\<user>` 并折叠为 `~`，无需向服务器发起额外请求。
- **分支实时刷新**：通过 `Server.Resource("/api/vcs?location[directory]=...")` 读取当前分支，并订阅 `Server.OnEvent("vcs.branch.updated", { server: "*" })` 在分支切换时即时刷新。
- **数据存储**：仅使用插件全局 Store `display` 持久化界面设置。

## 开发与校验

```bash
pnpm --filter @saltfishpr/opencode-footer typecheck
pnpm --filter @saltfishpr/opencode-footer build   # 生成 dist/gui/
pnpm --filter @saltfishpr/opencode-footer dev     # 监听源码与资源变更并重新构建
```

## License

[MIT](./LICENSE)
