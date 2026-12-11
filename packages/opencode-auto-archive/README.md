# OpenCode Auto Archive

在 OpenCode 中按闲置时长自动归档会话，让会话列表保持干净，同时保留所有数据。

## 特性

- **后台自动归档**：插件加载后约 30 秒执行首次扫描，之后每小时检查一次，无需保持 Desktop 打开。
- **按天配置**：Settings 提供 `3 / 7 / 14 / 30 / 90` 天预设与自定义整数天数，默认 **14 天**。
- **多服务器管理**：在 Desktop 的 Settings 页按服务器查看状态、修改配置或手动触发归档。
- **安全保护**：跳过子智能体会话、已归档会话与正在运行或等待重试的会话；归档不会删除任何数据。
- **手动立即归档**：先统计匹配数量并弹窗确认，再执行归档；自动归档关闭时也可使用。

## 安装

前置条件：

- OpenCode Desktop：最低 2.4.5（仅支持 Desktop 配置页；后台归档在 CLI / TUI / Desktop 均可运行）。
- 源码构建需 Node `>=22.12.0` 与 pnpm 11。

通过 CLI 安装：

```bash
opencode plugin add @saltfishpr/opencode-auto-archive@latest
```

或在全局配置 `~/.config/opencode/opencode.json(c)` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-auto-archive@latest"]
}
```

- Desktop 仅从内置本地服务器加载插件界面，需安装到全局配置；保存后自动加载，无需重启。
- 需要在远端服务器上归档时，也要在对应服务器上安装本插件。
- 本地开发时可将 `packages/opencode-auto-archive` 绝对路径加入全局 `plugins` 数组；可在 **Settings › Extensions › Plugins** 中停用。

## 快速上手

1. 打开 **Settings › 自动归档 / Auto Archive**。
2. 保持「自动归档闲置会话」开启，闲置时长选择 `14 天` 或任意预设 / 自定义天数。
3. 如需立即清理，点击「立即归档」，确认弹窗后即可看到归档数量。

自动归档默认在插件加载约 30 秒后执行首次扫描，之后每小时一次；每次扫描会遍历该服务器的所有未归档主会话。

## 配置

Settings 页按服务器保存以下选项（写入该服务器的插件存储），默认值如下：

| 选项       | 类型    | 默认值 | 说明                                         |
| ---------- | ------- | ------ | -------------------------------------------- |
| `enabled`  | boolean | `true` | 是否按周期自动归档闲置会话。                 |
| `idleDays` | number  | `14`   | 闲置多少天后归档，支持 `1–3650` 的整数天数。 |

也可以在 `opencode.json(c)` 中通过插件 `options` 设置初始值，适用于没有 Desktop 的远端服务器：

```json
{
  "plugins": [
    {
      "package": "@saltfishpr/opencode-auto-archive@latest",
      "options": { "enabled": true, "idleDays": 14 }
    }
  ]
}
```

`options` 只在插件存储中还没有配置时生效；在 Settings 页保存后，以保存的值为准。

## Tools / Commands / Hooks

本插件不注册 Tool、斜杠命令或 Hook，提供以下界面扩展点：

- **Desktop Settings 页**：`自动归档 / Auto Archive`，包含规则配置、运行状态与「立即归档」入口。
- **后台扫描**：Server 插件在每个 Server 进程内运行单个调度器，不依赖 Desktop 窗口。

## 工作原理

```mermaid
flowchart LR
  A[Server 启动] --> B[30 秒后首次扫描]
  B --> C{enabled?}
  C -- 否 --> D[跳过本次]
  C -- 是 --> E[分页读取未归档主会话]
  E --> F[筛选闲置超过 idleDays 且不在运行的会话]
  F --> G[逐条 archived=true]
  G --> H[每小时再次扫描]
  D --> H
```

- **闲置判定**：取会话创建时间、最近更新时间与最近一次执行的开始 / 结束时间中的最大值，忽略「最近查看」时间；只有超过 `idleDays` 才归档。
- **运行保护**：最近一次执行开始时间晚于结束时间时视为仍在运行或等待重试，不会被归档。
- **分页收集**：先完整收集符合条件的会话，再逐条归档，避免归档过程中翻页游标失效。
- **多 location 合并**：同一 Server 内多个 workspace 共享一个调度器与一份配置，进程退出或所有 location 卸载时停止调度。
- **范围**：只读写 OpenCode Server 的会话元数据（`session.list` / `session.update`），不访问会话消息、文件或网络。

## 常见问题

| 现象                        | 解决方法                                                                     |
| --------------------------- | ---------------------------------------------------------------------------- |
| Settings 提示插件未加载     | 确认插件已安装在当前选择的服务器上；远端服务器需单独安装。                   |
| 提示设置已在别处修改        | 设置由多个窗口同时修改时会出现，刷新后再保存即可。                           |
| 提示版本不兼容 / 需更新插件 | 升级服务器上的插件到最新版本，或确认 Desktop 版本满足最低要求。              |
| 期望的会话没有被归档        | 该会话可能仍在运行、属于子智能体、已归档，或刚才被打开过而尚未超过闲置时长。 |

调试方法：在 Server 日志中搜索 `[opencode-auto-archive]`，可看到设置读取、自动扫描失败与归档失败的原因。

## 开发

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm --filter @saltfishpr/opencode-auto-archive dev
```

## License

- [License](./LICENSE)
