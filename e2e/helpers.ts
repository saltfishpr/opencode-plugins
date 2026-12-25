import { cpSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gui, type GuiHost, type GuiHostOptions } from "opencode-drive";

export function findRepoRoot(): string {
  if (process.env.OPENCODE_PLUGINS_REPO) {
    return resolve(process.env.OPENCODE_PLUGINS_REPO);
  }
  let dir = process.cwd();
  while (true) {
    if (existsSync(resolve(dir, "pnpm-workspace.yaml")) && existsSync(resolve(dir, "e2e/package.json"))) {
      return dir;
    }
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Could not locate repository root from cwd=${process.cwd()}`);
}

export const REPO_ROOT = findRepoRoot();
export const DESKTOP_BIN = process.env.OPENCODE_DESKTOP_BIN ?? "/Applications/OpenCode.app/Contents/MacOS/OpenCode";
export const CLI_BIN = process.env.OPENCODE_CLI_BIN ?? "/Applications/OpenCode.app/Contents/Resources/opencode-cli";
export const RUNE_WRAPPER_BIN = resolve(REPO_ROOT, "e2e/rune-with-plugins.sh");

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`E2E assertion failed: ${message}`);
  }
}

/**
 * Creates a server-only local plugin wrapper exporting only `.` (omitting `./gui-experimental`)
 * so headless Desktop never blocks startup on a third-party GUI capability approval modal when
 * the GUI half is loaded through `--plugin-dir` (Dev tier) or omitted intentionally.
 */
export function makeServerOnlyShim(name: string, realEntryPath: string): string {
  const dir = join(tmpdir(), "opencode-drive-server-shims", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: `e2e-shim-${name}`, version: "0.0.0", type: "module", exports: { ".": "./index.ts" } }, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, "index.ts"),
    `export { default } from ${JSON.stringify(pathToFileURL(realEntryPath).href)};\n`,
  );
  return dir;
}

/**
 * Resolves a `--plugin-dir` folder containing built GUI plugins from `packages/<name>/gui`.
 * Single plugin passes `<pkg>/gui` directly; multiple plugins stage into a clean temp folder.
 */
export function stageGuiPluginDir(pluginNames: readonly string[]): string {
  assert(pluginNames.length > 0, "stageGuiPluginDir requires at least one plugin name");
  const resolved = pluginNames.map((name) => {
    const guiDir = resolve(REPO_ROOT, "packages", name, "gui");
    const manifest = join(guiDir, "plugin.toml");
    const entry = join(guiDir, "init.js");
    assert(existsSync(manifest), `Missing GUI manifest: ${manifest}`);
    assert(existsSync(entry), `Missing built GUI bundle: ${entry} (run pnpm --filter ${name} build first)`);
    return { name, guiDir: realpathSync(guiDir) };
  });

  if (resolved.length === 1) {
    return resolved[0]!.guiDir;
  }

  const stageRoot = join(tmpdir(), "opencode-drive-gui-plugins", pluginNames.join("_"));
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(stageRoot, { recursive: true });
  for (const item of resolved) {
    cpSync(item.guiDir, join(stageRoot, item.name), { recursive: true });
  }
  return stageRoot;
}

/**
 * Creates an opencode-drive `gui()` host that mounts workspace Psychoscript GUI plugins
 * via Desktop's `--plugin-dir` (Dev tier, zero trust modal).
 */
export function guiWithPlugins(
  pluginNames: readonly string[],
  options: Omit<GuiHostOptions, "binary" | "checkout"> & { readonly open: "manual" },
): GuiHost<{ readonly open: "manual" }>;
export function guiWithPlugins(
  pluginNames: readonly string[],
  options?: Omit<GuiHostOptions, "binary" | "checkout">,
): GuiHost;
export function guiWithPlugins(
  pluginNames: readonly string[],
  options?: Omit<GuiHostOptions, "binary" | "checkout">,
): GuiHost<{ readonly open: "manual" }> | GuiHost {
  const pluginDir = stageGuiPluginDir(pluginNames);
  return gui({
    ...options,
    binary: RUNE_WRAPPER_BIN,
    env: {
      OPENCODE_DESKTOP_BIN: DESKTOP_BIN,
      OPENCODE_DRIVE_PLUGIN_DIR: pluginDir,
      ...options?.env,
    },
  });
}
