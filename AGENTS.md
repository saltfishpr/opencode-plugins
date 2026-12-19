# AGENTS.md

## 本地开发与校验

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm format
pnpm format:check
pnpm --filter @saltfishpr/<包名> dev
node scripts/desktop-test.mjs --list
node scripts/desktop-test.mjs --plugins <包名> --watch
```

## OpenCode 官方文档

开发或排查插件 API 时，优先查阅官方 `llms.txt` 索引，避免反复搜索：

- 文档索引：<https://opencode.ai/docs/llms.txt>
- 插件总览：<https://opencode.ai/docs/build/plugins/>
- Server 插件：<https://opencode.ai/docs/build/plugins/server/>
- TUI 插件：<https://opencode.ai/docs/build/plugins/cli/>
- GUI 插件：<https://opencode.ai/docs/build/plugins/gui/>
- RPC：<https://opencode.ai/docs/build/plugins/rpc/>

## Desktop GUI（Psychoscript）开发与风格约定

OpenCode Desktop v2.6.0 起全面切换为原生 Rust/Rune 宿主 + Psychoscript CommonJS 插件运行时，不再使用 Electron、DOM、CSS 或 SolidJS（仅 `opencode-tokenspeed` 的 TUI 入口保留 SolidJS）。所有 Desktop GUI 插件遵循以下约定：

- **官方 GUI 目录布局**：每个含 GUI 的插件在包根 `gui/` 目录放置 `plugin.toml`、入口源码与资源（`locales/**/*.json`、`icons/*.svg`）；`package.json` 的 `exports["./gui-experimental"]` 指向 `"./gui/plugin.toml"`，`files` 包含 `"gui"`。
- **统一构建与产物校验**：各插件 GUI 通过根脚本 `node ../../scripts/build-gui.mjs`（`--watch` 用于 `dev`）打包为纯净 CommonJS `gui/init.js`，并自动把 `package.json#version` 同步写入 `gui/plugin.toml` 的 `version` 字段；同时校验 `gui/` 目录文件数量（≤ 512）、单文件（≤ 2 MiB）、总大小（≤ 16 MiB）及无越界 symlink。
- **类型校验**：每个含 GUI 的包在 `gui/tsconfig.json` 单独维护 GUI 类型配置（让 VS Code 打开 `gui/**` 时自动命中），继承 `"@opencode/plugin/gui-experimental/tsconfig.json"`（由 `@opencode/plugin` 提供 `opencode.d.ts` 与 `types/ui.d.ts`）并开启 `"strict": true` 与 `"noUncheckedIndexedAccess": true`；Server 侧根目录 `tsconfig.json` 统一配置 `types: ["node"]`、`include: ["src"]`、`exclude: ["gui"]`，在 `package.json` 的 `typecheck` 中按 `tsc --noEmit && tsc --noEmit -p gui/tsconfig.json` 同时校验两端。
- **权限与 Manifest 规范**：第三方/包插件在 v2.6.0 默认拒绝所有特权能力，必须在 `plugin.toml` 中按需显式声明 `capabilities`（如调用 `Server.RpcAsync` 或非 GET `Server.RequestAsync` 时声明 `capabilities = ["server-write"]`），不得声明未使用的权限；含 `capabilities` 的 `plugin.toml` 使用 `contract = "1.20"`，纯只读插件可使用 `contract = "1.15"`；顶层字段按 `id`、`name`、`version`、`contract`、`description`、`entry`、`license`、（可选）`capabilities` 顺序排列，`[[settings_search]]` 需与 `AddSettingsPage({ entries })` 保持完全一致。
- **原生 `ui.*`、冻结样式与视觉/无障碍基线**：界面全部由 `@opencode/ui` 声明式原语构建（`ui.row`/`ui.col`/`ui.box`/`ui.frame`/`ui.text`/`ui.button`/`ui.iconButton`/`ui.select`/`ui.switch`/`ui.field`/`ui.settingsList`/`ui.settingsRow`/`ui.progressCircle`/`ui.markdown`/`ui.diffView` 等）；仅对列表循环、多处复用或字段较多的静态样式提取至顶层 `Object.freeze(...)`（直接传引用或配合支持冻结样式重载的 `ui.row`/`ui.col`/`ui.text`/`ui.icon` 复用），单处使用且仅 1–2 个字段的简单容器/props 直接内联，不为了冻结而写 `{ ...FROZEN, ... }` 展开；颜色统一使用宿主语义 Token，设置页对齐官方基线（多区根容器 `gap: 32`、单区内列表与附注/提示 `gap: 16`；主/行标题 `text-chrome`、副文/说明 `text-muted`、次要脚注 `text-faint`、警告 `status-warning`、错误 `status-danger`；重置按钮 `variant: "ghost-muted", size: "small"`、常规行内操作 `variant: "neutral", size: "small"`、危险操作 `variant: "danger", size: "small"`）；无障碍属性须完整：带 `onPress` 的自定义行补 `role: "button"` 与 `label`，`ui.switch`/`ui.select` 补 `label`，错误提示补 `role: "alert"`。
- **图标规范**：优先使用 OpenCode Desktop 2.6 宿主已内置图标（以 `@opencode/plugin` 的 `BuiltinIconName` 与宿主 `BUILTIN_ICONS` 为准）；不在内置列表中的名称（如 `speed-test`、`credit-card`）会被宿主回退成 `folder`，不能直接依赖，必须由插件在 `gui/icons/<lucide-name>.svg` 提供同名图标。需要自定义图标时，直接从 Lucide（<https://lucide.dev>，ISC 许可）复制原始 SVG 到 `gui/icons/<lucide-name>.svg`，不手绘路径、不新增依赖，并保留 Lucide 图标原名作为文件名与调用名（如 `zap.svg`/`zap`、`eye-off.svg`/`eye-off`、`square-pen.svg`/`square-pen`）。统一使用 `<svg width="16" height="16" viewBox="0 0 24 24" fill="none">`，路径使用 `stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`；插件自己的 `icons/<name>.svg` 在本插件 `ui.icon("<name>")` 与 `ui.*` 图标字段中按裸名优先于宿主图标生效。
- **帧时钟调度、重绘、热重载与资源清理**：状态变更后更新内存值再调用 `ctx.CreateSignal().Fire()`，并用 `view.Memo(key, version, ...)` 避免无变化重渲染；调度统一使用官方帧时钟原语 `task.delay`（单次链式 + `handle.cancel()`）、`task.defer`（render 期延后触发异步请求）与 `task.wait`，不使用 `setInterval`；有未保存草稿或会话内交互态的插件通过 `ctx.BindHotState(save, load)` 在 `--plugin-hot` 热重载时保留状态并对 `load` 入参做严格运行时校验；定时 handle、动态 `Editor` 连接、`DiffDocument`、`Images` 句柄、音频等资源必须在 `ctx.Disposing.Connect` 中释放。
- **遵循插槽与交互规范**：向 `session.header`、`window.bottom`、`window.overlay` 等 Slot 挂载时先核对官方内置项 `order` 与图层关系；确认弹窗使用 `Dialog.ConfirmAsync`，复杂浮层使用 `ctx.AddPopover` + `Popover.Open/Toggle`。
- **国际化与文案**：在 `gui/locales/en.json` 与 `gui/locales/zh.json` 维护扁平文案表，统一通过 `ctx.GetService("I18n").T(...)` 读取（含 `{{name}}` 占位与 `.one`/`.other` 复数规则）；带 `{ count }` 的复数键在英文中定义 `.one`/`.other`，中文中必须定义 `.other` 以免宿主 `i18n` 回退到英文。
- **复用共享选服组件与强类型 RPC 调用**：按服务器维度生效的设置页直接使用 `shared/gui`（`@saltfishpr/opencode-shared-gui`）导出的选服组件（`createServerSelection`、`renderServerSwitcher`、`serverIndicatorProps`）；各含服务端 RPC 的插件统一在 `gui/rpc-client.ts` 中通过 `import type` 复用本包 `src/rpc.ts` 的 `Rpc.define(...)` 定义直接强类型调用 `Server.RpcAsync`（及强类型解析 `rpc.<id>.*` 事件，成功解 `{ output }`、失败读 `res.error` 与 `res.json?.type` 由调用方按业务自由判断），不做通用错误分类抽象，也不为离线测试在生产代码中塞 `setTimeout` 兜底。
- **本地隔离联调**：使用 `scripts/desktop-test.mjs` 通过原生 `RUNE_DIRS_ROOT` + `--plugin-dir` + `--plugin-hot` + `--plugin-index` 启动隔离 Desktop 实例，不再依赖已移除的 `OPENCODE_DESKTOP_TEST_ROOT` / `OPENCODE_DESKTOP_USER_DATA`。注意：`--plugin-dir` 属于宿主 Dev tier，会自动授予全部特权能力；如需验证 `capabilities = ["server-write"]` 等权限声明是否完整生效，必须通过包安装路径测试。

## OpenCode Desktop 官方源码位置（v2.6.0）

官方仓库：<https://github.com/anomalyco/opencode>，必要时浅 clone 对应版本 tag 到临时目录方便本地检索。

| 模块 / 场景          | 仓库路径                                                         | 说明                                                            |
| -------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| Desktop Workspace    | `packages/desktop`                                               | 原生 Rust/Rune 桌面端工作区（替代旧 Electron/SolidJS）          |
| Desktop 主程序       | `packages/desktop/apps/desktop`                                  | 桌面端入口、`RUNE_DIRS_ROOT`、`--plugin-dir`/`--plugin-hot` CLI |
| 插件契约与文档       | `packages/desktop/crates/opencode-plugin-spec`                   | `contract.json` 及 `docs/writing-a-plugin.md`、`docs/api.md`    |
| 插件运行时与打包限制 | `packages/desktop/crates/opencode-plugin-runtime/src/sources.rs` | Manifest 校验、目录扫描、symlink 约束与 2 MiB / 16 MiB 上限     |
| 宿主插件桥接与插槽   | `packages/desktop/apps/desktop/src/plugin_host`                  | Service 实现、Slot 挂载（`ui/slots.rs`）与热重载                |
| 官方 UI 组件库       | `packages/desktop/crates/opencode-ui`                            | 宿主基础组件、主题语义 Token 与布局样式                         |
| 官方内置 GUI 插件    | `packages/desktop/plugins`                                       | `context`、`details`、`browser`、`ssh`、`wsl` 等官方范例        |
| 类型声明与 Schema    | `packages/desktop/plugins/opencode.d.ts`、`plugin.schema.json`   | 同步发布于 `@opencode/plugin/gui-experimental/`                 |
