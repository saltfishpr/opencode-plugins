# OpenCode Project Sessions

在 OpenCode Desktop 中按项目浏览、搜索和切换本机与远程服务器上的会话。

## 特性

- **项目分组与 OpenCode 一致**：同一 project 下的子目录、worktree、沙盒和共享 remote 的 clone 归入同一项目；非 Git 目录按目录区分。多个服务器的会话汇总在同一个列表中，并标出所属服务器。
- **当前项置顶**：当前项目和当前会话排在列表最前，其余按最近执行时间排序；浏览期间列表顺序保持不变。
- **搜索与操作**：支持按项目名、会话标题或目录搜索（多个关键词同时匹配），可直接新建、归档、删除会话，以及隐藏、恢复或永久删除项目。
- **状态一目了然**：会话行显示待授权、待输入、运行中状态（包含子智能体会话）、Git 分支和最近活动时间。
- **键盘优先**：在搜索框中即可上下选择并回车打开；自动保存展开状态、每个项目的显示数量、筛选范围和滚动位置。

## 安装

前置条件：

- OpenCode Desktop：`>= 2.6.0`（纯 Desktop GUI 插件，无需服务端安装，不包含 TUI）。
- 源码构建需 Node `>= 22.12.0` 与 pnpm 11。

通过 CLI 安装：

```bash
opencode plugin add @saltfishpr/opencode-project-sessions@latest
```

或在全局配置 `~/.config/opencode/opencode.json(c)` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-project-sessions@latest"]
}
```

保存后自动加载，无需重启。可在 **Settings › Extensions › Plugins** 中停用。

## 使用

按 `⌘⇧S`（macOS）或 `Ctrl+Shift+S`（Windows/Linux）打开项目会话，也可以点击会话顶部栏的文件夹按钮，或在命令面板执行「打开项目会话」。

> 该快捷键与 OpenCode 内置的「归档会话」默认快捷键相同。启用本插件后，`⌘⇧S` 打开项目会话；如需保留归档快捷键，可在 **Settings › Shortcuts** 中为任一命令改绑。停用本插件后 `⌘⇧S` 恢复为归档会话。

- 项目行提供新建会话和隐藏项目操作。新建会话会打开该项目目录下的新会话草稿，发送第一条消息后才会创建会话。
- 隐藏不会删除会话、worktree 或本地文件，可在「已隐藏」筛选中恢复。
- 永久删除项目会清除该项目的全部会话（包括已归档会话和子智能体会话）并强制删除托管的 worktree，无法撤销。项目目录、Git 分支和项目元数据保持不变。
- 会话行支持归档和永久删除；归档只移出列表，不删除数据。
- 列表只显示未归档的主会话，不包含子智能体会话。

键盘操作：

| 焦点     | 按键                                             | 作用                                        |
| -------- | ------------------------------------------------ | ------------------------------------------- |
| 搜索框   | `↑` / `↓`                                        | 选择上一行 / 下一行                         |
| 搜索框   | `Enter`                                          | 打开会话、折叠或展开项目、显示更多会话      |
| 搜索框   | `Esc`                                            | 有搜索内容时清空搜索，否则关闭              |
| 会话列表 | `↑` / `↓`、`Home` / `End`、`PageUp` / `PageDown` | 移动选择                                    |
| 会话列表 | `←` / `→`                                        | 折叠或展开项目；在会话行按 `←` 回到所属项目 |
| 会话列表 | `Enter`                                          | 同搜索框                                    |
| 任意     | `Tab` / `Shift+Tab`                              | 在搜索框、筛选按钮和列表之间切换焦点        |

## 权限与数据说明

- 插件通过 OpenCode Server API 读取项目、会话和 Git 分支；归档、删除会话和删除 worktree 需要 `server-write` 权限（`plugin.toml` 中声明 `capabilities = ["server-write"]`），安装时 Desktop 会提示授权。
- 浏览状态（展开状态、显示数量、筛选范围、滚动位置）和已隐藏项目保存在插件全局 Store `navigation`、`removedProjects` 中。OpenCode Desktop 2.5.x 及更早版本保存的浏览状态不会迁移。
- 插件不读写磁盘上的项目或会话文件，不发起外部网络请求，也不执行外部程序。

## 开发与校验

```bash
pnpm --filter @saltfishpr/opencode-project-sessions typecheck
pnpm --filter @saltfishpr/opencode-project-sessions build   # 生成 dist/gui/
pnpm --filter @saltfishpr/opencode-project-sessions dev     # 监听源码与资源变更并重新构建
node scripts/desktop-test.mjs --plugins opencode-project-sessions --watch
```

> `scripts/desktop-test.mjs` 通过 `--plugin-dir` 加载插件，Desktop 会自动授予全部权限；验证 `server-write` 声明需要走包安装路径。

## License

[MIT](./LICENSE)
