# OpenCode Navigation Rail

在 OpenCode Desktop 会话右侧提供悬浮对话轮次导航轨，支持悬停预览提问与回复摘要、点击快速跳转以及拖动调整右侧偏移。

## 特性

- **原生 Timeline 驱动**：直接基于 OpenCode Desktop v2.6.0 `Timeline` 服务读取对话轮次、追踪当前阅读锚点并平滑滚动高亮目标消息，零权限只读。
- **悬浮导航与空白透传**：通过 `window.overlay` 悬浮停靠在会话右侧，自动避开右侧 Review / Files / Browser 侧面板，空白区域完全透传点击，并在窄屏、无活跃会话或模态弹窗打开时自动隐藏。
- **拖拽调整右侧偏移**：拖动导航轨顶部把手即可实时调整距会话右边缘的偏移并持久化保存，双击把手、执行命令或前往设置页均可一键恢复默认位置。
- **悬停预览与双展示模式**：支持「极简刻度」（带悬停波形放大）与「紧凑编号」两种展示模式，悬停轮次展示提问摘要、时间戳及最新助手回复摘要。
- **命令与设置页**：提供命令面板显隐切换（默认 `Alt+Shift+N`）、上一轮 / 下一轮跳转、位置重置，以及独立设置页配置显隐、模式、垂直对齐与最少轮次阈值。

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

1. 打开包含多轮对话的会话，右侧会出现悬浮轮次导航轨（默认 7 轮起显示，可在设置中调整）。
2. 悬停刻度或编号查看提问摘要、时间戳与回复摘要；点击即可滚动到对应轮次并触发脉冲高亮。
3. 拖动导航轨顶部的圆点把手可水平移动位置（自动持久化）；双击把手或使用命令重置为默认右侧偏移 `16 pt`。
4. 点击导航轨底部收起按钮可临时折叠为小胶囊，或在 **Settings › Navigation Rail** 中调整显示偏好。

## 命令与贡献点

- **GUI Slot (`window.overlay`)**：在活跃会话右侧渲染悬浮轮次导航轨，并按右侧面板宽度动态定位。
- **Settings Page (`navigation-rail`)**：配置显隐开关、展示模式（极简刻度 / 紧凑编号）、垂直对齐、最少轮次阈值、回复摘要预览与右侧偏移重置。
- **Commands**：
  - `opencode-navigation-rail.toggle`：切换导航轨显示（默认快捷键 `Alt+Shift+N`）
  - `opencode-navigation-rail.reset-position`：重置导航轨右侧偏移
  - `opencode-navigation-rail.previous-turn`：跳转到上一轮对话
  - `opencode-navigation-rail.next-turn`：跳转到下一轮对话

## 宿主边界说明（Desktop v2.6.0）

- **已加载消息窗口**：原生 `Timeline.Turns` 覆盖当前已加载到时间线的消息窗口；长会话向上加载更早历史后，导航轨轮次列表与序号会随之更新。
- **内联全屏 Settings**：OpenCode Desktop v2.6.0 的内联全屏 Settings 暂未计入 `Dialog.AnyOpen()`，导航轨在打开设置页时无法自动隐藏，可手动收起或按 `Alt+Shift+N` 临时切换。
- **右侧面板定位**：使用 `Layout.RegionOpen()` 与 `Layout.SideWidth()` 让悬浮轨停在右侧面板左边；拖动侧面板期间宽度按 32pt 量化更新，松手后精确对齐。
- **权限与契约**：纯只读界面插件，`plugin.toml` 不声明任何 `capabilities`（`contract = "1.15"`）。

## 开发与校验

```bash
pnpm --filter @saltfishpr/opencode-navigation-rail typecheck
pnpm --filter @saltfishpr/opencode-navigation-rail build   # 生成 dist/gui/
pnpm --filter @saltfishpr/opencode-navigation-rail dev     # 监听变更并重新构建
```

## License

[MIT](./LICENSE)
