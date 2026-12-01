# OpenCode Footer

在 OpenCode Desktop 窗口底部左侧显示当前会话的服务器连接状态、工作区路径和 Git 分支。

## 效果展示

```text
● Local · ~/repos/opencode-tokenspeed · main
```

## 特性

- **一目了然的状态栏**：显示连接状态圆点（绿/灰）、服务器名称、折叠 `$HOME` 为 `~` 的工作区路径与当前 Git 分支。
- **按需自动避让**：首页与新建会话页自动隐藏，非 Git 仓库自动隐藏分支段，路径过长自动省略。
- **可视化自定义**：在 Settings 中独立开关三段内容、调节字号与高度，并实时预览效果。

## 安装

前置条件：

- OpenCode Desktop：最低 2.3.0，已验证 2.4.x（仅支持 Desktop，不包含 TUI；GUI 插件 API 仍为 experimental）。
- 源码构建需 Node `>=22.12.0` 与 pnpm 11。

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

- Desktop 仅从内置本地服务器加载插件界面，需安装到全局配置；保存后自动加载，无需重启。
- 本地开发时可将 `packages/opencode-footer` 绝对路径加入全局 `plugins` 数组；可在 **Settings › Extensions › Plugins** 中单独停用。

## 快速上手

安装完成后自动生效，打开任意已有会话即可在窗口左下角看到页脚：

| 位置        | 内容                                                    | 来源                                     |
| ----------- | ------------------------------------------------------- | ---------------------------------------- |
| 圆点        | 绿色表示 server 已连接，灰色表示未连接                  | 当前会话的 server；无会话时用本地 server |
| server name | 当前 server 的显示名称                                  | `ServerRef.name`                         |
| pwd         | 会话工作区根目录的绝对路径，位于 `$HOME` 下时折叠为 `~` | `MountedSession.directory`               |
| 分支        | 当前 Git 分支，前面带分支图标                           | server 同步的 VCS 数据                   |

首页和新建会话页（输入框旁已显示项目、路径与分支）默认不显示页脚。

## 配置

进入 OpenCode Desktop 的 **Settings › 页脚（Footer）** 进行配置，设置保存在全局存储键 `plugin.opencode-footer.display`，对所有项目生效，并支持在 Settings 中搜索定位。

| 选项       | 类型    | 默认值 | 说明                                        |
| ---------- | ------- | ------ | ------------------------------------------- |
| `server`   | boolean | `true` | 是否显示连接状态圆点和 server 名称          |
| `path`     | boolean | `true` | 是否显示工作区目录路径                      |
| `branch`   | boolean | `true` | 是否显示 Git 分支图标和名称                 |
| `fontSize` | number  | `11`   | 页脚字号（px），可选 `10`、`11`、`12`、`13` |
| `height`   | number  | `24`   | 页脚高度（px），可选 `24`、`28`、`32`、`36` |

三段全部关闭后，窗口底部不再占用空间。完整设置数据结构示例（由 Settings 页面管理）：

```json
{
  "server": true,
  "path": true,
  "branch": true,
  "fontSize": 11,
  "height": 24
}
```

本插件无环境变量配置。

## Tools / Commands / Hooks

本插件不注册自定义 Tool 或斜杠命令，提供以下 Desktop 扩展点：

- **GUI Slot**：在窗口底部左侧渲染页脚状态条。
- **Settings Page (`Footer` / `页脚`)**：提供显示项开关、尺寸调整与实时预览。
- **Desktop IPC (`opencode-footer.home`)**：向 Desktop 主进程读取当前用户主目录路径，用于将路径前缀折叠为 `~`。

## 工作原理

- **数据来源与本地行为**：插件完全在本地运行，不发起外部网络请求，也不执行外部命令。服务器状态和工作区路径来自 OpenCode Desktop 会话状态，Git 分支来自 server 同步的 VCS 数据；通过主进程 IPC 读取 `$HOME` 路径仅用于前端显示折叠。
- **存储范围**：仅通过 OpenCode 插件全局 Store 读写 `plugin.opencode-footer.display`。
- **分支刷新机制**：在 OpenCode 之外执行 `git switch` 后，分支更新依赖 server 推送 `vcs.branch.updated` 事件。

## 常见问题

| 现象                          | 解决方法                                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 插件没有加载 / 看不到页脚     | 确认安装在全局配置而非项目配置，确认当前处于已有会话页（非首页/新建会话页），且未在 **Settings › 页脚** 关闭全部三段 |
| 版本不兼容                    | 确认 OpenCode Desktop 版本不低于 2.3.0（已验证 2.4.x）；GUI 插件 API 为 experimental，升级后需使用匹配版本           |
| 外部切换 Git 分支后页脚未更新 | 切换一次会话即可触发重新同步 VCS 分支状态                                                                            |

调试方法：打开 OpenCode Desktop 开发者工具查看控制台日志，或在 **Settings › Extensions › Plugins** 检查插件加载与启用状态。

## 开发与贡献

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-footer typecheck
pnpm --filter @saltfishpr/opencode-footer build   # 生成 dist/gui-experimental.cjs
pnpm --filter @saltfishpr/opencode-footer dev     # 监听变更并重新构建，Desktop 界面自动刷新
```

修改配置项或行为后请同步更新本 README 并运行 `pnpm format`。

## License

[MIT](./LICENSE)
