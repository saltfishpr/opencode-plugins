# AGENTS.md

## 本地开发与校验

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm format
pnpm format:check
pnpm --filter @saltfishpr/<包名> dev
```

## 版本与发布

- 变更用 changeset 描述：`pnpm changeset` 生成 `.changeset/*.md`。功能 PR 合并到 `master` 后，Release workflow 只会开一个 “Version Packages” PR；该 PR 再次合并后才会执行 `changeset publish` 发布到 npm。
- 只有会发到 npm 的包才写 changeset。`private: true` 的包（`packages/opencode-auto-archive`、`shared/gui`）不得出现在 changeset 中：changesets 默认不消费私有包的 changeset，文件会一直留在 `master` 上，使 Release workflow 每次都停在生成 version PR 的阶段，永远执行不到发布。
- 私有包的变更说明写在 PR 描述里。

## OpenCode 官方文档

开发或排查插件 API 时，优先查阅官方 `llms.txt` 索引，避免反复搜索：

- 文档索引：<https://opencode.ai/docs/llms.txt>
- 插件总览：<https://opencode.ai/docs/build/plugins/>
- Server 插件：<https://opencode.ai/docs/build/plugins/server/>
- TUI 插件：<https://opencode.ai/docs/build/plugins/cli/>
- GUI 插件：<https://opencode.ai/docs/build/plugins/gui/>
- RPC：<https://opencode.ai/docs/build/plugins/rpc/>

## Desktop GUI 风格约定

所有 Desktop GUI 插件的视觉与交互必须与 OpenCode Desktop 官方界面对齐，不引入独立的视觉体系：

- **优先使用宿主组件**：弹窗、按钮、输入框、Tooltip、图标、快捷键提示与危险操作确认框（`ctx.dialogs.confirm`）优先使用 `ctx.ui` / `ctx.dialogs`，仅在需要特殊键盘语义或布局时使用原生元素。
- **复用官方设计 Token**：继承宿主字体，颜色统一使用官方 `--v2-*` CSS 变量，保证明暗主题一致。
- **对齐官方排版与交互**：按钮尺寸、padding、间距、弹窗滚动区、悬停与选中高亮状态直接参照官方对应组件实现。
- **遵循插槽顺序**：向 `session.header` 等宿主 Slot 挂载入口时，先核对官方内置项的 `order`（例如内置 Context 用量与“摘要”的排序），避免破坏宿主布局。
- **国际化与文案**：语言键使用 `en` 和 `zh`（宿主按精确键匹配，不要用 `zh-CN`），用户可见文案统一通过 `ctx.t` 获取。
- **复用共享组件**：按服务器维度生效的配置页直接使用 `shared/gui`（`@saltfishpr/opencode-shared-gui`）的 `createServerSelection` 与 `ServerSwitcher`，不要各自实现服务器解析顺序或下拉样式。

## OpenCode Desktop 官方源码位置

官方仓库：<https://github.com/anomalyco/opencode>，必要时浅 clone 到临时目录下方便本地检索

| 模块 / 场景         | 仓库路径                                                 | 说明                                           |
| ------------------- | -------------------------------------------------------- | ---------------------------------------------- |
| Desktop 工程入口    | `packages/desktop`                                       | Electron + SolidJS 桌面端外壳与主进程          |
| 应用主体            | `packages/app`                                           | Desktop / Web 共享的界面与运行时               |
| 共享 UI 组件库      | `packages/ui`                                            | 官方基础组件与样式（Button、Dialog、主题变量） |
| 官方内置 GUI 插件   | `packages/gui-plugins`                                   | 官方插件写法与样式参考（Context、Details 等）  |
| `ctx.ui` 组件映射   | `packages/app/src/runtime/plugin/ui.tsx`                 | 核对插件可调用的组件及透传 props 边界          |
| `session.header` 槽 | `packages/app/src/session/timeline/message-timeline.tsx` | 会话顶部栏插槽位置与布局                       |
| 弹窗与列表样式      | `packages/ui/src/overlays/dialog/dialog.css`             | 弹窗外边距、标题与内容区布局                   |
| 命令列表文字排版    | `packages/app/src/shell/commands/dialog.css`             | 列表项高度、字号、选中与悬浮背景               |
| 时间与状态文字      | `packages/app/src/shell/titlebar/inbox.tsx`              | 状态标签与时间展示样式                         |
| Button 组件与样式   | `packages/ui/src/actions/button/`                        | `normal` / `ghost-muted` 等尺寸、字重与交互态  |
| 进度环组件与样式    | `packages/ui/src/feedback/progress-circle/`              | `compact` 进度环尺寸与动画                     |
| Context 用量按钮    | `packages/gui-plugins/src/context/indicator.tsx`         | 顶部状态按钮排版与配色参考                     |
| “摘要”入口与排序    | `packages/gui-plugins/src/details/renderer.tsx`          | `session.header` 内置入口排序参考              |
