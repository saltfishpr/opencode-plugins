# OpenCode Navigation Rail

在 OpenCode Desktop 会话右侧提供极简悬浮对话轮次导航轨，支持悬停预览与点击快速跳转。

## 特性

- **原生 Timeline 驱动**：直接基于 OpenCode Desktop v2.6.0 `Timeline` 服务读取对话轮次、追踪当前阅读锚点并滚动到目标消息，零权限只读。
- **极简刻度**：无边框无背景的悬浮刻度轨，屏幕内可见轮次加强显示；悬停时按距离向左展开波形并高亮当前刻度。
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

- **已加载消息窗口**：原生 `Timeline.Turns` 覆盖当前已加载到时间线的消息窗口；长会话向上加载更早历史后，导航轨轮次列表会随之更新。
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
