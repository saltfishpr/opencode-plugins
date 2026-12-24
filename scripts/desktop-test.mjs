#!/usr/bin/env node
/**
 * Launch an isolated OpenCode Desktop (v2.6.6+) that loads Psychoscript GUI plugins
 * from this workspace using native `RUNE_DIRS_ROOT`, `--plugin-dir`, `--plugin-hot`,
 * and `--plugin-index`.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  cpSync,
  existsSync,
  watch as fsWatch,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_APP_BUNDLE = "/Applications/OpenCode.app";
const DEFAULT_ROOT = join(tmpdir(), "opencode-desktop-test");
const DEFAULT_PORT = 49384;

const UNSET_KEYS = [
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_DB",
  "OPENCODE_SERVER_URL",
  "NODE_OPTIONS",
  "VSCODE_INSPECTOR_OPTIONS",
  "NODE_V8_COVERAGE",
];

let options;
let root;

try {
  options = parseArgs(process.argv.slice(2));
  root = resolve(options.root ?? process.env.RUNE_DIRS_ROOT ?? DEFAULT_ROOT);
  await main();
} catch (cause) {
  console.error(`\n${cause instanceof Error ? cause.message : String(cause)}`);
  process.exitCode = 1;
}

async function main() {
  switch (options.action) {
    case "help":
      printHelp();
      return;
    case "list":
      listPlugins();
      return;
    case "stop":
      await stopInstance();
      return;
    case "status":
      status();
      return;
    case "logs":
      logs();
      return;
    default:
      await startInstance();
  }
}

function parseArgs(argv) {
  const parsed = {
    action: "start",
    watch: false,
    hot: true,
    pluginIndex: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--watch") parsed.watch = true;
    else if (arg === "--hot" || arg === "--plugin-hot") parsed.hot = true;
    else if (arg === "--no-hot") parsed.hot = false;
    else if (arg === "--index" || arg === "--plugin-index") parsed.pluginIndex = true;
    else if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--list") parsed.action = "list";
    else if (arg === "--stop") parsed.action = "stop";
    else if (arg === "--status") parsed.action = "status";
    else if (arg === "--logs") parsed.action = "logs";
    else if (arg === "--root") parsed.root = valueOf(argv, ++i, arg);
    else if (arg === "--plugins") parsed.plugins = valueOf(argv, ++i, arg);
    else if (arg === "--port") parsed.port = Number(valueOf(argv, ++i, arg));
    else if (arg === "--server") parsed.server = valueOf(argv, ++i, arg);
    else if (arg === "--help" || arg === "-h") parsed.action = "help";
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

function valueOf(argv, index, name) {
  const value = argv[index];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

function printHelp() {
  console.log(`Usage: node scripts/desktop-test.mjs [options]

Launches an isolated OpenCode Desktop (v2.6.6+) using RUNE_DIRS_ROOT and --plugin-dir.

Options:
  --plugins <list>   Package directory names or npm names, comma/space separated (or "all")
  --watch            Keep rebuilding selected plugins (pnpm --filter <pkg> dev) with --plugin-hot
  --hot              Pass --plugin-hot to Desktop (default: on)
  --no-hot           Disable --plugin-hot
  --plugin-index     Pass --plugin-index to Desktop to print loaded plugins and contributions
  --root <dir>       Isolated RUNE_DIRS_ROOT directory (default: ${DEFAULT_ROOT})
  --port <port>      Isolated local server port (default: ${DEFAULT_PORT} or a free port)
  --server <url>     Connect Desktop to an explicit server URL instead of local sidecar
  --dry-run          Prepare profile and print launch plan without building or launching
  --list             List discovered GUI and server-only plugins
  --stop             Stop the isolated Desktop instance and isolated service
  --status           Show isolated profile, Desktop PID, and service status
  --logs             Follow the isolated Desktop log
  --help, -h         Show this help

Environment:
  OPENCODE_DESKTOP_BIN   Direct path to opencode-desktop executable (overrides OPENCODE_DESKTOP_APP)
  OPENCODE_DESKTOP_APP   macOS .app bundle path (default: ${DEFAULT_APP_BUNDLE})
  RUNE_DIRS_ROOT         Default isolated profile directory when --root is not passed
`);
}

function guiExportPath(pkg) {
  const exp = pkg.exports;
  if (typeof exp !== "object" || exp === null) return undefined;
  const entry = exp["./gui-experimental"];
  if (typeof entry === "string") return entry;
  if (typeof entry === "object" && entry !== null && typeof entry.default === "string") {
    return entry.default;
  }
  return undefined;
}

/**
 * Discovers workspace server plugins and Psychoscript GUI plugins whose
 * `exports["./gui-experimental"]` points to a `plugin.toml` manifest.
 */
function discoverPlugins() {
  const packagesDir = join(REPO, "packages");
  const plugins = [];

  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;

    const dir = join(packagesDir, entry.name);
    const manifestPath = join(dir, "package.json");
    if (!existsSync(manifestPath)) continue;

    const pkg = JSON.parse(readFileSync(manifestPath, "utf8"));
    const rawGuiExport = guiExportPath(pkg);
    const guiExport = rawGuiExport?.endsWith("plugin.toml") ? rawGuiExport : undefined;
    const hasServerEntry = typeof pkg.exports === "object" && pkg.exports !== null && pkg.exports["."] !== undefined;
    if (guiExport === undefined && !hasServerEntry) continue;

    plugins.push({
      label: entry.name,
      name: pkg.name,
      dir,
      guiExport,
      guiDir: guiExport === undefined ? undefined : resolve(dir, dirname(guiExport)),
      hasServerEntry,
      hasBuild: typeof pkg.scripts?.build === "string",
      hasDev: typeof pkg.scripts?.dev === "string",
    });
  }

  return plugins.sort((a, b) => a.label.localeCompare(b.label));
}

function listPlugins() {
  const plugins = discoverPlugins();
  if (plugins.length === 0) {
    console.log("No workspace plugins found.");
    return;
  }
  for (const plugin of plugins) {
    console.log(`${plugin.label}\t${plugin.name}\t${plugin.guiExport ?? "(server only)"}`);
  }
}

function resolvePlugins(plugins, raw) {
  if (/^a(ll)?$/i.test(raw)) return plugins;

  const values = raw.split(/[\s,]+/).filter(Boolean);
  if (values.length === 0) throw new Error("No plugin selected");

  return values.map((value) => {
    const plugin = plugins.find((item) => item.label === value || item.name === value);
    if (plugin === undefined) throw new Error(`Unknown plugin: ${value}`);
    return plugin;
  });
}

function resolveDesktopBin() {
  if (process.env.OPENCODE_DESKTOP_BIN) {
    const bin = resolve(process.env.OPENCODE_DESKTOP_BIN);
    if (!existsSync(bin)) throw new Error(`OPENCODE_DESKTOP_BIN not found: ${bin}`);
    return bin;
  }

  if (process.platform === "darwin") {
    const bundle = resolve(process.env.OPENCODE_DESKTOP_APP ?? DEFAULT_APP_BUNDLE);
    const candidates = [
      join(bundle, "Contents/MacOS/OpenCode"),
      join(bundle, "Contents/MacOS/OpenCode Dev"),
      join(bundle, "Contents/MacOS/opencode-desktop"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    throw new Error(
      `OpenCode Desktop executable not found under ${bundle} (set OPENCODE_DESKTOP_APP or OPENCODE_DESKTOP_BIN)`,
    );
  }

  return "opencode-desktop";
}

async function startInstance() {
  const plugins = discoverPlugins();
  if (plugins.length === 0) {
    throw new Error("No workspace plugins found under packages/");
  }
  if (options.plugins === undefined) {
    throw new Error("Pass --plugins <name,...> (or all); run --list to see available plugins");
  }

  const selected = resolvePlugins(plugins, options.plugins);
  const bin = options.dryRun ? tryResolveDesktopBin() : resolveDesktopBin();

  if (!options.dryRun) {
    ensurePnpm();
    const running = livePid();
    if (running !== undefined) {
      console.log(`Stopping the isolated Desktop already running (pid ${running})…`);
      await stopInstance();
    }
    stopService();
    clearRegistration();
  }

  const port = options.server === undefined ? await selectPort() : undefined;
  prepareProfile(selected, port);

  const canonicalRoot = realpathSync(root);
  const guiPlugins = selected.filter((plugin) => plugin.guiDir !== undefined);
  const pluginDir =
    selected.length === 1 && guiPlugins.length === 1
      ? canonicalIfExists(guiPlugins[0].guiDir)
      : join(canonicalRoot, "plugins");
  const args = desktopArgs(pluginDir);

  console.log(`\nRUNE_DIRS_ROOT: ${canonicalRoot}`);
  console.log(`Plugins:        ${selected.map((p) => p.label).join(", ")}`);
  console.log(`--plugin-dir:   ${pluginDir}`);
  console.log(`Desktop binary: ${bin}`);
  console.log(`Desktop args:   ${args.join(" ")}`);
  if (port !== undefined) console.log(`Server port:    ${port}`);
  if (options.server !== undefined) console.log(`Explicit server: ${options.server}`);
  console.log("");

  if (options.dryRun) {
    console.log("Dry run: profile prepared; nothing was built or launched.");
    return;
  }

  build(selected);
  const livePluginDir = preparePluginDir(selected, canonicalRoot);
  const liveArgs = desktopArgs(livePluginDir);

  const pid = launch(bin, liveArgs, canonicalRoot);
  if (port !== undefined) {
    await reportService(port);
  }

  if (!alive(pid)) {
    console.log(`\nThe Desktop exited during startup. Check ${desktopLogFile()}.`);
    return;
  }

  if (options.watch) {
    const watchers = watch(selected);
    const syncWatchers =
      guiPlugins.length > 1 && selected.length > 1 ? watchPluginSync(guiPlugins, join(canonicalRoot, "plugins")) : [];
    const cleanup = () => {
      for (const watcher of watchers) watcher.kill("SIGTERM");
      for (const syncWatcher of syncWatchers) syncWatcher.close();
    };
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
    console.log("\nWatching for changes (Ctrl+C stops the watchers; Desktop keeps running).");
    // Server-only plugins have no pnpm dev watcher; the isolated server watches their source files.
    const keepAlive = setInterval(() => {}, 2 ** 30);
    await new Promise((done) => {
      const finish = () => {
        clearInterval(keepAlive);
        done();
      };
      process.once("SIGINT", finish);
      process.once("SIGTERM", finish);
    });
  } else {
    console.log(`\nDesktop is running (log: ${desktopLogFile()}). Use --stop to quit it.`);
  }
}

function tryResolveDesktopBin() {
  try {
    return resolveDesktopBin();
  } catch {
    return (
      process.env.OPENCODE_DESKTOP_BIN ??
      join(process.env.OPENCODE_DESKTOP_APP ?? DEFAULT_APP_BUNDLE, "Contents/MacOS/OpenCode")
    );
  }
}

function desktopArgs(pluginDir) {
  const args = ["--plugin-dir", pluginDir];
  if (options.hot || options.watch) args.push("--plugin-hot");
  if (options.pluginIndex) args.push("--plugin-index");
  if (options.server !== undefined) args.push("--server", options.server);
  return args;
}

function prepareProfile(plugins, port) {
  const configDir = join(root, "xdg", "config", "opencode");
  mkdirSync(configDir, { recursive: true });
  for (const dir of ["data", "cache", "state"]) {
    mkdirSync(join(root, "xdg", dir), { recursive: true });
  }

  const serverPlugins = plugins.filter((p) => p.hasServerEntry).map((p) => p.dir);
  const configFile = join(configDir, "opencode.json");
  const existing = readJson(configFile) ?? {};
  writeFileSync(
    configFile,
    `${JSON.stringify({ $schema: "https://opencode.ai/config.json", ...existing, plugins: serverPlugins }, null, 2)}\n`,
  );

  if (port !== undefined) {
    const serviceFile = join(configDir, "service.json");
    const service = readJson(serviceFile) ?? {};
    writeFileSync(serviceFile, `${JSON.stringify({ ...service, port }, null, 2)}\n`);
  }

  writeFileSync(
    join(root, "profile.json"),
    `${JSON.stringify({ plugins: plugins.map((p) => p.label), port: port ?? null, server: options.server ?? null }, null, 2)}\n`,
  );
}

/**
 * Single plugin: passes `<pkg>/gui` directly so `--plugin-hot` watches the plugin folder in place.
 * Multiple plugins: copies each `<pkg>/gui` into `<root>/plugins/<label>/` (avoiding symlinks
 * because FSEvents canonical paths must start with the watched folder in `opencode-plugin-runtime/src/hot.rs`).
 */
function preparePluginDir(selected, canonicalRoot) {
  const guiPlugins = selected.filter((plugin) => plugin.guiDir !== undefined);
  for (const plugin of guiPlugins) {
    const manifest = join(plugin.guiDir, "plugin.toml");
    if (!existsSync(manifest)) {
      throw new Error(`Missing built plugin manifest: ${manifest}`);
    }
  }

  if (selected.length === 1 && guiPlugins.length === 1) {
    return realpathSync(guiPlugins[0].guiDir);
  }

  const stageRoot = join(canonicalRoot, "plugins");
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(stageRoot, { recursive: true });
  for (const plugin of guiPlugins) {
    cpSync(plugin.guiDir, join(stageRoot, plugin.label), { recursive: true });
  }
  return stageRoot;
}

function syncDirInPlace(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  const expected = new Set();

  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    expected.add(entry.name);

    if (entry.isDirectory()) {
      if (existsSync(dstPath) && !lstatSync(dstPath).isDirectory()) {
        rmSync(dstPath, { recursive: true, force: true });
      }
      syncDirInPlace(srcPath, dstPath);
      continue;
    }

    if (!entry.isFile()) continue;
    const next = readFileSync(srcPath);
    if (existsSync(dstPath) && lstatSync(dstPath).isFile()) {
      if (readFileSync(dstPath).equals(next)) continue;
    } else if (existsSync(dstPath)) {
      rmSync(dstPath, { recursive: true, force: true });
    }
    writeFileSync(dstPath, next);
  }

  for (const entry of readdirSync(dstDir, { withFileTypes: true })) {
    if (!expected.has(entry.name)) {
      rmSync(join(dstDir, entry.name), { recursive: true, force: true });
    }
  }
}

function watchPluginSync(selected, stageRoot) {
  return selected.map((plugin) => {
    let timer;
    return fsWatch(plugin.guiDir, { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          const target = join(stageRoot, plugin.label);
          syncDirInPlace(plugin.guiDir, target);
        } catch (cause) {
          console.error(
            `[${plugin.label}] sync to ${stageRoot} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        }
      }, 60);
    });
  });
}

function build(plugins) {
  for (const plugin of plugins) {
    if (!plugin.hasBuild) continue;
    console.log(`Building ${plugin.label}…`);
    try {
      execFileSync("pnpm", ["--filter", plugin.name, "build"], {
        cwd: REPO,
        stdio: "inherit",
        env: toolEnv(),
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`Build failed for ${plugin.label}: ${message}`);
    }
  }
}

function watch(plugins) {
  return plugins
    .filter((plugin) => plugin.hasDev)
    .map((plugin) => {
      console.log(`Watching ${plugin.label}…`);
      const child = spawn("pnpm", ["--filter", plugin.name, "dev"], {
        cwd: REPO,
        stdio: ["ignore", "pipe", "pipe"],
        env: toolEnv(),
      });
      pipeLines(child.stdout, plugin.label);
      pipeLines(child.stderr, plugin.label);
      child.once("exit", (code) => {
        if (code !== 0 && code !== null) console.log(`[${plugin.label}] watcher exited with ${code}`);
      });
      return child;
    });
}

function pipeLines(stream, label) {
  let buffer = "";
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() !== "") console.log(`[${label}] ${line}`);
    }
  });
}

function launch(bin, args, canonicalRoot) {
  const logPath = desktopLogFile();
  const logFd = openSync(logPath, "w");
  let child;
  try {
    child = spawn(bin, args, {
      cwd: homedir(),
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: instanceEnv(canonicalRoot),
    });
  } finally {
    closeSync(logFd);
  }
  child.unref();

  const pid = child.pid;
  if (pid === undefined) throw new Error("Failed to start OpenCode Desktop");
  writeFileSync(join(root, "desktop.pid"), `${pid}\n`);
  console.log(`Started isolated OpenCode Desktop (pid ${pid}).`);
  return pid;
}

function instanceEnv(canonicalRoot) {
  const env = {
    ...process.env,
    RUNE_DIRS_ROOT: canonicalRoot,
    XDG_CONFIG_HOME: join(canonicalRoot, "xdg", "config"),
    XDG_DATA_HOME: join(canonicalRoot, "xdg", "data"),
    XDG_CACHE_HOME: join(canonicalRoot, "xdg", "cache"),
    XDG_STATE_HOME: join(canonicalRoot, "xdg", "state"),
  };
  for (const key of UNSET_KEYS) delete env[key];
  return env;
}

function toolEnv() {
  const env = { ...process.env };
  for (const key of ["NODE_OPTIONS", "VSCODE_INSPECTOR_OPTIONS", "NODE_V8_COVERAGE"]) {
    delete env[key];
  }
  return env;
}

function clearRegistration() {
  for (const name of ["service.json", "service-local.json"]) {
    rmSync(join(root, "xdg", "state", "opencode", name), { force: true });
  }
}

async function selectPort() {
  if (options.port !== undefined) {
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      throw new Error(`Invalid port: ${options.port}`);
    }
    if (!(await portAvailable(options.port))) {
      throw new Error(`Port ${options.port} is already in use`);
    }
    return options.port;
  }

  const configured = readJson(join(root, "xdg", "config", "opencode", "service.json"))?.port;
  if (Number.isInteger(configured) && (await portAvailable(configured))) return configured;

  if (await portAvailable(DEFAULT_PORT)) return DEFAULT_PORT;
  return freePort();
}

function portAvailable(port) {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => done(port));
    });
  });
}

async function reportService(port) {
  const file = join(root, "xdg", "state", "opencode", "service.json");
  console.log("Waiting for the isolated background service…");

  for (let attempt = 0; attempt < 300; attempt += 1) {
    const service = readJson(file);
    if (service?.url !== undefined) {
      if (service.url.endsWith(`:${port}`)) {
        console.log(`Background service ready: ${service.url} (pid ${service.pid})`);
        return;
      }
      console.log(`! Another service registered first: ${service.url} (expected port ${port})`);
      return;
    }
    await sleep(100);
  }

  console.log(`! No service registration at ${file}`);
  console.log(`  Inspect logs with: node scripts/desktop-test.mjs ${optionsArg()}--logs`);
}

async function stopInstance() {
  const pidFile = join(root, "desktop.pid");
  const pid = readPid(pidFile);

  if (pid === undefined || !alive(pid)) {
    if (pid !== undefined) rmSync(pidFile, { force: true });
    console.log("No isolated Desktop is running.");
    stopService();
    return;
  }

  console.log(`Stopping the isolated Desktop (pid ${pid})…`);
  signal(pid, "SIGTERM");
  if (!(await waitExit(pid))) {
    signal(pid, "SIGKILL");
    if (!(await waitExit(pid, 2000))) {
      console.log(`! Process ${pid} did not exit; stop it manually.`);
    }
  }

  rmSync(pidFile, { force: true });
  stopService();
  console.log("Stopped.");
}

function resolveCliBin() {
  if (process.platform === "darwin") {
    const candidates = [];
    if (process.env.OPENCODE_DESKTOP_BIN) {
      candidates.push(resolve(dirname(process.env.OPENCODE_DESKTOP_BIN), "../Resources/opencode-cli"));
    }
    const bundle = resolve(process.env.OPENCODE_DESKTOP_APP ?? DEFAULT_APP_BUNDLE);
    candidates.push(join(bundle, "Contents/Resources/opencode-cli"));
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "opencode";
}

function stopService() {
  const service = readJson(join(root, "xdg", "state", "opencode", "service.json"));
  if (service === undefined) return;
  const canonicalRoot = existsSync(root) ? realpathSync(root) : root;
  try {
    execFileSync(resolveCliBin(), ["service", "stop"], {
      env: instanceEnv(canonicalRoot),
      stdio: "ignore",
      timeout: 10_000,
    });
  } catch {
    // CLI may not be available or the service already exited.
  }
}

function status() {
  console.log(`RUNE_DIRS_ROOT: ${root}`);

  const profile = readJson(join(root, "profile.json"));
  const plugins = profile?.plugins;
  console.log(
    `Plugins:        ${Array.isArray(plugins) && plugins.length > 0 ? plugins.join(", ") : "(not prepared)"}`,
  );

  const pid = livePid();
  console.log(`Desktop:        ${pid === undefined ? "not running" : `running (pid ${pid})`}`);

  const configured = readJson(join(root, "xdg", "config", "opencode", "service.json"))?.port;
  const service = readJson(join(root, "xdg", "state", "opencode", "service.json"));
  if (service === undefined) {
    console.log(`Service:        not registered (configured port ${configured ?? "unknown"})`);
  } else {
    console.log(`Service:        ${service.url} (pid ${service.pid}, version ${service.version})`);
  }

  console.log(`Desktop log:    ${desktopLogFile()}`);
  console.log(`Server log:     ${serverLogFile()}`);
}

function logs() {
  const file = existsSync(desktopLogFile()) ? desktopLogFile() : serverLogFile();
  if (!existsSync(file)) {
    console.log(`No log yet at ${desktopLogFile()}. Start the isolated Desktop first.`);
    return;
  }

  const tail = spawn("tail", ["-F", file], { stdio: "inherit" });
  process.once("SIGINT", () => tail.kill("SIGTERM"));
  tail.once("exit", (code) => process.exit(code ?? 0));
}

function desktopLogFile() {
  return join(root, "desktop.log");
}

function serverLogFile() {
  return join(root, "xdg", "data", "opencode", "log", "opencode.log");
}

function canonicalIfExists(dir) {
  return existsSync(dir) ? realpathSync(dir) : dir;
}

function livePid() {
  const pid = readPid(join(root, "desktop.pid"));
  return pid !== undefined && alive(pid) ? pid : undefined;
}

function readPid(file) {
  try {
    const value = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signal(pid, name) {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone.
  }
}

async function waitExit(pid, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await sleep(100);
  }
  return !alive(pid);
}

function ensurePnpm() {
  try {
    execFileSync("pnpm", ["--version"], { stdio: "ignore", env: toolEnv() });
  } catch {
    throw new Error("pnpm is not on PATH");
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function optionsArg() {
  return options.root === undefined ? "" : `--root ${JSON.stringify(options.root)} `;
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
