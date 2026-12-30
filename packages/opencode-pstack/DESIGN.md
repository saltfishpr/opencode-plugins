# `@saltfishpr/opencode-pstack` 设计文档

## 背景与目标

上游 pstack 和 `cursor-team-kit` 的工作流依赖 Cursor 的工具名、模型名和会话记录路径。本插件将其适配到 OpenCode Server，使工作流直接使用目标服务器的模型、权限和会话，无需运行 Cursor。

插件需要满足以下契约：

- 未触发 pstack 的普通会话不附加 pstack 的运行时提示词；用户可以在原有会话中按需调用工作流，也可以切换至 `poteto` 主 Agent 持续生效。
- CLI、TUI 与 Desktop 消费同一组 Server 注册项，本包没有独立的 TUI 插件入口；Desktop 另提供按服务器生效的设置页，目标服务器未加载 pstack 时显示不可用，绝不把配置写入另一台服务器。
- `@saltfishpr/opencode-mailbox` 只是提供 `/rpc` 定义的工作区依赖，运行时目标服务器未必启用。目标服务器未加载 `opencode-mailbox` 时，pstack 忽略 `mailbox`（`true` 或 `{ group }`），返回告警并继续无邮箱委派。

## 宿主约束与前置事实

以下行为按仓库锁定的 `@opencode/plugin` 2.7.0 接口和 Desktop `contract = "1.22"` 核实（包内 `README.md` 声明的最低运行版本 2.5.0 不是这里的接口核对基线）。

| 主题                    | OpenCode 2.7.0 接口与约束                                                                                                                     | 对设计的影响                                                                                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server 多副本生命周期   | `Plugin.define` 按 Location 执行 `setup`，不同 Location 可能加载各自的模块副本。                                                              | 每个 Location 单独管理注册句柄和后台监听；同一进程通过带版本的 `Symbol.for` 在 `globalThis` 上共享 `PstackServer`（含目录、配置缓存和写队列）。                                         |
| Skill、Agent 与命令注册 | `skill.transform` 前置载入磁盘与 MCP Skill；`agent.transform` 按 ID 覆盖更新；`command.transform` 注册命令。                                  | 只有 Skill 保留宿主已可见的同名项（跳过时汇总告警），Agent 与命令不保留。命令按 ID 附加 Skill，不复制正文；角色配置变更后通过 `agent.reload()` 刷新子 Agent 默认模型。                  |
| 会话、权限与 worktree   | `ctx.worktree.create` 本身不做会话权限校验；读取 `toolCtx.signal` 即启用宿主协作停止语义；`session.instructions.entry` 支持按键写入会话指令。 | 新建 worktree 前（且在预留邮箱前）插件额外针对工作目录断言 `edit` 权限；后台委派刻意不读取 `toolCtx.signal`；运行时上下文走 `instructions.entry`，不在 `context` hook 中改写 `system`。 |
| Desktop 与最小权限      | GUI 运行在 Psychoscript CommonJS 宿主中，只需申请 `server-rpc`。                                                                              | 设置页通过 `Server.RpcAsync` 读写目标服务器配置，无需 `server-write`；`gui/plugin.toml` 的 `[[settings_search]]` 与 `AddSettingsPage` 条目 ID 必须保持一致。                            |

## 跨包协作边界

- **Server 与客户端分工**：OpenCode Server 持有会话、权限、模型目录和 worktree；Desktop 设置页复用 `@saltfishpr/opencode-shared-gui` 的选服组件，只负责配置读写，不参与委派执行。
- **与 `opencode-mailbox` 的边界**：pstack 只通过 `@saltfishpr/opencode-mailbox/rpc` 申请和绑定原生会话邮箱地址；邮箱寻址、消息投递与地址生命周期归 mailbox。子任务的最终完成回报仍由 pstack 直接通过宿主 `synthetic` 送回调用方会话，不走邮箱。

## 核心机制

### 内置目录与覆盖规则

随包目录按 `pstack/skills/` 优先于 `pstack/cursor-team-kit/skills/` 的顺序组装，注册时宿主已可见的用户或项目同名 Skill 优先于包内项。Agent 则按固定 ID 覆盖更新：上游移植子 Agent（`comment-sicko`、`ci-watcher`、`thermo-nuclear-code-quality-review`）沿用移植后的指令正文，而 `poteto-agent` 故意忽略上游 `.md` 正文，由代码生成面向 OpenCode 的系统提示。

### 角色模型三态存储与配置写入

配置中只保存 OpenCode 模型规格或 `inherit-parent`，不使用 Cursor 模型名。当服务器模型目录为空时，单模型角色默认为 `inherit-parent`，交叉评审池为空，并发运行与评审列表角色默认继承父会话。

`pstack/settings` 存在三种存储状态，重置不会恢复插件启动参数：

| `pstack/settings` 状态   | 生效规则                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------- |
| 没有有效记录             | 使用插件 `options` 中有效的预算和角色覆盖项，未指定角色按当前模型目录推导。        |
| 已保存预算和角色表       | 使用存储中的预算和完整角色表，不再叠加 `options`。                                 |
| 已保存预算，但没有角色表 | 按已保存预算动态推导角色。重置会写入默认预算且不写角色表，**不会恢复 `options`**。 |

读取配置和切换预算时会保留不可用的已选模型并标出告警，不因为 Provider 暂时离线就改写用户选择；但通过 `updateSettings`（无论是 Desktop 保存还是 `pstack_config({ action: "set" })`）提交显式角色表时，Server 会校验全部角色，只要表中仍有任一角色指向离线模型或不可用 Variant，整次写入就会被拒绝。

`pstack_config` 与 Desktop 设置页共用 Server 的串行写队列和 `revision` 乐观锁。设置 RPC 没有变更推送，GUI 遇到版本冲突时丢弃旧草稿并重新读取。Desktop 设置页通过 `BindHotState` 跨热重载保留草稿，且只提供角色表编辑，提交时原样回传服务端 `budget`。

### 委派、安全边界与非事务邮箱协议

每次委派都以调用方身份针对目标 Agent 检查 `subagent` 权限；新建并启用 worktree 时，会在创建 worktree 与预留邮箱前额外断言 `edit` 权限。同一 Location 的委派管理器内按 `projectID` 串行创建 worktree，但该串行不跨 Location 互斥。

**`readonly: true` 不是文件系统沙箱**：它仅在创建子会话时拒绝 `edit`，不限制 Shell、MCP 或数据发往外部模型 Provider。恢复已有会话时沿用原目录，不重建 worktree，也不重新应用 `readonly` 或替换宿主会话本身的 Agent。释放 Location 会停止后台完成监听，但不会删除子会话或 worktree。

显式传入 `mailbox: true` 或 `mailbox: { group }` 时执行以下三方协议：

```mermaid
sequenceDiagram
  participant P as pstack
  participant M as opencode-mailbox
  participant H as OpenCode Server
  P->>M: reserveSession(resumeSessionID?, group?)
  M-->>P: mailboxId、state、父子地址、group、constantBlock、reused
  P->>H: 新建或复用原生会话
  P->>M: activateSession(mailboxId, sessionID)
  P->>H: 写入邮箱指令，再发送任务 prompt
  opt 预留后的启动操作失败
    P->>M: releaseMailbox(mailboxId)
  end
```

三方之间没有共享事务：只有预留时遇到 `rpc.unavailable` 会降级为无邮箱委派，其他预留或激活错误都会阻止任务 prompt 发出。预留后启动失败时 pstack 会尝试释放预留，但 mailbox 只释放仍处于 `pending` 状态的地址，已激活地址、已创建的子会话和 worktree 不会随这次失败一并回滚。

### 会话记录可见范围

`pstack_sessions` 读取宿主结构化会话记录，不读取 Cursor transcript 文件。普通项目按 `projectID` 划界，同项目的 worktree 可以互通；共享 `global` 项目的目录在顶层列表强制要求目录相同，读取指定会话或列出直接子会话时必须能在有限父链深度内找到当前目录，父链成环、不可读或超限时 fail-closed 拒绝。

字符预算只约束返回的消息页，首条消息始终允许单独返回，不是整次响应的硬上限。

### 按需注入与 Prompt-Cache 稳定性

运行时提示拆分为静态 `<pstack-runtime>` 和动态 `<pstack-models>` 两个独立 entry，仅在会话触发 pstack 工具、pstack Skill、对应工作流命令或切换到 pstack Agent 后按需写入。动态 `<pstack-models>` 在会话激活、切换至 pstack Agent、`prompt` 边界以及调用任意 `pstack_*` 工具或 pstack Skill 后同步；通过 Desktop 设置页修改配置不会主动推送到已打开会话，在下一次触发边界时更新。

为避免模型目录瞬时抖动破坏 prompt cache，`model.list()` 查询失败或已有快照的会话遇到空模型列表时跳过覆盖；当角色表未变、仅不可用模型告警发生变化时，需要连续两次观测到相同内容才写回。收到 `session.deleted` 时清理内存缓存并递增会话 epoch，防止在途异步写入回填已删除会话。`context` hook 保持只读，只在发现历史或系统引用过 pstack 但缺少 entry 时异步补写，不修改当前请求的 `event`。

## 关键取舍与已知边界

### 设计取舍

- **`pstack/` 是随包分发的同步产物**：工作流运行时不联网拉取上游，`scripts/sync-pstack.mjs` 从两份上游源码重建目录并生成 OpenCode 适配文档。移植规则必须改在同步脚本或原生适配层，手工修改生成目录会在下次同步时丢失。
- **Server 共享配置，Location 持有注册句柄和后台监听器**：多个客户端可以并发修改同一份配置，卸载单个 Location 不会撤销其他 Location 的注册；代价是后台回报没有持久队列，无法保证跨 Location 释放或插件重载送达。

### 已知边界

- **Cursor 专属能力**：Cursor Automations、主动触发 Bugbot 和依赖 Cursor Cloud 控制台的步骤没有对应宿主能力，适配文档要求输出 `Skipped in OpenCode: <step>. <reason>.` 后继续。本地 worktree 只隔离工作目录，不提供云端虚拟机。
- **数据边界**：会话记录的项目范围检查不等于内容脱敏，委派的 prompt 与附件会发送给所选模型的 Provider，`readonly` 不限制数据外发。
- **宿主升级复核清单**：除上表接口外，升级宿主时还需复核 `context` 中指令元数据的键格式（含 `"api/"` 前缀）、消息结构，以及 `global` 项目的目录和父链语义。
