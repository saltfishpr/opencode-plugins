# AGENTS.md

本目录实现 ACP Client：一个基于 `@agentclientprotocol/sdk` 的 ACP v1 客户端 SDK。一个 `AcpClient` 对应一个 Agent 子进程和一条 NDJSON 连接；`AcpSession` 负责该连接上的单个会话状态。

## 目录职责

| 路径                       | 职责                                                                                                  |
| -------------------------- | ----------------------------------------------------------------------------------------------------- |
| `client/client.ts`         | `AcpClient`：启动/销毁进程、初始化、认证、会话生命周期与回放调度、unstable 请求、事件与客户端快照     |
| `process.ts`               | 子进程 spawn、stderr 采集、退出监听、进程组终止                                                       |
| `sdk/profile.ts`           | stable/unstable SDK profile；unstable 只在启用时动态加载                                              |
| `capabilities.ts`          | 根据宿主回调生成 `ClientCapabilities`，以及 Agent 能力检查                                            |
| `session/session.ts`       | `AcpSession` 公开 API、prompt/cancel/config/mode/model/thoughtLevel、快照与时间线视图、`experimental` |
| `session/state.ts`         | 会话内部可变状态（含 `revision` / `timelineRevision`、`TimelineState`、`replaying` 标记）             |
| `session/timeline.ts`      | `TimelineState`：统一有序时间线、无 ID 切段、乐观用户消息、懒快照缓存与 `TimelineEvent` 生成          |
| `session/reducers.ts`      | `SessionUpdate` 分流（会话状态 vs 时间线）与遵循 ACP v1 patch 语义的同步 reducer                      |
| `session/snapshot.ts`      | 轻量 `SessionSnapshot` 与 `ClientSnapshot` 只读构建、派生字段与 `can*` 能力守卫                       |
| `session/config.ts`        | `configOptions` 归一化、受限两级 category/id 匹配与 mode/model/thoughtLevel 提取                      |
| `session/content.ts`       | prompt 归一化、内容能力校验、`content` helpers、流式文本块安全合并与不可变克隆                        |
| `unstable/experimental.ts` | `client.experimental` 的实现                                                                          |
| `unstable/methods.ts`      | unstable 方法名常量                                                                                   |
| `types/public.ts`          | 公开类型：选项、会话/客户端/时间线快照、事件、宿主回调                                                |
| `errors.ts`                | `AcpError` 体系与 `mapRequestError`                                                                   |
| `events.ts`                | 类型化事件订阅器                                                                                      |
| `index.ts`                 | SDK 入口导出（`src/acp/index.ts`）                                                                    |

## 核心不变量

1. **一个 Client 一个进程。** 不要在一个 `AcpClient` 内隐式创建第二个 Agent 进程；`--process-per-session` 等参数只是透传给 Agent。
2. **`start()` 显式启动。** 未 ready 时调用会话方法抛 `AcpNotStartedError`；`dispose()` 必须幂等，并拒绝所有 pending 请求。
3. **stable 与 unstable 不能混用。** 启用 `experimental.unstable` 后，整条连接统一使用 `@agentclientprotocol/sdk/unstable` 的 app、stream 和 schema。stable 路径不得静态引入 unstable 运行时。
4. **能力先检查再发请求。** 使用 `capabilities.ts` 的 `assert*Supported`，不要在调用点重复手写判断。所有 unstable 方法还要求 `profile.name === "unstable"` 且 `client.experimental` 非空。
5. **状态变更必须经过 reducer 且双版本号解耦。** 不要从外部直接改 `SessionState` 或 `TimelineState`。会话状态变更仅推进 `SessionState.revision` 并按需发射 `snapshot` 事件；正文、工具、计划与压缩变更仅推进 `timelineRevision` 并按需发射 `timeline-*` 事件；流式 chunk 不得失效 `SessionSnapshot` 或 `ClientSnapshot`。`notice` 属瞬时事件，不写入快照或时间线，不推进任何 revision，仅调用 `host.notice` 并发射 `notice` 事件。
6. **快照与时间线只读且结构共享。** `getSnapshot()` 返回轻量会话状态快照并按 `SessionState.revision` 缓存；`getTimeline()` 返回统一有序时间线并按 `timelineRevision` 缓存，未改条目直接复用已有不可变对象引用。每条时间线以从 1 开始严格单调递增、永不复用的 `seq` 为唯一主键；构建单条快照时必须浅拷贝可变文本块，并深拷贝 `usage.cost`，不得暴露内部可变数组或对象。
7. **reducer 同步执行，严禁使用 `hasOwn` 做 patch 判定。** `session/update` 的处理不能 await；异步工作放到事件订阅者或宿主回调中。`@agentclientprotocol/sdk` Zod 解析可能产出 `{ key: undefined }`，所有字段更新必须按 ACP v1 语义处理：语义 A（省略或 `null` 均不变）用 `!= null`；语义 B（省略不变、`null` 清空）用 `!== undefined`；语义 C 直接全量替换。
8. **configOptions 优先于 modes。** `configOptions != null`（包括 `[]`）时走配置项路径；只有它为 null/absent 时才使用旧 `modes`。查找 `mode` / `model` / `thought_level` 的 `select` 配置项时，先按 `category` 精确匹配，仅在 `option.category == null` 时按 `option.id === category` 兜底，不覆盖显式 `category`。
9. **历史回放顺序与事件隔离。** `loadSession` / `resumeSession` 预注册会话并在回放期置 `replaying = true`（`forkSession` 在 `drainStaged()` 前置 `replaying = true`，子会话继承）；`config_option_update` / `current_mode_update` 缓冲到响应之后；回放期抑制逐条 `timeline-*` 与 `snapshot` 事件，仅透传带 `replay: true` 的 `update` / `notice`；回放完成时先应用响应与缓冲更新、封闭 `activeSegment`、级联结束全部后代子会话的回放，再原子发射 `timeline-replayed`（`resumeSession` 仅在确实收到时间线条目时发射；`newSession` 不进入 `replaying` 态；加载失败时清 `replaying` 且绝不发射 `timeline-replayed`）。
10. **子会话只读。** 子会话不能 `prompt` / `close` / `delete` / `setMode` / `setModel` / `setThoughtLevel` / `setConfigOption`；`session/options` 与 `setTitle` 也拒绝。`status` 是只读查询，可以执行。
11. **乐观用户消息确认与失败回滚。** `prompt()` 追加乐观 `user_message`（`optimistic: true`）但不设置 `activeSegment`；首个回显 `user_message_chunk` 原位替换并确认，收到回复类条目（`agent_message` / `agent_thought` / `tool_call` / `session_message`）或正常 `endPrompt(false)` 时确认；`compaction` / `plan` 与会话状态更新不提前确认；若 `prompt()` 立即失败且未收到任何回显或回复条目，`endPrompt(true)` 移除该乐观条目并发射 `timeline-remove`。
12. **错误要保留协议信息。** 协议错误通过 `mapRequestError`；实验性会话方法的 `-32002` 映射为 `AcpSessionNotFoundError`。
13. **不要记录敏感内容。** 日志只记录生命周期、方法名和错误；不要输出 prompt 内容、文件内容、env 或 token。

## 添加新协议能力

按以下顺序改，缺一不可：

1. `types/public.ts`：公开选项、快照或时间线字段、事件、`ExperimentalApi` / `SessionExperimentalApi`。
2. `capabilities.ts`：新增 `assert*Supported`，使用 unstable `SessionCapabilities` 的窄化类型。
3. `unstable/methods.ts`：如果是 unstable 方法，加方法名常量。
4. `client/client.ts`：
   - 稳定方法走 `requestAgent`；
   - unstable 方法走 `requireUnstableContext()`；
   - 需要更新会话状态时调用 `AcpSession` 的内部方法，而不是直接改 `SessionState`。
5. `session/*`：按归属（会话状态 vs 时间线 vs 瞬时事件）更新 reducer、快照或时间线模型与事件；严格遵循 ACP v1 patch 语义。
6. `index.ts`：同步导出新增的公开类型与 API。
7. `AGENTS.md`：若引入新模块职责、不变量或常见陷阱，同步更新本文档。
8. 运行 `pnpm typecheck`、`pnpm build`、`pnpm format:check`。

## 编码约定

- ESM + NodeNext：相对导入必须带 `.js` 扩展名。
- 严格 TypeScript；避免 `any`、`@ts-ignore` 和 `unknown as`。跨 stable/unstable 边界的 `as` 必须集中在 `sdk/profile.ts`、`unstable/*` 或 `client.ts` 的 `requireUnstableContext` 附近。
- 新代码优先复用 `util.ts` 的路径校验、env 合并、`deferred`、`estimateBytes`，以及 `session/config.ts` 的归一化函数。
- 对外 API 的 TSDoc 描述可观察行为：零值、错误、所有权、并发、生命周期；不要复述实现。
- 注释只在解释“为什么”时添加，使用简体中文。
- 不要新增运行时依赖，除非标准库或现有依赖无法完成；新增前先说明理由。
- 公开 API 变更必须同步 `src/acp/index.ts` 与本文档。

## 常见陷阱

- `session/options` 是预览，不能写入当前会话的 `configOptions`。
- `session/status` 的 `agentStatus` 只是最近一次显式查询，不能据此推断 `lifecycle` 或 `canPrompt`。
- `setTitle` 成功后要更新快照、推进 `AcpClient.revision` 并合成 `session_info_update`；不要只返回响应。
- `session/load` 响应里的初始 config 不能被响应前的 `config_option_update` 覆盖；反过来也不能丢掉这些更新。
- `session/new` / `session/fork` 的 pending update 有数量/字节上限；溢出时必须取消 pending 请求，不能无限堆积。
- `resumeSession` 协议不回放历史，恢复后的 `getTimeline()` 仅包含恢复之后的新增条目。
- `activeSegment` 与 `pendingUser` 必须保存不变的 `seq`，严禁保存裸数组下标；删除时间线条目（`plan_removed` / 失败回滚）必须通过统一 `removeAt(idx)` 同步 `items`、`frozenItems` 及索引 Map。
- `ClientSnapshot` 仅按 `AcpClient.revision` 缓存，不要把各会话 `revision` 拼进缓存 key；会话 `title` 或列表变化时显式推进 `AcpClient.revision`。
- `dispose()` 期间的子进程退出是预期的，不要重复发 `exit` 事件或把状态改成 `failed`。
- 删除已关闭会话仍然要发送 `session/delete`；`deleteSession` 只对 `deleted` 状态短路。
- `closeSession` / `deleteSession` 成功后会把根会话及其子会话从 `sessionMap` 移除；`sessions`、`getSession()` 和客户端快照只保留 `loading` / `active` 会话。已关闭会话可以在同一 `AcpClient` 连接内重新 `loadSession` / `resumeSession`。
- 同一个 `AcpSession` 句柄重复 `close()` 幂等，不重复发送 `session/close`。
- 子会话的 `subagent_update` 必须先创建子会话，再把后续 child 更新路由过去。
- 不要把 `session.experimental` 暴露给 stable profile；它必须为 `null`。
