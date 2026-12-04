# OpenCode ACP 术语表

**ACP（Agent Client Protocol）**：
OpenCode 与外部 agent 子进程通信所使用的协议。本插件基于 `@agentclientprotocol/sdk` 实现 ACP v1 客户端。

**ACP Agent**：
运行在 OpenCode Server 上的外部可执行程序（如 Antigravity 的 `agy acp`），由插件作为子进程启动并通过 ACP 协议通信。它在自身环境中完成任务、思考与工具执行。
_避免使用_：ACP Server（易与 OpenCode Server 混淆）

**Agent Connection**：
一个 ACP Agent 的常驻进程与连接。整个 Server 共享同一份，多个任务在它上面各自打开 ACP Session。
_避免使用_：AgentManager、AgentRuntimePool

**ACP Session**：
由外部 ACP Agent 维护的权威会话，持有完整的对话上下文与工具执行记录。每个 ACP Task 对应一个根 ACP Session。

**Host（宿主）**：
运行插件的 OpenCode 平台侧（包括 OpenCode Server 与 OpenCode Desktop），为插件提供 Session、工具、权限、表单与界面等基础能力。

**Server（OpenCode 服务器）**：
承载插件服务端和外部 ACP Agent 子进程的 OpenCode 后端，包括 Desktop 内置的「此电脑」本机服务器以及远端服务器。各服务器的 agent 配置与运行状态相互独立。

**Location**：
OpenCode Server 按工作目录划分的插件运行作用域。任务归属于创建它的会话所在 Location，RPC 与权限请求按目录路由。
_避免使用_：Workspace、工作区

**Agent Mode（会话模式）**：
ACP 会话的工作模式。设置页可指定新任务的默认模式；任务创建时应用，追问不会改变。
_避免使用_：Thinking Level

**Thinking Level（思考等级）**：
ACP 模型配置项 `thought_level` 的取值，决定推理深度。属于单个模型；任务可通过 `acp_delegate` 指定。
_避免使用_：Mode、模式

**Reverse Request（反向请求）**：
任务执行期间，外部 ACP Agent 主动向宿主发起、需要用户响应后才能继续的请求，包括权限审批（Permission）和表单补充输入（Elicitation）。
