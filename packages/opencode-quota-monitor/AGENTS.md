# AGENTS.md

`README.md` 面向使用者，记录功能、支持范围、显示交互和安装方式。本文件记录开发命令、代码结构、接口约定和实现细节。

## 构建与开发

```sh
pnpm install
pnpm run typecheck
pnpm run build
pnpm run dev
```

- `pnpm run dev` 监听变更并重新构建。
- GUI 源文件为 `src/gui.tsx`，构建产物为 `dist/gui-experimental.cjs`；不要直接编辑产物。
- GUI Slot 为 `session.header`，排序值为 `5`。

## 代码结构

- 插件 id 和 RPC id 均为 `opencode-quota-monitor`，由 server 入口的 `Plugin.define` 显式声明，与 npm 包名 `@saltfishpr/opencode-quota-monitor` 解耦。
- `src/index.ts`：注册 `opencode-quota-monitor` RPC；读取当前 integration connection 和 credential；请求 provider usage；解析后附加 `updatedAt`。无数据时返回 `null`，临时失败返回 `unavailable` RPC 错误。
- `src/rpc.ts`：RPC `read` 的输入/输出 schema。
- `src/types.ts`：核心数据类型和 `Provider` 接口。
- `src/providers.ts`：各 provider 实现和 `providers` 数组。
- `src/gui.tsx`：GUI Slot、按钮、Tooltip、60 秒刷新、订阅窗口选择和多币种余额切换（点击不刷新）；选择通过全局 store 持久化，切换会话和重启后保持。
- `vite.config.ts`：通过 `@opencode/plugin/gui/vite` 构建 GUI，输出 `dist/gui-experimental.cjs`。

## Provider 接口

[`src/types.ts`](src/types.ts) 定义核心数据结构和 `Provider` 接口，与厂商接口、RPC 解耦。[`src/providers.ts`](src/providers.ts) 中的所有 provider 均实现该接口：

```ts
interface Provider {
  id: string;
  integrationID?: string;
  request(credential: Credential.Value): UsageRequest | undefined;
}
```

- `id` 为模型 provider ID。
- `integrationID` 指定存放凭据的 integration；仅当该 integration 与模型 provider ID 不同时设置。例如，OpenCode Go 的模型 provider 为 `opencode-go`，凭据属于 `opencode`。
- `request` 根据 OpenCode 解析的当前凭据选择接口和认证方式，不支持该凭据时返回 `undefined`。

`UsageRequest` 包含 `url`、`headers` 和 `parse(body)`。Provider 将厂商响应中的百分比、金额和时间转换为统一的 `QuotaData`，RPC 和 GUI 只处理该结果。

## 数据约定

- `subscription`：返回 `{ mode: "subscription", windows: [{ label, remaining, resetsAt? }] }`，`remaining` 为 0–100 的剩余百分比。
- `balance`：返回 `{ mode: "balance", balances: [{ remaining, currency }] }`，`remaining` 为有限数值金额，允许零和欠费负数；`currency` 为大写 ISO 4217 币种代码，例如 `USD`、`CNY`。`balances` 至少包含一项，数组顺序即按钮切换顺序，GUI 默认显示第一项。

同一个 provider 可以根据凭据支持不同计费模式。认证方式与计费模式相互独立，例如 Copilot 的 key 查询订阅额度。

缺失或无效的数据由 `parse` 返回 `undefined`；该值表示无数据，与 0 区分。不支持该 provider、没有可用凭据或解析为空时，RPC 返回 `null`。凭据读取、HTTP、超时或网络失败时，RPC 返回 `unavailable` 错误，`data.reason` 为 `credential`、`http`、`timeout` 或 `network`。GUI 保留上次成功快照并在 tooltip 标记失败。RPC 在成功解析后添加 `updatedAt`。`resetsAt` 和 `updatedAt` 均为毫秒级 Unix 时间戳。

新增 provider 时，实现 `Provider` 并加入 `src/providers.ts` 的 `providers` 数组，RPC 和 GUI 自动适配。上游 usage 接口变更时，更新对应实现。

## DeepSeek

DeepSeek 使用 API key，以 Bearer 认证调用 [`GET /user/balance`](https://api-docs.deepseek.com/zh-cn/api/get-user-balance)。

解析 `balance_infos`，按数组顺序收集所有 `currency` 为 `CNY` 或 `USD` 且 `total_balance` 可解析为有限数值的记录，返回 `balances` 数组；不同币种不合并。`total_balance` 包含赠金和充值余额。`is_available` 不参与判断：即使为 `false`，有效余额仍会显示，包括零和负数。没有有效记录时返回 `undefined`。

## OpenCode Go

OpenCode Go 的模型 provider 为 `opencode-go`，凭据存放在 integration `opencode`。使用 OAuth access token（代码也接受 API key），以 Bearer 认证调用 `https://opencode.ai/console/api/go/status`。

解析 `access.meters` 中的 `fiveHour`、`week`、`month`，按 `1 - usedMicroCents / limitMicroCents` 计算剩余比例，并显示各窗口的 `resetsAt`。金额字段缺失或无效时跳过对应窗口；没有有效窗口时返回 `undefined`。

该接口及字段来自当前 Console 前端，未列入[公开 API 文档](https://opencode.ai/v2/docs/console/api/)，可能随 Console 更新而变化。

## 官方 UI 源码

按钮样式与 OpenCode Desktop 内置 Context 用量组件对齐；原始规格按 2.2.5 核对，升级到 2.4.x 后需目视确认。官方仓库为 [anomalyco/opencode](https://github.com/anomalyco/opencode)。Desktop 工程入口位于 [`packages/desktop`](https://github.com/anomalyco/opencode/tree/dev/packages/desktop)，Context 用量组件位于 `packages/gui-plugins`，共享 UI 组件位于 `packages/ui`。下表链接固定到已核验的 `dev` commit [`ffe6fed58334d921f64a86a8d86128bff5a4b566`](https://github.com/anomalyco/opencode/commit/ffe6fed58334d921f64a86a8d86128bff5a4b566)；该快照用于源码参考，不是 OpenCode 2.2.5 的版本标签。

| 用途             | 官方源码                                                                                                                                                                                                           | 对齐依据                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Context 用量按钮 | [`packages/gui-plugins/src/context/indicator.tsx`](https://github.com/anomalyco/opencode/blob/ffe6fed58334d921f64a86a8d86128bff5a4b566/packages/gui-plugins/src/context/indicator.tsx)                             | `SessionContextUsage` 使用 `ghost-muted`、默认尺寸、左右 padding 6px、图文间距 8px，文字颜色为 `--v2-text-text-faint`。        |
| Button 默认尺寸  | [`packages/ui/src/actions/button/button.tsx`](https://github.com/anomalyco/opencode/blob/ffe6fed58334d921f64a86a8d86128bff5a4b566/packages/ui/src/actions/button/button.tsx)                                       | 未指定 `size` 时使用 `normal`。                                                                                                |
| Button 样式      | [`packages/ui/src/actions/button/button.css`](https://github.com/anomalyco/opencode/blob/ffe6fed58334d921f64a86a8d86128bff5a4b566/packages/ui/src/actions/button/button.css)                                       | `normal` 高度 28px，圆角 6px，字号 13px，行高 20px；`ghost-muted` 字重 440，并提供 hover/active 样式。                         |
| 进度环结构       | [`packages/ui/src/feedback/progress-circle/progress-circle.tsx`](https://github.com/anomalyco/opencode/blob/ffe6fed58334d921f64a86a8d86128bff5a4b566/packages/ui/src/feedback/progress-circle/progress-circle.tsx) | Context 使用 `compact` 外观、16px 尺寸；viewBox 为 14×14，描边宽度 1.5，半径 6.25。                                            |
| 进度环样式       | [`packages/ui/src/feedback/progress-circle/progress-circle.css`](https://github.com/anomalyco/opencode/blob/ffe6fed58334d921f64a86a8d86128bff5a4b566/packages/ui/src/feedback/progress-circle/progress-circle.css) | 从顶部开始绘制，使用官方背景色、前景色和进度过渡动画。                                                                         |
| 插件 UI 适配     | [`packages/app/src/runtime/plugin/ui.tsx`](https://github.com/anomalyco/opencode/blob/ffe6fed58334d921f64a86a8d86128bff5a4b566/packages/app/src/runtime/plugin/ui.tsx)                                             | `ctx.ui.Button` 和 `ctx.ui.Tooltip` 映射到官方组件。Button 未透传 `style`，插件通过 `Style` 和专用 class 覆盖 padding 与颜色。 |
