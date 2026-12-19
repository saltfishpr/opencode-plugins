# OpenCode Navigation Rail

在 OpenCode Desktop 会话右侧提供极简悬浮对话轮次导航轨，支持悬停预览与点击快速跳转。

## 特性

- **完整历史驱动**：打开会话时通过 server 消息分页读取完整对话轮次，并用已加载窗口的 `Timeline.Turns` 叠加最新回复；跳转和阅读锚点继续使用 OpenCode Desktop 的 `Timeline` 服务，零权限只读。
- **极简刻度**：无边框无背景的悬浮刻度轨，仅高亮当前阅读轮次（由顶部锚点 `Timeline.ActiveMessage` 确定），高亮刻度略长以示当前位置；悬停时按距离向左展开波形并高亮当前刻度。
- **悬浮预览**：悬停刻度显示提问摘要及最新助手回复摘要。
- **空白透传**：通过 `window.overlay` 停靠在会话右侧，自动避开右侧 Review / Files / Browser 侧面板，空白区域完全透传点击，并在窄屏、无活跃会话或模态弹窗打开时自动隐藏。

## 安装

前置条件：

- OpenCode Desktop `>= 2.6.0`（Psychoscript GUI 插件契约 `>= 1.15`）。
- 源码构建需 Node `>= 22.12.0` 与 pnpm。

通过 CLI 安装：

```bash
opencode plugin add @saltfishpr/opencode-navigation-rail@latest
```

或在全局配置 `~/.config/opencode/opencode.json(c)` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-navigation-rail@latest"]
}
```

## 快速上手

安装后自动生效：

1. 打开包含至少 7 轮对话的会话，右侧会出现悬浮轮次导航轨。
2. 悬停刻度查看提问摘要与回复摘要；点击即可滚动到对应轮次。

## 宿主边界说明（Desktop v2.6.0）

- **完整历史与当前位置**：完整轮次列表来自 server 分页接口，因此打开会话即可显示全部轮次；当前高亮轮次由宿主 `Timeline.ActiveMessage` 的顶部锚点确定，不依赖虚拟列表实际渲染范围。点击极早历史仍受宿主 `Timeline.ScrollToMessage` 自动翻页上限约束。
- **右侧面板定位**：使用 `Layout.RegionOpen()` 与 `Layout.SideWidth()` 让悬浮轨停在右侧面板左边。
- **权限与契约**：纯只读界面插件，`plugin.toml` 不声明任何 `capabilities`（`contract = "1.15"`）。

## 开发与校验

```bash
pnpm --filter @saltfishpr/opencode-navigation-rail typecheck
pnpm --filter @saltfishpr/opencode-navigation-rail build   # 生成 gui/init.js
pnpm --filter @saltfishpr/opencode-navigation-rail dev     # 监听变更并重新构建
```

## License

[MIT](./LICENSE)
