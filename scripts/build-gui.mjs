#!/usr/bin/env node
/**
 * Unified Psychoscript GUI plugin bundler for OpenCode v2.6.0+.
 *
 * Usage (from a package directory):
 *   node ../../scripts/build-gui.mjs [--watch] [--entry <file>] [--app <file>] [--out <dir>]
 *
 * Bundles the package's GUI TypeScript/JavaScript entry into pure CommonJS under dist/gui/,
 * copies plugin.toml, locales/**\/*.json, and icons/*.svg, and enforces OpenCode Desktop's
 * plugin-runtime packaging limits (sources.rs & plugin.schema.json).
 */
import {
  existsSync,
  watch as fsWatch,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import * as esbuild from "esbuild";

const EXTERNALS = ["@opencode/plugin", "@opencode/ui", "@rune/ui", "@rune/signal"];
const DEFAULT_ENTRIES = [
  "src/gui/init.ts",
  "src/gui/init.tsx",
  "src/gui/init.js",
  "src/gui.ts",
  "src/gui.tsx",
  "src/gui.js",
];
const DEFAULT_APP_ENTRIES = ["src/gui/app.ts", "src/gui/app.tsx", "src/gui/app.js", "src/app.ts", "src/app.js"];

// Limits enforced by opencode-plugin-runtime/src/sources.rs.
const MAX_WALK_DEPTH = 16;
const MAX_PLUGIN_FILES = 512;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

// opencode-plugin-runtime's verify_module_half checks `module.exports.__half` directly.
// Unwrap `export default plugin.defineWindow(...)` if esbuild emitted a CJS default wrapper.
const CJS_HALF_UNWRAP_FOOTER =
  'if (module.exports && typeof module.exports === "object" && !module.exports.__half && module.exports.default && module.exports.default.__half) { module.exports = module.exports.default; }';

const VALID_ID = /^[a-z][a-z0-9-]{0,63}$/;
const VALID_CONTRACT = /^\d+\.\d+$/;
const VALID_JS_REL_PATH = /^[A-Za-z0-9_./-]+\.js$/;

main().catch((cause) => {
  console.error(cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
});

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  const outDir = resolve(cwd, options.out ?? "dist/gui");
  const manifestPath = join(cwd, "plugin.toml");

  if (!existsSync(manifestPath)) {
    throw new Error(`Missing plugin.toml in ${cwd}`);
  }

  const manifest = readManifest(manifestPath);
  const entrySource = resolveSourceEntry(cwd, options.entry, DEFAULT_ENTRIES, "GUI window");
  const appSource =
    options.app !== undefined
      ? resolveSourceEntry(cwd, options.app, DEFAULT_APP_ENTRIES, "GUI app")
      : manifest.app !== undefined
        ? resolveSourceEntry(cwd, undefined, DEFAULT_APP_ENTRIES, "GUI app")
        : undefined;

  if (appSource !== undefined && manifest.app === undefined) {
    throw new Error(`--app was provided (${appSource}) but plugin.toml does not declare an \`app = "*.js"\` field`);
  }

  const targets = [{ src: entrySource, out: join(outDir, manifest.entry) }];
  if (appSource !== undefined && manifest.app !== undefined) {
    targets.push({ src: appSource, out: join(outDir, manifest.app) });
  }

  if (!options.watch) {
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    syncAssets(cwd, outDir, manifest, false);

    for (const target of targets) {
      await esbuild.build(buildOptions(cwd, target.src, target.out));
    }
    const summary = validateBundle(outDir, manifest);
    console.log(
      `Built ${relative(cwd, outDir) || outDir} (${summary.fileCount} files, ${formatKiB(summary.totalBytes)})`,
    );
    return;
  }

  mkdirSync(outDir, { recursive: true });
  syncAssets(cwd, outDir, manifest, true);

  const builtTargets = new Set();
  const contexts = [];
  for (const target of targets) {
    const validatePlugin = {
      name: "opencode-gui-validate",
      setup(build) {
        build.onEnd((result) => {
          if (result.errors.length > 0) return;
          builtTargets.add(target.out);
          if (builtTargets.size < targets.length) return;
          try {
            const currentManifest = readManifest(manifestPath);
            const summary = validateBundle(outDir, currentManifest);
            console.log(
              `[watch] Built ${relative(cwd, outDir) || outDir} (${summary.fileCount} files, ${formatKiB(summary.totalBytes)})`,
            );
          } catch (cause) {
            console.error(`[watch] Validation failed: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
        });
      },
    };
    const ctx = await esbuild.context(buildOptions(cwd, target.src, target.out, [validatePlugin]));
    contexts.push(ctx);
  }
  await Promise.all(contexts.map((ctx) => ctx.watch()));

  const assetWatchers = watchAssets(cwd, outDir, manifestPath);
  console.log(`[watch] Watching ${relative(cwd, entrySource)} and assets...`);

  const shutdown = async () => {
    for (const watcher of assetWatchers) watcher.close();
    await Promise.all(contexts.map((ctx) => ctx.dispose()));
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

function parseArgs(argv) {
  const parsed = { watch: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--watch" || arg === "-w") parsed.watch = true;
    else if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--cwd") parsed.cwd = valueOf(argv, ++i, arg);
    else if (arg === "--entry") parsed.entry = valueOf(argv, ++i, arg);
    else if (arg === "--app") parsed.app = valueOf(argv, ++i, arg);
    else if (arg === "--out") parsed.out = valueOf(argv, ++i, arg);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

function valueOf(argv, index, name) {
  const value = argv[index];
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

function printHelp() {
  console.log(`Usage: node scripts/build-gui.mjs [options]

Bundles an OpenCode v2.6.0 Psychoscript GUI plugin into dist/gui/.

Options:
  --watch, -w      Rebuild automatically when sources or assets change
  --entry <file>   Override window-half entry (default: src/gui/init.{ts,tsx,js} or src/gui.{ts,tsx,js})
  --app <file>     Override app-half entry (when plugin.toml declares \`app\`)
  --out <dir>      Output directory (default: dist/gui)
  --cwd <dir>      Plugin package directory (default: current working directory)
  --help, -h       Show this help
`);
}

function buildOptions(cwd, entryPoint, outfile, plugins = []) {
  return {
    absWorkingDir: cwd,
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    format: "cjs",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["import", "require", "default"],
    external: EXTERNALS,
    jsx: "transform",
    jsxFactory: "__rune_jsx",
    jsxFragment: "__rune_frag",
    footer: { js: CJS_HALF_UNWRAP_FOOTER },
    logLevel: "warning",
    plugins,
  };
}

function resolveSourceEntry(cwd, explicit, candidates, label) {
  if (explicit !== undefined) {
    const file = resolve(cwd, explicit);
    if (!existsSync(file)) throw new Error(`${label} entry not found: ${explicit}`);
    return file;
  }
  for (const candidate of candidates) {
    const file = join(cwd, candidate);
    if (existsSync(file)) return file;
  }
  throw new Error(`No ${label} entry found in ${cwd} (tried: ${candidates.join(", ")})`);
}

/**
 * Parses top-level string fields from plugin.toml needed for build-time validation.
 * Stops at the first TOML table header (`[...]` or `[[...]]`).
 */
function readManifest(manifestPath) {
  const raw = readFileSync(manifestPath, "utf8");
  const fields = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) break;
    const match = /^([A-Za-z0-9_-]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(trimmed);
    if (match !== null) {
      fields[match[1]] = match[2].replace(/\\(["\\])/g, "$1");
    }
  }

  if (!fields.id || !VALID_ID.test(fields.id)) {
    throw new Error(`plugin.toml: invalid or missing \`id\` (got ${JSON.stringify(fields.id)})`);
  }
  if (!fields.name) {
    throw new Error("plugin.toml: missing `name`");
  }
  if (!fields.version) {
    throw new Error("plugin.toml: missing `version`");
  }
  if (!fields.contract || !VALID_CONTRACT.test(fields.contract)) {
    throw new Error(`plugin.toml: invalid or missing \`contract\` (got ${JSON.stringify(fields.contract)})`);
  }

  const entry = fields.entry ?? "init.js";
  assertSafeJsRelPath(entry, "entry");
  if (fields.app !== undefined) {
    assertSafeJsRelPath(fields.app, "app");
  }

  return {
    id: fields.id,
    name: fields.name,
    version: fields.version,
    contract: fields.contract,
    entry,
    app: fields.app,
  };
}

function assertSafeJsRelPath(relPath, fieldName) {
  if (
    relPath.includes("..") ||
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    !VALID_JS_REL_PATH.test(relPath)
  ) {
    throw new Error(
      `plugin.toml: \`${fieldName}\` must be a relative .js path inside the plugin folder (got ${JSON.stringify(relPath)})`,
    );
  }
}

function readPackageVersion(cwd) {
  const pkgPath = join(cwd, "package.json");
  if (!existsSync(pkgPath)) return undefined;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  return typeof pkg.version === "string" && pkg.version.trim() !== "" ? pkg.version.trim() : undefined;
}

function syncManifestVersion(raw, version) {
  if (version === undefined) return raw;
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  let replaced = false;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("[")) break;
    const match = /^(\s*version\s*=\s*)"(?:[^"\\]|\\.)*"(.*)$/.exec(lines[i]);
    if (match !== null) {
      lines[i] = `${match[1]}${JSON.stringify(version)}${match[2]}`;
      replaced = true;
      break;
    }
  }
  return replaced ? lines.join(eol) : raw;
}

function writeBufferIfChanged(dstPath, next) {
  if (existsSync(dstPath) && lstatSync(dstPath).isFile()) {
    const prev = readFileSync(dstPath);
    if (prev.equals(next)) return;
  } else if (existsSync(dstPath)) {
    rmSync(dstPath, { recursive: true, force: true });
  }
  mkdirSync(dirname(dstPath), { recursive: true });
  writeFileSync(dstPath, next);
}

function syncAssets(cwd, outDir, manifest, pruneRoot) {
  const expectedFiles = new Set([resolve(outDir, "plugin.toml"), resolve(outDir, manifest.entry)]);
  if (manifest.app !== undefined) {
    expectedFiles.add(resolve(outDir, manifest.app));
  }

  const rawManifest = readFileSync(join(cwd, "plugin.toml"), "utf8");
  const syncedManifest = syncManifestVersion(rawManifest, readPackageVersion(cwd));
  writeBufferIfChanged(join(outDir, "plugin.toml"), Buffer.from(syncedManifest, "utf8"));

  syncAssetSubdir(join(cwd, "locales"), join(outDir, "locales"), (name) => name.endsWith(".json"), true, expectedFiles);
  syncAssetSubdir(join(cwd, "icons"), join(outDir, "icons"), (name) => name.endsWith(".svg"), false, expectedFiles);

  if (pruneRoot) {
    pruneUnexpected(outDir, expectedFiles, true);
  }
}

function syncAssetSubdir(srcDir, dstDir, predicate, recursive, expectedFiles) {
  if (!existsSync(srcDir)) {
    if (existsSync(dstDir)) {
      rmSync(dstDir, { recursive: true, force: true });
    }
    return;
  }
  const subdirExpected = new Set();
  copyMatchingFiles(srcDir, dstDir, predicate, recursive, subdirExpected);
  for (const file of subdirExpected) {
    expectedFiles.add(file);
  }
  if (existsSync(dstDir)) {
    pruneUnexpected(dstDir, subdirExpected, false);
  }
}

function copyMatchingFiles(srcDir, dstDir, predicate, recursive, expectedFiles) {
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) copyMatchingFiles(srcPath, dstPath, predicate, true, expectedFiles);
      continue;
    }
    if (!entry.isFile() || !predicate(entry.name)) continue;
    writeBufferIfChanged(dstPath, readFileSync(srcPath));
    expectedFiles.add(resolve(dstPath));
  }
}

/**
 * Removes files and empty subdirectories under `dir` that are not in `expectedFiles`,
 * keeping `dir` itself intact when `keepSelf` is true so active FS watchers stay attached.
 */
function pruneUnexpected(dir, expectedFiles, keepSelf) {
  let keptAny = false;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    const st = lstatSync(fullPath);
    if (st.isDirectory()) {
      const childKept = pruneUnexpected(fullPath, expectedFiles, false);
      if (childKept) keptAny = true;
      continue;
    }
    if (expectedFiles.has(fullPath)) {
      keptAny = true;
    } else {
      rmSync(fullPath, { force: true });
    }
  }
  if (!keptAny && !keepSelf) {
    rmSync(dir, { recursive: true, force: true });
  }
  return keptAny;
}

function watchAssets(cwd, outDir, manifestPath) {
  const watchers = [];
  let timer;
  const scheduleSync = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        const currentManifest = readManifest(manifestPath);
        syncAssets(cwd, outDir, currentManifest, true);
        const summary = validateBundle(outDir, currentManifest);
        console.log(`[watch] Synced assets (${summary.fileCount} files, ${formatKiB(summary.totalBytes)})`);
      } catch (cause) {
        console.error(`[watch] Asset sync failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }, 50);
  };

  watchers.push(fsWatch(manifestPath, scheduleSync));
  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    watchers.push(fsWatch(pkgPath, scheduleSync));
  }
  for (const sub of ["locales", "icons"]) {
    const dir = join(cwd, sub);
    if (existsSync(dir)) {
      watchers.push(fsWatch(dir, { recursive: true }, scheduleSync));
    }
  }
  return watchers;
}

function validateBundle(outDir, manifest) {
  const outManifest = join(outDir, "plugin.toml");
  if (!existsSync(outManifest) || !statSync(outManifest).isFile()) {
    throw new Error(`Validation failed: missing ${outManifest}`);
  }

  const requiredEntries = [manifest.entry];
  if (manifest.app !== undefined) requiredEntries.push(manifest.app);
  for (const rel of requiredEntries) {
    if (!rel.endsWith(".js")) {
      throw new Error(`Validation failed: entry ${rel} must end with .js`);
    }
    const full = join(outDir, rel);
    if (!existsSync(full) || !statSync(full).isFile()) {
      throw new Error(`Validation failed: missing built entry ${full}`);
    }
  }

  const canonRoot = realpathSync(outDir);
  const rootPrefix = canonRoot.endsWith(sep) ? canonRoot : `${canonRoot}${sep}`;
  let fileCount = 0;
  let totalBytes = 0;

  function walk(dir, depth) {
    if (depth > MAX_WALK_DEPTH) {
      throw new Error(`Validation failed: directory depth exceeds ${MAX_WALK_DEPTH} at ${dir}`);
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      const lstat = lstatSync(fullPath);
      if (lstat.isSymbolicLink()) {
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
