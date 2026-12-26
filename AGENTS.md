# AGENTS.md

## 仓库文档规范

@docs/documentation-guide.md

## TypeScript 类型约定

- **优先具名类型**：SDK/schema 已导出具名类型时直接引用，避免在变量、属性、参数标注中写 `Awaited<ReturnType<...>>`、`Parameters<...>`、`Extract<...>`。例如 session 相关类型从 `@opencode/client` 引入 `SessionInfo`、`SessionMessageInfo`、`SessionMessageAssistant`、`SessionSyntheticInput`；schema 类型可用 `@opencode/plugin` 的导出（如 `Skill.Info`）。
- **本地共享形状**：跨文件共享的本地工厂返回类型若简单，优先导出具名 `interface`（如 `Persistence`）而不是在调用点写 `ReturnType<typeof ...>`；没有合适具名类型的标准句柄（`setTimeout`、`task.delay`）可保留 `ReturnType`。

## OpenCode 官方文档

开发或排查插件 API 时，优先查阅官方 `llms.txt` 索引，避免反复搜索：

- 文档索引：<https://opencode.ai/docs/llms.txt>
- 插件总览：<https://opencode.ai/docs/build/plugins/>
- Server 插件：<https://opencode.ai/docs/build/plugins/server/>
- TUI 插件：<https://opencode.ai/docs/build/plugins/cli/>
- GUI 插件：<https://opencode.ai/docs/build/plugins/gui/>
- RPC：<https://opencode.ai/docs/build/plugins/rpc/>
- 官方仓库：<https://github.com/anomalyco/opencode>，必要时浅 clone 到临时目录方便本地检索。

## Desktop GUI（Psychoscript）约定

Desktop GUI 运行在 Rust/Rune 宿主与 Psychoscript CommonJS 运行时（非 React / SolidJS）。目录、依赖、构建和打包校验以现有插件与 `scripts/build-gui.mjs` 为准，这里只记录易踩坑约束：

- **权限与 Manifest**：默认 `contract = "1.22"`；`plugin.toml` 只声明实际需要的 `capabilities`（插件 RPC 用 `server-rpc`；非 GET/HEAD 的 `Server.RequestAsync` 及 SDK 标注的其他受限操作用 `server-write`）；`[[settings_search]]` 必须与 `AddSettingsPage({ entries })` 一致。
- **权限验证**：`--plugin-dir` 属于宿主 Dev tier 会自动授予全部权限，验证 `capabilities` 是否生效必须走包安装路径。
- **无障碍**：带 `onPress` 的自定义行补 `role: "button"` 与 `label`，`ui.switch` / `ui.select` 补 `label`，错误提示补 `role: "alert"`。
- **调度与清理**：状态变更后先更新内存值再调用 `ctx.CreateSignal().Fire()`，渲染用 `view.Memo(key, version, ...)`；调度只用 `task.delay` / `task.defer` / `task.wait`（不用 `setInterval` / `setTimeout`）；定时 handle、`Editor`、`DiffDocument`、`Images`、音频等资源在 `ctx.Disposing.Connect` 释放。
- **插槽与弹窗**：挂载 Slot 前核对官方内置项 `order` 与图层关系；确认弹窗用 `Dialog.ConfirmAsync`，复杂浮层用 `ctx.AddPopover` + `Popover.Open/Toggle`。
- **图标**：优先使用宿主内置图标（以 `BuiltinIconName` 与 `BUILTIN_ICONS` 为准）；内置列表没有的名称会静默回退为 `folder`，需从 Lucide 原样复制 SVG 到 `gui/icons/<lucide-name>.svg`（保留原名，不手绘）。
- **国际化**：文案写入 `gui/locales/{en,zh}.json`；带计数的复数键英文写 `.one` / `.other`，中文至少写 `.other`。
- **共享组件**：按服务器生效的设置页复用 `shared/gui` 的选服组件与 store。
- **跨包 RPC**：插件间运行时调用只通过 `@saltfishpr/opencode-*/rpc` 导出的 plugin RPC 定义，不导入其他插件的内部模块；可选插件不可用时按 RPC 不可用降级。
- **生成产物**：`gui/init.js` 由 `scripts/build-gui.mjs` 从 `gui/init.ts` 生成，`gui/plugin.toml` 的版本随构建从 `package.json` 同步；不要手改生成产物或单独修改版本。

## 实机测试（opencode-drive）

`e2e/` 独立于 pnpm workspace，用 Bun 运行 `opencode-drive`（避免与根仓库 Effect 版本冲突）。

- 纯逻辑留在各包单测；只有依赖真实宿主或 GUI 渲染的核心链路才在 `e2e/<plugin>/<scenario>.drive.ts` 保留常驻用例。临时验收跑一次性脚本，多插件 GUI 冒烟合并挂载。
- 测试 Desktop GUI 插件用 `e2e/support/workspace.ts` 的 `makeServerOnlyShim` 和 `e2e/support/desktop-gui.ts` 的 `guiWithPlugins`（避开三方权限弹窗）；`opencode-drive run` 会打包到临时目录执行，路径用 `REPO_ROOT`，不用 `import.meta.dir`。
