# opencode-openui

`opencode-openui` 把 OpenCode Desktop 回复中的 `openui` 代码块渲染成原生卡片，例如条形图、表格、分组布局和带滑块、下拉框的试算卡片。调整后的卡片会在当前 server 上重新求值，不再次请求模型。草稿按钮把预览文本复制到剪贴板，不自动发送消息，也不写入输入框。

## 特性

- 在回复时间线内渲染 OpenUI Lang 的 Chat 组件，包括图表、表格、标签页、折叠分组、轮播、列表和卡片组。
- 滑块和下拉框支持实时试算；内联卡片和侧边面板共享同一份已提交的值。
- 卡片右上角在悬停或键盘聚焦时显示打开面板图标，静态图表也可以放大查看。
- 内置按需加载的 `openui` skill，告诉模型当前支持的组件和写法。
- 草稿按钮把预览文本复制到剪贴板。卡片不会自动发送消息，也不会写入输入框。
- 卡片保留原生边框。首次加载和流式生成时显示无文字的加载占位，更新时保留当前内容。短暂断线或服务器错误会有限退避自动重试，持续失败时才显示可操作的错误说明。
- 用户调整过的值保存在本机插件私有目录，按代码块位置和源码版本隔离；源码改变后不会沿用旧值。
- 不符合支持范围、语法错误、超出限制或身份无法确认的内容显示可读错误并保留源码，不会崩溃或写入错误的卡片。

## 安装

需要 OpenCode Desktop `>= 2.6.7`，并在当前连接的 OpenCode server 上启用同一插件。

```bash
opencode plugin add @saltfishpr/opencode-openui@latest
```

## 快速上手

在会话中让模型用 `openui` 代码块展示内容。例如：

```openui
root = Card([CardHeader("会议时长（分钟）"), chart])
chart = HorizontalBarChart(["每日站会", "项目同步", "方案评审"], [Series("分钟", [15, 30, 45])])
```

预算卡示例：

```openui
root = Card([CardHeader("上下文预算"), budget, status, form])
$history = [16]
$window = "64"
total = 32 + @First($history)
limit = $window == "128" ? 128 : 64
budget = TextContent("当前预算：" + total + "k")
status = total > limit ? Callout("warning", "超额", "请缩短历史或增大窗口") : Callout("success", "未超额", "预算在窗口内")
historyField = FormControl("历史预算（k）", Slider("history", "discrete", 0, 96, 8, null, null, null, $history))
windowField = FormControl("上下文窗口", Select("window", [SelectItem("64", "64k"), SelectItem("128", "128k")], null, null, $window))
draft = "采用 " + total + "k 的上下文预算，窗口 " + $window + "k。"
form = Form("budget", Buttons([Button("复制草稿", @ToAssistant(draft))]), [historyField, windowField])
```

完整组件签名和限制见 [SKILL.md](./skills/openui/SKILL.md)。

## 数据与隐私

- 回复原文保存在会话消息中。Desktop 插件读取当前 server 的会话历史和 inbox，用来确认卡片来自哪条唯一的助手回复。
- 用户在卡片上提交的值保存在本机 `PluginDataDir()` 下的插件私有文件中，文件只包含位置、源码版本和提交值，不保存源码、显示树、草稿或会话历史。
- 每次求值通过当前 server 的 `server-rpc` 权限调用 `opencode-openui.evaluate`。连接到远端 server 时，源码和当前卡片的提交值会发送给该 server。
- 插件不自动发送消息、不执行工具、不打开网址，也不从网络加载图片以外的外部资源；图片只接受 HTTP(S) 地址。

## 常见问题

| 现象                     | 解决方法                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 代码块仍然显示为普通代码 | 确认使用的是 Desktop GUI、回复已经完成、代码块语言为 `openui`，并确认当前 server 已启用插件。非助手正文或无法唯一匹配的代码块会保留为普通代码块。 |
| 卡片暂时不显示           | 首次加载显示加载占位；服务器连接恢复后会自动重试。持续失败时会显示说明。                                                                          |
| 显示语法或组件错误       | 检查源码是否只使用 skill 中列出的组件和写法；修复后重新生成回复。                                                                                 |
| 调整的值没有保存         | 检查插件私有目录权限或磁盘空间；卡片会保留上一次成功的结果。                                                                                      |

## License

- [MIT](./LICENSE)
