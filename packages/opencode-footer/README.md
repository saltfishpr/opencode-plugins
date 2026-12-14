# OpenCode Footer

在 OpenCode Desktop 窗口底部显示当前会话的服务器连接状态、工作区路径和 Git 分支，并向其他 Desktop GUI 插件开放可扩展的页脚区域。

## 效果展示

```text
● Local · ~/repos/opencode-tokenspeed · main                    [其他插件组件]
```

## 特性

- **一目了然的状态栏**：内置连接状态圆点（绿/灰）、服务器名称、折叠 `$HOME` 为 `~` 的工作区路径与当前 Git 分支。
- **按需自动避让**：首页与新建会话页默认隐藏（外部插件可按需声明 `visibility: "always"`），非 Git 仓库自动隐藏分支段，路径过长自动省略。
- **开放插件扩展点**：导出 `@saltfishpr/opencode-footer/contract`，其他插件可通过 `FooterItem` Registry 注册自定义 UI 组件，并通过 `Footer` Contract 检测页脚是否启用以实现回退逻辑。
- **可视化自定义**：在 Settings 中独立开关内置与第三方组件、调整各组件停靠侧（`left` / `right`）、拖动调整同侧顺序、调节字号与高度，并实时预览效果。

## 安装

前置条件：

- OpenCode Desktop：最低 2.3.0，已验证 2.4.x（仅支持 Desktop，不包含 TUI）。
- 源码构建需 Node `>=22.12.0` 与 pnpm 11。

通过 CLI 安装：

```bash
opencode plugin add @saltfishpr/opencode-footer@latest
```

或在全局配置 `~/.config/opencode/opencode.json(c)` 中添加：

```json
{
  "plugins": ["@saltfishpr/opencode-footer@latest"]
}
```

- Desktop 仅从内置本地服务器加载插件界面，需安装到全局配置；保存后自动加载，无需重启。
- 本地开发时可将 `packages/opencode-footer` 绝对路径加入全局 `plugins` 数组；可在 **Settings › Extensions › Plugins** 中单独停用。

## 快速上手

安装完成后自动生效，打开任意已有会话即可在窗口底部看到页脚：

| 内置项   | 内容                                                    | 来源                       |
| -------- | ------------------------------------------------------- | -------------------------- |
| `server` | 连接状态圆点（绿色已连接 / 灰色未连接）与 server 名称   | 当前会话的 `ServerRef`     |
| `path`   | 会话工作区根目录的绝对路径，位于 `$HOME` 下时折叠为 `~` | `MountedSession.directory` |
| `branch` | 当前 Git 分支，前面带分支图标                           | server 同步的 VCS 数据     |

首页和新建会话页（输入框旁已显示项目、路径与分支）默认不显示内置三项；外部插件若声明 `visibility: "always"` 仍可在该页面显示。

## 供其他插件接入

其他 OpenCode Desktop GUI 插件可以引入 `@saltfishpr/opencode-footer/contract`（纯类型与 token，打包时按需内联，无需强耦合运行时依赖）向页脚注册 UI 组件：

### 1. 直接注册页脚组件

```tsx
import { Plugin } from "@opencode/plugin/gui";
import { FooterItem } from "@saltfishpr/opencode-footer/contract";

export default Plugin.define({
  setup(ctx) {
    ctx.add(FooterItem, {
      id: "my-plugin.status",
      get title() {
        return ctx.t("status.title");
      },
      side: "right",
      order: 10,
      render: (input) => <span>{input.session ? "Ready" : "Idle"}</span>,
      preview: () => <span>Ready</span>,
    });
  },
});
```

- 如果 `render` 或 `preview` 内部调用了 `usePlugin()`，需用 `bindPlugin` 包装组件（直接闭包访问 `setup(ctx)` 的 `ctx` 则无需包装）。`preview` 会被以空 props 调用。
- `input.session` 与 `input.screen` 是响应式 getter，请在使用处读取，不要解构；声明 `visibility: "always"` 的条目在首页也会渲染，此时 `input.session` 为 `undefined`。
- 内置保留 `id` 为 `"server"`、`"path"`、`"branch"`；其他插件请使用带插件前缀的唯一 `id`。

### 2. 检测 Footer 可用性（实现回退）

若希望“安装了 footer 时放进 footer，未安装或停用 footer 时回退到 `session.header`”，可通过 `ctx.use(Footer)` 监听状态：

```tsx
import { Plugin, Slot } from "@opencode/plugin/gui";
import { Footer, FooterItem } from "@saltfishpr/opencode-footer/contract";

export default Plugin.define({
  setup(ctx) {
    const footer = ctx.use(Footer);

    ctx.add(FooterItem, () =>
      footer().status === "active"
        ? {
            id: "my-plugin.indicator",
            title: "Indicator",
            side: "right",
            render: (input) => <Indicator session={input.session} />,
          }
        : undefined,
    );

    ctx.add(Slot, () =>
      footer().status === "inactive"
        ? {
            at: "session.header",
            render: (input) => <Indicator session={input.session} />,
          }
        : undefined,
    );
  },
});
```

`Footer` Contract 还提供 `isEnabled(id)` 与 `side(id)` 两个响应式查询方法，供接入插件读取当前用户设置：

```tsx
const live = ctx.use(Footer);
if (live.status === "active") {
  live.value.isEnabled("my-plugin.indicator"); // boolean
  live.value.side("my-plugin.indicator"); // "left" | "right"
}
```

未注册且没有用户覆盖的 `id`，`isEnabled` 返回 `true`，`side` 返回 `"right"`。

## 配置

进入 OpenCode Desktop 的 **Settings › 页脚（Footer）** 进行配置，设置保存在全局存储键 `plugin.opencode-footer.display`，对所有项目生效，并支持在 Settings 中搜索定位。

同侧有多个组件时，按住组件左侧的六点手柄上下拖动。其他组件会自动让位，顶部预览同步更新。松开鼠标保存顺序，按 `Esc` 取消。也可以用 `Tab` 聚焦手柄，按 `↑` / `↓` 调整顺序。要将组件移到另一侧，请使用「显示位置」下拉菜单。

| 选项       | 类型                         | 默认值                    | 说明                                                               |
| ---------- | ---------------------------- | ------------------------- | ------------------------------------------------------------------ |
| `server`   | boolean                      | `true`                    | 兼容旧配置字段，与 `items.server.enabled` 同步                     |
| `path`     | boolean                      | `true`                    | 兼容旧配置字段，与 `items.path.enabled` 同步                       |
| `branch`   | boolean                      | `true`                    | 兼容旧配置字段，与 `items.branch.enabled` 同步                     |
| `items`    | `Record<id, {enabled,side}>` | `{}`                      | 各内置与插件组件的显隐开关与停靠侧（`left` / `right`）覆盖         |
| `order`    | `{ left, right }`            | `{ left: [], right: [] }` | 各侧组件的 `id` 排序数组（未加载的插件 `id` 会保留并在重装后恢复） |
| `fontSize` | number                       | `11`                      | 页脚字号（px），可选 `10`、`11`、`12`、`13`                        |
| `height`   | number                       | `24`                      | 页脚高度（px），可选 `24`、`28`、`32`、`36`                        |

所有组件关闭或当前页面无可见项时，窗口底部不再占用空间。外部插件若希望在某些条件下彻底不占位，建议用函数式注册 `ctx.add(FooterItem, () => condition ? item : undefined)`；条目渲染为空内容时页脚也会自动隐藏。可在设置页右上角点击「恢复默认」一键还原全部配置。

本插件无环境变量配置。

## Tools / Commands / Hooks

本插件不注册自定义 Tool 或斜杠命令，提供以下 Desktop 扩展点：

- **GUI Slot (`window.bottom`)**：在窗口底部按左右两区渲染内置项与第三方插件项。
- **GUI Registry (`opencode-footer.item`)**：接收其他插件通过 `ctx.add(FooterItem, ...)` 注册的页脚 UI 组件。
- **GUI Contract (`opencode-footer`)**：供其他插件通过 `ctx.use(Footer)` 检测页脚启用状态与用户配置。
- **Settings Page (`Footer` / `页脚`)**：提供各组件开关、左右侧切换、同侧排序、尺寸调整、恢复默认与实时预览。
- **Desktop IPC (`opencode-footer.home`)**：向 Desktop 主进程读取当前用户主目录路径，用于将路径前缀折叠为 `~`。

## 工作原理

- **数据来源与本地行为**：插件完全在本地运行，不发起外部网络请求，也不执行外部命令。服务器状态和工作区路径来自 OpenCode Desktop 会话状态，Git 分支来自 server 同步的 VCS 数据；通过主进程 IPC 读取 `$HOME` 路径仅用于前端显示折叠。
- **容错隔离**：每个第三方注册项渲染均包裹在 Solid `ErrorBoundary` 中，单个组件抛错不会影响页脚其余内容。
- **存储范围**：仅通过 OpenCode 插件全局 Store 读写 `plugin.opencode-footer.display`。
- **分支刷新机制**：在 OpenCode 之外执行 `git switch` 后，分支更新依赖 server 推送 `vcs.branch.updated` 事件。

## 常见问题

| 现象                          | 解决方法                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 插件没有加载 / 看不到页脚     | 确认安装在全局配置而非项目配置，确认当前处于已有会话页（非首页/新建会话页），且未在 **Settings › 页脚** 关闭全部可见组件 |
| 版本不兼容                    | 确认 OpenCode Desktop 版本不低于 2.3.0（已验证 2.4.x）；升级 Desktop 后同步更新插件                                      |
| 外部切换 Git 分支后页脚未更新 | 切换一次会话即可触发重新同步 VCS 分支状态                                                                                |

调试方法：打开 OpenCode Desktop 开发者工具查看控制台日志，或在 **Settings › Extensions › Plugins** 检查插件加载与启用状态。

## 开发与贡献

```bash
pnpm install
pnpm --filter @saltfishpr/opencode-footer typecheck
pnpm --filter @saltfishpr/opencode-footer build   # 生成 dist/gui-experimental.cjs
pnpm --filter @saltfishpr/opencode-footer dev     # 监听变更并重新构建，Desktop 界面自动刷新
```

修改配置项或行为后请同步更新本 README 并运行 `pnpm format`。

## License

[MIT](./LICENSE)
