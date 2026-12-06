# OpenCode Swarm

为 OpenCode 提供类似 Antigravity Swarm 的多 Agent 协同模式：当前会话作为 Coordinator 统筹任务，按需派生子会话作为 Worker（调研、实现、验证等），通过共享消息板与 `@mention` 非阻塞唤醒高效协作。

## 特性

- **一命令开启协同**：通过 `/swarm [任务描述]` 将当前会话激活为 Coordinator，无需额外配置即可按角色拆分并并行推进任务。
- **共享消息板与 `@mention` 唤醒**：所有成员共享有序消息板（`post_message` / `read_board`）；`@name`、`@coordinator`、`@all` 自动以非阻塞方式唤醒目标会话，空闲等待不消耗 Token（`swarm_wait`）。
- **灵活的 Worker 管理**：支持按任务指定模型、Agent 与工作区；默认继承 Coordinator 的当前模型、Agent 与权限设置，并允许 Worker 派生自己的辅助 Worker。
- **可选 Git Worktree 隔离**：通过 `workspace: "worktree"` 为并发写代码的 Worker 创建独立 Git Worktree，销毁时自动清理。
- **权限转发与停滞提醒**：Worker 触发 `permission.asked` 时自动转发通知给 Coordinator 并在 `swarm status` 中可见；所有成员长时间空闲且未完成时发送单次 `[stall]` 提醒。
- **持久化与压缩安全**：花名册与消息板持久化到插件存储，并维护压缩安全的实时状态摘要，重启或上下文压缩后仍可恢复协同上下文。

## 安装

前置条件：

- OpenCode：2.4.x（基于 `@opencode/plugin@2.4.5`）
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

| `action`    | 权限                        | 说明                                                                                                                                     |
| ----------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `title`     | 仅 Coordinator              | 设置当前 Swarm 的标题                                                                                                                    |
| `add`       | Coordinator 及 Worker       | 派生新 Worker（`name`、`brief`，可选 `model`、`agent`、`workspace: "inherit" \| "worktree"`）；命名规则为小写 `[a-z0-9][a-z0-9-_]{0,23}` |
| `status`    | 所有成员                    | 查看所有成员状态（`working` / `waiting` / `stopped` / `killed`）、模型、挂起条件、Worktree 与待处理权限                                  |
| `models`    | 所有成员                    | 列出当前可用的模型                                                                                                                       |
| `agents`    | 所有成员                    | 列出当前可用的 Agent                                                                                                                     |
| `model`     | Coordinator / 自身 / 创建者 | 切换指定 Worker 或自身的模型（Worker 仅可切换自身或自己派生的助手）                                                                      |
| `interrupt` | Coordinator / 创建者        | 中断正在执行的 Worker（不支持中断自身）                                                                                                  |
| `kill`      | Coordinator / 创建者        | 永久停止并删除 Worker 会话，并清理其由 Swarm 创建的 Git Worktree（Worker 仅可销毁自己派生的助手）                                        |

### Tool：`post_message`

- **用途**：向共享消息板发布消息，自动解析 `@name`、`@coordinator`、`@all`（忽略反引号包裹的提及），并以非阻塞合成消息唤醒被提及的目标成员。
- **参数**：`text`（消息正文）。

### Tool：`read_board`

- **用途**：按序号读取消息板历史并更新当前成员的已读游标。
- **参数**：`since`（读取该序号之后的消息）、`seqs`（按精确序号列表读取）、`limit`（最大返回条数）。

### Tool：`swarm_wait`

- **用途**：非阻塞等待消息板新动态。若 `since` 之后已存在匹配消息则立即返回；否则登记挂起条件并提示 Agent 正常结束本轮回复，待匹配消息到达时由插件自动唤醒。
- **参数**：`since`（已读最大序号）、`mentions_only`（默认 `true`，仅在被 `@name` / `@all` 提及时唤醒；设为 `false` 可监听全部新消息）。

### Session Hooks

- **`context`**：为未激活 Swarm 的会话隐藏 Swarm 工具；为 Swarm 成员注入按角色区分的系统指令。
- **`fork`**：在会话分叉时清理继承的 Swarm 状态摘要条目。
- **`experimental.idle`**：在成员即将进入空闲前检查是否仍有未读唤醒消息，避免遗漏通知。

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
