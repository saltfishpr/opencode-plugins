import { cpSync, existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gui, type GuiHost, type GuiHostOptions } from "opencode-drive";

import { assert, DESKTOP_BIN, REPO_ROOT, RUNE_WRAPPER_BIN } from "./workspace.js";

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
