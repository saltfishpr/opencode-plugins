# OpenCode Quota Monitor

在 OpenCode Desktop 的 Performance Meter 右侧实时显示当前选中 provider 的订阅剩余额度或账户余额（订阅显示进度环与剩余比例如 `5h 82%`，余额显示钱包图标与币种金额）。

## 特性

- **多 Provider 支持**：覆盖 OpenAI、Anthropic、GitHub Copilot、OpenCode Go 订阅额度与 DeepSeek 账户余额。
- **智能默认与记忆**：订阅默认显示剩余比例最低的窗口，余额默认显示第一种币种；点击可循环切换并持久化偏好。
- **无感降级与重试**：每分钟自动刷新；查询失败保留上次结果并在 tooltip 提示，无历史数据时提供一键重试。
- **凭据安全隔离**：仅在服务端复用当前 OpenCode 会话凭据，认证信息不传给前端界面。

## 安装

前置条件：

- OpenCode Desktop：最低 2.6.0（仅支持 Desktop）。
- 源码构建需 Node `>=22.12.0` 与 pnpm 11。

通过 CLI 安装：

```bash
opencode plugin add @saltfishpr/opencode-quota-monitor@latest
```

或在全局配置 `~/.config/opencode/opencode.json(c)` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-quota-monitor@latest"]
}
```

- Desktop 仅从内置本地服务器加载插件界面，需安装到全局配置；保存后自动加载，无需重启或额外配置。
- 本地开发时可将 `packages/opencode-quota-monitor` 绝对路径加入全局 `plugins` 数组；可在 **Settings › Extensions › Plugins** 中停用。

## 快速上手

安装并连接到受支持的 provider 后自动生效：

| Provider       | 支持的登录方式                       | 显示内容                     |
| -------------- | ------------------------------------ | ---------------------------- |
| OpenAI         | 旧版 Codex OAuth                     | 订阅剩余额度                 |
| Anthropic      | OAuth（现有连接需有 usage 接口权限） | 订阅剩余额度                 |
| GitHub Copilot | OpenCode 现有连接（不含 Enterprise） | 订阅剩余额度                 |
| OpenCode Go    | OpenCode Console 账号 OAuth          | 订阅额度（不含 Extra Usage） |
| DeepSeek       | API key                              | 账户余额（CNY / USD）        |

交互方式：

| 模式 | 点击             | 悬停                   |
| ---- | ---------------- | ---------------------- |
| 订阅 | 循环切换额度窗口 | 查看剩余额度与重置时间 |
| 余额 | 多币种时循环切换 | 查看当前币种金额       |

说明：

- provider 不受支持、登录方式不兼容（如 OpenAI 新版 token-sharing、OpenAI/Anthropic 普通 API key、GitHub Enterprise）或无有效额度时组件自动隐藏。
- DeepSeek 余额包含赠金与充值余额，余额为零或负数时也会显示；同时存在 CNY 与 USD 时点击切换，不合并金额。

## Tools / Commands / Hooks

本插件不注册自定义 Tool 或斜杠命令，提供以下扩展点：

- **Server RPC (`Quota`)**：暴露 `read({ providerID })` 方法，由服务端读取并解析对应 provider 的额度或余额。
- **GUI Slot**：在 Performance Meter 右侧渲染额度进度环或余额按钮，按应用保存手动切换的窗口/币种偏好。

## 工作原理

```mermaid
flowchart LR
  GUI[Desktop GUI 组件] -->|RPC read(providerID)| Server[OpenCode Server 插件]
  Server -->|读取当前连接凭据| Auth[OpenCode Integration]
  Server --> Cache{当前连接的额度缓存有效？}
  Cache -->|是| GUI
  Cache -->|否，合并并发请求| Upstream[各 Provider 官方 Usage / Balance API]
  Upstream -->|返回有效额度| Server
```

- **共享缓存**：同一 OpenCode Server 进程内的项目、窗口和会话按 provider 共享内存缓存。额度从成功获取起有效 60 秒，读取不会延长有效期。切换连接后，下次读取时旧缓存失效。
- **按需刷新**：会话激活时 GUI 立即读取额度，之后按缓存剩余有效期安排下一次读取。缓存过期后，只有收到新的读取请求时 Server 才会重新查询。并发读取共用同一次查询，切换 Tab 不会中断已发出的查询。失败不缓存，GUI 会在 60 秒后重试，也可点击立即重试。
- **网络请求范围**：缓存未命中或失效时，OpenCode Server 向当前选中 provider 的官方只读接口发起 HTTPS 请求（超时 15 秒，禁止重定向）：
  - OpenAI：`https://chatgpt.com/backend-api/wham/usage`
  - Anthropic：`https://api.anthropic.com/api/oauth/usage`
  - GitHub Copilot：`https://api.github.com/copilot_internal/user`
  - OpenCode Go：`https://opencode.ai/console/api/go/status`
  - DeepSeek：`https://api.deepseek.com/user/balance`
- **隐私与凭据前提**：仅使用当前 OpenCode 会话已授权的登录凭据，不读取其他应用的认证文件，不修改登录状态，也不将任何认证信息传给前端界面；不执行外部程序。

## 常见问题

| 现象                         | 解决方法                                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| 插件没有加载                 | 确认已安装到全局配置而非仅项目配置，并在 **Settings › Extensions › Plugins** 确认插件已启用     |
| 版本不兼容                   | 确认 OpenCode Desktop 为 2.6.0 及以上                                                           |
| 看不到额度或余额组件         | 确认当前 provider 和登录方式在支持列表中（如 OpenAI 新版 token-sharing、普通 API key 暂不支持） |
| 悬停提示「读取失败」或需重试 | 检查 OpenCode Server 所在环境的网络连通性与当前账号授权状态，点击组件按钮立即重试               |

调试方法：可查看 OpenCode Desktop 运行日志（或使用 `--plugin-index` 检查插件加载状态），并查看 OpenCode Server 日志中 `opencode-quota-monitor` 的 RPC 返回状态与错误原因（`credential` / `http` / `timeout` / `network`）。

## 开发与贡献

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-quota-monitor typecheck
pnpm --filter @saltfishpr/opencode-quota-monitor build   # 生成与 OpenCode Desktop 匹配的 Psychoscript 入口 gui/init.js
pnpm --filter @saltfishpr/opencode-quota-monitor dev     # 监听变更并重新构建
```

修改支持的 provider 或行为后请同步更新本 README 并运行 `pnpm format`。

## License

[MIT](./LICENSE)
