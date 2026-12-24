# OpenCode Browser

独立 OpenCode V2 服务端插件，将 OpenCode Desktop 内置 Browser 能力安全、透明地开放给原生 subagent 与外部 ACP Agent，提供兄弟级标签页隔离与零唤醒父会话通知。

## 特性

- **原生 subagent 透明接入**：通过 `ctx.tool.transform` 原地包装全部 41 个 `browser` 工具，子会话使用与主会话完全一致的 `tools.browser.*` 接口和内置 `browser` skill，并自动屏蔽遗留 `rune_browser_*` 工具。
- **外部 ACP Agent 按需接入**：通过懒启动的本地 loopback HTTP MCP Server 暴露完整 41 项浏览器工具（含截图 `image` 内容块与 `structuredContent`），支持与 `@saltfishpr/opencode-acp` 零开关协作。
- **兄弟隔离、不对父隐藏**：`tabs.open` 自动转为“空白页（`focus: false`）→ 登记归属 → 导航”，彻底绕过同 URL 去重；`tabs.list` / `tabs.close` 仅返回调用者及其后代可见的标签页；所有 `tabID` 工具强制校验归属。
- **零唤醒父会话通知**：通过 `session.instructions.entry.put` 在祖先会话中维护全量累计快照 `opencode-browser.subagent-tabs`，不触发额外模型轮次，且在会话 `fork` 时自动清理。
- **轻量持久化与防提权**：标签页归属复用宿主 `ctx.storage`（零外部数据库），ACP Bearer token 仅存内存；自动放行缓存导出目录写入，同时严格校验上传与本地 HTML 预览的文件读权限与工作区边界。

## 安装

前置条件：

- OpenCode Desktop：v2.6.6+（且根会话已附着 Desktop Browser）
- 运行环境：Node.js 22+

```bash
opencode plugin add @saltfishpr/opencode-browser@latest
```

## 快速上手

安装后无需任何开关或额外配置，自动生效：

1. 在 OpenCode Desktop 中打开主会话（主会话自动附着 Desktop Browser）。
2. 通过内置 `subagent`、`pstack_delegate` 委派原生子会话，或通过 `acp_delegate` 委派支持 HTTP MCP 的外部 ACP Agent。
3. 子会话可以直接调用 `browser.tabs.open({ url })`、`browser.snapshot({ tabID })`、`browser.screenshot({ tabID })` 等全部浏览器工具：
   - 并发子会话打开同一 URL 时各自获得独立标签页，互不干扰。
   - 主会话和父会话保持对所有子会话标签页的可见性，并在下一次自然对话步骤中收到当前打开标签页的静默上下文快照。
   - 若根会话未附着 Desktop Browser，插件自动保持静默不授权。

## 数据与隐私

- **状态存储**：标签页归属元数据（`tabID`、归属者、URL、标题、时间戳）写入宿主 `ctx.storage`（键前缀 `tab/<rootSessionID>/`）；ACP 任务 Bearer token 仅保存在进程内存中，任务结束或插件卸载时立即吊销。
- **网络监听**：仅在有 ACP 任务请求浏览器能力时懒启动本地 HTTP MCP Server，严格绑定 `127.0.0.1:<随机端口>`，拒绝带 `Origin` 头的跨源请求，并限制请求体不超过 1 MiB。
- **文件访问边界**：
  - 仅自动放行宿主浏览器工具向 `<cache>/browser-exports/<sha256(rootSessionID)>/` 的导出写入，绝不自动放行 `read` 权限。
  - 原生子会话执行 `files.upload`、`files.drop` 或打开本地 `.html`/`.htm` 文件前，均以子会话自身权限断言词法路径与 `realpath`。
  - 外部 ACP 任务的文件上传与本地 HTML 预览均强制 `realpath` 位于当前工作区目录内，且拒绝非 HTML 本地文件预览。
- **已知宿主边界**：页面内通过 `target="_blank"` 或 `window.open` 弹出的新标签页因宿主协议不包含 opener 信息，按 fail-closed 策略留在根会话中，不猜测分配给子会话。

## 常见问题

| 现象                                  | 解决方法                                                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 子会话看不到 `browser` 工具           | 确认主（根）会话已在 OpenCode Desktop 中打开并附着浏览器，且未在配置中对对应 subagent 显式设置 `browser: deny`。                     |
| 外部 ACP Agent 未注入 `browser` MCP   | 确认该 ACP Agent 声明了 `mcpCapabilities.http === true`，且已同时安装 `@saltfishpr/opencode-browser` 与 `@saltfishpr/opencode-acp`。 |
| `tabs.open({ path })` 提示仅支持 HTML | 子会话浏览器标签页仅允许打开 `.html`/`.htm` 工作区文件，其他文件请使用常规文件读取工具。                                             |

## 开发

```bash
pnpm --filter @saltfishpr/opencode-browser typecheck
pnpm --filter @saltfishpr/opencode-browser test
```

## License

- [MIT](../../LICENSE)
