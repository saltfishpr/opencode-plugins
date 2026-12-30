#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(PKG_ROOT, "pstack");
const DEFAULT_SOURCE = "/tmp/cursor-plugins/pstack";
const TEAM_KIT_DIR = "cursor-team-kit";
const ADAPTER_PATH = "docs/harness/opencode.md";
const GUIDE_DIR = "docs/guide";
const AGENTS = ["agents/poteto-agent.md", "agents/comment-sicko.md"];
const TEAM_KIT_AGENTS = ["agents/ci-watcher.md", "agents/thermo-nuclear-code-quality-review.md"];
const TOP_LEVEL_FILES = ["README.md", "LICENSE", "plugin.json"];
const TEAM_KIT_TOP_LEVEL_FILES = ["README.md", "LICENSE"];
const GITHUB = "https://github.com/cursor/plugins";
const LINK = /\]\(([^)\s]+)\)/g;
const COMMAND = "node packages/opencode-pstack/scripts/sync-pstack.mjs";

const TERMS = [
  { key: "`Task`", re: /`Task`|\bTask (tool|subagent|call)/ },
  { key: "`AskQuestion`", re: /AskQuestion/ },
  { key: "todolist", re: /\btodo ?list\b/i },
  { key: "generalPurpose", re: /generalPurpose/ },
  { key: "poteto-agent", re: /poteto-agent/ },
  { key: "comment-sicko", re: /comment-sicko/ },
  { key: "`readonly: true`", re: /readonly: (true|false)|readonly\/Ask/ },
  { key: '`environment: "cloud"`', re: /environment: "(cloud|local)"/ },
  { key: "cloud_base_branch", re: /cloud_base_branch/ },
  { key: "`run_in_background: true`", re: /run_in_background/ },
  { key: "`resume`", re: /`resume`/ },
  { key: "`file_attachments`", re: /file_attachments/ },
  { key: "claude-", re: /\bclaude-[a-z]+-\d/ },
  { key: "grok-", re: /\bgrok-\d/ },
  { key: "gpt-", re: /\bgpt-\d/ },
  { key: "inherit-parent", re: /inherit-parent/ },
  { key: "pstack-models.mdc", re: /pstack-models\.mdc/ },
  { key: ".cursor/skills/", re: /\.cursor\/skills/ },
  { key: "~/.cursor/plugins/", re: /\.cursor\/plugins|\.cursor-plugin/ },
  { key: ".cursor/rules/", re: /\.cursor\/rules|always-applied rule/ },
  { key: "agent-transcripts", re: /agent-transcripts|\.cursor\/projects/ },
  { key: "cursor-team-kit", re: /cursor-team-kit/ },
  { key: "Cursor chats", re: /Cursor chats?/ },
  { key: "in-app browser", re: /in-app browser/ },
  {
    key: "Cursor-only features",
    re: /Bugbot|Cursor [Aa]utomation|cursor\.(sh|com)\/automations|[Cc]loud [Aa]gent|built-in PR tool/,
  },
];
const ROUTE_KEY = "Run another pstack skill";
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const OPENCODE_ADAPTER = `# pstack in OpenCode

pstack skills use Cursor names. In OpenCode, read this file once per session, then map each Cursor name in a skill with the tables below. \`<pstack>\` means the bundled folder that holds \`skills/\`, \`agents/\`, and \`docs/\` (the exact path is injected into \`<pstack-runtime>\` whenever pstack is active). If a Cursor field has no row, drop it and say so. Never pass a field or value the tool schema rejects.

## Tools

| Cursor | OpenCode |
| --- | --- |
| \`Task\` | Use the native \`pstack_delegate\` tool whenever a skill specifies \`model\`, \`role\`, \`agent\`, \`readonly\`, \`worktree\`, \`branch\`, \`session_id\`, \`files\`, or \`background\`. When spawning with session defaults and no extra options, OpenCode's built-in \`subagent\` tool also works. |
| \`AskQuestion\` | OpenCode's built-in \`question\` tool. If running non-interactively without \`question\`, ask in plain text. |
| Open a todolist, or copy steps into the todolist tool | Use OpenCode's experimental \`todowrite\` tool if present in the session; otherwise maintain the checklist in your replies and update it at each phase. |
| Run another pstack skill (\`/name\` or "the **name** skill") | Call OpenCode's built-in \`skill\` tool with \`{ id: "<name>" }\`, or \`read\` \`<pstack>/skills/<name>/SKILL.md\` and follow it. Workflow skills are also registered as \`/<name>\` slash commands. |
| \`cursor-team-kit\` skills and agents | Bundled under \`<pstack>/cursor-team-kit/\`. Use its skills like pstack skills with the \`skill\` tool or \`/<name>\` slash commands (\`/deslop\`, \`/control-cli\`, \`/control-ui\`, \`/verify-this\`, \`/pr-review-canvas\`, \`/fix-ci\`, etc.), and delegate to its agents (\`ci-watcher\`, \`thermo-nuclear-code-quality-review\`) with \`pstack_delegate({ agent })\` or OpenCode's built-in \`subagent\`. |
| Open the \`in-app browser\` | Use OpenCode's built-in \`browser\` tool (or the project's existing browser harness) to open the URL. |
| \`Cursor chats\` / transcripts | Call the native \`pstack_sessions\` tool. Use \`list\` for recent sessions or direct child sessions (\`parent_session_id\`), and \`read\` for structured transcripts. Omit \`session_id\` to read the current session, page with \`offset\` and \`max_messages\`, and bound large output with \`max_part_chars\` and \`max_chars\`. Do not read Cursor transcript paths. |
| \`Grep\`, \`Glob\` | OpenCode's built-in \`grep\` and \`glob\` tools (or \`bash\` with \`rg\` when needed). |

## Subagent fields

| Cursor | OpenCode |
| --- | --- |
| \`subagent_type: generalPurpose\` | \`pstack_delegate({ agent: "general" })\` (or \`readonly: true\` / \`agent: "explore"\` for read-only exploration). |
| \`poteto-agent\`, \`comment-sicko\` | Natively registered \`poteto-agent\` and \`comment-sicko\` subagents (\`pstack_delegate({ agent: "poteto-agent" })\` / \`pstack_delegate({ agent: "comment-sicko" })\`). Their default models stay synced with the \`feature, refactoring\` and \`judgment and prose\` roles. |
| \`ci-watcher\`, \`thermo-nuclear-code-quality-review\` | Natively registered \`cursor-team-kit\` subagents (\`pstack_delegate({ agent: "ci-watcher" })\` / \`pstack_delegate({ agent: "thermo-nuclear-code-quality-review" })\`). \`ci-watcher\` syncs with \`swarm workers\`; \`thermo-nuclear-code-quality-review\` syncs with \`judgment and prose\`. |
| The \`model:\` line in \`poteto-agent\`'s file | Holds an upstream Cursor slug. Never pass a Cursor slug to OpenCode APIs. Omit \`model\` to use \`poteto-agent\`'s synced role model, or pass \`role\` / an OpenCode \`providerID/modelID#variant\` spec to \`pstack_delegate\`. |
| \`readonly: true\` | \`pstack_delegate({ readonly: true })\`. Keeps MCP and read tools while denying \`edit\` permissions on the child session. Also tell the delegate not to mutate files via shell commands and verify \`git status\` afterward. |
| \`readonly: false\` | \`pstack_delegate({ readonly: false })\` (default). Keeps the session's MCP servers and edit permissions. |
| \`environment: "cloud"\` | \`pstack_delegate({ worktree: true })\` (or \`worktree: { branch: "<b>" }\` when \`cloud_base_branch\` is given). Creates an isolated git worktree via OpenCode's worktree API. |
| \`environment: "local"\` | Omit \`worktree\` (runs in the current workspace directory). |
| \`cloud_base_branch: <b>\` | Pass \`worktree: { branch: "<b>" }\` (or \`worktree: true, branch: "<b>"\`) to \`pstack_delegate\` and instruct the worker to base its changes on \`<b>\`. |
| \`run_in_background: true\` | Default behavior of \`pstack_delegate\` (\`background: true\`) and OpenCode's built-in \`subagent\`. Pass \`background: false\` only when you must block for the final result inline. |
| \`resume\` | \`pstack_delegate({ session_id: "<sessionID>" })\` or built-in \`subagent({ sessionID: "<sessionID>" })\`. |
| \`file_attachments\` | \`pstack_delegate({ files: ["path/a", "path/b"] })\` (and reference the paths in the prompt brief). |

Long-lived background processes started inside a subagent session (for example, a dev server or local preview server for \`control-ui\` or \`pr-review-canvas\`) should be launched with the \`shell\` tool's \`persistent: true\` option so they stay available after the subagent finishes and ignore \`timeout\`. The \`shell\` tool's foreground wait defaults to 2 minutes and caps at 10 minutes; with \`background: true\`, an optional explicit \`timeout\` stops the command. Clean up those processes when the task finishes.

## Models

| Cursor | OpenCode |
| --- | --- |
| \`claude-\`, \`grok-\`, \`gpt-\`, \`gemini-*\` Cursor slugs | Never send Cursor slugs to OpenCode APIs. OpenCode uses \`providerID/modelID\` or \`providerID/modelID#variant\` (for example \`anthropic/claude-opus-4-6#high\`). Pass \`role\` to \`pstack_delegate\` so the plugin resolves the configured OpenCode model automatically, or choose an enabled model reported by \`pstack_config({ action: "list_models" })\`. |
| \`auto\` or \`inherit-parent\` | \`inherit-parent\`. Runs the role on the parent session's model without overriding \`model\`. |
| The \`pstack-models.mdc\` rule, \`~/.cursor/rules/pstack-models.mdc\` | Managed natively by the \`@saltfishpr/opencode-pstack\` plugin via \`pstack_config\`, \`/setup-pstack\`, or OpenCode Desktop **Settings › pstack**. The static adapter summary lives in \`<pstack-runtime>\` or in pstack agent instructions and system prompt. The active 9-role table is synced into a \`<pstack-models>\` instruction entry for active pstack sessions. Call \`pstack_config({ action: "get" })\` for live values. Non-pstack sessions pay no token cost. |

## setup-pstack

In OpenCode, \`/setup-pstack\` configures the plugin's native model settings instead of writing \`~/.cursor/rules/pstack-models.mdc\`. Follow its steps with these changes:

- **Detect.** Call \`pstack_config({ action: "list_models" })\` to enumerate the server's real enabled models (\`providerID/modelID\` and their supported reasoning \`variants\`). Never write a model spec that is not returned by \`list_models\` (aside from \`inherit-parent\`).
- **Load current state.** Call \`pstack_config({ action: "get" })\` to read the current \`budget\`, \`roles\`, \`defaults\`, and any \`unavailableModels\`.
- **Budget & roles.** Use OpenCode's \`question\` tool to ask for the budget (\`large\`, \`medium\`, \`small\`) and any per-role or panel overrides. Call \`pstack_config({ action: "apply_budget", budget })\` to adjust reasoning variants along the ladder, or \`pstack_config({ action: "set", budget, roles })\` to save explicit role mappings.
- **Confirm.** Saving via \`pstack_config\` persists immediately and reloads \`poteto-agent\` / \`comment-sicko\`. Remind the user they can also edit these settings anytime in OpenCode Desktop under **Settings › pstack**.

## Paths

| Cursor | OpenCode |
| --- | --- |
| \`.cursor/skills/\`, \`~/.cursor/skills/\` | \`.opencode/skills/\`, \`~/.config/opencode/skills/\` (user/project skills with the same ID override bundled pstack skills). |
| \`~/.cursor/plugins/\`, \`.cursor-plugin/plugin.json\` | Bundled inside \`<pstack>/\` (exact path provided in \`<pstack-runtime>\`). |
| \`.cursor/rules/\`, \`.cursor/rules/*.mdc\`, always-applied rules | OpenCode does not read \`.mdc\` files automatically. Always-applied \`cursor-team-kit\` rules are bundled under \`<pstack>/cursor-team-kit/rules/\`; read them or copy them into \`AGENTS.md\` when the project wants them always applied. Model role configuration is handled natively via \`pstack_config\` / Desktop **Settings › pstack** (see Models). |
| \`https://github.com/cursor/plugins/blob/main/pstack/<path>\` | \`<pstack>/<path>\` when that file exists locally. Read the bundled copy instead of fetching it from the web; give the user the GitHub URL only when sharing an external link. |
| Transcripts in \`~/.cursor/projects/<slug>/agent-transcripts/\` | Call the native \`pstack_sessions\` tool. \`list\` returns current workspace/project sessions (direct child sessions with \`parent_session_id\`); \`read\` returns structured transcripts with tool calls, inputs, outputs, errors, and shell output. Omit \`session_id\` for the current session; page with \`offset\` / \`max_messages\`; bound output with \`max_part_chars\` / \`max_chars\`. It enforces strict workspace scoping. |

## Session transcripts

Use \`pstack_sessions\` to replace Cursor's transcript files:

- Current run: \`read({ action: "read" })\` with no \`session_id\`. Use \`older_offset\` / \`newer_offset\` to page.
- Delegated agents: use \`list({ action: "list", parent_session_id: "<session_id>" })\` to list direct child sessions, then \`read\` each child.
- History: \`list({ action: "list", days, search, limit })\` returns top-level sessions plus \`current_session_id\`; read candidates with bounded output and delegate bulk reading to subagents.

## Cursor-only features

OpenCode has no Cursor Automations, active Bugbot triggers, Cursor Cloud agent dashboard, or built-in Cursor PR tool. When a step requires one, output one line in your reply: \`Skipped in OpenCode: <step>. <reason>.\`, then continue to the next step. Do not stop, ask, or retry. If a later step needs a value the skipped step would have produced (such as a URL or key), leave a clear placeholder and name it in that line.

| Cursor | OpenCode |
| --- | --- |
| Cursor Automations (routines, \`update_state\` routine calls, \`api2.cursor.sh/automations\` webhooks, routine wakes, \`SendToUser\` secret requests, \`benny\`) | Skip with \`Skipped in OpenCode: <step>. <reason>.\` and continue. |
| Bugbot | Bugbot comments on a GitHub PR are ordinary review threads: triage them with \`gh\` as the skill instructs. Skip steps that actively trigger, wait for, or configure Bugbot when the PR has no Bugbot check or comment. |
| Cursor cloud agents | \`environment: "cloud"\` maps to \`pstack_delegate({ worktree: true })\` as in Subagent fields. Skip steps that require the Cursor Cloud dashboard or a remote Cursor Cloud VM. |
| Built-in PR tool | Use the forge CLI command named in the skill (such as \`gh pr create\`). That is not a skip, so emit no skip line. |
| Browser / UI verification | Use OpenCode's built-in \`browser\` tool (or the project's Playwright/verification harness) for real UI evidence. |
`;

function parseArgs(argv) {
  let source = DEFAULT_SOURCE;
  let teamKitSource;
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--source") {
      const next = argv[++i];
      if (!next) {
        console.error("Missing value for --source");
        process.exit(1);
      }
      source = next;
    } else if (arg.startsWith("--source=")) {
      source = arg.slice("--source=".length);
    } else if (arg === "--team-kit-source") {
      const next = argv[++i];
      if (!next) {
        console.error("Missing value for --team-kit-source");
        process.exit(1);
      }
      teamKitSource = next;
    } else if (arg.startsWith("--team-kit-source=")) {
      teamKitSource = arg.slice("--team-kit-source=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        `Usage: ${COMMAND} [--source <path>] [--team-kit-source <path>] [--check]\n` +
          `  --source defaults to ${DEFAULT_SOURCE}\n` +
          `  --team-kit-source defaults to the cursor-team-kit sibling of --source`,
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  const resolvedSource = resolvePath(source);
  return {
    source: resolvedSource,
    teamKitSource: resolvePath(teamKitSource ?? join(resolvedSource, "..", TEAM_KIT_DIR)),
    check,
  };
}

function toPosix(path) {
  return path.split(sep).join("/");
}

function isExcludedSkillPath(relPath) {
  if (relPath === "skills/statechart/scripts/test" || relPath.startsWith("skills/statechart/scripts/test/")) {
    return true;
  }
  if (relPath === "skills/poteto-mode/scripts/watch-pr/fakes.test-helper.ts") {
    return true;
  }
  if (relPath.startsWith("skills/poteto-mode/scripts/watch-pr/") && relPath.endsWith(".test.ts")) {
    return true;
  }
  return false;
}

function walk(dir, rootDir, shouldExclude = () => false) {
  const entries = readdirSync(dir).sort();
  return entries.flatMap((name) => {
    if (name === ".DS_Store" || name === "node_modules") return [];
    const fullPath = join(dir, name);
    const relPath = toPosix(relative(rootDir, fullPath));
    if (shouldExclude(relPath)) return [];
    return statSync(fullPath).isDirectory() ? walk(fullPath, rootDir, shouldExclude) : [fullPath];
  });
}

function readEntry(path) {
  return {
    bytes: readFileSync(path),
    executable: (statSync(path).mode & 0o111) !== 0,
  };
}

function resolveUpstreamTarget(sourceRoot, from, href) {
  const target = href.replace(/[#?].*/, "");
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined;
  const resolved = posix.join(posix.dirname(from), target).replace(/\/$/, "");
  return existsSync(join(sourceRoot, resolved)) ? resolved : undefined;
}

function hasPath(files, target) {
  return files.has(target) || [...files.keys()].some((key) => key.startsWith(`${target}/`));
}

function readSkillNames(dir) {
  return readdirSync(dir)
    .sort()
    .filter((name) => existsSync(join(dir, name, "SKILL.md")));
}

function main() {
  const { source, teamKitSource, check } = parseArgs(process.argv.slice(2));
  const skillsDir = join(source, "skills");
  const teamKitSkillsDir = join(teamKitSource, "skills");

  if (!existsSync(source) || !existsSync(skillsDir)) {
    console.error(`FAIL pstack source directory not found or missing skills/: ${source}`);
    process.exit(1);
  }
  if (!existsSync(teamKitSource) || !existsSync(teamKitSkillsDir)) {
    console.error(
      `FAIL cursor-team-kit source directory not found or missing skills/: ${teamKitSource}. ` +
        "Pass --team-kit-source <path-to-cursor-plugins/cursor-team-kit>.",
    );
    process.exit(1);
  }

  const pstackSkillNames = readSkillNames(skillsDir);
  const teamKitSkillNames = readSkillNames(teamKitSkillsDir);
  const duplicatedSkills = pstackSkillNames.filter((name) => teamKitSkillNames.includes(name));
  if (duplicatedSkills.length > 0) {
    console.error(`FAIL duplicate skill names across pstack and cursor-team-kit: ${duplicatedSkills.join(", ")}`);
    process.exit(1);
  }

  const skillSpecs = [
    ...pstackSkillNames.map((name) => ({ name, sourceRoot: source, outPrefix: "" })),
    ...teamKitSkillNames.map((name) => ({ name, sourceRoot: teamKitSource, outPrefix: `${TEAM_KIT_DIR}/` })),
  ];
  const skillNames = skillSpecs.map(({ name }) => name);

  function classify(spec) {
    const dir = join(spec.sourceRoot, "skills", spec.name);
    const others = skillNames.filter((name) => name !== spec.name).join("|");
    const route = new RegExp(`the \\*\\*(?<bold>${others})\\*\\* skill|\`/(?<command>${others})\``, "g");
    const linksToSkill = (line, name) => line.includes(`(../${name}/`);
    const namesBareSkill = (line) =>
      [...line.matchAll(route)].some(({ groups }) => !linksToSkill(line, groups.bold ?? groups.command));

    const usesCursorNames = new Set();
    for (const filePath of walk(dir, spec.sourceRoot, isExcludedSkillPath).filter((p) => p.endsWith(".md"))) {
      const text = readFileSync(filePath, "utf8");
      for (const term of TERMS) {
        if (term.re.test(text)) usesCursorNames.add(term.key);
      }
      if (text.split("\n").some(namesBareSkill)) usesCursorNames.add(ROUTE_KEY);
    }

    const skillText = readFileSync(join(dir, "SKILL.md"), "utf8");
    const wrap = usesCursorNames.size > 0 && /^# /m.test(skillText);
    return { usesCursorNames, wrap };
  }

  const classes = new Map(skillSpecs.map((spec) => [spec.name, classify(spec)]));
  const problems = [];
  const users = new Map();

  for (const spec of skillSpecs) {
    const skill = spec.name;
    const { usesCursorNames, wrap } = classes.get(skill);
    if (usesCursorNames.size > 0 && !wrap) {
      problems.push(`${spec.outPrefix}skills/${skill}/SKILL.md uses Cursor names but has no H1`);
    }
    for (const key of usesCursorNames) {
      users.set(key, [...(users.get(key) ?? []), skill]);
    }
    const frontmatter =
      readFileSync(join(spec.sourceRoot, "skills", skill, "SKILL.md"), "utf8").match(/^---\n([\s\S]*?)\n---/)?.[1] ??
      "";
    const name = frontmatter
      .match(/^name:(.*)$/m)?.[1]
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2");
    if (name !== skill) {
      problems.push(
        `${spec.outPrefix}skills/${skill}/SKILL.md has name ${JSON.stringify(name ?? "")}, not its folder name ${skill}`,
      );
    }
    if (!SKILL_NAME.test(skill) || skill.length > 64) {
      problems.push(`${spec.outPrefix}skills/${skill} is not lowercase words joined by hyphens, at most 64 characters`);
    }
  }

  for (const [key, using] of users) {
    if (!OPENCODE_ADAPTER.includes(key)) {
      problems.push(`OpenCode adapter has no row for ${key}, used by ${using.join(", ")}`);
    }
  }

  for (const problem of problems) console.log(`FAIL ${problem}`);
  if (problems.length > 0) process.exit(1);

  const files = new Map();
  const origins = new Map();
  const addFile = (outRelPath, fullPath, origin) => {
    files.set(outRelPath, readEntry(fullPath));
    origins.set(outRelPath, origin);
  };

  for (const spec of skillSpecs) {
    const dir = join(spec.sourceRoot, "skills", spec.name);
    for (const fullPath of walk(dir, spec.sourceRoot, isExcludedSkillPath)) {
      const sourceRelPath = toPosix(relative(spec.sourceRoot, fullPath));
      const outRelPath = `${spec.outPrefix}${sourceRelPath}`;
      addFile(outRelPath, fullPath, {
        sourceRoot: spec.sourceRoot,
        relPath: sourceRelPath,
        outPrefix: spec.outPrefix,
        upstreamDir: spec.outPrefix === "" ? "pstack" : TEAM_KIT_DIR,
      });
    }
  }

  for (const agentPath of AGENTS) {
    const fullPath = join(source, agentPath);
    if (!existsSync(fullPath)) {
      console.error(`FAIL missing required upstream agent file: ${fullPath}`);
      process.exit(1);
    }
    addFile(agentPath, fullPath, {
      sourceRoot: source,
      relPath: agentPath,
      outPrefix: "",
      upstreamDir: "pstack",
    });
  }

  for (const agentPath of TEAM_KIT_AGENTS) {
    const fullPath = join(teamKitSource, agentPath);
    if (!existsSync(fullPath)) {
      console.error(`FAIL missing required cursor-team-kit agent file: ${fullPath}`);
      process.exit(1);
    }
    const outRelPath = `${TEAM_KIT_DIR}/${agentPath}`;
    addFile(outRelPath, fullPath, {
      sourceRoot: teamKitSource,
      relPath: agentPath,
      outPrefix: `${TEAM_KIT_DIR}/`,
      upstreamDir: TEAM_KIT_DIR,
    });
  }

  const guideFullDir = join(source, GUIDE_DIR);
  if (!existsSync(guideFullDir)) {
    console.error(`FAIL missing upstream guide directory: ${guideFullDir}`);
    process.exit(1);
  }
  for (const name of readdirSync(guideFullDir).sort()) {
    if (!name.endsWith(".md")) continue;
    const fullPath = join(guideFullDir, name);
    if (statSync(fullPath).isFile()) {
      const relPath = `${GUIDE_DIR}/${name}`;
      addFile(relPath, fullPath, {
        sourceRoot: source,
        relPath,
        outPrefix: "",
        upstreamDir: "pstack",
      });
    }
  }

  for (const topFile of TOP_LEVEL_FILES) {
    const fullPath = join(source, topFile);
    if (!existsSync(fullPath)) {
      console.error(`FAIL missing required upstream file: ${fullPath}`);
      process.exit(1);
    }
    addFile(topFile, fullPath, {
      sourceRoot: source,
      relPath: topFile,
      outPrefix: "",
      upstreamDir: "pstack",
    });
  }

  const teamKitRulesDir = join(teamKitSource, "rules");
  if (!existsSync(teamKitRulesDir)) {
    console.error(`FAIL missing cursor-team-kit rules directory: ${teamKitRulesDir}`);
    process.exit(1);
  }
  for (const fullPath of walk(teamKitRulesDir, teamKitSource)) {
    const sourceRelPath = toPosix(relative(teamKitSource, fullPath));
    const outRelPath = `${TEAM_KIT_DIR}/${sourceRelPath}`;
    addFile(outRelPath, fullPath, {
      sourceRoot: teamKitSource,
      relPath: sourceRelPath,
      outPrefix: `${TEAM_KIT_DIR}/`,
      upstreamDir: TEAM_KIT_DIR,
    });
  }

  for (const topFile of TEAM_KIT_TOP_LEVEL_FILES) {
    const fullPath = join(teamKitSource, topFile);
    if (!existsSync(fullPath)) {
      console.error(`FAIL missing required cursor-team-kit file: ${fullPath}`);
      process.exit(1);
    }
    const outRelPath = `${TEAM_KIT_DIR}/${topFile}`;
    addFile(outRelPath, fullPath, {
      sourceRoot: teamKitSource,
      relPath: topFile,
      outPrefix: `${TEAM_KIT_DIR}/`,
      upstreamDir: TEAM_KIT_DIR,
    });
  }

  files.set(ADAPTER_PATH, { bytes: Buffer.from(OPENCODE_ADAPTER, "utf8"), executable: false });

  for (const spec of skillSpecs) {
    const { wrap } = classes.get(spec.name);
    if (!wrap) continue;
    const relPath = `${spec.outPrefix}skills/${spec.name}/SKILL.md`;
    const entry = files.get(relPath);
    const adapterRel = posix.relative(posix.dirname(relPath), ADAPTER_PATH);
    const adapterLine =
      `In OpenCode, read [the OpenCode adapter](${adapterRel}) once per session before you follow this skill. ` +
      "It maps the Cursor names in pstack skills to OpenCode.";
    const text = entry.bytes.toString("utf8");
    entry.bytes = Buffer.from(text.replace(/^(# .*)\n+/m, `$1\n\n${adapterLine}\n\n`), "utf8");
  }

  for (const [relPath, entry] of files) {
    if (!relPath.endsWith(".md")) continue;
    const origin = origins.get(relPath);
    if (origin === undefined) continue;
    const text = entry.bytes.toString("utf8").replace(LINK, (link, href) => {
      const target = resolveUpstreamTarget(origin.sourceRoot, origin.relPath, href);
      if (!target || target.split("/")[0] === ".." || hasPath(files, `${origin.outPrefix}${target}`)) return link;
      const kind = statSync(join(origin.sourceRoot, target)).isDirectory() ? "tree" : "blob";
      const suffix = href.slice(href.search(/[#?]|$/));
      return `](${GITHUB}/${kind}/main/${origin.upstreamDir}/${target}${suffix})`;
    });
    entry.bytes = Buffer.from(text, "utf8");
  }

  const dangling = [];
  for (const [relPath, entry] of files) {
    if (!relPath.endsWith(".md")) continue;
    const origin = origins.get(relPath);
    if (origin === undefined) continue;
    for (const [, href] of entry.bytes.toString("utf8").matchAll(LINK)) {
      const target = resolveUpstreamTarget(origin.sourceRoot, origin.relPath, href);
      if (target && !hasPath(files, `${origin.outPrefix}${target}`)) {
        dangling.push(`pstack/${relPath} links to ${href}, which is not in the synced tree`);
      }
    }
  }

  for (const link of dangling) console.log(`FAIL ${link}`);
  if (dangling.length > 0) process.exit(1);

  if (check) {
    const onDisk = new Map(
      existsSync(OUT) ? walk(OUT, OUT).map((fullPath) => [toPosix(relative(OUT, fullPath)), readEntry(fullPath)]) : [],
    );
    const drifted = [...new Set([...files.keys(), ...onDisk.keys()])].sort().filter((relPath) => {
      const want = files.get(relPath);
      const have = onDisk.get(relPath);
      return !want || !have || !want.bytes.equals(have.bytes) || want.executable !== have.executable;
    });
    for (const relPath of drifted.slice(0, 20)) console.log(`pstack/${relPath}`);
    if (drifted.length > 0) {
      console.log(`pstack is out of date (${drifted.length} drifted files). Run \`${COMMAND} --source ${source}\`.`);
      process.exit(1);
    }
    const wrapped = [...classes.values()].filter(({ wrap }) => wrap).length;
    console.log(
      `pstack is up to date (${skillSpecs.length} skills: ${pstackSkillNames.length} pstack + ${teamKitSkillNames.length} cursor-team-kit, ${wrapped} wrapped SKILL.md files, ${files.size} total files).`,
    );
    return;
  }

  rmSync(OUT, { recursive: true, force: true });
  for (const [relPath, { bytes, executable }] of files) {
    const dest = join(OUT, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    chmodSync(dest, executable ? 0o755 : 0o644);
  }

  const wrapped = [...classes.values()].filter(({ wrap }) => wrap).length;
  const executables = [...files.entries()].filter(([, entry]) => entry.executable).map(([p]) => p);
  console.log(
    `Synced ${skillSpecs.length} skills (${pstackSkillNames.length} pstack + ${teamKitSkillNames.length} cursor-team-kit; ${wrapped} SKILL.md files with OpenCode adapter line, ${files.size} total files, ${executables.length} executables).`,
  );
}

main();
