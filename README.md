# OpenCode Plugins

这个仓库维护一组 OpenCode 插件，每个插件是 `packages/` 下的独立 npm 包。

## 插件

| 包                                        | 入口               | 说明                                            |
| ----------------------------------------- | ------------------ | ----------------------------------------------- |
| `@saltfishpr/opencode-acp`                | server + gui       | 把外部 ACP agent 接入 OpenCode                  |
| `@saltfishpr/opencode-deepseek-websearch` | server             | 用 DeepSeek Search API 提供内置 websearch       |
| `@saltfishpr/opencode-footer`             | gui                | Desktop 底栏显示连接状态、工作区路径和 Git 分支 |
| `@saltfishpr/opencode-navigation-rail`    | gui                | 对话轮次导航                                    |
| `@saltfishpr/opencode-project-sessions`   | gui                | 按项目分组的会话导航                            |
| `@saltfishpr/opencode-quota-monitor`      | server + gui       | provider 配额与余额监控                         |
| `@saltfishpr/opencode-tokenspeed`         | server + tui + gui | 实时 token 速度和首 token 延迟                  |

## 安装

发布后通过 npm 安装：

```bash
opencode plugin add @saltfishpr/opencode-footer@latest
```

`@latest` 会跟随最新版本自动更新；需要固定版本时改用 `@0.1.0` 这样的精确版本。Desktop 只从内置的本地服务器加载插件界面，因此即使只在本机使用，也要把它加到全局配置。

## 开发

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm format
```

本地调试单个插件时，把包目录的绝对路径加入全局 `~/.config/opencode/opencode.json(c)` 的 `plugins` 数组：

```jsonc
{
  "plugins": ["/Users/you/repos/opencode-plugins/packages/opencode-footer"],
}
```

GUI 插件改动后运行监听构建，Desktop 中的界面会随之刷新：

```bash
pnpm --filter @saltfishpr/opencode-footer dev
```

## 结构

```text
packages/
  opencode-acp/
  opencode-deepseek-websearch/
  opencode-footer/
  opencode-navigation-rail/
  opencode-project-sessions/
  opencode-quota-monitor/
  opencode-tokenspeed/
```

- 共享依赖版本固定在 `pnpm-workspace.yaml` 的 `catalog` 中，升级依赖只改这一处。
- 每个包的 `dist/gui-experimental.cjs` 纳入版本控制；CI 会检查构建产物与源码一致。
- 插件 id 与包名解耦：server 入口在 `Plugin.define` 中显式声明 id；footer、navigation-rail、project-sessions 原本只有 GUI 入口，额外提供一个只声明 id 的 server 入口来保持 id 稳定。改包名不会影响设置键和命令 id。

## 发布

使用 [changesets](https://github.com/changesets/changesets) 管理版本和发布：

1. 改完代码后运行 `pnpm changeset`，选择受影响的包、版本类型并写变更说明。
2. 合并 PR 后，Release workflow 自动创建 Version Packages PR，更新版本号和 `CHANGELOG.md`。
3. 合并该 PR，workflow 把版本号变化的包发布到 npm，并打 git tag。

首次发布前需要在仓库设置中添加 `NPM_TOKEN`（npm Automation token）。发布使用 npm provenance，仓库需要是 public。
