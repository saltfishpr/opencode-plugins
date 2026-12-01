# OpenCode Project Sessions

在 OpenCode Desktop 中按项目分组浏览、搜索和切换本机与远程服务器上的会话。

## 特性

- **按项目跨端浏览**：当前项目与当前会话置顶，可展开全部项目查看本机与远程服务器的未归档主会话。
- **多关键词搜索**：支持按项目名、会话标题或目录组合检索，自动展开匹配项目。
- **快捷项目管理**：支持在项目下直接新建会话、归档/删除会话，以及无损隐藏或恢复已移除项目。
- **记住浏览状态**：自动保存项目展开状态、展示数量与筛选范围，支持中英文、主题与完整键盘操作。

## 安装

前置条件：

- OpenCode Desktop：最低 2.4.0，已验证 2.4.1 / 2.4.x（仅支持 Desktop；GUI 插件 API 仍为 experimental）。
- 源码构建需 Node `>=22.12.0` 与 pnpm 11。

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

- Desktop 仅从内置本地服务器加载插件界面，需安装到全局配置；保存后自动加载，无需重启。
- 本地开发时可将 `packages/opencode-project-sessions` 绝对路径加入全局 `plugins` 数组；可在 **Settings › Extensions › Plugins** 中停用。

## 快速上手

安装后可通过以下任一方式打开项目会话弹窗（主页和会话页均可用）：

- **快捷键**：macOS 按 `⌘⇧S`（`Command + Shift + S`）；Windows/Linux 按 `Ctrl + Shift + S`（可在 **Settings › Shortcuts › Navigation** 修改或禁用）。
- **会话页按钮**：点击顶部「摘要」右侧的文件夹图标。
- **命令面板**：执行 **打开项目会话 / Open project sessions**。

浏览与操作说明：

- **排序规则**：当前项目和当前会话分别置顶；其余项目和会话按最近执行时间（取创建时间、最近一次执行开始/结束时间的最大值）降序排列。初始加载期间持续排序，加载完成或开始交互后保持已有行顺序，新项追加到末尾。
- **项目操作**：悬浮或聚焦项目行，可点击新建图标在该服务器与根目录下创建新会话，或点击垃圾桶图标从普通列表隐藏项目（保留所有会话、worktree 与本地文件，同一服务器上该项目所有 worktree 一并隐藏）。已隐藏项目可在「已移除」筛选中查看并一键恢复。
- **会话操作**：悬浮或聚焦会话行，可归档（从列表移除）或永久删除（需确认，无法撤销）。
- **使用范围**：仅展示未归档的主会话（不含子智能体会话）；不发送消息，不替换原生侧边栏；「待授权 / 待输入」提示取决于已同步状态，不替代原生通知。

键盘操作：

| 操作                                               | 按键                |
| -------------------------------------------------- | ------------------- |
| 从搜索框进入列表                                   | `↓`                 |
| 上下选择（焦点在列表行）                           | `↑` / `↓`           |
| 移到列表首尾（焦点在列表行）                       | `Home` / `End`      |
| 展开或折叠项目（焦点在项目行）                     | `→` / `←`           |
| 返回项目标题（焦点在会话行）                       | `←`                 |
| 打开会话（焦点在会话行）                           | `Enter`             |
| 在输入框、列表和操作按钮间切换焦点                 | `Tab` / `Shift+Tab` |
| 执行新建、移除、恢复、归档或删除（焦点在对应按钮） | `Enter` / `Space`   |
| 关闭弹窗                                           | `Esc`               |

## Tools / Commands / Hooks

### 命令面板命令：`open`（打开项目会话 / Open project sessions）

- **用途**：打开项目会话导航弹窗。
- **默认快捷键**：`mod+shift+s`（分类 `navigation`）。
- **示例**：在命令面板搜索「打开项目会话」或直接按下快捷键。

### GUI 扩展点

- **GUI Slot (`session.header`)**：在会话顶部栏渲染文件夹快捷按钮，悬浮提示当前快捷键。

## 工作原理

- **数据来源与缓存**：插件通过 OpenCode 客户端 API 读取本机和已连接远端服务器的项目与会话信息，并在内存中维护按服务器区分的快照缓存；服务器断开时保留已加载的会话，恢复连接后可重试刷新。
- **本地存储范围**：仅通过 OpenCode 插件全局 Store 读写 `navigation`（展开状态、展示条数、滚动位置、筛选范围）与 `removedProjects`（隐藏项目记录），不直接读写磁盘上的项目或会话文件。
- **网络与外部程序**：除与已连接的 OpenCode Server 通信外，不发起外部网络请求，也不执行外部程序。

## 常见问题

| 现象                      | 解决方法                                                                                           |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| 插件没有加载 / 看不到图标 | 确认已安装到全局配置而非仅项目配置，并在 **Settings › Extensions › Plugins** 确认插件已启用        |
| 版本不兼容                | 确认 OpenCode Desktop 版本为 2.4.x（已验证 2.4.1）；GUI 插件 API 为 experimental，跨版本可能不兼容 |
| 快捷键与其他功能冲突      | 进入 **Settings › Shortcuts › Navigation** 修改或禁用该命令的快捷键                                |
| 某台服务器的会话未更新    | 检查该远程服务器连接状态，恢复连接后点击弹窗中的「重试」刷新                                       |
| 找不到曾经隐藏的项目      | 在筛选区切换到「已移除」即可查看并一键恢复                                                         |

调试方法：打开 OpenCode Desktop 开发者工具查看控制台日志，检查服务器请求错误或插件加载日志。

## 开发与贡献

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-project-sessions typecheck
pnpm --filter @saltfishpr/opencode-project-sessions build   # 生成 dist/gui-experimental.cjs
pnpm --filter @saltfishpr/opencode-project-sessions dev     # 监听变更并重新构建
```

修改交互或行为后请同步更新本 README 并运行 `pnpm format`。

## License

[MIT](./LICENSE)
