# OpenCode DeepSeek WebSearch

在 OpenCode 中为 DeepSeek 对话自动启用官方联网与读链接工具（仅按模型 Token 计费），并为其他模型提供基于 DeepSeek Search API 的内置 `websearch` 服务。

## 特性

- **DeepSeek 官方联网工具**：在 DeepSeek 思考模式下自动注入 `deepseek_web_search` 与 `deepseek_read_url`，不额外收取搜索次数费。
- **跨模型搜索支持**：为非 DeepSeek 模型注册 `deepseek` 网页搜索服务；未指定默认搜索服务时自动设为默认。
- **复用已有凭据**：自动复用 OpenCode 中已连接的 DeepSeek 账号，也支持环境变量或插件选项覆盖。

## 安装

前置条件：

- OpenCode：最低 2.3.2，已验证 2.4.x（在 OpenCode 2.3.2 中若只想按 Token 计费，请保持实验功能 `full_codemode` 关闭）。
- 源码开发/类型检查需 Node `>=22.12.0` 与 pnpm 11。

通过 CLI 安装：

```bash
opencode plugin add @saltfishpr/opencode-deepseek-websearch@latest
```

或在 `opencode.json(c)` 的 `plugins` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-deepseek-websearch@latest"]
}
```

本地开发时也可以在项目 `opencode.json` 的 `plugins` 数组中引用 `packages/opencode-deepseek-websearch` 路径。

## 快速上手

1. 安装插件并在 OpenCode 中连接 DeepSeek 账号。
2. 选择 `deepseek/deepseek-flash` 并开启思考模式（关闭思考模式时官方联网工具会同步关闭，编码工具不受影响）。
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

## Tools / Commands / Hooks

### Session Hook：`context`（仅 `providerID: "deepseek"`）

- **用途**：移除客户端 `websearch` 工具，避免 DeepSeek 对话走按次计费的客户端搜索。
- **参数**：OpenCode session `context` 事件。

### Session Hook：`http.request`（仅 `providerID: "deepseek"`）

- **用途**：在主请求 `POST .../chat/completions` 且未显式关闭 `thinking` 时，自动向请求体 `tools` 注入 `deepseek_web_search` 与 `deepseek_read_url`。
- **参数**：OpenCode session `http.request` 事件。

### WebSearch Provider：`deepseek`

- **用途**：通过 `ctx.websearch.transform` 注册 `id: "deepseek"` 的内置 `websearch` 服务；当用户未配置默认搜索服务时自动设为默认。
- **参数**：接受 `websearch` 的 `query`，调用 `${baseURL}/v1/tools/search` 返回标题、链接、摘要/正文与发布时间。

## 工作原理

```mermaid
flowchart LR
  Chat[OpenCode 对话] -->|DeepSeek + 思考模式| Hook[http.request Hook 注入官方联网工具]
  Hook --> DSChat[DeepSeek /chat/completions]
  Chat -->|其他模型调用 websearch| Search[POST /v1/tools/search]
  Search --> DSAPI[DeepSeek Search API]
```

- **网络请求与数据范围**：
  - 使用 DeepSeek 模型时，仅修改发往 DeepSeek `/chat/completions` 的请求体以附加官方联网工具，不向第三方发送数据。
  - 其他模型调用 `websearch` 时，会将搜索词（`query`）及 `Authorization: Bearer <API Key>` 发送至 `${baseURL}/v1/tools/search`（默认 `https://api.deepseek.com`，超时 30 秒）。
- **凭据读取范围**：按 `options.apiKey` → OpenCode 已连接的 DeepSeek 账号 → `DEEPSEEK_API_KEY` 顺序解析 API Key，不读写本地其他文件。

## 常见问题

| 现象                        | 解决方法                                                                                       |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| 插件没有加载                | 确认包名已写入 `opencode.json(c)` 的 `plugins` 数组并重启或重新加载 OpenCode                   |
| 版本不兼容                  | 确认 OpenCode 版本不低于 2.3.2（推荐 2.4.x）；在 2.3.2 中关闭 `full_codemode` 避免误走按次计费 |
| 提示缺少 API Key            | 在 OpenCode 中连接 DeepSeek 账号，或设置 `DEEPSEEK_API_KEY` / `options.apiKey`                 |
| DeepSeek 对话未触发官方联网 | 确认已开启思考模式；关闭思考模式后插件不会注入官方联网工具                                     |
| 搜索超时或返回 HTTP 错误    | 检查当前网络到 `baseURL` 的连通性、API Key 权限及账户余额（单次搜索超时为 30 秒）              |

调试方法：查看 OpenCode Server 日志中与 `opencode-deepseek-websearch` 或 `websearch` 工具调用相关的错误信息。

## 开发与贡献

本包为纯 TypeScript server 插件，无需额外构建步骤：

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-deepseek-websearch typecheck
```

在项目或全局 `opencode.json(c)` 的 `plugins` 中直接指向 `packages/opencode-deepseek-websearch` 即可调试。修改配置或行为后请同步更新本 README 并运行 `pnpm format`。

## License

[MIT](./LICENSE)
