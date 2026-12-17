# OpenCode pstack

将 Cursor 的 [`pstack`](https://github.com/cursor/plugins/tree/main/pstack) 插件（Lauren Tan / poteto，`v0.15.51`）与 [`cursor-team-kit`](https://github.com/cursor/plugins/tree/main/cursor-team-kit) 插件转换为原生 OpenCode V2 插件（Server + Desktop GUI），在 OpenCode 中提供严谨的工程工作流、跨 Provider 多模型委派与可视化角色模型配置。

## 特性

- **78 个内置 Skill（54 个工作流 + 24 个工程原则）**：包含 pstack 的 60 个 Skill 与 `cursor-team-kit` 的 18 个 Skill，按需加载并原生映射 `autoinvoke`（对应上游 `disable-model-invocation`）；如果用户或项目已定义同名 Skill，自动保留用户定义不覆盖。
- **5 个原生 Agent**：提供主 Agent `Poteto`（常驻工作流模式）与四个子 Agent `poteto-agent`、`comment-sicko`、`ci-watcher`、`thermo-nuclear-code-quality-review`，模型配置随角色设置自动同步。
- **54 个工作流斜杠命令与会话级常驻模式**：注册 `/poteto-mode`、`/setup-pstack`、`/poteto-help`、`/arena`、`/swarm`、`/interrogate`、`/no-comments`、`/deslop`、`/control-cli`、`/control-ui`、`/verify-this`、`/fix-ci`、`/loop-on-ci`、`/review-and-ship`、`/pr-review-canvas`、`/how`、`/why`、`/recall` 等 54 个工作流命令，并通过 `/poteto-mode on | off | status` 在当前会话内持久化开关常驻模式。
- **内置 `cursor-team-kit` 能力**：打包 `deslop`、`control-cli`、`control-ui`、`verify-this`、CI / PR 工作流、代码质量审查等 18 个 Skill、2 个 Agent 与 2 条规则；`workflow-from-chats` 已映射到 `pstack_sessions`，`pr-review-canvas` / `control-ui` 已映射到 OpenCode `browser` 或本地验证 harness。规则文件随包附带，可按需加入 `AGENTS.md`。
- **3 个原生工具**：`pstack_delegate`、`pstack_config`、`pstack_sessions`，原生解决跨 Provider 多模型子 Agent 委派、隔离 Git Worktree、只读委派、真实可用模型探测与工作区会话 transcript 审计。
- **Desktop 配置页（`Settings › pstack`）**：支持多服务器切换、推理预算（`large` / `medium` / `small`）一键调整，以及单模型角色与评审面板（Panel）的逐项模型与 Variant 配置。
- **非 pstack 会话零 Token 开销**：仅当会话处于 pstack 激活态时才注入 `<pstack-runtime>` 角色模型路由上下文，普通对话不增加任何额外提示词开销。

## 安装

> 当前 `@saltfishpr/opencode-pstack` 为仓库内私有插件（`private: true`），暂未发布到 npm，请通过源码构建并在本地安装。

前置条件：

- OpenCode：最低 2.5.0（CLI / TUI / Desktop 均可运行核心 Server 能力；`Settings › pstack` 配置页需使用 OpenCode Desktop）。
- 源码构建需 Node `>=22.12.0` 与 pnpm 11。

### 方式一：本地源码路径安装

克隆仓库并构建本插件：

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-pstack build
```

然后在全局配置 `~/.config/opencode/opencode.json(c)` 的 `plugins` 中添加本地包目录的绝对路径：

```json
{
  "plugins": ["/path/to/opencode-plugins/packages/opencode-pstack"]
}
```

### 方式二：通过仓库安装脚本一键安装

也可以直接运行仓库根目录的 [`install-plugins.sh`](../../scripts/install-plugins.sh)（macOS / Linux）或 [`install-plugins.ps1`](../../scripts/install-plugins.ps1)（Windows），脚本会自动克隆仓库、构建全部插件并将包链接到 OpenCode 全局插件目录：

```bash
./scripts/install-plugins.sh
```

- Desktop 仅从内置本地服务器加载插件界面，需要界面配置页时请安装到全局配置；保存后自动加载，无需重启（或可在 **Settings › Extensions › Plugins** 中重新加载 / 停用）。
- 需要在远端服务器上使用 pstack 时，也要在对应服务器上拉取构建并配置本地插件路径。

## 快速上手

1. **配置角色模型**：在对话中运行 `/setup-pstack`，或打开 Desktop **Settings › pstack** 选择目标服务器、设置推理预算（`large` / `medium` / `small`）并为各角色选择当前已启用的模型。未手动配置时，插件会根据服务器当前可用模型自动推导默认分配。
2. **开始使用工作流**（三种方式任选其一）：
   - **单次任务**：输入 `/poteto-mode <任务描述>`，或直接运行专项工作流命令（如 `/interrogate`、`/arena`、`/swarm`、`/how`、`/why`、`/recall`）。
   - **会话级常驻模式**：运行 `/poteto-mode on`，使当前会话后续每一轮都保持 `poteto-mode` 工程规范；可用 `/poteto-mode status` 查看当前状态，`/poteto-mode off` 关闭。
   - **切换主 Agent**：将当前会话的 Primary Agent 切换为 **Poteto**。
3. 不确定该选用哪个 Skill 时，运行 `/poteto-help <你的需求>` 获取推荐。

## 配置

插件配置包含推理预算（`budget`）与 9 个角色路由（`roles`，由 6 个单模型角色与 3 个多模型列表角色组成）。

模型规格字符串的格式为：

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

可以在 `opencode.json(c)` 中通过插件 `options` 提供初始配置（适合无 Desktop 的远端服务器或统一团队基线）：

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

### 配置存储与优先级

配置按以下优先级生效（高优先级覆盖低优先级）：

1. **服务器持久化存储（`pstack/settings`）**：在 Desktop **Settings › pstack** 保存，或通过 `/setup-pstack` 调用 `pstack_config` 写入后，以持久化存储中的配置为准（采用乐观并发 `revision` 校验，避免多窗口误覆盖）。
2. **插件 `options`（`opencode.json(c)`）**：在服务器尚未写入持久化配置时作为初始覆盖值；也可以在重置配置时回退到默认推导。
3. **动态默认推导**：对未指定的角色，插件实时读取该服务器已启用的模型列表（`ctx.model.list()`），按 `budget` 与各模型实际支持的 Variant 梯队（`xhigh > high > medium > low`）推导默认值，优先为面板角色挑选不同厂商的模型以保证多样性；若无匹配模型则回退为 `inherit-parent`。

## Tools / Commands / Agents

### Tools

本插件在 `pstack` 命名空间下注册 3 个原生工具：

#### `pstack_delegate`

- **用途**：创建或续跑子会话以委派任务，弥补默认子 Agent 不支持跨 Provider / 跨模型、只读隔离与独立 Git Worktree 的限制。
- **主要参数**：
  - `prompt`（必填）：发给子 Agent 的任务指令。
  - `role`（可选）：按已配置的 pstack 角色名解析目标模型（如 `"bug-fix"`、`"swarm workers"`）。
  - `model`（可选）：显式指定模型（`providerID/modelID`、`providerID/modelID#variant` 或 `inherit-parent`），优先级高于 `role`。
  - `agent`（可选，默认 `"poteto-agent"`）：目标子 Agent ID（如 `"poteto-agent"`、`"comment-sicko"`、`"ci-watcher"`、`"thermo-nuclear-code-quality-review"`、`"general"`、`"explore"`）。
  - `readonly`（可选，默认 `false`）：为 `true` 时附加拒绝 `edit` 的权限规则，同时保留读取与 MCP 工具能力。
  - `worktree`（可选）：传 `true` 或 `{ name?, branch? }` 时通过 OpenCode Worktree API 创建隔离 Git Worktree 运行子任务。
  - `session_id`（可选）：传入已有子会话 ID 以续跑上下文。
  - `files`（可选）：附加给子会话的文件路径列表。
  - `background`（可选，默认 `true`）：为 `true` 时立即返回 `{ sessionID, agent, model, worktreeDirectory?, status: "running" }`，完成后自动以 `<pstack-delegate>` 报告回注父会话；为 `false` 时阻塞等待并直接返回最终结果。
- **权限与容错**：调用前校验原生 `subagent` 权限；若目标模型当前不可用，会明确报告原因或提示同系列可用模型，不会直接向 OpenCode API 发送无效的 Cursor 模型标识。

#### `pstack_config`

- **用途**：供 `/setup-pstack` 等工作流读取、探测与更新 pstack 配置，修改后自动触发 Agent 重载使新模型生效。
- **主要参数**：
  - `action`（必填）：
    - `"get"`：返回当前生效配置、默认推导值、可用模型与失效模型列表。
    - `"list_models"`：列出服务器当前已启用的全部模型及其支持的 `variants`。
    - `"set"`：校验并保存新的 `budget` 与/或 `roles` 配置。
    - `"apply_budget"`：按指定 `budget` 沿推理梯队批量调整所有已配置真实模型的 Variant（`inherit-parent` 保持不变）。
    - `"reset"`：清除自定义持久化配置，恢复动态默认值。

#### `pstack_sessions`

- **用途**：为 `/show-me-your-work`、`/reflect`、`/recall`、`/automate-me`、`/session-pickup` 等工作流提供当前工作区内的会话元数据与结构化 transcript 读取能力，替代 Cursor 的 `agent-transcripts`。
- **主要参数**：
  - `action`（必填）：
    - `"list"`：
      - 不传 `parent_session_id` 时列出当前工作区 / 项目下的顶层会话，支持 `days`、`search`、`limit` 过滤，并返回 `current_session_id`。
      - 传入 `parent_session_id` 时列出该会话的直接子会话，不递归。
    - `"read"`：
      - `session_id`（可选）：省略时读取当前会话。
      - `offset`（可选）：不传时返回最近 `max_messages` 条消息；传入时从该索引开始向后分页。
      - `max_messages`：每次最多返回的消息数，默认 `50`，最大 `500`。
      - `max_part_chars`：单个文本、工具参数、工具结果、错误体或 shell 输出的字符上限，默认 `20000`，最大 `200000`。
      - `max_chars`：本次响应总字符预算，默认 `120000`，最大 `500000`。
- **输出**：
  - `list` 返回会话元数据（`session_id`、`parent_session_id`、标题、目录、Agent、模型、结果与时间）。
  - `read` 返回 `session`、`pagination`、`truncated` 与归一化后的 `messages`，包含 `user`、`assistant`、按顺序排列的 `text` / `tool` 内容、完整工具参数、工具结果与错误、`shell` 输出、`skill` / `system` / `synthetic` / `compaction` 及切换事件。
  - 不返回 reasoning、metadata、provider `native` 或 inline 附件原始数据；被截断的文本会返回 `truncated` 与 `original_chars`。
  - `pagination` 提供 `start_offset`、`end_offset`、`total_messages`、`older_offset`、`newer_offset`。
- **隔离保证**：严格限定在当前 `directory` / `project` 范围内查询，不会读取或泄露其他项目的会话数据；当前 workspace 根会话派生的 worktree 子会话可通过父会话链读取。

### Commands

本插件将全部 54 个非 `principle-*` 工作流 Skill 注册为原生斜杠命令（例如 `/poteto-mode`、`/setup-pstack`、`/poteto-help`、`/arena`、`/swarm`、`/interrogate`、`/architect`、`/no-comments`、`/deslop`、`/control-cli`、`/control-ui`、`/verify-this`、`/fix-ci`、`/loop-on-ci`、`/review-and-ship`、`/pr-review-canvas`、`/how`、`/why`、`/recall`、`/tdd`、`/unslop` 等），触发时自动将对应 Skill 附加到当前消息。

其中 `/poteto-mode` 额外支持会话级常驻子命令：

| 命令                  | 作用                                                                          |
| --------------------- | ----------------------------------------------------------------------------- |
| `/poteto-mode <任务>` | 单次调用 `poteto-mode` 工作流执行任务。                                       |
| `/poteto-mode on`     | 在当前会话写入 `pstack/poteto-mode` 会话指令，后续每轮自动保持严格模式。      |
| `/poteto-mode off`    | 移除当前会话的 `pstack/poteto-mode` 会话指令，退出常驻模式。                  |
| `/poteto-mode status` | 查看当前会话是否处于 `poteto-mode` 常驻状态，以及当前预算与角色模型配置摘要。 |

### Agents

| Agent 名称                           | ID                                   | 模式       | 说明                                                                                              |
| ------------------------------------ | ------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------- |
| `Poteto`                             | `poteto`                             | `primary`  | 常驻 `poteto-mode` 主 Agent，通过 `instructions` 增强宿主默认系统提示词而不覆盖基础能力。         |
| `Poteto Agent`                       | `poteto-agent`                       | `subagent` | 通用工程委派子 Agent，内置 `poteto-mode` 与 OpenCode 适配规范；模型同步 `feature, refactoring`。  |
| `Comment Sicko`                      | `comment-sicko`                      | `subagent` | 专注代码注释审查与清理的子 Agent；模型同步 `judgment and prose`。                                 |
| `CI Watcher`                         | `ci-watcher`                         | `subagent` | 监控 PR CI、读取失败日志并汇报结果；模型同步 `swarm workers`。                                    |
| `Thermo-Nuclear Code Quality Review` | `thermo-nuclear-code-quality-review` | `subagent` | 严格的代码质量与可维护性审查子 Agent，加载同名 Skill 作为 rubric；模型同步 `judgment and prose`。 |

### Session Hook：`context`

插件仅在检测到以下任一条件时，才会向会话上下文注入 `<pstack-runtime>`（包含内置 `pstack` 根目录路径、OpenCode 适配要点与 9 角色当前模型表）：

- 当前 Agent 为 `poteto`、`poteto-agent`、`comment-sicko`、`ci-watcher` 或 `thermo-nuclear-code-quality-review`；
- 当前会话通过 `/poteto-mode on` 激活了 `pstack/poteto-mode` 指令；
- 会话消息或系统提示中引用了任意内置 pstack Skill 或工具。

未触发 pstack 的普通会话完全跳过注入，不产生额外 Token 消耗。

## 工作原理

```mermaid
flowchart LR
  User[用户输入 /poteto-mode 或切换 Poteto Agent] --> Hook[context Hook 按需注入 pstack-runtime]
  Hook --> Skills[按需加载 78 个内置 Skill 与 opencode.md 适配表]
  Skills --> Delegate[pstack_delegate 创建跨模型 / 只读 / Worktree 子会话]
  Skills --> Config[pstack_config & Desktop Settings 持久化配置]
  Skills --> Sessions[pstack_sessions 检索当前项目历史会话]
  Delegate -->|后台完成后回注| User
```

- **文件与进程范围**：插件只读取打包在包内的 `pstack/` 资源，通过 OpenCode Server API 读写插件存储（`pstack/settings`）、管理当前项目内的子会话与 Git Worktree，以及在当前工作区范围内读取会话历史；不访问其他项目会话，也不向第三方服务发送数据。
- **生命周期清理**：插件卸载或 Server 关闭时，自动释放所有 Skill / Agent / Command / Hook / RPC 注册并中止仍在运行的后台委派监听。

## 上游同步与平台差异

### 同步上游 `pstack` 与 `cursor-team-kit`

本包将上游 [`cursor/plugins/pstack`](https://github.com/cursor/plugins/tree/main/pstack) 打包在 `packages/opencode-pstack/pstack/` 中，将 [`cursor/plugins/cursor-team-kit`](https://github.com/cursor/plugins/tree/main/cursor-team-kit) 打包在 `packages/opencode-pstack/pstack/cursor-team-kit/` 中，并通过同步脚本生成 OpenCode 原生适配文档 `pstack/docs/harness/opencode.md`。

更新或校验上游资产（先将 `cursor/plugins` 仓库检出到本地路径；同步脚本默认从 `--source` 的 sibling 定位 `cursor-team-kit`）：

```bash
# 从仓库根目录执行同步
node packages/opencode-pstack/scripts/sync-pstack.mjs --source <path-to-cursor-plugins/pstack>

# 如 cursor-team-kit 不在 sibling 目录，可显式指定
node packages/opencode-pstack/scripts/sync-pstack.mjs --source <path-to-cursor-plugins/pstack> --team-kit-source <path-to-cursor-plugins/cursor-team-kit>

# 仅校验是否存在漂移（CI 或发版前检查）
node packages/opencode-pstack/scripts/sync-pstack.mjs --source <path-to-cursor-plugins/pstack> --check
```

也可以进入 `packages/opencode-pstack` 目录运行：

```bash
node scripts/sync-pstack.mjs --source <path-to-cursor-plugins/pstack>
node scripts/sync-pstack.mjs --source <path-to-cursor-plugins/pstack> --check
```

同步脚本会复制全部 78 个 Skill（pstack 60 个 + `cursor-team-kit` 18 个）、5 个 Agent 定义、指南文档、2 条规则与许可证，排除测试文件与文档图片以控制包体积，为使用 Cursor 术语的 `SKILL.md` 注入指向 `docs/harness/opencode.md` 的单行适配提示，保留 shell/CLI 脚本的执行权限，并校验所有术语映射与相对链接完整性。

### Cursor 专属功能差异

以下能力强绑定 Cursor 平台生态，在 OpenCode 中不存在对等托管服务；工作流遇到相关步骤时会输出 `Skipped in OpenCode: <step>. <reason>.` 并优雅跳过，不阻塞主任务：

- **Bugbot 主动触发**：无法从本地主动触发 Cursor Bugbot 扫描；若 GitHub PR 上已有 Bugbot 评论，仍可通过 `gh` 正常读取与处置。
- **Cursor Automations / `benny`**：依赖 Cursor 云端自动化调度与托管机器人，OpenCode 端不支持自动创建或托管。

其余 Cursor 概念均已原生映射到 OpenCode 能力（例如 `Task` → `pstack_delegate`、`AskQuestion` → 内置 `question`、`environment: "cloud"` → 隔离 Git Worktree、`agent-transcripts` → `pstack_sessions`、UI 核验 → OpenCode 内置浏览器工具）。`cursor-team-kit` 已随包内置：`workflow-from-chats` 通过 `pstack_sessions` 读取当前工作区会话，`pr-review-canvas` / `control-ui` 使用 OpenCode `browser` 工具或仓库本地 Playwright / CDP harness，其 `.mdc` 规则随包附带但不自动注入，可按需复制到 `AGENTS.md`。

## 常见问题

| 现象                                 | 解决方法                                                                                                                                       |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 插件未加载或缺少 `Settings › pstack` | 确认已先构建本包，并将本地插件路径写入全局 `~/.config/opencode/opencode.json(c)`（或通过 `install-plugins.sh` 链接），且在插件管理中保持启用。 |
| 提示部分角色模型不可用               | 对应 Provider 未连接或模型已下线；在 **Settings › pstack** 或 `/setup-pstack` 重新选择。                                                       |
| 提示设置已在别处修改（冲突）         | 多个窗口或 `/setup-pstack` 同时写入配置导致版本冲突，刷新 Settings 页后重新保存即可。                                                          |
| 远端服务器未生效或看不到配置         | 配置按服务器独立存储，请确认目标服务器也已安装本插件，并在 Settings 顶部切换到该服务器。                                                       |
| 子 Agent 委派被权限拒绝              | 确认当前 Agent 允许 `subagent` 权限，或在权限审批弹窗中放行目标子 Agent。                                                                      |
| 同名自定义 Skill 未被覆盖            | 这是预期行为：插件保留用户或项目已定义的同名 Skill，如需使用内置版本请移除或重命名本地项。                                                     |

调试方法：在 OpenCode Server 日志中搜索 `[opencode-pstack]` 查看配置读写、模型解析、委派状态与错误详情。

## 开发

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm --filter @saltfishpr/opencode-pstack dev
```

同步上游内容后请运行 `--check` 与 `pnpm format:check` 验证。

## License

- [MIT](./LICENSE)
- 上游致谢：基于 Lauren Tan（poteto）的 [`cursor/plugins/pstack`](https://github.com/cursor/plugins/tree/main/pstack)（MIT License）与 Cursor 的 [`cursor/plugins/cursor-team-kit`](https://github.com/cursor/plugins/tree/main/cursor-team-kit)（MIT License）移植并适配 OpenCode V2。
