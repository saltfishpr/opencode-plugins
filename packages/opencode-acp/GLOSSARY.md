# OpenCode ACP 术语表

**ACP（Agent Client Protocol）**：
插件与外部 Agent 子进程通信的协议。本插件基于 `@agentclientprotocol/sdk` 实现 ACP v1 客户端。

**ACP Agent**：
由插件在 OpenCode Server 所在机器上启动的外部程序（如 Antigravity 的 `agy acp`）。它在自己的环境中处理委派任务并执行工具。
_避免使用_：ACP Server（易与 OpenCode Server 混淆）

**Host（宿主）**：
运行插件的 OpenCode 平台。OpenCode Server 提供会话、工具注册和原生审批能力，OpenCode Desktop 承载 ACP 设置和任务界面。

**Server（OpenCode 服务器）**：
承载插件服务端和 ACP Agent 子进程的 OpenCode 后端，可以是 Desktop 内置的「此电脑」或远端服务器。各服务器独立管理 Agent 配置和任务。

**Location（目录上下文）**：
OpenCode Server 按工作目录划分的插件运行作用域，RPC 调用与会话操作按目录路由到对应的 Location。
_避免使用_：Workspace、工作区

**Agent ID**：
ACP Agent 在所属 OpenCode 服务器上的唯一标识。设置表单中显示为「Provider ID」，用于 `acp_agents` 和 `acp_delegate` 的 `agent` 参数。

**OpenCode Session（OpenCode 会话）**：
发起 ACP 委派的宿主会话。ACP 任务归属于该会话，任务结果也送回该会话。

**ACP Task（ACP 任务）**：
通过 `acp_delegate` 交给外部 Agent 后台执行的任务。同一个 OpenCode 会话可以用返回的 `task_id` 追问，或更改运行中任务的指令。

**ACP Session（ACP 会话）**：
由外部 ACP Agent 管理的会话。新任务会创建一个 ACP 会话，追问时会继续使用该会话。

**Thinking Level（思考等级）**：
ACP Agent 提供的模型推理深度选项。可用值通过 `acp_agents` 查询，在委派或追问时用 `acp_delegate` 的 `thinking_level` 指定。

**Agent Mode（会话模式）**：
ACP Agent 定义的会话工作模式，与模型的思考等级是不同的选项。如果 Agent 报告了可用模式，`acp_agents` 会列出它们。

**Reverse Request（反向请求）**：
由外部 ACP Agent 向客户端发起的请求。插件将 `session/request_permission` 桥接到 OpenCode 原生审批。

**Composer Pill**：
OpenCode 会话输入框上方的胶囊入口，显示当前会话正在运行或等待权限审批的 ACP 任务数量。展开后可打开任务详情或停止任务。
