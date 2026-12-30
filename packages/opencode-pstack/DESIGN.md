# `@saltfishpr/opencode-pstack` 设计文档

## 背景与目标

上游 pstack 和 `cursor-team-kit` 的工作流使用 Cursor 的工具名、模型名和会话记录路径。加载到 OpenCode Server 后，工作流使用目标服务器的模型、权限和会话，不需要运行 Cursor。

1. 用户可以在原有会话里按需调用工作流，也可以让 Poteto 模式持续生效。没有使用 pstack 的会话不附加 pstack 的运行时提示词。
2. 父会话可以按角色把任务交给不同 Provider 的子会话，在前台等待或在后台接收结果。如果目标服务器未加载 `opencode-mailbox`，pstack 忽略 `mailbox: true`，返回警告并继续无邮箱委派。
3. CLI 和 TUI 会话可以使用 Server 上的工作流和配置工具。Desktop 另提供按服务器生效的设置页；如果所选服务器没有加载 pstack，页面显示服务不可用，不会把配置写到另一台服务器。

## 宿主约束与前置事实

下表按仓库锁定的 `@opencode/plugin` **2.7.0** 接口和插件实际调用核对。包内 `README.md` 声明核心 Server 能力最低支持 OpenCode 2.5.0；该最低版本不是这里的接口核对基线。Desktop 设置页按 `gui/plugin.toml` 声明的 `contract = "1.22"` 实现，并与上述 2.7.0 宿主接口一并核对。

| 主题                | OpenCode 2.7.0 接口与约束                                                                                                                                                           | 对设计的影响                                                                                                                                                                                                   |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server 生命周期     | `Plugin.define` 按 Location 执行 `setup`，不同 Location 可能加载各自的模块副本。                                                                                                    | 每个 Location 单独注册并释放扩展；同一进程通过带版本的 `Symbol.for` 共享配置缓存和写队列。                                                                                                                     |
| Skill、Agent 与命令 | `skill.transform` 可按 ID 查询已有 Skill（磁盘与 MCP Skill 会前置加载进编辑视图）；`agent.transform` 按 ID 更新 Agent；`command.transform` 注册接收会话和 prompt 的命令。           | 只有 Skill 明确保留已有同名项，跳过时在单次 transform 结束汇总告警。命令按 ID 附加 Skill，不另存一份正文；角色变更后通过 `agent.reload()` 更新子 Agent 的默认模型。                                            |
| 会话与权限          | 宿主提供 `permission.assert`、`session.create`、`session.wait`、`session.synthetic`、`worktree.create`（`ctx.worktree.create` 本身无会话权限校验）与 `session.instructions.entry`。 | 子会话、等待和唤醒是独立操作。pstack 不自行运行模型，也不以 worktree 代替权限授权；创建 worktree 前插件额外断言 `edit` 权限。运行时上下文通过 `instructions.entry` 写入，不在 `context` hook 中改写 `system`。 |
| 模型与配置          | `ctx.model.list()` 返回当前模型、启用状态与 Variant；`ctx.storage` 提供插件存储。                                                                                                   | 候选模型取自当前服务器。配置写入与并发冲突由 Server 处理，GUI 不直接访问存储。                                                                                                                                 |
| Desktop 与 RPC      | Desktop 的 Rust/Rune 宿主运行 Psychoscript CommonJS。`gui/plugin.toml` 声明 `contract = "1.22"`，仅申请 `server-rpc`。                                                              | 设置页用 `Server.RpcAsync` 指定目标服务器，无需 `server-write`。`settings_search` 与 `AddSettingsPage` 的条目 ID 必须一致。                                                                                    |

## 总体架构

```mermaid
flowchart LR
  TUI["CLI / TUI / Desktop 会话"] --> H["OpenCode Server：命令、工具与会话"]
  GUI["Desktop 设置页"] -->|所选服务器的 PstackRpc| L
  subgraph P["opencode-pstack（Server）"]
    L["PstackLocation：注册与上下文"] --> S["PstackServer：共享配置"]
    C["包内 Skill、Agent 与适配文档"] --> L
    L --> D["DelegateManager：子会话与回报"]
    L --> R["会话记录读取"]
  end
  H --> L
  S <--> DB[("ctx.storage")]
  S --> M["宿主模型目录"]
  D -->|权限、worktree、子会话| H
  R -->|按项目读取| H
  D -.->|显式请求邮箱| MB["opencode-mailbox RPC"]
```

### 模块职责

| 模块                                                                    | 职责                                                                                         |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `src/index.ts`、`src/location.ts`                                       | 管理 Server 与 Location 各自的生命周期，注册扩展，按需注入运行时提示词。                     |
| `src/catalog.ts`、`pstack/`                                             | 从随包资源构造 Skill 和 Agent 目录，提供适配文档的位置与上游版本。                           |
| `src/config.ts`、`src/server.ts`                                        | 定义角色模型规格和预算规则，解析有效配置，串行持久化并通知各 Location。                      |
| `src/tools.ts`、`src/delegate.ts`、`src/sessions.ts`                    | 分别负责工具入参契约、委派执行与回报、会话记录的范围检查和分页。                             |
| `src/rpc.ts`、`gui/rpc-client.ts`                                       | 定义 `PstackRpc` 的输入输出，在 Desktop 侧区分传输失败和 Server 返回的业务结果。             |
| `gui/init.ts`、`gui/settings.ts`、`gui/model-picker.ts`、`gui/state.ts` | 在 Desktop 窗口注册设置页与可搜索模型选择器，按服务器分隔表单草稿，通过 RPC 读取或提交配置。 |

### 跨包协作边界

- OpenCode Server 持有会话、权限、模型目录和 worktree。CLI、TUI 与 Desktop 消费同一组 Server 注册项；本包没有独立的 TUI 插件入口。Desktop 复用 `@saltfishpr/opencode-shared-gui` 的选服组件和状态管理，不参与委派执行。
- `@saltfishpr/opencode-mailbox` 是提供 RPC 定义的工作区依赖，是否在宿主中启用其 Server 插件是另一件事。pstack 只通过该包的 `/rpc` 导出申请和绑定原生会话地址；邮箱寻址、消息投递和地址生命周期属于 mailbox。子任务的最终回报由 pstack 交给宿主会话，不走邮箱。

## 核心机制

### 内置目录与覆盖规则

`catalog.ts` 按目录名确定 Skill ID，先读 `pstack/skills/`，再读 `pstack/cursor-team-kit/skills/`。包内重复 ID 保留先读到的项；注册时，宿主已可见的同名 Skill 优先于包内项，包括用户和项目提供的版本。`disable-model-invocation` 控制模型能否自动调用，`principle-*` 仅作为 Skill 加载，其他 Skill 另有同名斜杠命令。

命令把 Skill ID 附在这一轮 prompt 上，保留原有附件、Agent 引用和投递方式。Agent 则按固定 ID 更新：`poteto` 是常驻主 Agent，子 Agent 使用移植后的指令及其角色默认模型。Skill 的同名保留规则不适用于 Agent。

### 角色模型与配置写入

Server 从已启用的聊天模型中推导默认角色。单模型角色取排序靠前的模型，评审面板优先选不同厂商，再按预算匹配模型实际支持的推理档位。模型目录为空时，单模型角色继承父会话，交叉评审池为空。配置保留不可用的已选模型并标出，不因为 Provider 暂时离线就改写用户选择。

| `pstack/settings` 中的状态 | 生效规则                                                                         |
| -------------------------- | -------------------------------------------------------------------------------- |
| 没有有效记录               | 使用插件 `options` 中有效的预算和角色覆盖项，未指定的角色按当前模型目录推导。    |
| 已保存预算和角色           | 使用存储中的预算和完整角色表，不再叠加 `options`。                               |
| 已保存预算，但没有角色表   | 按已保存的预算动态推导角色。重置会写入默认预算且不写角色表，不会恢复 `options`。 |

角色表保存 OpenCode 模型规格 `providerID/modelID[#variant]` 或 `inherit-parent`，不使用 Cursor 模型名。`pstack_config` 和 Desktop 设置页共用 Server 的写队列与 `revision`。提交显式角色表时，Server 校验模型和 Variant，拒绝过期版本；成功写入后，各 Location 重新解析配置并重载 Agent。GUI 遇到冲突会丢弃该服务器的旧草稿并重新读取，不覆盖别的窗口刚保存的值。设置 RPC 只有请求和响应，没有配置变更推送。

### 委派、恢复与邮箱

每次委派都以调用方会话和 Agent 身份，针对目标 Agent 检查 `subagent` 权限；新建并启用 worktree 时，在创建 worktree 与预留邮箱前额外针对当前工作目录断言 `edit` 权限（`ctx.worktree.create` 本身无会话权限校验，恢复已有会话不触发）。显式 `model` 优先于 `role`；列表角色一次只取首项，未指定两者时不覆盖 Agent 默认模型。显式模型未启用会报错；角色模型不可用则告警并尝试继承父模型。仅 Variant 不可用时保留模型，改用支持的档位或省略 Variant，并返回告警。

| 运行方式 | 契约                                                                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 新建     | 子会话记录 `parentID`。可使用宿主创建的独立 worktree；同一委派管理器按项目串行创建。`readonly` 仅在创建时拒绝 `edit`，不限制 Shell 或 MCP，不是文件系统沙箱。                  |
| 恢复     | `session_id` 指向已有会话，用原目录继续，可切换到本次解析出的模型。不重建 worktree，也不重新应用 `readonly` 或替换会话 Agent。相对附件以目标会话目录解析。                     |
| 返回结果 | 默认后台执行，先返回子会话 ID，完成后通过 `synthetic` 向调用方回报并设置 `resume: true`。前台委派等待并直接返回输出。释放 Location 会停止后台监听，不会删除子会话或 worktree。 |

只有 `mailbox: true` 才走以下协议。三方没有共享事务，预留成功不等于子会话已开始执行。

```mermaid
sequenceDiagram
  participant P as pstack
  participant M as opencode-mailbox
  participant H as OpenCode Server
  P->>M: reserveSession(resumeSessionID?)
  M-->>P: mailboxId、state、父子地址、constantBlock、reused
  P->>H: 新建或复用原生会话
  P->>M: activateSession(mailboxId, sessionID)
  P->>H: 写入邮箱指令，再发送任务 prompt
  opt 预留后的启动操作失败
    P->>M: releaseMailbox(mailboxId)
  end
```

只有预留时的 `rpc.unavailable` 会让委派改为无邮箱运行。其他预留错误或激活失败都会阻止任务 prompt 发出。预留后启动失败时，pstack 尝试释放预留并报告错误；mailbox 只释放仍处于 `pending` 的地址。已经激活的地址、创建的会话及 worktree 不随这次失败一并回滚。

### 会话记录的可见范围

`pstack_sessions` 读取宿主的结构化会话记录，不读取 Cursor transcript 文件。普通项目以 `projectID` 为边界，同项目的 worktree 不因目录不同而被排除。对于共享 `global` 项目的目录，顶层列表还要求目录相同；读取指定会话时，必须能在同项目的有限父链内找到当前目录。父链形成环、不可读或达到上限仍未匹配时拒绝读取。列出直接子会话前也要验证父会话的归属。

读取默认从最近一页开始，返回前后分页位置。工具保留消息、工具输入输出和 Shell 记录，省略模型 reasoning；过长片段标记截断。总字符预算作用于返回的消息页，首条消息仍可单独返回，不是整次响应的硬上限。

### 按需注入

静态适配块 `<pstack-runtime>` 包含本地资源路径、上游版本、适配文档路径与 Cursor 和 OpenCode 的映射摘要。它提示模型通过 `pstack_config({ action: "get" })` 获取实时角色表和不可用模型告警。`poteto` 主 Agent 把静态块并入 `agent.instructions`。pstack 子 Agent 把静态块并入 `agent.system`。

普通会话在调用 pstack 工具或加载 pstack Skill 后写入 `pstack-runtime` entry，触发点是 `tool.hook("execute.after")`。用户消息附带 pstack Skill 时，`session.hook("prompt")` 也会写入该 entry。工作流命令会把对应 Skill 附加到 prompt。这类命令同样通过 `prompt` hook 激活。

pstack 为所有已激活 pstack 的会话写入独立的 `pstack-models` entry，用它同步动态角色表和不可用模型告警。触发点包括会话激活、切换到 pstack Agent、每次 `prompt` 边界，以及 `pstack_config` 写入完成后的当前会话。为避免模型列表抖动破坏 prompt cache，模型查询失败或已激活会话遇到空模型列表时跳过覆盖；角色表未变、仅不可用模型告警变化时，需连续两次观测到相同内容才写回。收到 `session.deleted` 时清理会话缓存并递增会话 epoch，防止在途异步写入回填已删除会话。

`context` hook 只做只读检测。发现历史或系统引用过 pstack 但缺少 entry 时，hook 异步补写 entry，不修改当前请求的 `event`。

## 关键取舍与已知边界

### 设计取舍

- `pstack/` 是随包分发的同步产物，工作流运行时不拉取上游。`scripts/sync-pstack.mjs` 从两份上游源码重建目录，生成 OpenCode 适配文档并处理引用。移植规则应改在同步脚本或原生适配层，手工修改生成目录会在下次同步时丢失。
- 服务器共享配置，Location 持有注册句柄和后台监听器。这样多个客户端能改同一份配置，而关闭一个 Location 不必撤销其他 Location 的注册。代价是后台回报没有持久队列，不能保证跨插件重载送达。

### 已知边界

- Cursor Automations、主动触发 Bugbot 和依赖 Cursor Cloud 控制台的步骤没有对应宿主能力。适配文档要求工作流输出 `Skipped in OpenCode: <step>. <reason>.` 后继续。本地 worktree 可以隔离工作目录，但不提供云端虚拟机。
- 会话记录的项目范围检查不等于内容脱敏。委派的 prompt 和附件由选定模型的 Provider 处理；`readonly` 不限制数据发送。
- 升级宿主时，除表中的注册、权限与 RPC 接口外，还应复核 `context` 的指令元数据、消息形状和 `global` 项目的目录与父链语义。它们分别决定哪些会话收到运行时提示、哪些记录可以返回。
