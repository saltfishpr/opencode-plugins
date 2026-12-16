import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { logWarn } from "./log.js";

export interface BundledSkill {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly disableModelInvocation: boolean;
  readonly autoinvoke: boolean;
  readonly isPrinciple: boolean;
  readonly path: string;
  readonly dir: string;
  readonly content: string;
}

export interface BundledAgent {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly path: string;
  readonly content: string;
}

export interface PstackCatalog {
  readonly root: string;
  readonly teamKitRoot: string;
  readonly upstreamVersion: string;
  readonly skills: readonly BundledSkill[];
  readonly skillIds: ReadonlySet<string>;
  readonly workflowSkills: readonly BundledSkill[];
  readonly principleSkills: readonly BundledSkill[];
  readonly agents: {
    readonly potetoAgent: BundledAgent;
    readonly commentSicko: BundledAgent;
    readonly ciWatcher: BundledAgent;
    readonly thermoNuclearCodeQualityReview: BundledAgent;
  };
  readonly harnessDocPath: string;
  readonly harnessDoc: string;
}

interface ParsedFrontmatter {
  readonly data: Record<string, string | boolean>;
  readonly body: string;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1).replace(/\\(["\\nrt])/g, (_match, ch: string) => {
        switch (ch) {
          case "n":
            return "\n";
          case "r":
            return "\r";
          case "t":
            return "\t";
          default:
            return ch;
        }
      });
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

/**
 * Parses YAML frontmatter used in bundled pstack markdown files.
 * Supports single-line scalars, booleans, quoted strings, and folded/literal blocks (`>`, `>-`, `|`, `|-`).
 */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (match === null) {
    return { data: {}, body: raw };
  }

  const header = match[1] ?? "";
  const body = match[2] ?? "";
  const lines = header.split(/\r?\n/);
  const data: Record<string, string | boolean> = {};

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0 || line.trim().startsWith("#")) {
      i += 1;
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv === null) {
      i += 1;
      continue;
    }

    const key = kv[1]!;
    const rawValue = kv[2]!.trim();

    if (rawValue === ">" || rawValue === ">-" || rawValue === "|" || rawValue === "|-") {
      const folded = rawValue.startsWith(">");
      const blockLines: string[] = [];
      let baseIndent: number | undefined;
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i]!;
        if (nextLine.trim().length === 0) {
          blockLines.push("");
          i += 1;
          continue;
        }
        const indentMatch = /^(\s+)/.exec(nextLine);
        if (indentMatch === null) break;
        const indent = indentMatch[1]!.length;
        if (baseIndent === undefined) baseIndent = indent;
        blockLines.push(nextLine.slice(Math.min(indent, baseIndent)));
        i += 1;
      }
      const joined = folded ? foldYamlLines(blockLines) : blockLines.join("\n");
      data[key] = joined.trim();
      continue;
    }

    if (rawValue === "true") {
      data[key] = true;
    } else if (rawValue === "false") {
      data[key] = false;
    } else {
      data[key] = unquoteYamlScalar(rawValue);
    }
    i += 1;
  }

  return { data, body };
}

function foldYamlLines(lines: readonly string[]): string {
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.trim().length === 0) {
      if (current.length > 0) {
        paragraphs.push(current.join(" "));
        current = [];
      }
    } else {
      current.push(line.trim());
    }
  }
  if (current.length > 0) paragraphs.push(current.join(" "));
  return paragraphs.join("\n\n");
}

function readOptionalText(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8");
  } catch (error) {
    logWarn(`could not read bundled file ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    return "";
  }
}

function readUpstreamVersion(pstackRoot: string): string {
  const pluginJsonPath = path.join(pstackRoot, "plugin.json");
  try {
    const parsed = JSON.parse(readFileSync(pluginJsonPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch (error) {
    logWarn(`could not read ${pluginJsonPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return "unknown";
}

function loadBundledSkills(pstackRoot: string): BundledSkill[] {
  const skillDirs = [path.join(pstackRoot, "skills"), path.join(pstackRoot, "cursor-team-kit", "skills")];
  const skills: BundledSkill[] = [];
  const seen = new Set<string>();

  for (const skillsDir of skillDirs) {
    let entries: string[];
    try {
      entries = readdirSync(skillsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
    } catch (error) {
      logWarn(
        `could not list bundled skills in ${skillsDir}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }

    for (const id of entries) {
      if (seen.has(id)) {
        logWarn(`skipped duplicate bundled skill ${id} in ${skillsDir}`);
        continue;
      }
      const dir = path.join(skillsDir, id);
      const skillPath = path.join(dir, "SKILL.md");
      let raw: string;
      try {
        raw = readFileSync(skillPath, "utf8");
      } catch {
        continue;
      }

      const { data, body } = parseFrontmatter(raw);
      const name = typeof data.name === "string" && data.name.length > 0 ? data.name : id;
      const description =
        typeof data.description === "string" && data.description.length > 0 ? data.description : undefined;
      const disableModelInvocation = data["disable-model-invocation"] === true;
      const isPrinciple = id.startsWith("principle-");
      seen.add(id);

      skills.push({
        id,
        name,
        description,
        disableModelInvocation,
        autoinvoke: !disableModelInvocation,
        isPrinciple,
        path: skillPath,
        dir,
        content: body.trimStart(),
      });
    }
  }

  return skills.sort((a, b) => a.id.localeCompare(b.id));
}

function loadBundledAgent(pstackRoot: string, id: string, fileName: string): BundledAgent {
  const agentPath = path.join(pstackRoot, "agents", fileName);
  const raw = readOptionalText(agentPath);
  const { data, body } = parseFrontmatter(raw);
  const name = typeof data.name === "string" && data.name.length > 0 ? data.name : id;
  const description =
    typeof data.description === "string" && data.description.length > 0 ? data.description : undefined;
  return {
    id,
    name,
    description,
    path: agentPath,
    content: body.trim(),
  };
}

let cachedCatalog: PstackCatalog | undefined;

export function resolvePstackRoot(): string {
  return fileURLToPath(new URL("../pstack", import.meta.url));
}

export function loadPstackCatalog(): PstackCatalog {
  if (cachedCatalog !== undefined) return cachedCatalog;

  const root = resolvePstackRoot();
  const teamKitRoot = path.join(root, "cursor-team-kit");
  const upstreamVersion = readUpstreamVersion(root);
  const skills = loadBundledSkills(root);
  const skillIds = new Set(skills.map((skill) => skill.id));
  const workflowSkills = skills.filter((skill) => !skill.isPrinciple);
  const principleSkills = skills.filter((skill) => skill.isPrinciple);
  const harnessDocPath = path.join(root, "docs", "harness", "opencode.md");
  const harnessDoc = readOptionalText(harnessDocPath).trim();

  cachedCatalog = {
    root,
    teamKitRoot,
    upstreamVersion,
    skills,
    skillIds,
    workflowSkills,
    principleSkills,
    agents: {
      potetoAgent: loadBundledAgent(root, "poteto-agent", "poteto-agent.md"),
      commentSicko: loadBundledAgent(root, "comment-sicko", "comment-sicko.md"),
      ciWatcher: loadBundledAgent(teamKitRoot, "ci-watcher", "ci-watcher.md"),
      thermoNuclearCodeQualityReview: loadBundledAgent(
        teamKitRoot,
        "thermo-nuclear-code-quality-review",
        "thermo-nuclear-code-quality-review.md",
      ),
    },
    harnessDocPath,
    harnessDoc,
  };

  return cachedCatalog;
}
