#!/usr/bin/env node
/**
 * Sales Hub — App Registry/Router CLI (zero-dependency).
 *
 * Discovers narrow apps by scanning projects/<dir>/hub.json at runtime;
 * there is no central registry file to keep in sync.
 *
 * Usage:
 *   node scripts/hub.mjs list [--all]
 *   node scripts/hub.mjs info <app>
 *   node scripts/hub.mjs install <app> | --all
 *   node scripts/hub.mjs run <app> [-- args...]
 *   node scripts/hub.mjs create <name> [--runtime node|python]
 *   node scripts/hub.mjs doctor
 */

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = readJson(path.join(ROOT, "hub.config.json"));
const PROJECTS_DIR = path.join(ROOT, CONFIG.projectsDir ?? "projects");

const RUNTIMES = new Set(["node", "python"]);
const REQUIRED_FIELDS = ["name", "description", "runtime", "entry"];

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Scan each projects/<dir>/hub.json and return app records (invalid manifests carry an `error`). */
function discoverApps() {
  if (!existsSync(PROJECTS_DIR)) return [];
  const apps = [];
  for (const entry of readdirSync(PROJECTS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(PROJECTS_DIR, entry.name);
    const manifestPath = path.join(dir, "hub.json");
    if (!existsSync(manifestPath)) continue;
    try {
      apps.push({ dir, dirName: entry.name, manifest: readJson(manifestPath) });
    } catch (err) {
      apps.push({ dir, dirName: entry.name, manifest: null, error: `invalid JSON in hub.json: ${err.message}` });
    }
  }
  return apps;
}

function findApp(name) {
  const app = discoverApps().find((a) => a.manifest?.name === name || a.dirName === name);
  if (!app) fail(`app "${name}" not found in ${path.relative(ROOT, PROJECTS_DIR)}/ — try: node scripts/hub.mjs list --all`);
  if (app.error) fail(`app "${name}": ${app.error}`);
  return app;
}

function isInstalled(app) {
  if (app.manifest.runtime === "node") return existsSync(path.join(app.dir, "node_modules"));
  return existsSync(path.join(app.dir, ".venv"));
}

function runCommand(app, commandName, extraArgs = []) {
  const command = app.manifest.commands?.[commandName];
  if (!command) fail(`app "${app.manifest.name}" defines no "${commandName}" command in hub.json`);
  const full = extraArgs.length ? `${command} ${extraArgs.map(shellQuote).join(" ")}` : command;
  console.log(`[hub] ${app.manifest.name} $ ${full}`);
  const result = spawnSync(full, { cwd: app.dir, shell: true, stdio: "inherit" });
  return result.status ?? 1;
}

function shellQuote(arg) {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

function fail(message) {
  console.error(`hub: ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------- commands

function cmdList(args) {
  const showAll = args.includes("--all");
  const apps = discoverApps().filter((a) => showAll || (!a.error && !a.manifest.template));
  if (apps.length === 0) {
    console.log(showAll ? "No apps found." : "No non-template apps yet. Create one: node scripts/hub.mjs create <name> --runtime node|python");
    return 0;
  }
  const rows = apps.map((a) =>
    a.error
      ? [a.dirName, "?", "✗", `INVALID — ${a.error}`]
      : [
          a.manifest.name + (a.manifest.template ? " (template)" : ""),
          a.manifest.runtime,
          isInstalled(a) ? "✓" : "✗",
          a.manifest.description ?? "",
        ],
  );
  printTable(["APP", "RUNTIME", "DEPS", "DESCRIPTION"], rows);
  return 0;
}

function printTable(header, rows) {
  const all = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...all.map((r) => String(r[i]).length)));
  for (const row of all) {
    console.log(row.map((cell, i) => String(cell).padEnd(widths[i])).join("  "));
  }
}

function cmdInfo(args) {
  const app = findApp(requireArg(args, "info"));
  console.log(JSON.stringify(app.manifest, null, 2));
  const readme = path.join(app.dir, "README.md");
  if (existsSync(readme)) {
    console.log("\n--- README (first lines) ---");
    console.log(readFileSync(readme, "utf8").split("\n").slice(0, 12).join("\n"));
  }
  return 0;
}

function cmdInstall(args) {
  if (args.includes("--all")) {
    let status = 0;
    for (const app of discoverApps().filter((a) => !a.error && !a.manifest.template)) {
      status = runCommand(app, "install") || status;
    }
    return status;
  }
  return runCommand(findApp(requireArg(args, "install")), "install");
}

function cmdRun(args) {
  const name = requireArg(args, "run");
  const sep = args.indexOf("--");
  const appArgs = sep === -1 ? [] : args.slice(sep + 1);
  return runCommand(findApp(name), "start", appArgs);
}

function cmdCreate(args) {
  const name = requireArg(args, "create");
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) fail(`app name must be kebab-case, got "${name}"`);
  const runtimeFlag = args.indexOf("--runtime");
  const runtime = runtimeFlag === -1 ? (CONFIG.defaults?.runtime ?? "node") : args[runtimeFlag + 1];
  if (!RUNTIMES.has(runtime)) fail(`unknown runtime "${runtime}" — expected node or python`);

  const templateDir = path.join(PROJECTS_DIR, CONFIG.templates[runtime]);
  if (!existsSync(templateDir)) fail(`template for runtime "${runtime}" not found at ${templateDir}`);
  const targetDir = path.join(PROJECTS_DIR, name);
  if (existsSync(targetDir)) fail(`projects/${name} already exists`);

  cpSync(templateDir, targetDir, { recursive: true });
  rmSync(path.join(targetDir, "node_modules"), { recursive: true, force: true });
  rmSync(path.join(targetDir, ".venv"), { recursive: true, force: true });

  // Rewrite hub.json: new name, drop template flag/tag
  const manifestPath = path.join(targetDir, "hub.json");
  const manifest = readJson(manifestPath);
  manifest.name = name;
  manifest.description = `TODO: one-line purpose of ${name}`;
  delete manifest.template;
  manifest.tags = (manifest.tags ?? []).filter((t) => t !== "template");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  // Rename in the runtime's own package metadata
  const pkgPath = path.join(targetDir, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = readJson(pkgPath);
    pkg.name = name;
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  }
  const pyprojectPath = path.join(targetDir, "pyproject.toml");
  if (existsSync(pyprojectPath)) {
    const toml = readFileSync(pyprojectPath, "utf8").replace(/^name = ".*"$/m, `name = "${name}"`);
    writeFileSync(pyprojectPath, toml);
  }

  console.log(`Created projects/${name} (${runtime}).`);
  console.log(`Next: edit projects/${name}/hub.json description + README.md, implement src/, then:`);
  console.log(`  node scripts/hub.mjs doctor && node scripts/hub.mjs run ${name}`);
  return 0;
}

function cmdDoctor() {
  const apps = discoverApps();
  const problems = [];
  const seen = new Map();
  for (const app of apps) {
    const label = `projects/${app.dirName}`;
    if (app.error) {
      problems.push(`${label}: ${app.error}`);
      continue;
    }
    const m = app.manifest;
    for (const field of REQUIRED_FIELDS) {
      if (!m[field]) problems.push(`${label}: hub.json missing required field "${field}"`);
    }
    if (m.runtime && !RUNTIMES.has(m.runtime)) problems.push(`${label}: unknown runtime "${m.runtime}"`);
    if (m.name && m.name !== app.dirName) problems.push(`${label}: hub.json name "${m.name}" must equal directory name`);
    if (!m.commands?.start) problems.push(`${label}: hub.json missing commands.start`);
    if (m.entry && !existsSync(path.join(app.dir, m.entry))) problems.push(`${label}: entry "${m.entry}" does not exist`);
    if (!existsSync(path.join(app.dir, "README.md"))) problems.push(`${label}: missing README.md`);
    if (m.name) {
      if (seen.has(m.name)) problems.push(`${label}: duplicate app name "${m.name}" (also in ${seen.get(m.name)})`);
      seen.set(m.name, label);
    }
  }
  if (problems.length) {
    console.error(`doctor: ${problems.length} problem(s) found:`);
    for (const p of problems) console.error(`  - ${p}`);
    return 1;
  }
  console.log(`doctor: ${apps.length} app(s) scanned, all manifests valid.`);
  return 0;
}

function requireArg(args, command) {
  const value = args.find((a) => !a.startsWith("--"));
  if (!value) fail(`usage: node scripts/hub.mjs ${command} <app>`);
  return value;
}

function cmdHelp() {
  console.log(`Sales Hub CLI — app registry/router

Commands:
  list [--all]                       List apps (--all includes templates/invalid)
  info <app>                         Show an app's manifest and README summary
  install <app> | --all              Run the app's install command
  run <app> [-- args...]             Run the app's start command
  create <name> [--runtime node|python]  Scaffold a new app from a template
  doctor                             Validate all hub.json manifests`);
  return 0;
}

const [command, ...rest] = process.argv.slice(2);
const commands = {
  list: cmdList,
  info: cmdInfo,
  install: cmdInstall,
  run: cmdRun,
  create: cmdCreate,
  doctor: cmdDoctor,
  help: cmdHelp,
};
const handler = commands[command] ?? cmdHelp;
process.exit(handler(rest));
