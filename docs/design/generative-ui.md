# 生成式 UI 插件设计与决策

## 背景

OpenCode Desktop 的回复默认使用 Markdown。部分任务需要可交互的界面，例如参数试算、预算估算和方案选择。用户调整参数后，可以把结果插入输入框草稿，继续完成对话。

插件实现在 `packages/opencode-genui`。它在时间线中渲染 `genui` 代码块，使用原生 `@opencode/ui` 控件，并在需要画布时按需创建 embed。

## 备选方案

同一个“上下文预算”计算器分别用三种方式实现，用于比较体积、布局密度、主题融合和交互闭环。

### 原生 `@opencode/ui` 节点

- 不增加额外依赖。
- 原生主题、无障碍和 Find 搜索自动生效。滑块和按钮通过 `view.Handler` 更新状态。
- 表达力受宿主节点限制。复杂图形或任意模型生成界面需要插件自己解释 DSL，再映射到有限的宿主节点。

### 自研 embed 小组件

- 内联 HTML 约 5.8 KB。在 396px 宽度下高度约 343px，信息密度接近原生卡片。
- 使用 `Theme.Resolve` 读取 `bg-base`、`surface-1/2/3`、`text-strong/base/weak`、`accent` 和 `status-*` 等 token，再生成 CSS 变量。视觉与 OpenCode 深色主题基本一致。
- 滑块从 62k 调到 120k 时，总量、剩余、状态提示和堆叠条同步更新。按钮通过 `window.opencode.postMessage` 发送动作，插件收到后回发 ack，页面显示确认文案。
- 需要维护组件 DSL、渲染运行时、样式和可访问性。embed 运行在隔离 webview 中，不能直接读写文件或会话状态，动作需要插件桥接。

### OpenUI Lang 与 browser bundle

- `openui-bundle.min.js` 为 3.1 MB，gzip 后约 900 KB；`openui-styles.css` 为 388 KB，gzip 后约 39 KB。JS 单文件超过 Desktop 插件 2 MiB 的文件上限，不能直接放进插件目录，需要 CDN、本地服务或拆包。
- 在 396px 宽度下高度约 596px。默认 chat 组件间距较大，放进时间线回复列会占用较多高度。
- 默认跟随 `prefers-color-scheme` 切换明暗。文字、边框和背景需要额外 CSS 覆盖才能贴合 OpenCode token。图例默认折叠为 “3 more”，堆叠条使用 OpenUI 自己的蓝色系。
- 响应式变量、`Slider`、`@ToAssistant` 和 `onAction` 可用。滑块更新后文案和图表同步变化，按钮发出 `continue_conversation` 事件并携带 `params.context.total = 168`。
- Desktop GUI 插件运行在 Psychoscript 中，不是 React。OpenUI 的 React 渲染器只能放进 embed，同时带来体积、密度和主题适配成本。

## 决策

选择自研 embed 小组件作为交互式小工具的主形态，原生 `@opencode/ui` 节点作为轻量卡片和表单的补充。OpenUI Lang 暂不作为默认渲染器。

理由如下：

1. 自研 embed 的体积、密度和主题融合优于 OpenUI，能直接放进时间线回复列。
2. 自研 embed 的交互闭环已经验证，实现可控，不引入 React 运行时和第三方组件库版本约束。
3. OpenUI 的组件库和响应式能力更完整，但 3.1 MB bundle 超过插件单文件限制，默认间距和主题也需要额外适配。只有在确实需要复杂组件库时，才考虑把它作为可选渲染器。
4. 时间线渲染通过 `AddCodeBlock` 接入，与内置 `rune-ui` 渲染 ` ```ui ` 的方式一致。模型输出 `genui` 代码块，避免与 OpenUI Lang 混淆。

三个设计方向分别偏向时间线内联、侧栏面板和原生优先混合。最终采用混合方向，并吸收内联流式、块身份匹配和面板持久化规则。

## 实现

### 插件组成

| 路径                       | 作用                                                                          |
| -------------------------- | ----------------------------------------------------------------------------- |
| `src/schema.ts`            | 校验 `genui` JSON，计算派生指标和状态，填充草稿模板                           |
| `src/index.ts`             | 通过 `ctx.skill.transform` 注册内置 `genui` skill                             |
| `skills/genui/SKILL.md`    | 说明何时使用卡片、DSL 规则、安全限制和示例                                    |
| `gui/init.ts`              | 注册 `AddCodeBlock` 和 `AddPanel`，管理块身份、状态、embed 生命周期和草稿动作 |
| `gui/card.ts`              | 渲染原生卡片、字段、派生指标、状态、画布替代文字和动作按钮                    |
| `gui/canvas.ts`            | 生成 `rangeBrush` embed 文档，处理主题、键盘和消息协议                        |
| `gui/locales/{en,zh}.json` | 存放界面文案                                                                  |

### DSL

`genui` 代码块包含一个 JSON 对象，版本为 `1`。顶层字段包括 `level`、`title`、`summary`、`fields`、`derive`、`canvas` 和 `actions`。

- `level` 为 `native` 或 `hybrid`。只有需要画布时才使用 `hybrid`。
- `fields` 支持 `slider` 和 `select`，最多 8 项。
- `derive.metrics` 计算只读指标，`derive.status` 根据阈值选择状态文案。表达式只支持 `field`、`const`、`sum`、`diff`、`min` 和 `max`。
- `canvas` 只支持 `rangeBrush`，绑定一个 `slider` 字段，并提供 `alt` 文字替代。
- `actions` 只支持 `insertDraft`。模板只能通过 `{{fieldId}}` 引用已有字段。

模型通过内置 `genui` skill 读取完整用法。插件不会向所有会话注入长提示词。

### 块身份与流式更新

`CodeBlockProps` 只有 `code`、`language`、`sessionId` 和 `streaming`，没有块 ID。插件读取当前会话的助手消息，用完整围栏内容匹配唯一来源，再以 `(server, sessionId, messageId, ordinal)` 作为块键。

流式输出期间只显示占位提示，不解析源码，也不创建 embed。回复完成后，唯一匹配的块启用交互。匹配不到或匹配到多处时，卡片只读显示。

### 交互与安全

画布和插件通过 `window.opencode.postMessage`、`Embeds.Message` 和 `Embeds.PostMessage` 通信。插件按 handle 校验消息来源，并检查字段、数值范围、会话和版本。

`insertDraft` 动作调用 `Composer.InsertText` 把文本插入当前输入框。插件不会自动发送消息，不会执行命令，也不会打开 URL。模型不能提供 HTML、JavaScript 或网络请求。Manifest 只申请 `embeds` 能力。

主题 token 由 `Theme.Resolve` 注入 embed。界面遵循 `view.Memo`、`task.*`、`ctx.Disposing`、语义色、可访问角色和本地化文案约定。面板使用 `AddPanel`，宽度 440pt，order 60，窄屏使用菜单入口，并用 `Store.SessionValue` 保存当前工具和字段值。

## 兼容性

插件要求 OpenCode Desktop `>= 2.6.7`。

v2.6.6 的 `session-view` 只对内置 `ui` 代码块调用 `code_block`。自定义语言的 `markdown_code_block` 支持在 v2.6.7 加入。在 2.6.6 中，`genui` 代码块会显示为普通 JSON 代码块。

## 验证

- `pnpm --filter @saltfishpr/opencode-genui typecheck` 通过。
- `pnpm --filter @saltfishpr/opencode-genui build` 通过，GUI 产物约 66 KiB。
- `skills/genui/SKILL.md` 中的两个示例通过 `parseGenuiSpec` 校验。
- `gui/canvas.ts` 生成的 embed 在 Chromium 中验证了鼠标、触摸和键盘交互，以及 `init`、`update`、`ack` 消息。
- Desktop 2.6.6 的隔离实例可以加载插件并注册面板。headless `--snap` 不绘制 CEF webview 内容，因此 embed 画面使用 Chromium 验证。
- 真实会话中的时间线渲染需要 OpenCode Desktop `>= 2.6.7`。
