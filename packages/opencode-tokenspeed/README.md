# OpenCode Token Speed

在 OpenCode 会话运行期间，实时显示 LLM 输出的 token 速度与首 token 延迟（TTFT），同时支持 Desktop 与 TUI。

## 效果展示

```text
TTFT 1.2s ↯ 42 tok/s
```

## 特性

- **双端一致体验**：同时提供 TUI 与 OpenCode Desktop 界面入口，按会话独立跟踪、互不干扰。
- **实时速度与 TTFT**：流式输出期间实时估算 token/s 并展示首 token 延迟，悬停可看说明。
- **平滑回退显示**：工具执行、排队或重试等待期间继续展示上一轮 turn 的平均速度；会话回到 idle 后自动隐藏。

## 安装

前置条件：

- OpenCode Desktop / CLI：最低 2.2.5，已验证 2.4.x（Desktop 2.2.5 无 `session.step.first-token` 事件，TTFT 取首个内容增量；Desktop GUI API 仍为 experimental）。
- 源码构建需 Node `>=22.12.0` 与 pnpm 11；TUI 依赖宿主提供的 `@opentui/core >=0.8.0`、`@opentui/solid >=0.8.0` 与 `solid-js >=1.9.0`。

通过 CLI 安装：

```bash
opencode plugin add @saltfishpr/opencode-tokenspeed@latest
```

或在全局配置 `~/.config/opencode/opencode.json(c)` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-tokenspeed@latest"]
}
```

- Desktop 仅从内置本地服务器加载插件界面，需安装到全局配置；保存后自动加载，无需重启。
- 本地开发时可将 `packages/opencode-tokenspeed` 绝对路径加入全局 `plugins` 数组；Desktop 端可在 **Settings › Extensions › Plugins** 停用。

## 快速上手

安装后自动生效，无需额外配置：

1. 在 TUI 或 OpenCode Desktop 中向任意模型发送消息。
2. Agent 处理该会话期间，TUI 的 prompt footer 状态区与 Desktop 会话标题栏最左侧会自动显示 TTFT 与当前速度。
3. 首轮 turn 完成前若暂无流式增量，显示 `↯ - tok/s`（Desktop 为 `- tok/s`）；会话回到 idle 后指示器自动隐藏。

## Tools / Commands / Hooks

本插件不注册自定义 Tool 或斜杠命令，提供以下界面扩展点：

- **TUI Slot (`prompt.footer.status`)**：在 TUI 底部状态区追加 TTFT 与实时 token 速度文本。
- **Desktop GUI Slot (`session.header`)**：在会话标题栏最左侧（`order: 11`）渲染速度指示按钮与悬停提示。

## 工作原理

插件不维护服务端状态或 RPC，仅在客户端本地订阅 OpenCode Server 的公开事件流并按 `sessionID` 分别计算：

- **轮次生命周期**：监听 `session.execution.started` 与 `session.execution.succeeded` / `failed` / `interrupted` 控制指示器显隐；一轮结束后用精确 token 数与耗时计算并留存该轮平均速度（包含工具执行和等待时间）。
- **实时速度估算**：流式期间 provider 不上报 token 数，插件通过 `session.text.delta`、`session.reasoning.delta`、`session.tool.input.delta` 累计字符，按约 4 字符 / token 在 2 秒滑动窗口上估算并做 EMA 平滑；超过 1.5 秒无增量时实时速度归零，界面回退至上一轮平均速度。
- **TTFT 计算**：以 `session.step.started` 的 `data.started` 为起点，优先取 `session.step.first-token`（缺失时回退为首个内容增量）作为首 token 时刻；`session.step.ended` 结束当前步并累计 token 数。
- **网络与数据范围**：纯本地订阅 OpenCode 已有事件流，不发起任何外部网络请求，不读写本地文件，也不执行外部程序。

## 常见问题

| 现象                        | 解决方法                                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 插件没有加载 / 看不到指示器 | 确认已安装到全局配置并在会话执行中观察（idle 时自动隐藏）；Desktop 请检查 **Settings › Extensions › Plugins** 是否启用 |
| 版本不兼容                  | 确认 OpenCode 为已验证的 2.4.x 版本（最低支持 2.2.5）；Desktop GUI API 为 experimental，跨版本需更新插件               |
| 速度显示为 `- tok/s`        | 首轮 turn 尚未完成且当前处于模型排队、工具执行或重试等待阶段时属正常现象，有流式输出后立即更新                         |

调试方法：Desktop 端可打开开发者工具查看控制台日志；TUI 端可查看 OpenCode CLI 运行日志以确认插件加载状态。

## 开发与贡献

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-tokenspeed typecheck
pnpm --filter @saltfishpr/opencode-tokenspeed build   # 生成 Desktop 端 dist/gui-experimental.cjs
pnpm --filter @saltfishpr/opencode-tokenspeed dev     # 监听变更并重新构建
```

TUI 端直接加载 `src/tui.tsx`，无需构建。修改计算逻辑或界面行为后请同步更新本 README 并运行 `pnpm format`。

## License

[MIT](./LICENSE)
