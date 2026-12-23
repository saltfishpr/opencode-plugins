import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Plugin } from "@opencode/plugin";

import { OPENUI_PLUGIN_ID } from "../shared/display";
import { OpenUI } from "./rpc";

const path = fileURLToPath(new URL("../skills/openui/SKILL.md", import.meta.url));
const skill = /^---\r?\nname: openui\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n([\s\S]*)$/.exec(
  readFileSync(path, "utf8"),
);
if (!skill) throw new Error("Invalid bundled openui skill frontmatter");
const [, description, content] = skill;

export default Plugin.define({
  id: OPENUI_PLUGIN_ID,
  async setup(ctx) {
    const registration = await ctx.skill.transform((editor) => {
      if (editor.get("openui") !== undefined) return;
      editor.add({
        id: "openui",
        name: "openui",
        description,
        content: content.trimStart(),
        path,
        autoinvoke: true,
      } as Parameters<typeof editor.add>[0]);
    });
    try {
      const rpc = await ctx.rpc.register(OpenUI, {
        async evaluate(input) {
          const { evaluateOpenUI } = await import("./evaluate");
          return evaluateOpenUI(input.source, input.inputs);
        },
      });
      return async () => {
        try {
          await rpc.dispose();
        } finally {
          await registration.dispose();
        }
      };
    } catch (error) {
      await registration.dispose();
      throw error;
    }
  },
});
