# OpenCode DeepSeek WebSearch

在 OpenCode 中为 DeepSeek 对话自动启用官方联网与读链接工具（仅按模型 Token 计费），并为其他模型提供基于 DeepSeek Search API 的内置 `websearch` 服务。

## 特性

- **DeepSeek 官方联网工具**：在 DeepSeek 思考模式下自动注入 `deepseek_web_search` 与 `deepseek_read_url`，不额外收取搜索次数费。
- **跨模型搜索支持**：为非 DeepSeek 模型注册 `deepseek` 网页搜索服务；未指定默认搜索服务时自动设为默认。
- **复用已有凭据**：自动复用 OpenCode 中已连接的 DeepSeek 账号，也支持环境变量或插件选项覆盖。

## 安装

前置条件：

- OpenCode：最低 2.3.2，已验证 2.4.x（在 OpenCode 2.3.2 中若只想按 Token 计费，请保持实验功能 `full_codemode` 关闭）。

```bash
opencode plugin add @saltfishpr/opencode-deepseek-websearch@latest
```

## 快速上手

1. 安装插件并在 OpenCode 中连接 DeepSeek 账号。
2. 选择 `deepseek` provider 下的模型（如 `deepseek/deepseek-flash`）并开启思考模式（关闭思考模式时官方联网工具会同步关闭，编码工具不受影响）。
3. 直接提问需要实时信息的问题，例如：“请查阅 DeepSeek 官方更新日志，告诉我最近发布了什么，并附上来源链接。”
4. 切换到其他模型 provider 并触发 `websearch` 时，按提示授权即可使用 DeepSeek 网页搜索 API（每 1000 次成功搜索收费 5 元，详见 [DeepSeek 网页搜索 API](https://api-docs.deepseek.com/zh-cn/api/search)）。

## 配置

需要自定义客户端搜索行为时，将 `plugins` 中的字符串替换为带 `options` 的对象。

| 选项           | 类型    | 默认值                       | 说明                                                       |
| -------------- | ------- | ---------------------------- | ---------------------------------------------------------- |
| `count`        | number  | `10`                         | 每次最多返回的结果条数，范围 `1`～`50`                     |
| `needContent`  | boolean | `false`                      | 设为 `true` 时在搜索结果中获取网页正文                     |
| `localization` | string  | 无                           | 提供 IP 地址，优先返回对应地区的搜索结果                   |
| `apiKey`       | string  | 无                           | 指定搜索用 API Key，优先级高于已连接账号与环境变量         |
| `baseURL`      | string  | `"https://api.deepseek.com"` | 自定义搜索服务地址，优先级高于环境变量 `DEEPSEEK_BASE_URL` |

完整配置示例（位于 `opencode.json(c)`）：

```json
{
  "plugins": [
    {
      "package": "@saltfishpr/opencode-deepseek-websearch@latest",
      "options": {
        "count": 5,
        "needContent": false,
        "localization": "1.2.3.4",
        "baseURL": "https://api.deepseek.com"
      }
    }
  ]
}
```

环境变量：

| 环境变量            | 说明                                                                             |
| ------------------- | -------------------------------------------------------------------------------- |
| `DEEPSEEK_API_KEY`  | 客户端搜索使用的 API Key（未配置 `options.apiKey` 且未连接 DeepSeek 账号时生效） |
| `DEEPSEEK_BASE_URL` | 自定义搜索服务地址（未配置 `options.baseURL` 时生效）                            |

## 数据与隐私

使用 `deepseek` provider 的模型时，插件只在发往 DeepSeek 的请求中附加官方联网工具，不向第三方发送数据。其他模型使用 DeepSeek 网页搜索时，搜索词与 API Key 会发送至配置的搜索服务地址（默认 `https://api.deepseek.com`，超时 30 秒）。API Key 按 `options.apiKey`、OpenCode 已连接的 DeepSeek 账号、`DEEPSEEK_API_KEY` 的顺序读取，不读写本地其他文件。

## 常见问题

| 现象                        | 解决方法                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| 提示缺少 API Key            | 在 OpenCode 中连接 DeepSeek 账号，或设置 `DEEPSEEK_API_KEY` / `options.apiKey`                   |
| DeepSeek 对话未触发官方联网 | 确认当前 provider 是 `deepseek` 且已开启思考模式；其他 provider 下的同名模型不会注入官方联网工具 |
| 搜索超时或返回 HTTP 错误    | 检查当前网络到 `baseURL` 的连通性、API Key 权限及账户余额（单次搜索超时为 30 秒）                |

调试方法：查看 OpenCode Server 日志中与 `opencode-deepseek-websearch` 或 `websearch` 工具调用相关的错误信息。

## License

[MIT](./LICENSE)
