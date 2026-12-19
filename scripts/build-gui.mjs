#!/usr/bin/env node
/**
 * Bundles a package's GUI source into gui/<entry> as CommonJS, syncs
 * gui/plugin.toml version with package.json, and checks the plugin folder
 * against OpenCode Desktop packaging limits.
 *
 * Usage (from a package directory):
 *   node ../../scripts/build-gui.mjs [--watch]
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import * as esbuild from "esbuild";

const SOURCE_ENTRY = "gui/init.ts";
const EXTERNALS = ["@opencode/plugin", "@opencode/ui", "@rune/ui", "@rune/signal"];

// Limits enforced by opencode-plugin-runtime/src/sources.rs.
const MAX_WALK_DEPTH = 16;
const MAX_PLUGIN_FILES = 512;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

// opencode-plugin-runtime's verify_module_half checks `module.exports.__half` directly.
// Unwrap `export default plugin.defineWindow(...)` if esbuild emitted a CJS default wrapper.
const CJS_HALF_UNWRAP_FOOTER =
  'if (module.exports && typeof module.exports === "object" && !module.exports.__half && module.exports.default && module.exports.default.__half) { module.exports = module.exports.default; }';

const VALID_ENTRY = /^[A-Za-z0-9_./-]+\.js$/;

main().catch((cause) => {
  console.error(cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
});

async function main() {
  const args = process.argv.slice(2);
  const unsupported = args.find((arg) => arg !== "--watch" && arg !== "-w");
  if (unsupported !== undefined) {
    throw new Error(`Unknown argument: ${unsupported}`);
  }
  const watch = args.length > 0;

  const cwd = resolve(process.cwd());
  const guiDir = join(cwd, "gui");
  const manifestPath = join(guiDir, "plugin.toml");
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing ${manifestPath}`);
  }

  const entry = syncManifest(manifestPath, join(cwd, "package.json"));
  const sourceEntry = join(cwd, SOURCE_ENTRY);
  if (!existsSync(sourceEntry)) {
    throw new Error(`Missing GUI source ${sourceEntry}`);
  }
  const outfile = join(guiDir, entry);
  const options = buildOptions(cwd, sourceEntry, outfile);

  if (!watch) {
    await esbuild.build(options);
    reportBundle(cwd, guiDir, entry, "Built");
    return;
  }

  const context = await esbuild.context({
    ...options,
    plugins: [
      {
        name: "opencode-gui-validate",
        setup(build) {
          build.onEnd((result) => {
            if (result.errors.length > 0) return;
            try {
              reportBundle(cwd, guiDir, entry, "[watch] Built");
            } catch (cause) {
              console.error(`[watch] Validation failed: ${cause instanceof Error ? cause.message : String(cause)}`);
            }
          });
        },
      },
    ],
  });
  await context.watch();
  console.log(`[watch] Watching ${relative(cwd, sourceEntry)}...`);

  const shutdown = async () => {
    await context.dispose();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

/**
 * Updates the top-level `version` field from package.json and reads the
 * top-level `entry` field. Other manifest fields are owned by the host schema.
 */
function syncManifest(manifestPath, pkgPath) {
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  if (typeof pkg.version !== "string" || pkg.version.trim() === "") {
    throw new Error("package.json: missing version");
  }
  const version = pkg.version.trim();
  const raw = readFileSync(manifestPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  let entry = "init.js";
  let synced = false;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("[")) break;
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    if (/^version\s*=/.test(trimmed)) {
      const match = /^(\s*version\s*=\s*)"(?:[^"\\]|\\.)*"(.*)$/.exec(lines[i]);
      if (match === null) {
        throw new Error("gui/plugin.toml: unsupported `version` value");
      }
      lines[i] = `${match[1]}${JSON.stringify(version)}${match[2]}`;
      synced = true;
    } else if (/^entry\s*=/.test(trimmed)) {
      const match = /^\s*entry\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(lines[i]);
      if (match === null) {
        throw new Error("gui/plugin.toml: unsupported `entry` value");
      }
      entry = match[1].replace(/\\(["\\])/g, "$1");
    }
  }

  if (!synced) {
    throw new Error("gui/plugin.toml: missing top-level `version`");
  }
  if (entry.includes("..") || entry.startsWith("/") || !VALID_ENTRY.test(entry)) {
    throw new Error(
      `gui/plugin.toml: \`entry\` must be a relative .js path inside gui/ (got ${JSON.stringify(entry)})`,
    );
  }

  const next = lines.join(eol);
  if (next !== raw) {
    writeFileSync(manifestPath, next);
  }
  return entry;
}

function buildOptions(cwd, entryPoint, outfile) {
  return {
    absWorkingDir: cwd,
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    format: "cjs",
    target: "es2021",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["import", "require", "default"],
    external: EXTERNALS,
    jsx: "transform",
    jsxFactory: "__rune_jsx",
    jsxFragment: "__rune_frag",
    footer: { js: CJS_HALF_UNWRAP_FOOTER },
    logLevel: "warning",
  };
}

function reportBundle(cwd, guiDir, entry, label) {
  const summary = validateBundle(guiDir, entry);
  console.log(
    `${label} ${relative(cwd, guiDir) || guiDir} (${summary.fileCount} files, ${formatKiB(summary.totalBytes)})`,
  );
}

function validateBundle(outDir, entry) {
  const entryPath = join(outDir, entry);
  if (!existsSync(entryPath) || !statSync(entryPath).isFile()) {
    throw new Error(`Validation failed: missing built entry ${entryPath}`);
  }

  const canonRoot = realpathSync(outDir);
  const rootPrefix = canonRoot.endsWith(sep) ? canonRoot : `${canonRoot}${sep}`;
  let fileCount = 0;
  let totalBytes = 0;

  function walk(dir, depth) {
    if (depth > MAX_WALK_DEPTH) {
      throw new Error(`Validation failed: directory depth exceeds ${MAX_WALK_DEPTH} at ${dir}`);
    }
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, dirent.name);
      if (lstatSync(fullPath).isSymbolicLink()) {
        let target;
        try {
          target = realpathSync(fullPath);
        } catch {
          throw new Error(`Validation failed: dangling symlink ${fullPath}`);
        }
        if (target !== canonRoot && !target.startsWith(rootPrefix)) {
          throw new Error(`Validation failed: symlink escapes plugin folder: ${fullPath} -> ${target}`);
        }
      }

      const st = statSync(fullPath);
      if (st.isDirectory()) {
        walk(fullPath, depth + 1);
        continue;
      }
      if (!st.isFile()) continue;

      fileCount += 1;
      if (fileCount > MAX_PLUGIN_FILES) {
        throw new Error(`Validation failed: plugin folder exceeds ${MAX_PLUGIN_FILES} files`);
      }
      if (st.size > MAX_FILE_BYTES) {
        throw new Error(`Validation failed: ${relative(outDir, fullPath)} (${formatKiB(st.size)}) exceeds 2 MiB limit`);
      }
      totalBytes += st.size;
      if (totalBytes > MAX_TOTAL_BYTES) {
        throw new Error(`Validation failed: total bundle size (${formatKiB(totalBytes)}) exceeds 16 MiB limit`);
      }
    }
  }

  walk(outDir, 0);
  return { fileCount, totalBytes };
}

function formatKiB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}
