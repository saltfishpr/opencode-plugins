#!/usr/bin/env node
/**
 * Launch an isolated OpenCode Desktop that loads plugins from this workspace.
 *
 * The profile lives under the system temp directory by default. It keeps its
 * own Electron userData, XDG data/config/cache/state, and background service
 * port, so the Desktop you use every day keeps running untouched.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const APP_BUNDLE = process.env.OPENCODE_DESKTOP_APP ?? "/Applications/OpenCode.app";
const APP_BIN = join(APP_BUNDLE, "Contents/MacOS/OpenCode");
const BUNDLED_CLI = join(APP_BUNDLE, "Contents/Resources/opencode-cli");
const DEFAULT_ROOT = join(tmpdir(), "opencode-desktop-test");
const DEFAULT_PORT = 49384;
const SERVICE_KEYS = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"];
const UNSET_KEYS = [
  ...SERVICE_KEYS,
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_DB",
  "OPENCODE_DESKTOP_SERVER_CHANNEL",
  "OPENCODE_DESKTOP_REUSE_SERVER",
  "OPENCODE_DESKTOP_REUSE_SERVICE_FILE",
  "OPENCODE_DESKTOP_ISOLATED_SERVER",
  "OPENCODE_DESKTOP_USER_DATA",
  "NODE_OPTIONS",
  "VSCODE_INSPECTOR_OPTIONS",
  "NODE_V8_COVERAGE",
];

let options;
let root;

try {
  options = parseArgs(process.argv.slice(2));
  root = resolve(options.root ?? process.env.OPENCODE_DESKTOP_TEST_ROOT ?? DEFAULT_ROOT);
  await main();
} catch (cause) {
  console.error(`\n${cause instanceof Error ? cause.message : String(cause)}`);
  process.exitCode = 1;
}

async function main() {
  const action = options.action;

  if (action === "help") printHelp();
  else if (action === "list") listPlugins();
  else if (action === "stop") await stopInstance();
  else if (action === "status") status();
  else if (action === "logs") logs();
  else if (action === "restart-server") restartServer();
  else await startInstance();
}

function parseArgs(argv) {
  const parsed = { action: "start", watch: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--watch") parsed.watch = true;
    else if (arg === "--list") parsed.action = "list";
    else if (arg === "--stop") parsed.action = "stop";
    else if (arg === "--status") parsed.action = "status";
    else if (arg === "--logs") parsed.action = "logs";
    else if (arg === "--restart-server") parsed.action = "restart-server";
    else if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--root") parsed.root = valueOf(argv, ++index, arg);
    else if (arg === "--plugins") parsed.plugins = valueOf(argv, ++index, arg);
    else if (arg === "--port") parsed.port = Number(valueOf(argv, ++index, arg));
    else if (arg === "--help" || arg === "-h") parsed.action = "help";
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

function valueOf(argv, index, name) {
  const value = argv[index];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function printHelp() {
  console.log(`Usage: node scripts/desktop-test.mjs [options]

Launches an isolated OpenCode Desktop and points it at plugins from packages/.

Options:
  --plugins <list>   Package directory names, comma or space separated (all = every GUI plugin)
  --watch            Keep rebuilding the selected plugins (vite build --watch)
  --root <dir>       Test profile directory (default: ${DEFAULT_ROOT})
  --port <port>      Background service port (default: ${DEFAULT_PORT} or a free port)
  --dry-run          Prepare the profile without building or launching
  --list             Print the GUI plugin package names
  --stop             Stop the isolated instance
  --status           Show the isolated instance and its background service
  --logs             Follow the isolated background service log
  --restart-server   Restart the isolated background service
  --help             Show this help

Set OPENCODE_DESKTOP_APP to use another Desktop bundle (default: ${APP_BUNDLE}).
`);
}

function discoverPlugins() {
  const packagesDir = join(REPO, "packages");
  const plugins = [];

  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;

    const dir = join(packagesDir, entry.name);
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;

    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    const exports = pkg.exports;
    const hasGui = typeof exports === "object" && exports !== null && exports["./gui-experimental"] !== undefined;
    if (!hasGui) continue;

    plugins.push({ label: entry.name, name: pkg.name, dir });
  }

  return plugins.sort((a, b) => a.label.localeCompare(b.label));
}

async function startInstance() {
  if (process.platform !== "darwin")
    throw new Error("This launcher currently supports the packaged macOS Desktop only");

  const plugins = discoverPlugins();
  if (plugins.length === 0) throw new Error("No package under packages/ exports ./gui-experimental");
  if (!existsSync(APP_BIN)) throw new Error(`OpenCode Desktop not found at ${APP_BIN}`);
  ensurePnpm();

  const running = livePid();
  if (running !== undefined) {
    console.log(`Stopping the isolated instance already running (pid ${running})…`);
    await stopInstance();
  }

  if (options.plugins === undefined) {
    throw new Error("Pass --plugins <name,...> (or all); run --list to see the packages");
  }
  const selected = resolvePlugins(plugins, options.plugins);
  stopService();
  clearRegistration();
  const port = await selectPort();
  prepareProfile(selected, port);

  console.log(`\nProfile: ${root}`);
  console.log(`Plugins: ${selected.map((plugin) => plugin.label).join(", ")}`);
  console.log(`Server port: ${port}\n`);

  if (options.dryRun) {
    console.log("Dry run: the profile is ready; nothing was built or launched.");
    return;
  }

  build(selected);
  const pid = launch();
  await reportService(port);

  if (!alive(pid)) {
    console.log("\nThe Desktop exited during startup. Check Console.app or run again with --logs.");
    return;
  }

  if (options.watch) {
    const watchers = watch(selected);
    const stopWatchers = () => {
      for (const watcher of watchers) watcher.kill("SIGTERM");
    };
    process.once("SIGINT", stopWatchers);
    process.once("SIGTERM", stopWatchers);
    console.log("\nWatching for changes (Ctrl+C stops the watchers; the Desktop keeps running).");
    await new Promise((resolveSignal) => {
      process.once("SIGINT", resolveSignal);
      process.once("SIGTERM", resolveSignal);
    });
  } else {
    console.log("\nThe Desktop keeps running. Use --stop to quit it, or --watch next time for live reload.");
  }
}

function listPlugins() {
  for (const plugin of discoverPlugins()) console.log(`${plugin.label}\t${plugin.name}`);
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

function clearRegistration() {
  for (const name of ["service.json", "service-local.json"]) {
    rmSync(join(root, "state", "opencode", name), { force: true });
  }
}

function prepareProfile(plugins, port) {
  const configDir = join(root, "config", "opencode");
  mkdirSync(configDir, { recursive: true });

  const configFile = join(configDir, "opencode.json");
  const config = readJson(configFile) ?? {};
  writeFileSync(
    configFile,
    `${JSON.stringify({ $schema: "https://opencode.ai/config.json", ...config, plugins: plugins.map((p) => p.dir) }, null, 2)}\n`,
  );

  const serviceFile = join(configDir, "service.json");
  const service = readJson(serviceFile) ?? {};
  writeFileSync(serviceFile, `${JSON.stringify({ ...service, port }, null, 2)}\n`);

  for (const dir of ["data", "cache", "state", "desktop", "session"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
}

async function selectPort() {
  if (options.port !== undefined) {
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      throw new Error(`Invalid port: ${options.port}`);
    }
    if (!(await portAvailable(options.port))) throw new Error(`Port ${options.port} is already in use`);
    return options.port;
  }

  const configured = readJson(join(root, "config", "opencode", "service.json"))?.port;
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

function build(plugins) {
  for (const plugin of plugins) {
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
  return plugins.map((plugin) => {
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

function launch() {
  const child = spawn(APP_BIN, [], {
    cwd: homedir(),
    detached: true,
    stdio: "ignore",
    env: instanceEnv(),
  });
  child.unref();

  const pid = child.pid;
  if (pid === undefined) throw new Error("Failed to start OpenCode Desktop");
  writeFileSync(join(root, "desktop.pid"), `${pid}\n`);
  console.log(`Started the isolated Desktop (pid ${pid}).`);
  return pid;
}

function instanceEnv() {
  const env = {
    ...process.env,
    OPENCODE_DESKTOP_TEST_ROOT: root,
    // Desktop probes the login shell for its environment. If that probe times out,
    // it drops XDG_STATE_HOME and adopts the user's running background service
    // instead of the isolated one. A fast shell keeps the probe inside its deadline.
    SHELL: process.env.OPENCODE_DESKTOP_TEST_SHELL ?? "/bin/bash",
  };
  for (const key of UNSET_KEYS) delete env[key];
  return env;
}

function toolEnv() {
  const env = { ...process.env };
  for (const key of ["NODE_OPTIONS", "VSCODE_INSPECTOR_OPTIONS", "NODE_V8_COVERAGE"]) delete env[key];
  return env;
}

function cliEnv() {
  const env = {
    ...instanceEnv(),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
  };
  return env;
}

async function reportService(port) {
  const file = join(root, "state", "opencode", "service.json");
  console.log("Waiting for the isolated background service…");

  for (let attempt = 0; attempt < 600; attempt += 1) {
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
  console.log(`  Follow the log with: node scripts/desktop-test.mjs ${optionsArg()}--logs`);
}

async function stopInstance() {
  const pidFile = join(root, "desktop.pid");
  const pid = readPid(pidFile);

  if (pid === undefined || !alive(pid)) {
    if (pid !== undefined) rmSync(pidFile, { force: true });
    console.log("No isolated desktop is running.");
    stopService();
    return;
  }

  console.log(`Stopping the isolated Desktop (pid ${pid})…`);
  signal(pid, "SIGTERM");
  if (!(await waitExit(pid))) {
    signal(pid, "SIGKILL");
    if (!(await waitExit(pid, 2000))) console.log(`! Process ${pid} did not exit; stop it manually.`);
  }

  rmSync(pidFile, { force: true });
  stopService();
  console.log("Stopped.");
}

function stopService() {
  const service = readJson(join(root, "state", "opencode", "service.json"));
  if (service === undefined) return;

  try {
    execFileSync(findCli(), ["service", "stop"], { env: cliEnv(), stdio: "ignore", timeout: 10_000 });
  } catch {
    // The app already stopped it, or the service is gone.
  }
}

function restartServer() {
  const service = readJson(join(root, "state", "opencode", "service.json"));
  if (service === undefined) {
    console.log("The isolated background service is not running. Start the desktop first.");
    return;
  }

  console.log(`Restarting the isolated background service (${service.url})…`);
  execFileSync(findCli(), ["service", "restart"], { env: cliEnv(), stdio: "inherit" });
}

function status() {
  console.log(`Profile: ${root}`);

  const config = readJson(join(root, "config", "opencode", "opencode.json"));
  const plugins = config?.plugins;
  console.log(`Plugins: ${Array.isArray(plugins) && plugins.length > 0 ? plugins.join(", ") : "(not prepared)"}`);

  const pid = livePid();
  console.log(`Desktop: ${pid === undefined ? "not running" : `running (pid ${pid})`}`);

  const configured = readJson(join(root, "config", "opencode", "service.json"))?.port;
  const service = readJson(join(root, "state", "opencode", "service.json"));
  if (service === undefined) {
    console.log(`Service: not registered (configured port ${configured ?? "unknown"})`);
  } else {
    console.log(`Service: ${service.url} (pid ${service.pid}, version ${service.version})`);
    if (configured !== undefined && !service.url.endsWith(`:${configured}`)) {
      console.log(`! The registered service does not use the configured port ${configured}`);
    }
  }

  console.log(`Log: ${logFile()}`);
}

function logs() {
  const file = logFile();
  if (!existsSync(file)) {
    console.log(`No log yet at ${file}. Start the isolated desktop first.`);
    return;
  }

  const tail = spawn("tail", ["-F", file], { stdio: "inherit" });
  process.once("SIGINT", () => tail.kill("SIGTERM"));
  tail.once("exit", (code) => process.exit(code ?? 0));
}

function logFile() {
  return join(root, "data", "opencode", "log", "opencode.log");
}

function findCli() {
  const staged = join(root, "desktop", "cli");
  if (existsSync(staged)) {
    for (const entry of readdirSync(staged)) {
      const candidate = join(staged, entry, "opencode-cli");
      if (existsSync(candidate)) return candidate;
    }
  }
  return BUNDLED_CLI;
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
