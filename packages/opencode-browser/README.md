# OpenCode Browser

在 OpenCode Desktop 中打开浏览器的根会话，把浏览器能力开放给原生 subagent 与外部 ACP Agent，同时保证并发子 Agent 的标签页互相隔离。

## 特性

- **原生 subagent 透明接入**：子会话使用与主会话一致的 `browser` 工具与内置 `browser` skill，并自动隐藏旧版 `rune_browser_*` 工具。
- **外部 ACP Agent 按需接入**：支持 HTTP MCP 的外部 ACP Agent 在安装 `@saltfishpr/opencode-acp` 后按需获得完整浏览器工具集，包括截图与结构化结果。连接时还会收到按 MCP 工具名改写的浏览器使用指南；宿主未提供指南时，只返回简短的安全说明。
- **兄弟隔离、不对父隐藏**：并发子会话打开同一 URL 时各自获得独立标签页；子会话只能查看和操作自己及后代打开的标签页，父会话与根会话仍可查看全部子会话标签页。
- **零唤醒父会话通知**：子会话打开、导航或关闭标签页后，父会话及更上层祖先会在下一次自然对话步骤看到当前标签页的静默快照，不会因此触发额外模型轮次，会话分叉时自动清理。
- **轻量持久化与权限保护**：标签页归属信息保存在 OpenCode 的插件存储中，不引入外部数据库；自动放行浏览器导出目录写入，同时校验文件上传与本地 HTML 预览的读取权限和工作区边界。

## 安装

前置条件：

- OpenCode Desktop：v2.6.6+，且根会话已附着 Desktop Browser。
- 使用外部 ACP Agent 接入时，同时安装 `@saltfishpr/opencode-acp`。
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
  "plugins": ["/path/to/opencode-plugins/packages/opencode-browser"]
}
```

## 快速上手

安装后无需任何开关或额外配置，自动生效：

1. 在 OpenCode Desktop 中打开主会话（主会话自动附着 Desktop Browser）。
2. 在对话中让模型把网页任务委派给子 Agent，例如：「用两个子 Agent 分别打开 A、B 两个网页，对比它们的价格」。
3. 子会话会各自打开标签页；并发打开同一 URL 时也不会互相干扰。主会话和父会话仍能看到所有子会话标签页，并在下一次自然对话步骤收到当前标签页快照。
4. 使用 `@saltfishpr/opencode-acp` 委派的外部 ACP Agent 同样可以使用浏览器工具。
5. 若根会话未附着 Desktop Browser，插件保持静默，不向子会话授权。

## 数据与隐私

- **状态存储**：标签页归属元数据（`tabID`、归属者、URL、标题、时间戳）保存在 OpenCode 的插件存储中；ACP 任务的访问令牌只保存在内存中，在对应 ACP 会话解绑、关闭或插件卸载时失效。
- **网络监听**：仅在有 ACP 任务请求浏览器能力时启动本地 HTTP MCP 服务，绑定 `127.0.0.1` 随机端口，拒绝带 `Origin` 头的跨源请求，并限制请求体不超过 1 MiB。
- **文件访问边界**：
  - 仅自动放行宿主浏览器工具向缓存导出目录的写入，绝不自动放行 `read` 权限。
  - 原生子会话上传文件、拖入文件或打开本地 `.html` / `.htm` 文件前，按子会话自身权限校验路径与解析符号链接后的实际位置。
  - 外部 ACP 任务的文件上传与本地 HTML 预览要求实际路径位于当前工作区目录内，且拒绝非 HTML 本地文件预览。
- **已知宿主边界**：页面内通过 `target="_blank"` 或 `window.open` 弹出的新标签页无法识别打开来源，会保守地留在根会话中，不分配给子会话。

## 常见问题

| 现象                                          | 解决方法                                                                                                             |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 子会话看不到 `browser` 工具                   | 确认主（根）会话已在 OpenCode Desktop 中打开并附着浏览器，且未在配置中对对应 subagent 显式设置 `browser: deny`。     |
| 外部 ACP Agent 未注入 `browser` MCP           | 确认该 ACP Agent 声明支持 HTTP MCP 能力，且已同时安装 `@saltfishpr/opencode-browser` 与 `@saltfishpr/opencode-acp`。 |
| `browser.tabs.open({ path })` 提示仅支持 HTML | 子会话浏览器标签页仅允许打开 `.html` / `.htm` 工作区文件，其他文件请使用常规文件读取工具。                           |

## License

[MIT](./LICENSE)
