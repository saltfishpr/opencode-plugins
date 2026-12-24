# OpenCode Predict

OpenCode Predict 根据最近的对话，在 OpenCode Desktop 输入框中提示你接下来可以发什么消息。

## 特性

- 建议以单行浅色文字显示，最多 80 个字符。
- 按 `Tab` 将建议填入草稿，可以继续编辑，不会自动发送。
- 建议使用当前会话上一轮回复所用的模型生成，无需另行配置。

## 安装

前置条件：

- OpenCode Desktop `>= 2.6.6`。
- 源码安装需要 Git、Node.js `>=22.12.0` 与 pnpm 11（可用 Corepack）。

当前尚未发布到 npm，需从源码安装：

```bash
git clone https://github.com/saltfishpr/opencode-plugins.git
cd opencode-plugins
pnpm install
```

在 `~/.config/opencode/opencode.json(c)` 的 `plugins` 中加入本包目录的绝对路径：

```json
{
  "plugins": ["/path/to/opencode-plugins/packages/opencode-predict"]
}
```

## 快速上手

在会话中发送一条消息，保持输入框为空。本轮成功结束后，建议会出现在输入框中。例如，助手给出修改方案后，你可能会看到「按这个方案修改」。按 `Tab` 填入后，确认或编辑内容，再自行发送。

## 配置

| 选项      | 类型      | 默认值 | 说明                       |
| --------- | --------- | ------ | -------------------------- |
| `enabled` | `boolean` | `true` | 是否生成下一条消息的建议。 |

要关闭建议，在 `opencode.json(c)` 中将此插件的 `enabled` 设为 `false`：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/to/opencode-plugins/packages/opencode-predict",
      "options": { "enabled": false }
    }
  ]
}
```

## 数据与隐私

生成建议时，服务端会使用当前会话的模型，基于当前会话的上下文发起一次不写入会话历史的生成请求。该请求产生的 token 与费用会计入当前会话，生成的建议不会添加到会话历史。插件不写入文件，也不调用所配置模型提供商以外的外部服务。

## 常见问题

**需要安装 pstack 吗？** 不需要。没有 pstack 也能收到普通文本建议。如果当前位置有 Skill 提供的斜杠命令（例如 pstack 的工作流命令），合适的建议也可以用 `/skill-name` 开头。插件只会建议当前位置实际可用的 Skill 命令。

## License

[MIT](./LICENSE)
