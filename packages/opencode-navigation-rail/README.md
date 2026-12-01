# OpenCode Navigation Rail

在 OpenCode Desktop 对话左侧提供轮次导航条，方便预览历史提问并快速跳转到对应轮次。

## 效果展示

[观看演示视频](https://github.com/saltfishpr/opencode-plugins/blob/master/packages/opencode-navigation-rail/assets/demo.mp4)

## 特性

- **长会话历史导航**：自动分批读取全部有效用户提问，短线无条数上限，超出高度可在导航条内独立滚动。
- **提问与回复预览**：悬停或键盘聚焦短线时形成波形放大效果，并在右侧预览提问与已有回复摘要。
- **阅读进度高亮**：自动高亮正文可视区域内的所属轮次，支持同时高亮多个轮次。
- **无障碍与界面适配**：提供中英文界面，跟随主题、支持完整键盘操作及系统减少动态效果设置。

## 安装

前置条件：

- OpenCode Desktop：已验证 2.3.0 与 2.4.x（仅支持 Desktop；GUI 插件 API 仍为 experimental）。
- 源码构建需 Node `>=22.12.0` 与 pnpm 11。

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

- Desktop 仅从内置本地服务器加载插件界面，需安装到全局配置；保存后自动加载，无需重启。
- 本地开发时可将 `packages/opencode-navigation-rail` 绝对路径加入全局 `plugins` 数组；可在 **Settings › Extensions › Plugins** 中停用。

## 快速上手

安装后自动生效，无需额外配置：

1. 打开会话，将正文列展开到至少 **720 px**。
2. 当有效用户提问达到 **7 条**时，对话左侧自动出现按从旧到新排列的导航短线。
3. 悬停短线查看提问与回复摘要，点击短线跳转到对应提问开头；正文滚动时导航条自动跟随当前阅读轮次（鼠标或键盘聚焦在导航条内时暂停跟随）。

键盘操作：

| 操作                     | 按键                |
| ------------------------ | ------------------- |
| 进入或离开导航条         | `Tab` / `Shift+Tab` |
| 上下选择提问             | `↑` / `↓`           |
| 移到第一条或最后一条提问 | `Home` / `End`      |
| 跳到选中的提问           | `Enter` / `Space`   |
| 关闭预览                 | `Esc`               |

使用范围说明：

- 仅统计有效用户提问，排队中的提问以及回滚边界及之后的提问不计入。
- 回复摘要来自 OpenCode 已加载且已完成的回复文本，不含推理过程和工具输出；未加载的历史提问仅显示提问预览。

## Tools / Commands / Hooks

本插件不注册自定义 Tool、命令或 Hook，仅注册 Desktop GUI Slot：

- **GUI Slot (`session.header`)**：在活动会话挂载轮次导航条组件。

## 工作原理

- **历史分批加载**：打开会话后，插件通过 OpenCode 客户端 API 分批读取该会话的历史用户提问并逐步补齐导航条，同时保持正文滚动位置；此过程不预加载历史回复或工具结果，点击历史短线后由 OpenCode 加载并定位目标正文。
- **加载状态**：历史提问加载独立于显示条件（正文列较窄或提问不足 7 条时仍会加载）；底部 `···` 表示加载中，失败时保留已有短线并提供「重试」。
- **网络与数据范围**：插件仅与当前会话所属的 OpenCode Server 通信，不访问第三方网络，不读写本地文件，也不执行外部程序。

## 常见问题

| 现象                        | 解决方法                                                                                                       |
| --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 插件没有加载 / 看不到导航条 | 确认已安装到全局配置且在 **Settings › Extensions › Plugins** 已启用；确认正文列宽度 ≥ 720 px 且有效提问 ≥ 7 条 |
| 版本不兼容                  | 确认 OpenCode Desktop 为已验证的 2.3.0 或 2.4.x 版本；GUI 插件 API 为 experimental，跨版本可能需要更新插件     |
| 历史提问加载失败            | 点击导航条底部的「重试」继续读取，或检查目标 OpenCode Server 连接状态                                          |

调试方法：打开 OpenCode Desktop 开发者工具查看控制台日志，排查加载错误或组件异常。

## 开发与贡献

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-navigation-rail typecheck
pnpm --filter @saltfishpr/opencode-navigation-rail build   # 生成 dist/gui-experimental.cjs
pnpm --filter @saltfishpr/opencode-navigation-rail dev     # 监听变更并重新构建
```

修改行为后请同步更新本 README 并运行 `pnpm format`。

## License

[MIT](./LICENSE)
