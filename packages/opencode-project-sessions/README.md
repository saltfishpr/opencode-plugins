# OpenCode Project Sessions

> **状态说明**：因 OpenCode Desktop v2.6.0 重构了原生导航与插件运行时，本插件的 Desktop GUI 迁移暂挂（先评估原生会话导航体验后再决定后续投入）；原有 `src/` 源码保留供参考，暂不导出 `./gui-experimental`。

在 OpenCode Desktop 中按项目浏览、搜索和切换本机与远程服务器上的会话。

## 特性

- **项目分组与 OpenCode 一致**：同一 project 下的子目录、worktree、沙盒和共享 remote 的 clone 归入同一项目；非 Git 目录按目录区分。
- **当前项置顶**：当前项目和当前会话排在列表最前，其余按最近执行时间排序。
- **搜索与操作**：支持按项目名、会话标题或目录搜索，可直接新建、归档、删除会话，以及隐藏或恢复项目。
- **状态与主题**：支持中英文、明暗主题和键盘操作，自动保存展开状态、展示数量与筛选范围。

## 安装

本插件原面向 OpenCode Desktop 2.4.x–2.5.x；v2.6.0 起因宿主重构已暂缓 Desktop GUI 迁移，当前版本暂不导出 `./gui-experimental`。桌面插件界面只从全局配置加载。

```bash
opencode plugin add @saltfishpr/opencode-project-sessions@latest
```

也可以把插件加入 `~/.config/opencode/opencode.json(c)`：

```json
{
  "plugins": ["@saltfishpr/opencode-project-sessions@latest"]
}
```

保存后自动加载，无需重启。可在 **Settings › Extensions › Plugins** 中停用。

## 使用

按 `⌘⇧S`（macOS）或 `Ctrl+Shift+S`（Windows/Linux）打开项目会话，也可以点击会话顶部栏的文件夹按钮，或在命令面板执行「打开项目会话」。快捷键可在 **Settings › Shortcuts › Navigation** 修改。

- 项目行提供新建会话和隐藏项目操作。隐藏不会删除会话、worktree 或本地文件，可在「已隐藏」筛选中恢复。
- 永久删除项目会清除该项目的全部会话和托管 worktree，无法撤销。
- 会话行支持归档和永久删除；归档只移出列表，不删除数据。
- 列表只显示未归档的主会话，不包含子智能体会话。

键盘操作：`↑` / `↓` 选择，`←` / `→` 折叠或展开，`Home` / `End` 跳到首尾，`Enter` 打开会话，`Tab` / `Shift+Tab` 切换焦点，`Esc` 关闭。

## 数据说明

插件仅通过 OpenCode Server API 读取项目与会话，并在本地插件 Store 保存浏览状态和已隐藏项目。不读写磁盘上的项目或会话文件，也不发起外部网络请求或执行外部程序。

## 开发

需要 Node `>=22.12.0` 与 pnpm 11。

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-project-sessions typecheck
```

> 当前暂缓 v2.6.0 Desktop GUI 迁移，已移除原有的 `build` / `dev` 打包脚本。

## License

[MIT](./LICENSE)
