# AGENTS.md

开发、构建与校验命令见根目录 [README.md](./README.md#开发)。

## OpenCode 官方文档

开发或排查插件 API 时，优先查阅官方 `llms.txt` 索引，避免反复搜索：

- 文档索引：<https://opencode.ai/docs/llms.txt>
- 插件总览：<https://opencode.ai/docs/build/plugins/>
- Server 插件：<https://opencode.ai/docs/build/plugins/server/>
- TUI 插件：<https://opencode.ai/docs/build/plugins/cli/>
- GUI 插件：<https://opencode.ai/docs/build/plugins/gui/>
- RPC：<https://opencode.ai/docs/build/plugins/rpc/>

## Desktop GUI（Psychoscript）约定

Desktop 插件运行在 OpenCode Desktop v2.6.6+ 的 Rust/Rune 宿主与 Psychoscript CommonJS 运行时中（仅 `opencode-tokenspeed` 的 TUI 入口保留 SolidJS）。GUI 目录、依赖、构建和产物校验以现有插件与 `scripts/build-gui.mjs` 为准，这里只记录容易踩的约束：

- **权限与 Manifest**：本仓库插件最低支持 Desktop v2.6.6，`contract = "1.22"`；`plugin.toml` 只声明实际需要的 `capabilities`（插件 RPC 用 `server-rpc`；非 GET/HEAD 的 `Server.RequestAsync` 及 SDK 标注的其他受限操作用 `server-write`）；`[[settings_search]]` 必须与 `AddSettingsPage({ entries })` 一致。
- **界面与无障碍**：使用 `@opencode/ui` 声明式原语，样式和设置页版式参照现有设置页；带 `onPress` 的自定义行补 `role: "button"` 与 `label`，`ui.switch`/`ui.select` 补 `label`，错误提示补 `role: "alert"`。
- **调度与清理**：状态变更后先更新内存值再调用 `ctx.CreateSignal().Fire()`，渲染用 `view.Memo(key, version, ...)`；调度只用 `task.delay` / `task.defer` / `task.wait`，不用 `setInterval` / `setTimeout`；定时 handle、`Editor`、`DiffDocument`、`Images`、音频等资源在 `ctx.Disposing.Connect` 释放。
- **插槽与弹窗**：挂载 Slot 前核对官方内置项 `order` 与图层关系；确认弹窗用 `Dialog.ConfirmAsync`，复杂浮层用 `ctx.AddPopover` + `Popover.Open/Toggle`。
- **图标**：优先使用宿主内置图标（以 `BuiltinIconName` 与 `BUILTIN_ICONS` 为准）；内置列表没有的名称会被回退为 `folder`，需从 Lucide 原样复制 SVG 到 `gui/icons/<lucide-name>.svg`（保留原名，不手绘）。
- **国际化**：文案放在 `gui/locales/{en,zh}.json`，通过 `ctx.GetService("I18n").T(...)` 读取；带计数的复数键英文写 `.one`/`.other`，中文至少写 `.other`。
- **共享能力**：按服务器生效的设置页复用 `shared/gui` 的选服组件与 store；服务端 RPC 沿用现有插件的 `gui/rpc-client.ts` + `src/rpc.ts` 模式。
- **隔离联调**：用 `scripts/desktop-test.mjs` 启动隔离实例；`--plugin-dir` 属于宿主 Dev tier 会自动授予全部权限，验证 `capabilities` 是否生效必须走包安装路径。

## OpenCode Desktop 官方源码位置（v2.6.6）

官方仓库：<https://github.com/anomalyco/opencode>，必要时浅 clone 对应版本 tag 到临时目录方便本地检索。

| 模块 / 场景          | 仓库路径                                                         | 说明                                                            |
| -------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| Desktop Workspace    | `packages/desktop`                                               | 原生 Rust/Rune 桌面端工作区                                     |
| Desktop 主程序       | `packages/desktop/apps/desktop`                                  | 桌面端入口、`RUNE_DIRS_ROOT`、`--plugin-dir`/`--plugin-hot` CLI |
| 插件契约与文档       | `packages/desktop/crates/opencode-plugin-spec`                   | `contract.json` 及 `docs/writing-a-plugin.md`、`docs/api.md`    |
| 插件运行时与打包限制 | `packages/desktop/crates/opencode-plugin-runtime/src/sources.rs` | Manifest 校验、目录扫描、symlink 约束与 2 MiB / 16 MiB 上限     |
| 宿主插件桥接与插槽   | `packages/desktop/apps/desktop/src/plugin_host`                  | Service 实现、Slot 挂载与热重载                                 |
| 官方 UI 组件库       | `packages/desktop/crates/opencode-ui`                            | 宿主基础组件、主题语义 Token 与布局样式                         |
| 官方内置 GUI 插件    | `packages/desktop/plugins`                                       | `context`、`details`、`browser`、`ssh`、`wsl` 等官方范例        |
| 类型声明与 Schema    | `packages/desktop/plugins/opencode.d.ts`、`plugin.schema.json`   | 同步发布于 `@opencode/plugin/gui-experimental/`                 |
