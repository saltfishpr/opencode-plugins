import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function findRepoRoot(): string {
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
