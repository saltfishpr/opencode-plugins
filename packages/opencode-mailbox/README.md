# OpenCode Mailbox

为 `pstack_delegate` 和 `acp_delegate` 委派出去的原生子 Agent 或 ACP 任务提供可选的 Agent 邮箱，让并行任务可以在同一棵会话树内互相发信。

## 特性

- **按需开启**：仅在委派时传入 `mailbox: true` 才分配邮箱地址，不传时不改变原有委派行为。
- **发现与通信**：子 Agent 可以查看自己的地址和可联系成员，单收件人发信，使用幂等键重试，回复已有邮件并查询投递状态。
- **拉取式收信**：先查看未确认信封，再按 id 读取正文并确认收信；正文只在调用 `read` 时进入模型上下文，收到邮件不会自动启动新的模型回合。
- **会话树隔离**：邮箱地址限定在同一棵会话树（父会话及其委派出的子会话）内，跨树、未授权、已关闭或过期的邮箱不能互发消息。
- **本地持久化**：邮箱与邮件保存在本机 SQLite 数据库中，重启后仍保留有效记录，过期数据按保留期自动清理。

## 安装

前置条件：

- OpenCode：最低 2.6.6，Desktop 与 CLI 均可使用。
- 配合 `@saltfishpr/opencode-pstack` 的 `pstack_delegate` 或 `@saltfishpr/opencode-acp` 的 `acp_delegate` 使用；ACP 任务需要通过支持 HTTP MCP 的 Agent 接入本地 MCP 端点。
- 源码安装需要 Git、Node.js `>=22.12.0` 与 pnpm 11（可用 Corepack）。

当前尚未发布到 npm，需从源码安装：

```bash
git clone https://github.com/saltfishpr/opencode-plugins.git
cd opencode-plugins
pnpm install
```

在 `~/.config/opencode/opencode.json(c)` 的 `plugins` 中加入本包目录的绝对路径：

```json
{
  "plugins": ["/path/to/opencode-plugins/packages/opencode-mailbox"]
}
```

## 快速上手

在对话中让模型委派子任务时，要求子任务之间可以通过邮箱联系，例如：

> 把这两个模块分别委派给子 Agent 调查，让它们通过邮箱同步发现。

明确要求使用邮箱时，模型会在委派中开启邮箱。未开启邮箱的委派不分配地址，也不改变原有行为。

开启后，原生子 Agent 得到 `mailbox` 工具和内置 `mailbox` skill；ACP 任务通过本地 HTTP MCP 端点使用同一个 `mailbox` 工具。

## 配置

环境变量：

| 环境变量                       | 默认值                                               | 说明                                             |
| ------------------------------ | ---------------------------------------------------- | ------------------------------------------------ |
| `OPENCODE_MAILBOX_DATA_DIR`    | `${XDG_STATE_HOME:-~/.local/state}/opencode-mailbox` | 邮箱 SQLite 数据库所在目录                       |
| `OPENCODE_MAILBOX_SERVICE_KEY` | `pid-<进程 ID>`                                      | 服务实例标识，参与会话树归属；不设置时随进程变化 |

## 可用工具

`mailbox` 工具支持这些操作：

- `directory`：查看自己的地址和可联系成员
- `send`：单收件人发信，支持幂等键、kind、priority 和 reply_to
- `inbox` / `read`：先拉信封，再按 id 读取正文
- `ack` / `status`：确认收信和查询投递状态
- `nudge`：请求提醒，当前版本只返回 pull-only 提示
- `close`：关闭自己的邮箱

邮件正文只在 `read` 工具结果中进入模型上下文。当前版本不会因为收到邮件自动启动新的模型回合。

## 限制

- 单信正文最多 8 KiB
- 每邮箱最多 256 封未确认邮件
- 每树最多 16 个邮箱，深度最多 3
- 每发送者每分钟最多 12 封，每树每天最多 256 封
- 消息与回执在发送后 7 天删除

## 数据与隐私

- **本地存储**：邮箱与邮件写入用户私有目录下的 SQLite 数据库。
- **身份与凭据**：原生子会话使用 OpenCode 提供的会话身份识别，模型不能通过参数指定发件人；ACP 任务使用每个新任务独立的 Bearer 凭据，数据库只保存其哈希，恢复任务沿用原凭据。服务日志不记录邮件正文、prompt 或凭据。
- **网络边界**：ACP 任务的本地 HTTP MCP 端点只绑定 `127.0.0.1`，拒绝带 `Origin` 头的请求并限制请求体大小；插件不主动访问外部网络。
- **权限与信任**：模型只能操作自己的邮箱，`status` 只允许发件人查询自己发出的邮件；邮件正文作为不可信的同伴文本交给模型，不能授予权限或修改任务范围。插件不启动外部进程。

## 常见问题

| 现象                                  | 解决方法                                                                                        |
| ------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 委派时传入 `mailbox: true` 提示不可用 | 确认已安装并启用 `@saltfishpr/opencode-mailbox`，且委派插件版本支持邮箱参数。                   |
| ACP 任务收不到 `mailbox` 工具         | 确认目标 ACP Agent 声明并支持 HTTP MCP 与 `mcpServers` 配置，且任务是在开启邮箱的情况下新建的。 |
| 两个任务无法互发消息                  | 确认它们属于同一棵会话树，且目标邮箱未关闭或过期；跨树、未授权或已关闭的目标统一返回不可达。    |

## License

[MIT](./LICENSE)
