# AGENTS.md

`README.md` 面向使用者，记录功能、安装、快捷键和浏览交互。本文件记录开发流程、集成边界和实现约束。

## 开发与验证

- 使用 pnpm 安装依赖。运行 `pnpm run dev` 监听 `src/` 变更并重新构建；本地目录加载的插件在重新构建后自动重载。
- 源码变更后运行 `pnpm run typecheck` 和 `pnpm run build`。文档变更后核对描述与源码一致。
- `dist/gui-experimental.cjs` 已纳入版本控制，供本地目录安装直接使用。通过构建更新产物，不直接编辑产物；提交源码时包含对应产物。
- 提交前检查 `git diff --check`。未经用户要求，不新增单元测试。

## OpenCode 集成

当前依赖 OpenCode 2.4.x 的 experimental GUI plugin API。升级依赖或调整集成时，先核实目标版本的 API；官方文档入口为 <https://opencode.ai/docs/build/plugins/gui>。

- 插件 id 为 `opencode-project-sessions`，命令、快捷键和 store 都以它为前缀；GUI 入口不声明 id。
- 插件只有 GUI 入口，不添加 server 入口或额外认证流程。查询使用 `ctx.servers.get(id).client`，复用 Desktop 已认证的连接。
- 入口按钮注册在 `session.header`，排序值为 `30`，位于内置“摘要”的 `20` 之后；主页通过命令面板和快捷键访问。
- 命令 ID 为 `opencode-project-sessions.open`。通过 `Command.bind` 提供默认快捷键，用户设置优先；Tooltip 通过 `ctx.keybinds.keybind` 读取生效值。
- 中文语言键使用 `zh`，英文使用 `en`。宿主按语言键精确匹配，`zh-CN` 会导致简体中文界面回退英文。用户可见文案通过 `ctx.t` 获取。

## 数据与导航

修改 `src/model.ts`、`src/data.ts` 或导航逻辑前，阅读 [README.md 的“浏览与切换”](README.md#浏览与切换)。用户可见行为以该节为准，实现时保留以下约束：

- 按 server 和完整项目根目录分组，同一项目的 worktree 合并；全局项目下的无关目录分别分组。过滤子会话和已归档会话。
- 会话列表沿 `cursor.next` 读取全部分页。分页期间收到的会话事件优先于旧页面数据；刷新完成前保留缓存中的旧页面，连接失败时保留已加载结果。
- 排序与时间显示统一使用 `sessionActivityTime`；项目活跃时间取组内最大值，在会话置顶前计算。初始加载完成或用户开始交互时冻结排序快照，快照仅在本次弹窗内有效。
- 当前会话计入项目的展示数量。展开状态、展示数量、筛选范围和非搜索滚动位置存入宿主全局 store。
- 打开弹窗时的定位或滚动恢复只执行一次；程序触发的滚动不冻结排序。
- 打开会话前重新读取会话详情，确认未归档后调用 `ctx.tabs.open`；观察实际路由切换成功后关闭弹窗，失败时保留列表并显示错误。
- 归档或删除成功后，同步更新列表缓存和分页变更记录；失败时保留条目并显示错误。
- 请求使用取消信号。弹窗关闭时取消请求，移除事件订阅并清理计时器。
- 分支信息来自宿主已有的 VCS 数据；没有分支时，仅显示与项目根目录不同的会话目录。
- 运行状态基于会话信息和宿主已同步的请求；授权、表单列表可能尚未加载。服务器断开时隐藏实时状态。

## UI 约束

修改 `src/navigator.tsx` 和 `src/styles.css` 时，遵循 README 的交互说明和以下约束：

- 弹窗、输入框、通用操作按钮、图标和快捷键提示使用 `ctx.ui`。项目行、会话行、筛选和“显示更多”使用原生 `<button>`，保留现有键盘语义。列表继承宿主字体，颜色使用官方 `--v2-*` 变量。
- 搜索框占满弹窗内容宽度。标题、搜索与筛选区、底部快捷键固定，仅列表内部滚动；小窗口保留弹窗外边距。
- 项目和会话行的高亮铺满同一宽度。会话不显示前置图标，标题、错误提示和“显示更多”文字与项目名称左对齐。
- 项目名只在项目标题显示。会话没有分支或不同目录时，省略副标题；项目和会话列表均不显示 Tooltip，入口按钮保留功能与快捷键提示。
- 当前会话始终保持高亮，悬浮其他项目或会话时可同时高亮。选中与悬浮背景使用同一颜色，当前会话另有左侧竖线，不显示“当前”文字标签。
- 行内操作使用图标按钮，与项目或会话行按钮平级，避免嵌套按钮或触发行点击。删除确认使用宿主 `ctx.dialogs.confirm`，并设置 `danger: true`。

### 官方 UI 源码参考

调整组件外观或宿主布局适配时，查阅以下源码。链接固定到已核验的快照，不是 OpenCode 2.2.5 的版本标签：

<https://github.com/anomalyco/opencode/tree/ffe6fed58334d921f64a86a8d86128bff5a4b566>

| 场景              | 源码路径                                                 |
| ----------------- | -------------------------------------------------------- |
| 弹窗布局与标题    | `packages/ui/src/overlays/dialog/dialog.css`             |
| 列表文字排版      | `packages/app/src/shell/commands/dialog.css`             |
| 时间与状态文字    | `packages/app/src/shell/titlebar/inbox.tsx`              |
| `ctx.ui` 组件映射 | `packages/app/src/runtime/plugin/ui.tsx`                 |
| header 插槽位置   | `packages/app/src/session/timeline/message-timeline.tsx` |
| “摘要”入口排序    | `packages/gui-plugins/src/details/renderer.tsx`          |
