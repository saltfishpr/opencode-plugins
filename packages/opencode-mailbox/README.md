# OpenCode mailbox

独立 OpenCode V2 插件，为 `pstack_delegate` 和 `acp_delegate` 委派出去的原生子 Agent 或 ACP task 提供可选邮箱。

## 使用

在 `opencode.json(c)` 的 `plugins` 中安装 `@saltfishpr/opencode-mailbox`，然后按需在委派时开启：

```ts
pstack_delegate({ prompt: "...", mailbox: true });
acp_delegate({ agent: "gemini", prompt: "...", mailbox: true });
```

不传 `mailbox: true` 时不分配地址，也不改变原有委派行为。

开启后，委派工具会自行完成邮箱预留和身份绑定，子 Agent 得到 `mailbox` 工具和内置 `mailbox` skill。ACP 任务额外获得一个由插件进程直接提供的本地 HTTP MCP 端点，只监听 loopback，使用会话专属 Bearer 凭据。

## 工具

`mailbox` 支持这些操作：

- `directory`：查看自己的地址和可联系成员
- `send`：单收件人发信，支持幂等键、kind、priority 和 reply_to
- `inbox` / `read`：先拉信封，再按 id 读取正文
- `ack` / `status`：确认收信和查询投递状态
- `nudge`：请求提醒，当前版本只返回 pull-only 提示
- `close`：关闭自己的邮箱

邮件正文只在 `read` 工具结果中进入模型上下文。当前版本不会因为收到邮件自动启动新的模型回合。

## 存储与隔离

邮箱数据保存在用户私有目录的 SQLite 数据库中，默认位置是 `${XDG_STATE_HOME:-~/.local/state}/opencode-mailbox/mailbox.sqlite`。可用 `OPENCODE_MAILBOX_DATA_DIR` 覆盖。

原生 session 通过 `toolCtx.sessionID` 识别身份；ACP task 使用每个任务独立、可轮换的 Bearer 凭据。地址限定在同一棵会话树内，跨树、未授权、已关闭或过期的邮箱不能互发消息。

## 限制

- 单信正文最多 8 KiB
- 每邮箱最多 256 封未确认邮件
- 每树最多 16 个邮箱，深度最多 3
- 每发送者每分钟最多 12 封，每树每天最多 256 封
- 正文保留 7 天，回执保留 30 天

## 开发

```bash
pnpm --filter @saltfishpr/opencode-mailbox typecheck
pnpm --filter @saltfishpr/opencode-mailbox test
```
