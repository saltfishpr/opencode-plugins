# AGENTS.md

本目录实现基于 `@agentclientprotocol/sdk` 的 ACP v1 客户端 SDK：一个 `AcpClient`（`client/`）对应一个 Agent 子进程和一条 NDJSON 连接；`AcpSession`（`session/`）管理单会话状态与有序时间线；`sdk/` 与 `unstable/` 负责 profile 隔离与实验性方法。

## 参考文档（修改协议、reducer、时间线或回放逻辑前先读）

- [docs/protocol-semantics.md](./docs/protocol-semantics.md)：21 种 `SessionUpdate` 分流与版本号规则、ACP v1 Patch 语义（A/B/C）与实测兼容约定。
- [docs/timeline-and-replay.md](./docs/timeline-and-replay.md)：时间线切段规则、乐观用户消息状态机、事件顺序与四入口回放隔离时序。

## 核心不变量

1. **一个 Client 一个进程。** 不要在一个 `AcpClient` 内隐式创建第二个 Agent 进程；`--process-per-session` 等参数只是透传给 Agent。
2. **`start()` 显式启动。** 未 ready 时 `AcpClient` 请求抛 `AcpNotStartedError`（`AcpSession` 写操作抛 `AcpSessionBusyError`）；`dispose()` 必须幂等，并拒绝所有 pending 请求。
3. **stable 与 unstable 不能混用。** 启用 `experimental.unstable` 后，整条连接统一使用 `@agentclientprotocol/sdk/unstable`；stable 路径不得静态引入 unstable 运行时。
4. **能力先检查再发请求。** 使用 `capabilities.ts` 的 `assert*Supported`，不要在调用点重复手写判断；所有 unstable 方法还要求 `profile.name === "unstable"` 且 `client.experimental` 非空。
5. **状态经 reducer 变更且版本解耦。** 外部不直接修改 `SessionState` 或 `TimelineState`；会话状态变更推进 `SessionState.revision`，时间线变更推进 `timelineRevision`，`notice` 不推进版本号（详见 `docs/protocol-semantics.md`）。
6. **快照与时间线只读且结构共享。** `getSnapshot()` 按 `SessionState.revision` 缓存，`getTimeline()` 按 `timelineRevision` 缓存并复用未改条目引用；构建单条快照时浅拷贝可变文本块并深拷贝 `usage.cost`，保证内部可变状态不外泄。
7. **reducer 同步执行并按值判别 patch。** `session/update` 处理不能 await；因 SDK Zod `defaultOnError` 会生成 `{ key: undefined }`，所有 patch 字段按值判别（`!= null` / `!== undefined`）而非属性存在性判别（详见 `docs/protocol-semantics.md`）。
8. **`configOptions` 优先于 `modes`。** `configOptions != null`（包括 `[]`）时走配置项路径，仅在为 `null`/缺失时回退旧 `modes`；`mode` / `model` / `thought_level` 查找规则见 `docs/protocol-semantics.md`。
9. **回放隔离与顺序。** `loadSession` / `resumeSession` / `forkSession`（及新建子会话）在回放期置 `replaying = true` 抑制逐条事件，完成时先应用响应与缓冲的 config/mode 更新、级联结束子会话再原子交付；失败时清除 `replaying` 并丢弃未完成回放状态（详见 `docs/timeline-and-replay.md`）。
10. **子会话只读。** 子会话拒绝 `prompt` / `close` / `delete` / `setMode` / `setModel` / `setThoughtLevel` / `setConfigOption` / `session/options` / `setTitle`；仅允许只读 `status`，以及在子会话能力声明支持时的 `cancel`。
11. **乐观用户消息状态机。** `prompt()` 追加乐观 `user_message` 并由 `pendingUser` 独立承接回显，仅由回显、本轮回复类条目或 `endPrompt` 确认；立即失败且无回显/回复时移除该条目并发 `timeline-remove`（详见 `docs/timeline-and-replay.md`）。
12. **错误保留协议信息。** 协议错误统一经 `mapRequestError`；实验性会话方法的 `-32002` 映射为 `AcpSessionNotFoundError`。
13. **不记录敏感内容。** 日志只记录生命周期、方法名和错误，不输出 prompt 内容、文件内容、env 或 token。

## 添加新协议能力

按顺序同步改动：

1. `types/public.ts`：公开选项、快照/时间线字段、事件、`ExperimentalApi` / `SessionExperimentalApi`。
2. `capabilities.ts`：新增 `assert*Supported`，使用 unstable `SessionCapabilities` 的窄化类型。
3. `unstable/methods.ts`：若是 unstable 方法，补充方法名常量。
4. `client/client.ts`：稳定方法走 `requestAgent`，unstable 走 `requireUnstableContext()`；更新会话状态须调用 `AcpSession` 内部方法。
5. `session/*`：按 `docs/protocol-semantics.md` 归属与 patch 语义更新 reducer / 快照 / 时间线。
6. `index.ts` 与相关文档：同步导出公开类型，并在新增架构不变量或协议规则时更新 `AGENTS.md` / `docs/*`。

## 编码约定

- ESM + NodeNext：相对导入必须带 `.js` 扩展名。
- 严格 TypeScript：避免 `any`、`@ts-ignore` 和 `unknown as`；跨 stable/unstable 边界的 `as` 集中在 `sdk/profile.ts`、`unstable/*` 或 `client.ts` 的 `requireUnstableContext` 附近。
- 优先复用 `util.ts` 的路径校验、env 合并、`deferred`、`estimateBytes`，以及 `session/config.ts` 的归一化函数。

## 常见陷阱

- `session/options` 只是预览，不能写入当前会话的 `configOptions`。
- `session/status` 的 `agentStatus` 只是最近一次显式查询，不能据此推断 `lifecycle` 或 `canPrompt`。
- `setTitle` 成功后同步更新快照、推进 `AcpClient.revision` 并合成 `session_info_update`。
- `session/new` / `session/fork` 的 pending update 达到数量或字节上限时取消 pending 请求。
- `activeSegment` 与 `pendingUser` 以 `seq` 定位条目；删除时间线条目时经统一 `removeAt(idx)` 同步 `items`、`frozenItems` 及索引 Map。
- `dispose()` 期间的子进程退出是预期的，不要重复发 `exit` 事件或把状态改成 `failed`。
- 删除已关闭会话仍要发送 `session/delete`；`deleteSession` 只对 `deleted` 状态短路。
- `closeSession` / `deleteSession` 成功后会移除根会话及子会话，`sessions` / `getSession()` / `ClientSnapshot` 只保留 `loading` / `active` 会话；已关闭会话可在同一 `AcpClient` 内重新 `loadSession` / `resumeSession`。
- `subagent_update` 必须先创建子会话并刷新 `AcpClient.revision` 与父会话快照，再派发 `session.created` 并路由后续子会话更新。
