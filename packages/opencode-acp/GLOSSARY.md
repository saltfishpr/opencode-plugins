# OpenCode ACP 术语表

**ACP（Agent Client Protocol）**：
OpenCode 与外部 agent 子进程通信所使用的协议，本插件基于 `@agentclientprotocol/sdk` 实现 ACP v1 客户端。

**ACP Agent**：
运行在 OpenCode Server 上的外部可执行程序（如 Antigravity 的 `agy acp`），由插件作为子进程启动并通过 ACP 协议通信。它在自身环境中完成对话、思考与工具执行。
_避免使用_：ACP Server（易与 OpenCode Server 混淆）

**Agent Connection**：
一个 ACP Agent 的前台进程与连接，持有共享的 `AcpClient`、该连接的能力和 `ActiveTurns`。多个 OpenCode Session 共享同一个 Agent Connection。
_避免使用_：AgentManager、AgentRuntimePool

**AcpSessionRuntime**：
一个 OpenCode Session 的 ACP 运行态。它共享 Agent Connection，拥有自己的 root ACP Session、回合锁与当前回合，不拥有进程。

**Host（宿主）**：
运行插件的 OpenCode 平台侧（包括 OpenCode Server 与 OpenCode Desktop），为插件提供 Provider、Session、权限、表单与界面等基础能力。

**Server（OpenCode 服务器）**：
承载插件服务端和外部 ACP Agent 子进程的 OpenCode 后端，包括 Desktop 内置的「此电脑」本机服务器以及远端服务器。各服务器的 agent 配置与运行状态相互独立。

**Location**：
OpenCode Server 按工作目录划分的插件运行作用域，RPC 调用与会话操作按目录路由到对应的 Location。
_避免使用_：Workspace、工作区

**ACP Provider**：
插件向 OpenCode 注册的模型提供方，每个已启用的 ACP Agent 对应一个 ACP Provider。

**Native Provider（原生 Provider）**：
除 `opencode-acp` 注册之外的所有 OpenCode 模型提供方，在会话归属记录中统一记为保留值 `native`。

**Thinking Level**：
控制模型推理深度的选项，在 OpenCode 中映射为模型的 `variant`，归属模型选择器管理。
_避免使用_：Mode、模式

**ACP Session**：
由外部 ACP Agent 维护的权威会话，持有完整的对话上下文与工具执行记录。

**Agent Mode（会话模式）**：
ACP 会话的工作模式。可在设置页指定新建会话的默认模式，也可在对话中通过 Composer Pill 随时切换。
_避免使用_：Thinking Level

**Reverse Request（反向请求）**：
对话执行期间，外部 ACP Agent 主动向宿主发起、需要用户响应后才能继续的请求，包括权限审批（Permission）和表单补充输入（Elicitation）。

**Composer Pill**：
位于 ACP 会话输入框上方的胶囊入口，显示当前 agent、模式、加载状态与活跃子任务数，展开后可调整会话选项和查看子任务状态。
