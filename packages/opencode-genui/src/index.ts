import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Plugin } from "@opencode/plugin";

const SKILL_ID = "genui";
const SKILL_PATH = fileURLToPath(new URL("../skills/genui/SKILL.md", import.meta.url));
const SKILL_DESCRIPTION =
  "Create interactive genui cards in OpenCode Desktop replies for parameter tuning, calculators, budget/token estimators, comparisons, and other answers that benefit from sliders, selects, derived metrics, status thresholds, or an insert-draft action.";

function loadSkillContent(): string {
  const raw = readFileSync(SKILL_PATH, "utf8");
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  return (match?.[1] ?? raw).trimStart();
}

export default Plugin.define({
  id: "opencode-genui",
  async setup(ctx) {
    const content = loadSkillContent();
    const registration = await ctx.skill.transform((editor) => {
      if (editor.get(SKILL_ID) !== undefined) return;
      editor.add({
        id: SKILL_ID,
        name: SKILL_ID,
        description: SKILL_DESCRIPTION,
        autoinvoke: true,
        path: SKILL_PATH,
        content,
      } as Parameters<typeof editor.add>[0]);
    });
    return () => registration.dispose();
  },
});
