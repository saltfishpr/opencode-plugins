# OpenCode Token Speed

在 OpenCode 会话运行期间，实时显示 LLM 输出的 token 速度与首 token 延迟（TTFT），同时支持 Desktop 与 TUI。

## 特性

- **双端一致体验**：同时提供 TUI 与 OpenCode Desktop 界面入口，按会话独立跟踪、互不干扰。
- **实时速度与 TTFT**：流式输出期间实时估算 token/s 并记录首 token 延迟；TUI 并排显示两者，Desktop 在标题栏显示速度，悬停查看 TTFT 与速度。
- **平滑回退显示**：流式增量停止后优先显示该会话最近一个已完成 step 的精确速度，没有 step 数据时显示最近一轮的平均速度；会话回到 idle 后自动隐藏。
- **并发会话隔离**：主会话与其 subagent 各自按自己的会话计算，同时在跑也不会互相覆盖或借用对方的速度。

## 安装

前置条件：

- OpenCode Desktop `>= 2.6.6`。
- TUI 端需宿主提供 `@opentui/core >=0.8.0`、`@opentui/solid >=0.8.0` 与 `solid-js >=1.9.0`。

```bash
opencode plugin add @saltfishpr/opencode-tokenspeed@latest
```

## 快速上手

安装后自动生效，无需额外配置：

1. 在 TUI 或 OpenCode Desktop 中向任意模型发送消息。
2. Agent 处理该会话期间，TUI 的 prompt footer 状态区会显示 `TTFT 1.2s ↯ 42 tok/s`；Desktop 会话标题栏最左侧直接显示速度，紧凑模式下只显示图标，悬停可查看 TTFT 与速度。
3. 当前会话没有可用测量数据时显示 `↯ - tok/s`（Desktop 为 `- tok/s`）；会话回到 idle 后指示器自动隐藏。

## 数据与隐私

速度与 TTFT 在本地根据会话事件按会话分别计算，不发起外部网络请求，不读写本地文件，也不执行外部程序。

## 常见问题

| 现象                 | 解决方法                                                                      |
| -------------------- | ----------------------------------------------------------------------------- |
| 速度显示为 `- tok/s` | 当前会话尚无可用测速数据；收到流式输出或完成可测算的 step / turn 后会显示数值 |

调试方法：Desktop 端查看 OpenCode Desktop 运行日志；TUI 端查看 OpenCode CLI 运行日志。

## License

[MIT](./LICENSE)
