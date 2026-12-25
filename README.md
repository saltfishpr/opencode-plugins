# OpenCode Plugins

给 [OpenCode](https://opencode.ai) 用的插件集合：轮次导航、项目会话、额度监控、输出速度、ACP 后台任务委派等。

## 插件列表

| 包名                                                                                | 功能                                                                                                                                       | 端            |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| [`@saltfishpr/opencode-acp`](./packages/opencode-acp)                               | 把任务异步委派给外部 ACP Agent，在 Desktop 查看实时任务时间线并处理权限审批                                                                | Desktop       |
| [`@saltfishpr/opencode-navigation-rail`](./packages/opencode-navigation-rail)       | 会话右侧悬浮轮次导航轨，支持悬停预览与点击快速跳转                                                                                         | Desktop       |
| [`@saltfishpr/opencode-predict`](./packages/opencode-predict)                       | 根据最近的对话在输入框中提示下一条消息，按 `Tab` 填入草稿                                                                                  | Desktop       |
| [`@saltfishpr/opencode-project-sessions`](./packages/opencode-project-sessions)     | 按项目分组浏览、搜索和切换本机与远程服务器上的会话，支持隐藏、恢复和永久删除项目                                                           | Desktop       |
| [`@saltfishpr/opencode-quota-monitor`](./packages/opencode-quota-monitor)           | 在 Performance Meter 旁显示 provider 订阅剩余额度或账户余额                                                                                | Desktop       |
| [`@saltfishpr/opencode-tokenspeed`](./packages/opencode-tokenspeed)                 | 实时显示 LLM 输出速度与首 token 延迟（TTFT）                                                                                               | Desktop / TUI |
| [`@saltfishpr/opencode-openui`](./packages/opencode-openui)                         | 在回复中查看图表、编辑表单和表格，按当前值试算；通过卡片按钮插入消息草稿或确认打开外链                                                     | Desktop       |
| [`@saltfishpr/opencode-deepseek-websearch`](./packages/opencode-deepseek-websearch) | 为 DeepSeek 对话注入官方联网工具，并为其他模型提供 `websearch` 服务                                                                        | CLI / Desktop |
| [`@saltfishpr/opencode-pstack`](./packages/opencode-pstack)                         | 把 Cursor 的 `pstack` 与 `cursor-team-kit` 工作流移植为 OpenCode 插件，支持多模型委派与 Desktop 配置页（私有包，暂未发布 npm，仅源码安装） | CLI / Desktop |
| [`@saltfishpr/opencode-mailbox`](./packages/opencode-mailbox)                       | 为原生 subagent 和 ACP 任务提供委派时可选的 Agent 邮箱，支持本地持久化与本地 HTTP MCP 端点                                                 | CLI / Desktop |
| [`@saltfishpr/opencode-browser`](./packages/opencode-browser)                       | 让原生子会话和 ACP 任务操作各自打开的 Desktop Browser 标签，新标签通知不会唤醒父会话                                                       | Desktop       |

## 安装

### 一键安装

默认从 npm 安装全部已发布插件；需要尚未发布的包或私有包 `opencode-pstack` 时，加 `--from git` 从源码安装。支持在命令末尾追加插件名只装部分插件（可省略 `@saltfishpr/` 前缀）。

macOS / Linux（[`install.sh`](./scripts/install.sh)）：

```bash
# 从 npm 安装全部已发布插件
curl -fsSL https://raw.githubusercontent.com/saltfishpr/opencode-plugins/master/scripts/install.sh | bash

# 只安装指定插件
curl -fsSL https://raw.githubusercontent.com/saltfishpr/opencode-plugins/master/scripts/install.sh | bash -s -- opencode-tokenspeed opencode-acp

# 从 Git 源码安装全部插件
curl -fsSL https://raw.githubusercontent.com/saltfishpr/opencode-plugins/master/scripts/install.sh | bash -s -- --from git
```

Windows PowerShell 7（[`install.ps1`](./scripts/install.ps1)）：

```powershell
# 从 npm 安装全部已发布插件
irm https://raw.githubusercontent.com/saltfishpr/opencode-plugins/master/scripts/install.ps1 | iex

# 只安装指定插件
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/saltfishpr/opencode-plugins/master/scripts/install.ps1))) opencode-tokenspeed opencode-acp

# 从 Git 源码安装全部插件
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/saltfishpr/opencode-plugins/master/scripts/install.ps1))) -From git
```

Git 模式需要 Git、Node.js `>= 22.12.0` 和 pnpm 11（可用 Corepack）；重复执行会强制更新脚本管理的源码目录，不要在其中保留本地修改。

常用参数：

| 参数（sh / pwsh）          | 说明                                         | 默认值   |
| -------------------------- | -------------------------------------------- | -------- |
| `--from` / `-From`         | 安装来源（`npm` 或 `git`）                   | `npm`    |
| `--list` / `-List`         | 列出默认安装的已发布插件                     | -        |
| `--tag` / `-Tag`           | npm 标签或版本号                             | `latest` |
| `--opencode` / `-Opencode` | `opencode` CLI 路径（也可用 `OPENCODE_BIN`） | 自动探测 |
| `--repo` / `-Repo`         | Git 仓库地址                                 | 本仓库   |
| `--ref` / `-Ref`           | Git 分支、标签或提交                         | `master` |

传入 `--repo` 或 `--ref` 时会自动使用 git 模式；完整选项见 `--help`。自定义 OpenCode 配置目录可设置 `OPENCODE_CONFIG_DIR`。

### 安装单个插件

```bash
opencode plugin add @saltfishpr/opencode-tokenspeed@latest
```

也可以直接写入 `~/.config/opencode/opencode.json(c)`（固定版本时把 `@latest` 换成版本号）：

```json
{
  "plugins": ["@saltfishpr/opencode-tokenspeed@latest"]
}
```

安装完成后，如 OpenCode 正在运行，请重启服务或在 **Settings › Extensions › Plugins** 中重新加载。Desktop 2.6.6+ 可从本机或远端服务器加载已安装的 GUI 插件；需要在远端服务器上运行的插件（如 ACP Agent）也要安装到对应服务器上。

## 开发

本仓库是 pnpm monorepo。公开插件通过 Changesets 独立发布到 npm（`@saltfishpr/*`）；`opencode-pstack` 为私有包，仅从源码安装。文档规范见 [docs/documentation-guide.md](./docs/documentation-guide.md)。

前置条件：

- Node.js `>=22.12.0`
- pnpm 11（仓库通过 `package.json#packageManager` 固定版本，可用 Corepack）

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm format        # 写入格式化结果
pnpm format:check  # CI 使用的检查
```

发布流程：变更提交前用 `pnpm changeset` 记录受影响包与摘要；推送到 `master` 后由 GitHub Actions 通过 Changesets 创建版本 PR，版本 PR 合并后发布。存在尚未首次发布到 npm 的公开包时，发布工作流会跳过 Changesets 步骤。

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
