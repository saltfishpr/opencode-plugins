import { readFile, writeFile } from "node:fs/promises";

import { components, openuiChatLibrary } from "../src/support.ts";

const file = new URL("../skills/openui/SKILL.md", import.meta.url);
const source = await readFile(file, "utf8");
const spec = openuiChatLibrary.toSpec();
const signatures = [];
for (const [name, { keys, supported }] of components) {
  const signature = spec.components[name]?.signature;
  if (!signature?.startsWith(`${name}(`)) throw new Error(`No Chat signature for ${name}`);
  const signatureArgs = [];
  let arg = "",
    depth = 0;
  for (const char of signature.slice(name.length + 1, -1)) {
    if (char === "," && depth === 0) {
      signatureArgs.push(arg.trim());
      arg = "";
      continue;
    }
    if ("([{<".includes(char)) depth++;
    if (")]}>".includes(char)) depth--;
    arg += char;
  }
  signatureArgs.push(arg.trim());
  const last = Math.max(...supported.map((key) => keys.indexOf(key)));
  const args = keys.slice(0, last + 1).map((key, i) => {
    if (signatureArgs[i]?.split(/\??:/, 1)[0] !== key) throw new Error(`Chat signature mismatch: ${name}.${key}`);
    if (!supported.includes(key)) return "—";
    if (name === "FormControl" && key === "input") return "input: Slider | Select";
    return signatureArgs[i];
  });
  signatures.push(`${name}(${args.join(", ")})`);
}
const markers = /<!-- signatures:start -->[\s\S]*?<!-- signatures:end -->/;
if (!markers.test(source)) throw new Error("Missing skill signature markers");
const result = source.replace(
  markers,
  `<!-- signatures:start -->\n\n\`\`\`text\n${signatures.join("\n")}\n\`\`\`\n\n<!-- signatures:end -->`,
);
if (result !== source) await writeFile(file, result);
