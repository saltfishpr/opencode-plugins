import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openuiChatPromptOptions } from "@openuidev/react-ui/genui-lib";

import { EVALUATION_LIMITS, PROTOCOL_LIMITS, RENDER_LIMITS } from "../shared/limits.ts";
import { openuiChatLibrary } from "../src/support.ts";

const file = new URL("../skills/openui/references/sdk-prompt.md", import.meta.url);
const prompt = openuiChatLibrary.prompt(openuiChatPromptOptions);
const start = prompt.indexOf("## Syntax Rules");
if (start === -1) throw new Error("Missing Syntax Rules in Chat prompt");
const content = `${prompt.slice(start).trimEnd()}\n`;

for (const heading of [
  "## Syntax Rules",
  "## Component Signatures",
  "## Action — Button Behavior",
  "## Hoisting & Streaming (CRITICAL)",
  "## Examples",
  "## Important Rules",
  "## Final Verification",
]) {
  if (!content.includes(heading)) throw new Error(`Missing SDK prompt section: ${heading}`);
}
for (const example of openuiChatPromptOptions.examples ?? []) {
  if (!content.includes(example)) throw new Error("Missing SDK prompt example");
}
for (const rule of openuiChatPromptOptions.additionalRules ?? []) {
  if (!content.includes(`- ${rule}`)) throw new Error(`Missing SDK prompt rule: ${rule}`);
}

const previous = await readFile(file, "utf8").catch(() => null);
if (previous !== content) {
  await mkdir(dirname(fileURLToPath(file)), { recursive: true });
  await writeFile(file, content);
}

const skillFile = new URL("../skills/openui/SKILL.md", import.meta.url);
const skill = await readFile(skillFile, "utf8");
const section = /<!-- BEGIN DISPLAY_LIMITS -->\r?\n[\s\S]*?<!-- END DISPLAY_LIMITS -->/;
if (!section.test(skill)) throw new Error("Missing DISPLAY_LIMITS section in SKILL.md");
const n = (value) => value.toLocaleString("en-US");
const limits = `<!-- BEGIN DISPLAY_LIMITS -->

- 源码 ${n(PROTOCOL_LIMITS.sourceChars)} 字符、${n(EVALUATION_LIMITS.tokens)} 个语法 token；表达式最多嵌套 ${n(EVALUATION_LIMITS.expressionDepth)} 层。
- 每张卡片 ${n(RENDER_LIMITS.displayNodes)} 个节点、${n(RENDER_LIMITS.treeDepth)} 层，每个节点 ${n(RENDER_LIMITS.childrenPerNode)} 个子项。
- 每张卡片 ${n(RENDER_LIMITS.bindings)} 个绑定，每个字段 ${n(RENDER_LIMITS.optionsPerField)} 个选项。\`pattern\` 最长 ${n(RENDER_LIMITS.patternChars)} 字符，单段文本 ${n(RENDER_LIMITS.textChars)} 字符，URL ${n(RENDER_LIMITS.urlChars)} 字符。
- 每张表 ${n(RENDER_LIMITS.tableRows)} 行、${n(RENDER_LIMITS.tableColumns)} 列；每张图 ${n(RENDER_LIMITS.chartSeries)} 个系列，合计 ${n(RENDER_LIMITS.chartPoints)} 个数据点。
- 每个动作 ${n(PROTOCOL_LIMITS.actionSteps)} 步；每条草稿连同上下文最多 ${n(PROTOCOL_LIMITS.draftBytes)} 字节。

<!-- END DISPLAY_LIMITS -->`;
const updated = skill.replace(section, limits);
if (updated !== skill) await writeFile(skillFile, updated);
