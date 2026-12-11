# OpenCode Swarm

为 OpenCode 提供类似 Antigravity Swarm 的多 Agent 协同模式：当前会话作为 Coordinator 统筹任务，按需派生子会话作为 Worker（调研、实现、验证等），通过共享消息板与 `@mention` 非阻塞唤醒高效协作。

## 特性

- **一命令开启协同**：通过 `/swarm [任务描述]` 将当前会话激活为 Coordinator，无需额外配置即可按角色拆分并并行推进任务。
- **共享消息板与 `@mention` 唤醒**：所有成员共享有序消息板（`post_message` / `read_board`）；`@name`、`@coordinator`、`@all` 自动以非阻塞方式唤醒目标会话，空闲等待不消耗 Token（`swarm_wait`）。
- **灵活的 Worker 管理**：支持按任务指定模型、Agent 与工作区；默认继承 Coordinator 的当前模型、Agent 与权限设置，并允许 Worker 派生自己的辅助 Worker。
- **可选 Git Worktree 隔离**：通过 `workspace: "worktree"` 为并发写代码的 Worker 创建独立 Git Worktree，销毁时自动清理。
- **权限转发与停滞诊断**：在 `swarm status` 中查看权限请求、执行活动、失败原因和交接序号。Monitor 按证据向下一位行动者发送 `[stall]` 提醒。
- **持久化与压缩安全**：花名册与消息板持久化到插件存储，并维护压缩安全的实时状态摘要，重启或上下文压缩后仍可恢复协同上下文。

## 安装

前置条件：

- 插件开发契约：OpenCode Plugin SDK 2.5.0；真实会话验证使用 OpenCode 2.5.1。
- 源码开发/类型检查需 Node `>=22.12.0` 与 pnpm 11

通过 CLI 安装：

```bash
opencode plugin add @saltfishpr/opencode-swarm@latest
```

或在 `opencode.json(c)` 的 `plugins` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-swarm@latest"]
}
```

本地开发时也可以在项目或全局 `opencode.json(c)` 的 `plugins` 数组中直接引用 `packages/opencode-swarm` 路径。

## 快速上手

1. 在任意 OpenCode 会话中输入 `/swarm` 或 `/swarm <你的任务描述>` 激活 Swarm 模式。
2. 当前会话成为 `coordinator`，并获得 `swarm`、`post_message`、`read_board`、`swarm_wait` 四个工具（未激活 Swarm 的普通会话不会暴露这些工具）。
3. Coordinator 拆解任务并使用 `swarm({ action: "add", name, brief, ... })` 派生 Worker；Worker 收到公开任务简报后立即在子会话中执行。
4. 成员之间通过 `post_message` 汇报进展、交接任务或提问，通过 `swarm_wait` 非阻塞挂起等待回复；任务完成后由 Coordinator 汇总结果并 `kill` 不再需要的 Worker。

## Tools / Commands / Hooks

### Command：`/swarm`

- **用途**：在当前会话启用 Swarm 模式（若传入后续文本，会一并作为 Coordinator 的初始任务）。
- **示例**：`/swarm 调研认证模块并拆分实现与校验任务`

### Tool：`swarm`

管理 Swarm 花名册与成员生命周期，支持以下 `action`：

| `action`    | 权限                        | 说明                                                                                                                                                                 |
| ----------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`     | 仅 Coordinator              | 设置当前 Swarm 的标题                                                                                                                                                |
| `add`       | Swarm 成员                  | 新建成员（`name`、`brief`，可选 `role`、`model`、`agent`、`workspace: "inherit" \| "worktree"`）。`role` 默认为 `worker`，也支持 `verifier`、`monitor`、`narrator`。 |
| `resume`    | 仅 Coordinator              | 恢复当前轮的 Monitor；无法重开已关闭的轮次。使用 `/swarm <新任务>` 显式开新轮。                                                                                      |
| `status`    | 所有成员                    | 查看所有成员状态（`working` / `waiting` / `stopped` / `killed`）、模型、挂起条件、Worktree 与待处理权限                                                              |
| `models`    | 所有成员                    | 列出当前可用的模型                                                                                                                                                   |
| `agents`    | 所有成员                    | 列出当前可用的 Agent                                                                                                                                                 |
| `model`     | Coordinator / 自身 / 创建者 | 切换指定 Worker 或自身的模型（Worker 仅可切换自身或自己派生的助手）                                                                                                  |
| `interrupt` | Coordinator / 创建者        | 中断正在执行的 Worker（不支持中断自身）                                                                                                                              |
| `kill`      | Coordinator / 创建者        | 永久停止并删除 Worker 会话，并清理其由 Swarm 创建的 Git Worktree（Worker 仅可销毁自己派生的助手）                                                                    |

### Tool：`post_message`

- **用途**：向共享消息板发布消息，自动解析 `@name`、`@coordinator`、`@all`（忽略反引号包裹的提及），并以非阻塞合成消息唤醒被提及的目标成员。
- **参数**：`text`（消息正文）。
- **回执**：成功提交后返回 `status:"posted"`、`seq`、`tags`、`mentions`、`deliveries`。此时帖子和目标已一同落盘，后续投递不阻塞发帖。`deliveries` 中的 `pending` / `sending` 表示待发送 / 发送中，`accepted` 表示宿主已接收，不能据此判断成员读过或完成了任务。`failed` 的原因见 `swarm status`；重启时未确认的 `sending` 记作 `uncertain`，不会自动重放。
- **投递顺序**：目标正在工作时，普通交接和通知用 `queue`；空闲目标和新成员的 brief 用 `steer`。`queue` 可以在同一次 execution 内送达。brief 只投给新成员，正文中提到的下一位行动者不会因此被唤醒。

### Tool：`read_board`

- **用途**：按序号读取消息板历史并更新当前成员的已读游标。
- **参数**：`since`（从该序号之后按升序读）、`seqs`（只读指定序号）、`limit`（默认 20，最多 200）、`status:true`（附带与 `swarm status` 同口径的 `statusTable`）。不指定 `since` 或 `seqs` 时读取最近一页；`seqs:[]` 可只取状态表。
- **读位**：`readThroughSeq` 是连续已读位置，跳读只确认实际返回的消息，不跨过中间未读。发帖、收到投递、挂起本身都不推进读位。`unread` 排除自己的帖子和已跳读的消息。新成员从 brief 的序号开始计数，仍可用 `since:0` 查历史。

### Tool：`swarm_wait`

- **用途**：非阻塞等待消息板新动态。若 `since` 之后已存在匹配消息则立即返回；否则登记挂起条件并提示 Agent 正常结束本轮回复，待匹配消息到达时由插件自动唤醒。
- **参数**：`since`（等待该序号之后的消息；避免跳过未读时使用 `readThroughSeq`）、`mentions_only`（默认 `true`，仅在被 `@name` / `@all` 提及时唤醒；设为 `false` 可监听全部新消息）。立即返回的消息与 `read_board` 使用同一套确认规则。

### 如何判断下一步由谁处理

`status.summary` 统计所有成员的状态和距上次活动的时间；其中 `taskWorkers` 只统计未被移除的普通 Worker。`round` 表示当前轮次，`monitor` 表示调度状态，`incidents` 记录发过的提醒。成员行提供 `posts`、`unread`、`stepsObserved`、`activity`、`backgroundCount`、`usage`、`retry`、`failure` 和 `pendingPermissions`。先看 `pendingAction.seq` 回读交接原文，再结合 `stuck` 的原因、时间和证据判断是否需要催办。这两个字段都是推断。P0 的 `open_board` 为 `null`。

`summary.stalled` 涵盖有证据的停滞、终态失败、投递失败和待批权限。`pendingAction` 指向当前轮最近一次尚无后续发帖的定向交接；可以分别查看投递、读取和后续执行活动。`summary.observability` 为 `reconciling` 或 `partial` 时暂停自动提醒；重新订阅并校准成功后为 `live`。`historyPartial:true` 表示历史观测有缺口，步数只统计实际观察到的 step。活动摘要和用量只保存在内存中；宿主未提供的历史后台任务不会被重建。

### Monitor 与协作协议

两个及以上普通 Worker，或有普通 Worker 并显式添加 Monitor 时，插件启用进程内定时检查。也可以在打开的轮次显式 `resume`。正常 tick 不调用模型。普通停滞至少安静 90 秒才提醒，运行中的工具、已观测到的后台工作和待审批权限会阻止普通催办。即使单 Worker 没有启用定时检查，也会处理权限和终态错误事件。

- 无人接收的 `[checkpoint]` / `[done]` 通知 owner；已接收但未回应的提及先提醒目标；有明确 `#seq` 引用的等待链提醒唯一末端，成环或分支不明时交给 Coordinator。
- 没有下一行动者时通知 Coordinator。Coordinator 可发 `[waiting-user]` 表示等用户决定。投递、终态执行错误和权限请求有独立证据；硬 quota 和普通限流区分展示，不自动换模型。
- 同一轮、原因、目标和证据组成一个指纹。首次提醒后仍未解决，约 10 分钟后最多再通知 Coordinator 一次；同一权限请求只通知一次。没有任务成员，或安静约 15 分钟且无待升级提醒时休眠。新交接、权限回复或单独一条 `@monitor resume` 可唤回休眠检查。这条命令控制 timer，不会向恰好名叫 `monitor` 的成员投递任务。
- 单个串行任务用一名 Worker；独立任务可用 2–5 名作者，每 2–4 名作者配一名只读 Verifier。Brief 明确 owner、负责和禁止修改的范围、验证方法和下一行动者。优先复用等待中的 Worker。`[done]` 是作者报告；只有 Coordinator 正文开头、无 `@` 的 `[done]` 才关闭本轮。
- 角色按 `role` 设置，与名字无关。Verifier 只读验收；Monitor 只诊断；可选 Narrator 只读观察。这些是协作协议，不提供文件系统隔离。

### 从旧快照升级

仍使用 `swarm/v1/`、`version:1` 和兼容字段 `lastReadSeq`。旧游标作为读取基线，升级前误判的已读无法重建；旧帖子没有投递凭据时不补发。`synthetic.id` 按 swarm、序号和目标稳定生成，按目标会话和 ID 核对回执，按 durable seq 合并 `session.inbox.*` 事件。OpenCode 2.5.1 中，空闲会话重复提交相同 ID（`queue/resume:false`）返回了相同的 ID 与创建时间。未验证进程强杀、并发重送及所有 provider 的 quota 错误形态，不承诺恰好一次唤醒。

### Session Hooks

- **`context`**：为未激活 Swarm 的会话隐藏 Swarm 工具；为 Swarm 成员注入按角色区分的系统指令。
- **`fork`**：在会话分叉时清理继承的 Swarm 状态摘要条目。
- **`experimental.idle`**：记录宿主报告的后台任务；当前观测已校准时，尝试发送已提交但仍为 `pending` 的投递。未读消息本身不会触发重放。

## 工作原理

```mermaid
flowchart LR
  User["/swarm 任务"] --> Coord["Coordinator（主会话）"]
  Coord -->|"swarm(add)"| W1["Worker A（子会话 / 可选 worktree）"]
  Coord -->|"swarm(add)"| W2["Worker B（子会话 / 可选 worktree）"]
  Coord <-->|"post_message / read_board"| Board["共享消息板（ctx.storage）"]
  W1 <-->|"post_message / swarm_wait"| Board
  W2 <-->|"post_message / swarm_wait"| Board
  Board -.->|"@mention 非阻塞唤醒 (session.synthetic)"| Coord
  Board -.->|"@mention 非阻塞唤醒 (session.synthetic)"| W1
  Board -.->|"@mention 非阻塞唤醒 (session.synthetic)"| W2
```

- **文件与工作区范围**：默认 `workspace: "inherit"` 下 Worker 共享当前目录；指定 `workspace: "worktree"` 时，插件调用 OpenCode 原生 `ctx.worktree.create` / `ctx.worktree.remove` 创建与清理 Git Worktree（分支合并仍由 Coordinator 或 Worker 显式执行）。
- **状态存储**：Swarm 花名册与消息板存储在 OpenCode 插件持久化存储（`ctx.storage`）中，不访问外部网络服务。

## 常见问题

| 现象                         | 解决方法                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| 看不到 `swarm` 等工具        | Swarm 工具仅在执行过 `/swarm` 的会话及其派生的 Worker 会话中暴露，请先运行 `/swarm`      |
| 插件没有加载                 | 确认包名已写入 `opencode.json(c)` 的 `plugins` 数组并重启或重新加载 OpenCode             |
| Worker 停在等待权限          | 查看 Coordinator 收到的权限转发通知或运行 `swarm({ action: "status" })` 定位待审批的会话 |
| `workspace: "worktree"` 失败 | 确认当前目录位于有效的 Git 仓库中，且具备创建 worktree 的权限                            |

调试方法：查看 OpenCode Server 日志中与 `opencode-swarm` 相关的输出。

## 开发与贡献

本包为纯 TypeScript server 插件，无需额外构建步骤：

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-swarm typecheck
```

在项目或全局 `opencode.json(c)` 的 `plugins` 中直接指向 `packages/opencode-swarm` 即可调试。修改配置或行为后请同步更新本 README 并运行 `pnpm format`。

## License

[MIT](./LICENSE)
