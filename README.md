# OpenCode Plugins

给 [OpenCode](https://opencode.ai) 用的插件集合：轮次导航、项目会话、额度监控、输出速度、ACP 后台任务委派等。每个插件独立安装，按需选用。

## 插件列表

| 包名                                                                                | 功能                                                                                                                                                | 端            |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| [`@saltfishpr/opencode-acp`](./packages/opencode-acp)                               | 把任务异步委派给外部 ACP Agent，在 Desktop 查看实时任务时间线并处理权限审批                                                                         | Desktop       |
| [`@saltfishpr/opencode-navigation-rail`](./packages/opencode-navigation-rail)       | 会话右侧悬浮轮次导航轨，支持悬停预览与点击快速跳转                                                                                                  | Desktop       |
| [`@saltfishpr/opencode-predict`](./packages/opencode-predict)                       | 根据最近的对话在输入框中提示下一条消息，按 `Tab` 填入草稿                                                                                           | Desktop       |
| [`@saltfishpr/opencode-project-sessions`](./packages/opencode-project-sessions)     | 按项目分组浏览、搜索和切换本机与远程服务器上的会话，支持隐藏、恢复和永久删除项目                                                                    | Desktop       |
| [`@saltfishpr/opencode-quota-monitor`](./packages/opencode-quota-monitor)           | 在 Performance Meter 旁显示 provider 订阅剩余额度或账户余额                                                                                         | Desktop       |
| [`@saltfishpr/opencode-tokenspeed`](./packages/opencode-tokenspeed)                 | 实时显示 LLM 输出速度与首 token 延迟（TTFT）                                                                                                        | Desktop / TUI |
| [`@saltfishpr/opencode-openui`](./packages/opencode-openui)                         | 在回复中查看图表、编辑表单和表格，按当前值试算；通过卡片按钮插入消息草稿或确认打开外链                                                              | Desktop       |
| [`@saltfishpr/opencode-deepseek-websearch`](./packages/opencode-deepseek-websearch) | 为 DeepSeek 对话注入官方联网工具，并为其他模型提供 `websearch` 服务                                                                                 | CLI / Desktop |
| [`@saltfishpr/opencode-pstack`](./packages/opencode-pstack)                         | 将 Cursor `pstack` 与 `cursor-team-kit` 原生移植为 OpenCode 插件，内置 78 个 Skill、多模型委派与 Desktop 配置页（私有包，暂未发布 npm，仅源码安装） | CLI / Desktop |
| [`@saltfishpr/opencode-mailbox`](./packages/opencode-mailbox)                       | 为原生 subagent 和 ACP task 提供委派时可选的 Agent 邮箱，支持 SQLite 持久化、本地 HTTP MCP 端点和会话隔离                                           | CLI / Desktop |
| [`@saltfishpr/opencode-browser`](./packages/opencode-browser)                       | 让原生子会话和 ACP 任务操作各自打开的 Desktop Browser 标签，新标签通知不会唤醒父会话                                                                | Desktop       |

各插件的功能细节、配置项与常见问题见对应包的 README。

## 安装

### 安装单个插件

```bash
opencode plugin add @saltfishpr/opencode-tokenspeed@latest
```

也可以直接在全局配置 `~/.config/opencode/opencode.json(c)` 的 `plugins` 中添加包名：

```json
{
  "plugins": ["@saltfishpr/opencode-tokenspeed@latest"]
}
```

- Desktop 2.6.6+ 可从当前连接的本机或远端服务器加载已安装的 GUI 插件；需要跨项目使用时安装到全局配置，仅针对活动项目使用时也可写入项目配置。
- 需要在远端服务器上运行时（如 ACP agent），也要在对应服务器上安装。
- 固定版本时把 `@latest` 换成精确版本号。

### 一键安装全部插件（从 Git 源码）

[`install-plugins.sh`](./scripts/install-plugins.sh)（macOS / Linux）和 [`install-plugins.ps1`](./scripts/install-plugins.ps1)（Windows）会把仓库克隆到 OpenCode 配置目录，安装依赖并构建，然后把 `packages/` 下的每个插件链接到全局插件目录。重复执行会拉取指定分支的最新代码并重新构建。

需要 Git、Node.js `>=22.12.0` 与 pnpm 11（可用 Corepack）。脚本管理的源码目录会被强制更新到远程内容，不要在其中保存本地修改；已存在的同名插件目录会先备份到 `<插件目录上级>/plugin-backups/` 再替换为链接。

先克隆仓库并进入目录，然后运行脚本：

```bash
git clone https://github.com/saltfishpr/opencode-plugins.git
cd opencode-plugins
./scripts/install-plugins.sh
```

Windows 使用 PowerShell 7：

```powershell
pwsh -ExecutionPolicy Bypass -File .\scripts\install-plugins.ps1
```

Windows 上通过目录联接（junction）链接插件，不需要开发者模式或管理员权限。PowerShell 版本使用 `-Repo`、`-Ref`、`-Dir`、`-PluginDir` 对应下表中的参数。

常用参数：

| 参数                      | 说明                  | 默认值                                               |
| ------------------------- | --------------------- | ---------------------------------------------------- |
| `-r, --repo <url>`        | 仓库地址              | `https://github.com/saltfishpr/opencode-plugins.git` |
| `-b, --ref <ref>`         | 分支、标签或提交      | `master`                                             |
| `-d, --dir <path>`        | 源码目录              | `~/.config/opencode/plugin-sources/opencode-plugins` |
| `-p, --plugin-dir <path>` | OpenCode 全局插件目录 | `~/.config/opencode/plugins`                         |

对应的环境变量为 `OPENCODE_PLUGINS_REPO`、`OPENCODE_PLUGINS_REF`、`OPENCODE_PLUGINS_SOURCE`、`OPENCODE_PLUGIN_DIR`，以及 `OPENCODE_CONFIG_DIR`。

安装完成后，如果 OpenCode 正在运行，请重启服务，或在 **Settings › Extensions › Plugins** 中重新加载。

## 开发

本仓库是 pnpm monorepo。公开插件通过 Changesets 独立发布到 npm（`@saltfishpr/*`）；`opencode-pstack` 为私有包，仅从源码安装。新增或修改插件 README 请参考 [docs/package-readme-template.md](./docs/package-readme-template.md)。

前置条件：

- Node.js `>=22.12.0`
- pnpm 11（仓库通过 `package.json#packageManager` 固定版本，可用 Corepack）

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm format        # 写入格式化结果
pnpm format:check  # CI 使用的检查
```

开发单个插件时使用过滤命令，例如：

```bash
pnpm --filter @saltfishpr/opencode-tokenspeed dev      # 监听构建 Desktop 界面包
pnpm --filter @saltfishpr/opencode-tokenspeed build
```

本地调试 Desktop 插件时，可以使用 `scripts/desktop-test.mjs` 启动基于 `RUNE_DIRS_ROOT` 与 `--plugin-dir` / `--plugin-hot` 的隔离实例：

```bash
node scripts/desktop-test.mjs --list
node scripts/desktop-test.mjs --plugins opencode-tokenspeed --watch
```

## License

[MIT](./LICENSE)
