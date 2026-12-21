# OpenCode pstack

将 Cursor 的 [`pstack`](https://github.com/cursor/plugins/tree/main/pstack) 插件（Lauren Tan / poteto，`v0.15.51`）与 [`cursor-team-kit`](https://github.com/cursor/plugins/tree/main/cursor-team-kit) 插件转换为原生 OpenCode V2 插件（Server + Desktop GUI），在 OpenCode 中提供工程工作流、跨 Provider 多模型委派与可视化角色模型配置。

## 特性

- **78 个内置 Skill（54 个工作流 + 24 个工程原则）**：整合 pstack 与 `cursor-team-kit`，按需加载；用户或项目已定义同名 Skill 时优先保留。
- **5 个原生 Agent**：主 Agent `Poteto` 与子 Agent `poteto-agent`、`comment-sicko`、`ci-watcher`、`thermo-nuclear-code-quality-review`，模型随角色配置自动同步。
- **工作流斜杠命令与常驻模式**：内置工作流以斜杠命令触发，`/poteto-mode` 支持会话级常驻模式。
- **3 个原生工具**：`pstack_delegate`、`pstack_config`、`pstack_sessions`，用于多模型子任务委派、角色模型配置与工作区会话记录读取。
- **Desktop 配置页（`Settings › pstack`）**：多服务器切换、推理预算（`large` / `medium` / `small`）调整，以及单模型角色与评审面板（Panel）的模型与 Variant 配置；非 pstack 会话不注入额外提示词。

## 安装

> 当前 `@saltfishpr/opencode-pstack` 为仓库内私有插件（`private: true`），暂未发布到 npm，请通过源码构建并在本地安装。

前置条件：

- OpenCode：最低 2.5.0（CLI / TUI 可运行核心 Server 能力）；Desktop `Settings › pstack` 配置页需 OpenCode Desktop `>= 2.6.6`。
- 源码构建需要 Git、Node.js `>=22.12.0` 与 pnpm 11（可用 Corepack）。

若尚未克隆仓库，先执行 `git clone https://github.com/saltfishpr/opencode-plugins.git && cd opencode-plugins`，再构建本插件：

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-pstack build
```

在全局配置 `~/.config/opencode/opencode.json(c)` 的 `plugins` 中添加本地包目录的绝对路径：

```json
{
  "plugins": ["/path/to/opencode-plugins/packages/opencode-pstack"]
}
```

## 快速上手

1. **配置角色模型**：在对话中运行 `/setup-pstack`，或打开 Desktop **Settings › pstack** 选择目标服务器、设置推理预算并为各角色选择当前已启用的模型。未手动配置时按服务器可用模型自动推导默认分配。
2. **开始使用工作流**：输入 `/poteto-mode <任务描述>`，直接运行具体工作流命令，或运行 `/poteto-mode on` 让当前会话后续每轮保持常驻模式（常用命令见下方参考）。
3. 不确定该选用哪个 Skill 时，运行 `/poteto-help <你的需求>` 获取推荐。

## 配置

插件配置包含推理预算（`budget`）与 9 个角色路由（`roles`，6 个单模型角色与 3 个多模型列表角色）。

模型规格字符串的格式：

- `inherit-parent`：继承当前父会话使用的模型与 Variant。
- `<providerID>/<modelID>` 或 `<providerID>/<modelID>#<variant>`：指定 OpenCode 中实际启用的模型及可选推理档位（Variant）。

| 选项                              | 类型     | 默认值               | 说明                                                                 |
| --------------------------------- | -------- | -------------------- | -------------------------------------------------------------------- |
| `budget`                          | string   | `"large"`            | 推理预算档位：`large`（高）、`medium`（降一档）、`small`（降两档）。 |
| `roles["feature, refactoring"]`   | string   | 按可用模型动态推导   | 新功能开发与重构子 Agent 模型，同时同步至 `poteto-agent`。           |
| `roles["bug-fix"]`                | string   | 按可用模型动态推导   | 缺陷复现、根因定位与修复角色模型。                                   |
| `roles["perf-issue"]`             | string   | 按可用模型动态推导   | 性能分析与优化角色模型。                                             |
| `roles["hillclimb"]`              | string   | 按可用模型动态推导   | 指标迭代优化（hillclimb）角色模型。                                  |
| `roles["judgment and prose"]`     | string   | 按可用模型动态推导   | 审校、评审判断与技术写作模型，同时同步至 `comment-sicko`。           |
| `roles["swarm workers"]`          | string   | 按可用模型动态推导   | `/swarm` 并行工作子 Agent 默认模型。                                 |
| `roles["arena runners"]`          | string[] | 跨厂商多模型动态推导 | `/arena` 竞赛并行实现的候选模型列表。                                |
| `roles["arena cross-judge pool"]` | string[] | 跨厂商多模型动态推导 | `/arena` 交叉评审模型池，**列表顺序决定评审优先级**。                |
| `roles["interrogate reviewers"]`  | string[] | 跨厂商多模型动态推导 | `/interrogate` 多视角代码审查模型列表。                              |

可在 `opencode.json(c)` 中通过插件 `options` 提供初始配置（适合无 Desktop 的远端服务器或统一团队基线）：

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-plugins/packages/opencode-pstack",
      "options": {
        "budget": "large",
        "roles": {
          "feature, refactoring": "anthropic/claude-opus-4-6#xhigh",
          "bug-fix": "anthropic/claude-opus-4-6#xhigh",
          "perf-issue": "anthropic/claude-opus-4-6#xhigh",
          "hillclimb": "anthropic/claude-opus-4-6#xhigh",
          "judgment and prose": "anthropic/claude-opus-4-6#high",
          "swarm workers": "inherit-parent",
          "arena runners": ["anthropic/claude-opus-4-6#xhigh", "openai/gpt-5.4#high", "google/gemini-2.5-pro#high"],
          "arena cross-judge pool": [
            "openai/gpt-5.4#high",
            "anthropic/claude-opus-4-6#high",
            "google/gemini-2.5-pro#high",
          ],
          "interrogate reviewers": [
            "anthropic/claude-opus-4-6#high",
            "openai/gpt-5.4#high",
            "google/gemini-2.5-pro#high",
          ],
        },
      },
    },
  ],
}
```

### 配置优先级

1. 在 Desktop **Settings › pstack** 保存，或通过 `/setup-pstack` 写入的配置优先。
2. 尚未保存过配置时，使用 `opencode.json(c)` 中插件 `options` 的值。
3. 仍未指定时，按服务器当前可用模型与 `budget` 自动推导，无匹配模型时继承父会话（`inherit-parent`）。

## 工具、命令与 Agent

### 工具

- `pstack_delegate`：把任务委派给子 Agent，可指定角色或模型、禁用 `edit` 工具（不是文件系统沙箱，不限制 Shell 或 MCP）、独立 Git Worktree 与后台执行；后台任务完成后会将结果送回当前会话。
- `pstack_config`：读取、探测和更新 pstack 角色模型配置，修改后自动重载 Agent。
- `pstack_sessions`：列出当前工作区会话并读取会话记录，供工作流使用。

### 命令

本插件将全部 54 个非 `principle-*` 工作流 Skill 注册为原生斜杠命令（如 `/poteto-mode`、`/setup-pstack`、`/poteto-help`、`/arena`、`/swarm`、`/interrogate`、`/how`、`/why`、`/recall`、`/deslop`、`/control-ui`、`/verify-this`、`/fix-ci`、`/review-and-ship` 等），触发时将对应 Skill 附加到当前消息。

其中 `/poteto-mode` 支持会话级常驻子命令：

| 命令                  | 作用                                                           |
| --------------------- | -------------------------------------------------------------- |
| `/poteto-mode <任务>` | 单次调用 `poteto-mode` 工作流执行任务。                        |
| `/poteto-mode on`     | 让当前会话后续每轮自动保持 `poteto-mode` 严格模式。            |
| `/poteto-mode off`    | 退出当前会话的常驻模式。                                       |
| `/poteto-mode status` | 查看当前会话是否处于常驻状态，以及当前预算与角色模型配置摘要。 |

### Agent

| Agent 名称                           | ID                                   | 模式       | 说明                                                                  |
| ------------------------------------ | ------------------------------------ | ---------- | --------------------------------------------------------------------- |
| `Poteto`                             | `poteto`                             | `primary`  | 常驻 `poteto-mode` 主 Agent。                                         |
| `Poteto Agent`                       | `poteto-agent`                       | `subagent` | 通用工程委派子 Agent，模型同步 `feature, refactoring`。               |
| `Comment Sicko`                      | `comment-sicko`                      | `subagent` | 专注代码注释审查与清理的子 Agent，模型同步 `judgment and prose`。     |
| `CI Watcher`                         | `ci-watcher`                         | `subagent` | 监控 PR CI、读取失败日志并汇报结果，模型同步 `swarm workers`。        |
| `Thermo-Nuclear Code Quality Review` | `thermo-nuclear-code-quality-review` | `subagent` | 严格的代码质量与可维护性审查子 Agent，模型同步 `judgment and prose`。 |

## 数据与隐私

插件仅使用包内附带的 Skill 与 Agent 资源，管理当前项目内的子会话与 Git Worktree，并读取当前工作区范围内的会话记录；不访问其他项目会话。插件本身不向第三方发送数据，但委派的内容与附件会交给所选子任务的模型 Provider 处理，使用跨 Provider 委派或评审前请确认内容可以发送给对应 Provider。

## Cursor 专属功能

部分 Cursor 平台能力在 OpenCode 中没有对等能力，工作流遇到时会输出 `Skipped in OpenCode: <step>. <reason>.` 并跳过，不阻塞主任务：

- **Bugbot 主动触发**：无法从本地主动触发 Cursor Bugbot 扫描；若 GitHub PR 上已有 Bugbot 评论，仍可通过 `gh` 读取与处置。
- **Cursor Automations / `benny`**：依赖 Cursor 云端自动化调度与托管机器人，OpenCode 端不支持。

## 常见问题

| 现象                         | 解决方法                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| 提示部分角色模型不可用       | 对应 Provider 未连接或模型已下线；在 **Settings › pstack** 或 `/setup-pstack` 重新选择。   |
| 提示设置已在别处修改（冲突） | 多个窗口或 `/setup-pstack` 同时写入配置导致版本冲突，刷新 Settings 页后重新保存即可。      |
| 远端服务器未生效或看不到配置 | 配置按服务器独立存储，请确认目标服务器也已安装本插件，并在 Settings 顶部切换到该服务器。   |
| 子 Agent 委派被权限拒绝      | 确认当前 Agent 允许 `subagent` 权限，或在权限审批弹窗中放行目标子 Agent。                  |
| 同名自定义 Skill 未被覆盖    | 这是预期行为：插件保留用户或项目已定义的同名 Skill，如需使用内置版本请移除或重命名本地项。 |

调试方法：在 OpenCode Server 日志中搜索 `[opencode-pstack]` 查看配置读写、模型解析、委派状态与错误详情。

## License

- [MIT](./LICENSE)
- 上游致谢：基于 Lauren Tan（poteto）的 [`cursor/plugins/pstack`](https://github.com/cursor/plugins/tree/main/pstack)（MIT License）与 Cursor 的 [`cursor/plugins/cursor-team-kit`](https://github.com/cursor/plugins/tree/main/cursor-team-kit)（MIT License）移植并适配 OpenCode V2。
