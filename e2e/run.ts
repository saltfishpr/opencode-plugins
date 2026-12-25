import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const E2E_ROOT = import.meta.dirname;
const DRIVE_BIN = resolve(E2E_ROOT, "node_modules/.bin/opencode-drive");

function findDriveFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      findDriveFiles(full, out);
    } else if (entry.name.endsWith(".drive.ts")) {
      out.push(relative(E2E_ROOT, full));
    }
  }
  return out.sort();
}

const [mode, ...filters] = process.argv.slice(2);
if (mode !== "check" && mode !== "run" && mode !== "replay") {
  console.error("Usage: bun ./run.ts <check|run|replay> [filter...]");
  process.exit(1);
}

const allFiles = findDriveFiles(E2E_ROOT);
const normalizedFilters = filters.map((f) => f.replace(/^\.\//, ""));
const selected =
  normalizedFilters.length === 0
    ? allFiles
    : allFiles.filter((file) => normalizedFilters.some((filter) => file.includes(filter)));

if (selected.length === 0) {
  console.error(
    `No *.drive.ts matched ${JSON.stringify(filters)}. Available:\n${allFiles.map((f) => `  - ${f}`).join("\n")}`,
  );
  process.exit(1);
}

const driveArgs = (file: string): string[] => {
  if (mode === "check") return ["check", `./${file}`];
  if (mode === "replay") return ["run", `./${file}`, "--export", "replay,video"];
  return ["run", `./${file}`];
};

for (const file of selected) {
  const args = driveArgs(file);
  console.error(`> opencode-drive ${args.join(" ")}`);
  const res = spawnSync(DRIVE_BIN, args, { cwd: E2E_ROOT, stdio: "inherit" });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}
