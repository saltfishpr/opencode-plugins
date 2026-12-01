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

## 从源码使用

插件通过 npm 分发，仓库不包含构建产物。想使用未发布的代码时，clone 后本地构建：

```bash
git clone https://github.com/saltfishpr/opencode-plugins.git
cd opencode-plugins
pnpm install
pnpm build
```

需要 Node 22.12 或更高，以及 pnpm 11。构建完成后，把要用的包目录绝对路径加进全局 `~/.config/opencode/opencode.json(c)`：

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-plugins/packages/opencode-footer"],
}
```

Desktop 通过包的 `exports` 读取 `dist/gui-experimental.cjs`，所以源码改动后需要重新构建；调试时用 `pnpm --filter <包名> dev` 保持监听构建。

## 开发

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm format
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

- `pnpm-workspace.yaml` 的 `catalog` 统一管理公共依赖（多个包共用、宿主提供、需要跨包对齐的运行时依赖）的版本，升级时只改一处；包内专用的集成依赖和工具写在该包的 `package.json`。
- 插件 id 与包名解耦：server 入口在 `Plugin.define` 中显式声明 id；footer、navigation-rail、project-sessions 原本只有 GUI 入口，额外提供一个只声明 id 的 server 入口来保持 id 稳定。改包名不会影响设置键和命令 id。

## 升级 OpenCode 依赖

`@opencode/plugin` 和 `@opencode/client` 的版本固定在根目录 `pnpm-workspace.yaml` 的 `catalog` 中，其他共享依赖也在同一个 `catalog` 里。升级步骤：

1. 修改 `catalog` 中的版本号，运行 `pnpm install` 更新 lockfile。
2. 运行 `pnpm typecheck` 和 `pnpm build` 确认构建通过。
3. 用目标版本的 OpenCode 验证受影响的插件入口（server、GUI、TUI）。

## 发布

使用 [changesets](https://github.com/changesets/changesets) 管理版本，发布通过 npm [trusted publishing](https://docs.npmjs.com/trusted-publishers)（OIDC）完成，仓库不保存 npm token。

首次发布时每个包只需 bootstrap 一次，因为 npm 只允许给已经存在的包配置 trusted publisher：

1. 在本机登录 npm（需要开启 2FA）：

   ```bash
   npm login --registry=https://registry.npmjs.org
   ```

2. 在仓库根目录逐包发布 `0.1.0`：

   ```bash
   for dir in packages/*; do (cd "$dir" && pnpm publish --access public --no-git-checks); done
   ```

3. 为每个包配置 trusted publisher（需要 npm >= 11.15.0）：

   ```bash
   npm install -g npm@^11.15.0
   for pkg in opencode-acp opencode-deepseek-websearch opencode-footer opencode-navigation-rail opencode-project-sessions opencode-quota-monitor opencode-tokenspeed; do
     npm trust github "@saltfishpr/$pkg" \
       --file release.yml \
       --repo saltfishpr/opencode-plugins \
       --allow-publish \
       --registry https://registry.npmjs.org \
       --yes
   done
   ```

   新建的 trusted publisher 配置必须在 2 天内完成第一次 OIDC 发布，否则会过期。配置完成后尽快发一个 changeset 并合并 Version Packages PR。

之后的日常发布：

1. 改完代码后运行 `pnpm changeset`，选择受影响的包、版本类型并写变更说明。
2. 合并 PR 后，Release workflow 自动创建 Version Packages PR，更新版本号和 `CHANGELOG.md`。
3. 合并该 PR，workflow 通过 OIDC 把版本号变化的包发布到 npm，并打 git tag。

OIDC 发布会在 public 仓库中自动生成 npm provenance。`release.yml` 里的 bootstrap 检查会在有包尚未发布时跳过发布步骤，避免首次配置前反复失败。
