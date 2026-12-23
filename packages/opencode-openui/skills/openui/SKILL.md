---
name: openui
description: 用 OpenUI 卡片在 OpenCode Desktop 回复中展示图表、分组内容或可编辑表格，也用于表单试算、生成消息草稿或提供外链按钮。
---

# OpenUI 卡片

写卡片前先读 [SDK 组件签名和示例](references/sdk-prompt.md)，与本页冲突时，以本页为准。每张卡片写在独立的 `openui` 代码块中。

## 表单与绑定

- 可编辑控件（含 `SwitchGroup` 和 `EditableTable`）放在 `Form` 的 `FormControl` 中。不要嵌套 `Form`，也不要用 `@Each` 生成可编辑控件。
- 表单名和控件名用常量字符串。同名表单内，独立字段使用不同的控件名。表达式需要读取字段值时，把 `value` 直接绑定到已声明的 `$变量`。只有值类型兼容的控件才能共用变量。
- `DatePicker` 的日期用 `YYYY-MM-DD`，区间写成 `{start: "2026-01-01", end: "2026-01-31"}`，结束日不得早于开始日。`Slider` 用含 1 至 8 个数的数组，按升序排列，每个值都要落在步长刻度上。
- `EditableTable` 每行必须有唯一的 `id`，`values` 按列顺序排列。
- `rules.pattern` 不支持反向引用、前后断言或在分组后加量词。
- `Input` 的 `password` 类型不填 `value`。不要把密码写进源码、试算表达式或动作上下文。

## 表达式、图表与图片

- 表达式不能访问原型属性或调用自定义函数。可用的纯函数只有 `@Count`、`@First`、`@Last`、`@Sum`、`@Avg`、`@Min`、`@Max`、`@Sort`、`@Filter`、`@Round`、`@Abs`、`@Floor`、`@Ceil`、`@Each`。
- 分类图按 `labels` 的顺序填写各系列的值，缺测位置写 `null`。指定图表高度时，`height` 取 96 至 640 之间的数。
- 图片用图片组件，`src` 填 HTTP(S) 绝对地址。不要用 Markdown 或 HTML 嵌图。

## 点击动作

- 动作只用 `@ToAssistant` 和 `@OpenUrl`。`@ToAssistant` 的按钮文案按生成草稿来写，不要写成发送消息。`context` 只放可以明文附在草稿里的数据。
- 草稿需要附上表单字段时，用 `primary` 按钮。`@OpenUrl` 只填不含用户名和密码的 HTTP(S) 绝对地址。
- 不要调用工具，也不要写 `Query`、`Mutation`、`@Run`、`@Set`、`@Reset`、`RuntimeRef` 或 `Assign`。

## 单卡上限

<!-- BEGIN DISPLAY_LIMITS -->

- 源码 64,000 字符、8,192 个语法 token；表达式最多嵌套 48 层。
- 每张卡片 1,024 个节点、40 层，每个节点 256 个子项。
- 每张卡片 64 个绑定，每个字段 128 个选项。`pattern` 最长 128 字符，单段文本 32,000 字符，URL 4,096 字符。
- 每张表 400 行、32 列；每张图 32 个系列，合计 2,048 个数据点。
- 每个动作 8 步；每条草稿连同上下文最多 8,192 字节。

<!-- END DISPLAY_LIMITS -->
