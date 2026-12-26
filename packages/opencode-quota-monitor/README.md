# OpenCode Quota Monitor

在 OpenCode Desktop 的会话标题栏实时显示当前选中 provider 的订阅剩余额度或账户余额（订阅显示进度环与剩余比例如 `5h 82%`，余额显示卡片图标与币种金额）。

## 特性

- **多 Provider 支持**：覆盖 OpenAI、Anthropic、GitHub Copilot、OpenCode Go 订阅额度与 DeepSeek 账户余额。
- **智能默认与记忆**：订阅默认显示剩余比例最低的窗口，余额默认显示第一种币种；点击可循环切换并持久化偏好。
- **无感降级与重试**：每分钟自动刷新；查询失败保留上次结果并在 tooltip 提示，无历史数据时提供一键重试。
- **凭据安全隔离**：仅在服务端复用当前 OpenCode 会话凭据，认证信息不传给前端界面。

## 安装

前置条件：

- OpenCode Desktop `>= 2.6.6`（仅支持 Desktop）。
- 使用远端服务器上的会话时，需在对应服务器也安装本插件并连接账号。

```bash
opencode plugin add @saltfishpr/opencode-quota-monitor@latest
```

## 快速上手

安装并连接到受支持的 provider 后自动生效：

| Provider       | 支持的登录方式                            | 显示内容                     |
| -------------- | ----------------------------------------- | ---------------------------- |
| OpenAI         | 旧版 Codex OAuth                          | 订阅剩余额度                 |
| Anthropic      | OAuth（现有连接需有 usage 接口权限）      | 订阅剩余额度                 |
| GitHub Copilot | OpenCode 现有连接（不含 Enterprise）      | 订阅剩余额度                 |
| OpenCode Go    | OpenCode Console 账号（OAuth 或 API key） | 订阅额度（不含 Extra Usage） |
| DeepSeek       | API key                                   | 账户余额（CNY / USD）        |

交互方式：

| 模式 | 点击             | 悬停                   |
| ---- | ---------------- | ---------------------- |
| 订阅 | 循环切换额度窗口 | 查看剩余额度与重置时间 |
| 余额 | 多币种时循环切换 | 查看当前币种金额       |

说明：

- provider 不受支持、登录方式不兼容（如 OpenAI 新版 token-sharing、OpenAI/Anthropic 普通 API key、GitHub Enterprise）或无有效额度时组件自动隐藏。
- DeepSeek 余额包含赠金与充值余额，余额为零或负数时也会显示；同时存在 CNY 与 USD 时点击切换，不合并金额。

## 数据与隐私

插件在 OpenCode Server 端使用当前 OpenCode 会话的登录凭据，向所支持 provider 的官方只读接口查询额度和余额。认证信息不会传给前端界面，不读取其他应用的认证文件，也不执行外部程序。同一服务器进程内按 provider 缓存 60 秒，切换连接后缓存失效；查询失败不缓存，会在 60 秒后重试，也可以点击立即重试。

## 常见问题

| 现象                         | 解决方法                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 看不到额度或余额组件         | 确认当前 provider 和登录方式在支持列表中（如 OpenAI 新版 token-sharing、普通 API key 暂不支持）；远端会话确认目标服务器已安装插件并连接账号 |
| 悬停提示「读取失败」或需重试 | 检查 OpenCode Server 所在环境的网络连通性与当前账号授权状态，点击组件按钮立即重试                                                           |

调试方法：悬停组件可查看当前失败原因；也可查看 OpenCode Server 日志中的相关错误。

## License

[MIT](./LICENSE)
