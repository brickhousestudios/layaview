// Layaview doctor, shots and the launch guard. Standard library only.
//
// doctor: diagnose the whole setup WITHOUT loading or calling the model. Every check says pass, warn or fail, what is
//   wrong, and the exact fix. Python packages are read with importlib.metadata only: laya, torch and the weights are
//   never imported. A running adapter or viewer is read through GET /healthz and GET / only.
// shots: apply the fixes that are safe and reversible (permissions, the data folder), and, only when asked for
//   explicitly, create ./.venv and install the pinned adapter dependencies. Shots never delete anything.
// guard: the pre-flight run by the launchers. It blocks a start that would be unsafe (a non-loopback bind, a
//   Tailscale Funnel in front of the ports, a data folder others can read, adapter packages off their pins).
//
// This file must not import src/jeview.ts: the doctor has to run on a machine where the viewer itself cannot.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { connect, createServer } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Status = "pass" | "warn" | "fail";
/** What a shot can repair by itself. Anything else carries a manual `fix`. */
export type ShotId = "permissions" | "install";
export type Check = { id: string; status: Status; title: string; detail: string; fix?: string; shot?: ShotId; score?: number };
export type Report = { ok: boolean; summary: Record<Status, number>; checks: Check[] };
export type PythonInfo = { executable: string; version: number[]; packages: Record<string, string | null> };

export const VIEWER_PORT = 4777, ADAPTER_PORT = 4778;
export const DEFAULT_MODEL = "convaiinnovations/laya-typed-decisions";
export const TORCH_CPU_INDEX = "https://download.pytorch.org/whl/cpu";
const DATABASE = "layaview.sqlite"; // the same name src/jeview.ts uses; kept here so the doctor never loads node:sqlite
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

export type DoctorOptions = {
  /** The repository: where adapter/requirements.txt and ./.venv live. */
  root?: string;
  env?: Record<string, string | undefined>;
  /** The data folder; defaults to ~/.local/share/layaview. */
  dir?: string;
  port?: number;
  layaPort?: number;
  nodeVersion?: string;
  /** Reads the Python version and package versions. Replaceable for tests. */
  probePython?: (python: string, packages: string[]) => PythonInfo | null;
  /** The output of `tailscale funnel status`, or null when Tailscale is not installed. Replaceable for tests. */
  funnelStatus?: () => string | null;
  /** Probe ports, a running adapter or viewer, and non-loopback reachability. Default true. */
  network?: boolean;
};

const done = (checks: Check[]): Report => {
  const summary = { pass: 0, warn: 0, fail: 0 };
  for (const check of checks) summary[check.status]++;
  return { ok: summary.fail === 0, summary, checks };
};
const home = (env: DoctorOptions["env"]) => env?.HOME || homedir();
export const defaultDir = (env: DoctorOptions["env"] = process.env) => join(home(env), ".local/share/layaview");

/** `name==version` lines from adapter/requirements.txt. */
export function pins(root = ROOT): Record<string, string> {
  const found: Record<string, string> = {};
  let text = "";
  try { text = readFileSync(join(root, "adapter/requirements.txt"), "utf8"); } catch { return found; }
  for (const line of text.split("\n")) {
    const match = /^\s*([A-Za-z0-9_.-]+)\s*==\s*([^\s#;]+)/.exec(line);
    if (match) found[match[1]!.toLowerCase()] = match[2]!;
  }
  return found;
}

/** The first executable called `name` on PATH. */
function which(name: string, env: DoctorOptions["env"]): string | null {
  for (const folder of (env?.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(folder, name);
    try { if (statSync(candidate).isFile()) return candidate; } catch { /* not here */ }
  }
  return null;
}

/** The Python the launchers would use, in their order: LAYAVIEW_PYTHON, ./.venv, python3 on PATH. */
export function resolvePython(root: string, env: DoctorOptions["env"]): { python: string | null; from: string } {
  if (env?.LAYAVIEW_PYTHON) return { python: env.LAYAVIEW_PYTHON, from: "LAYAVIEW_PYTHON" };
  const venv = join(root, ".venv/bin/python");
  if (existsSync(venv)) return { python: venv, from: "./.venv" };
  const system = which("python3", env);
  return { python: system, from: "python3 on PATH" };
}

// Reads versions only. -I keeps the repository's own files off sys.path, and nothing here imports a package.
const PROBE = `import json, sys
from importlib import metadata
packages = {}
for name in sys.argv[1:]:
    try:
        packages[name] = metadata.version(name)
    except metadata.PackageNotFoundError:
        packages[name] = None
print(json.dumps({"executable": sys.executable, "version": list(sys.version_info[:3]), "packages": packages}))`;

export function probePython(python: string, packages: string[]): PythonInfo | null {
  const run = spawnSync(python, ["-I", "-c", PROBE, ...packages], { encoding: "utf8", timeout: 20_000 });
  if (run.status !== 0) return null;
  try { return JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "") as PythonInfo; } catch { return null; }
}

export function checkNode(version: string): Check {
  const major = Number(version.split(".")[0]);
  return major >= 24
    ? { id: "node", status: "pass", title: `Node.js ${version}`, detail: "Node 24 or later runs the viewer with no packages installed." }
    : { id: "node", status: "fail", title: `Node.js ${version} is too old`, detail: "The viewer needs Node 24 or later (built-in SQLite and TypeScript type stripping).", fix: "Install Node 24: nvm install 24, brew install node@24, or https://nodejs.org/" };
}

const installFix = (root: string, env: DoctorOptions["env"]) => env?.LAYAVIEW_PYTHON
  ? `Install the pins into that environment: ${env.LAYAVIEW_PYTHON} -m pip install torch==${pins(root).torch ?? "2.2.2"} --index-url ${TORCH_CPU_INDEX} && ${env.LAYAVIEW_PYTHON} -m pip install -r adapter/requirements.txt`
  : "npm run shots -- --apply --install   (creates ./.venv and installs the pinned adapter dependencies)";

/** Python found, new enough, and every adapter package installed at its pinned version. */
export function checkPython(root: string, env: DoctorOptions["env"], probe = probePython): { checks: Check[]; info: PythonInfo | null; python: string | null } {
  const { python, from } = resolvePython(root, env);
  if (!python) return { python, info: null, checks: [{ id: "python", status: "fail", title: "No Python found", detail: "The Laya adapter runs in Python 3.10 or later. No LAYAVIEW_PYTHON, no ./.venv and no python3 on PATH.", fix: "Install Python 3.11 (brew install python@3.11, or your package manager), then: npm run shots -- --apply --install" }] };
  const wanted = pins(root), names = Object.keys(wanted);
  const info = probe(python, names);
  if (!info) return { python, info, checks: [{ id: "python", status: "fail", title: `Python at ${python} did not run`, detail: `Found through ${from}, but it could not be started.`, fix: from === "LAYAVIEW_PYTHON" ? "Point LAYAVIEW_PYTHON at a working Python 3.10+ interpreter, or unset it." : "Reinstall Python 3.11, or remove a broken ./.venv by hand and run: npm run shots -- --apply --install" }] };
  const checks: Check[] = [];
  const [major = 0, minor = 0, patch = 0] = info.version;
  const oldPython = major < 3 || (major === 3 && minor < 10);
  checks.push(oldPython
    ? { id: "python", status: "fail", title: `Python ${major}.${minor}.${patch} is too old`, detail: `Found through ${from} at ${python}. Laya 0.3.14 needs Python 3.10 or later.`, fix: "Install Python 3.11, then: npm run shots -- --apply --install" }
    : { id: "python", status: "pass", title: `Python ${major}.${minor}.${patch}`, detail: `Found through ${from} at ${python}.` });
  if (!names.length) {
    checks.push({ id: "deps", status: "warn", title: "No adapter pins found", detail: "adapter/requirements.txt is missing or has no name==version lines.", fix: "Restore adapter/requirements.txt from the repository: git checkout adapter/requirements.txt" });
    return { python, info, checks };
  }
  const missing = names.filter((name) => !info.packages[name]);
  const off = names.filter((name) => info.packages[name] && info.packages[name] !== wanted[name] && !info.packages[name]!.startsWith(`${wanted[name]}+`)); // torch's CPU wheel reports 2.2.2+cpu
  if (!missing.length && !off.length) checks.push({ id: "deps", status: "pass", title: "Adapter packages match their pins", detail: names.map((name) => `${name} ${info.packages[name]}`).join(", ") });
  else checks.push({
    id: "deps", status: "fail", title: [missing.length ? `missing: ${missing.join(", ")}` : "", off.length ? `off their pins: ${off.join(", ")}` : ""].filter(Boolean).join("; ").replace(/^/, "Adapter packages "),
    detail: [...missing.map((name) => `${name} not installed (pin ${wanted[name]})`), ...off.map((name) => `${name} ${info.packages[name]} installed, pin is ${wanted[name]}`)].join("; "),
    fix: installFix(root, env), ...(env?.LAYAVIEW_PYTHON || oldPython ? {} : { shot: "install" as const }),
  });
  return { python, info, checks };
}

export function checkRevision(env: DoctorOptions["env"], cachedSha: string | null): Check {
  const revision = env?.LAYA_REVISION?.trim();
  const pinLine = cachedSha ? `export LAYA_REVISION=${cachedSha}   (the revision already in your model cache)` : "export LAYA_REVISION=<commit sha from the model's Hugging Face history>";
  if (!revision) return { id: "revision", status: "warn", title: "Model revision is not pinned", detail: "Without LAYA_REVISION the adapter loads whatever the model repository's main branch holds today, so answers can change under you.", fix: pinLine };
  if (!/^[0-9a-f]{40}$/.test(revision)) return { id: "revision", status: "warn", title: `LAYA_REVISION=${revision} is not a commit sha`, detail: "A branch or tag name can move. Pin a 40-character commit sha for repeatable answers.", fix: pinLine };
  return { id: "revision", status: "pass", title: "Model revision pinned", detail: `LAYA_REVISION=${revision}` };
}

/** Where the Hugging Face cache keeps this model, and what it holds. Reads folders only: nothing is downloaded. */
export function modelCache(env: DoctorOptions["env"]): { model: string; local: boolean; folder: string; snapshots: string[]; main: string | null } {
  const model = env?.LAYA_MODEL?.trim() || DEFAULT_MODEL;
  const pathLike = isAbsolute(model) || model.startsWith(".") || model.startsWith("~");
  if (pathLike) return { model, local: true, folder: resolve(model.replace(/^~(?=\/|$)/, home(env))), snapshots: [], main: null };
  const hub = env?.HF_HUB_CACHE || join(env?.HF_HOME || join(env?.XDG_CACHE_HOME || join(home(env), ".cache"), "huggingface"), "hub");
  const folder = join(hub, `models--${model.replace(/\//g, "--")}`);
  let snapshots: string[] = [], main: string | null = null;
  try { snapshots = readdirSync(join(folder, "snapshots")); } catch { /* not cached */ }
  try { main = readFileSync(join(folder, "refs/main"), "utf8").trim() || null; } catch { /* no ref */ }
  return { model, local: false, folder, snapshots, main };
}

export function checkModel(env: DoctorOptions["env"]): Check {
  const cache = modelCache(env), revision = env?.LAYA_REVISION?.trim();
  if (cache.local) return existsSync(join(cache.folder, "config.json")) || (existsSync(cache.folder) && readdirSync(cache.folder).length)
    ? { id: "model", status: "pass", title: "Local model directory present", detail: `LAYA_MODEL=${cache.model} (${cache.folder})` }
    : { id: "model", status: "fail", title: "Local model directory not found", detail: `LAYA_MODEL points at ${cache.folder}, which is missing or empty.`, fix: `Point LAYA_MODEL at the folder holding the model files, or unset it to use ${DEFAULT_MODEL}.` };
  if (!cache.snapshots.length) return { id: "model", status: "warn", title: "Model not in the local cache yet", detail: `${cache.model} is not under ${cache.folder}. The adapter downloads it the first time it starts (needs network once).`, fix: "Nothing to do now; start the stack once with network access: ./scripts/run-layaview.sh" };
  if (revision && !cache.snapshots.includes(revision)) return { id: "model", status: "warn", title: "Pinned revision not cached", detail: `The cache holds ${cache.snapshots.join(", ")}, not ${revision}. The adapter downloads it at first start.`, fix: "Start the stack once with network access, or set LAYA_REVISION to a cached snapshot." };
  return { id: "model", status: "pass", title: "Model in the local cache", detail: `${cache.model}: ${revision ? `revision ${revision}` : `${cache.snapshots.length} snapshot(s)`} under ${cache.folder}` };
}

const tooOpen = (path: string, mode: number): Check | null => {
  let stat;
  try { stat = statSync(path); } catch { return null; }
  const actual = stat.mode & 0o777;
  return actual & 0o077 ? { id: "", status: "fail", title: "", detail: `${path} is ${actual.toString(8).padStart(4, "0")}; other users on this machine can read it.`, fix: `npm run shots -- --apply   (or: chmod ${mode.toString(8)} ${path})`, shot: "permissions" } : null;
};

/** The data folder 0700, the database (and its WAL files) 0600, backups too. */
export function checkData(dir: string): Check[] {
  const checks: Check[] = [];
  if (!existsSync(dir)) return [{ id: "data-dir", status: "pass", title: "Data folder not created yet", detail: `${dir} is created 0700 at first start.` }];
  const folder = tooOpen(dir, 0o700);
  checks.push(folder ? { ...folder, id: "data-dir", title: "Data folder is readable by others" } : { id: "data-dir", status: "pass", title: "Data folder is private", detail: `${dir} is 0700.` });
  const database = join(dir, DATABASE);
  if (!existsSync(database)) checks.push({ id: "database", status: "pass", title: "No database yet", detail: `${database} is created 0600 at first start.` });
  else {
    const open = [database, `${database}-wal`, `${database}-shm`].map((path) => tooOpen(path, 0o600)).filter((check) => check !== null);
    checks.push(open.length ? { ...open[0]!, id: "database", title: "Database is readable by others", detail: open.map((check) => check.detail).join(" ") } : { id: "database", status: "pass", title: "Database is private", detail: `${database} is 0600.` });
  }
  const backups = join(dir, "backups");
  if (existsSync(backups)) {
    const open = [tooOpen(backups, 0o700), ...readdirSync(backups).map((name) => tooOpen(join(backups, name), 0o600))].filter((check) => check !== null);
    checks.push(open.length ? { ...open[0]!, id: "backups", title: "History backups are readable by others", detail: open.map((check) => check.detail).join(" ") } : { id: "backups", status: "pass", title: "History backups are private", detail: `${backups} is 0700 and its files 0600.` });
  }
  return checks;
}

/** Ports that `tailscale funnel status` shows proxied to the public internet. */
export function funnelPorts(status: string, ports: number[]): number[] {
  const exposed = new Set<number>();
  let funnel = false;
  for (const line of status.split("\n")) {
    if (/^\S+:\/\/\S+/.test(line.trim()) && !line.trim().startsWith("|")) funnel = /funnel on/i.test(line);
    if (!funnel) continue;
    for (const port of ports) if (new RegExp(`(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}(\\D|$)`).test(line) || new RegExp(`proxy\\s+${port}\\b`).test(line)) exposed.add(port);
  }
  return [...exposed];
}

export function readFunnelStatus(env: DoctorOptions["env"]): string | null {
  const binary = which("tailscale", env) ?? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"].find((path) => existsSync(path));
  if (!binary) return null;
  const run = spawnSync(binary, ["funnel", "status"], { encoding: "utf8", timeout: 4000 });
  return `${run.stdout ?? ""}${run.stderr ?? ""}`;
}

export function checkFunnel(status: string | null, ports: number[]): Check {
  if (status === null) return { id: "funnel", status: "pass", title: "Tailscale not installed", detail: "No Tailscale Funnel can expose Layaview." };
  const exposed = funnelPorts(status, ports);
  return exposed.length
    ? { id: "funnel", status: "fail", title: `Tailscale Funnel exposes port ${exposed.join(", ")} to the internet`, detail: "Layaview has no authentication. A Funnel puts every record and the decision endpoint on the public internet.", fix: "Run `tailscale funnel status` and turn off the entry that proxies to Layaview (for example: tailscale funnel --https=443 off). Tailscale Serve on your tailnet is the sanctioned remote route." }
    : { id: "funnel", status: "pass", title: "No Tailscale Funnel in front of Layaview", detail: `Checked \`tailscale funnel status\` for ports ${ports.join(", ")}.` };
}

export function checkAllowHost(value: string | undefined): Check | null {
  const host = value?.trim().toLowerCase();
  if (!host) return null;
  return host.endsWith(".ts.net")
    ? { id: "allow-host", status: "pass", title: `Extra Host allowed: ${host}`, detail: "A tailnet name, for Tailscale Serve on your private tailnet." }
    : { id: "allow-host", status: "warn", title: `Extra Host allowed: ${host}`, detail: "Not a *.ts.net name. Layaview has no authentication: whatever routes this name to it must be private to you.", fix: "Use your node's <node>.<tailnet>.ts.net name with Tailscale Serve, or remove --allow-host / LAYAVIEW_ALLOW_HOST." };
}

/** Arguments a launcher was given that would widen the bind past loopback. Layaview has no such option on purpose. */
export function bindProblems(args: string[]): string[] {
  const problems: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const argument = args[i]!, flag = argument.split("=")[0]!;
    if (["--host", "--bind", "--listen", "--address", "-H"].includes(flag)) problems.push(`${flag} ${argument.includes("=") ? argument.slice(flag.length + 1) : args[++i] ?? ""}`.trim());
    else if (/^(0\.0\.0\.0|::|\[::\]|\*)(:\d+)?$/.test(argument)) problems.push(argument);
  }
  return problems;
}

// ---------- network: ports, running services, exposure ----------
const portFree = (port: number) => new Promise<boolean>((accept) => {
  const server = createServer();
  server.once("error", () => accept(false));
  server.listen(port, "127.0.0.1", () => server.close(() => accept(true)));
});
const reachable = (host: string, port: number, ms = 400) => new Promise<boolean>((accept) => {
  const socket = connect({ host, port });
  const end = (value: boolean) => { socket.destroy(); accept(value); };
  socket.setTimeout(ms, () => end(false));
  socket.once("connect", () => end(true));
  socket.once("error", () => end(false));
});
async function read(url: string): Promise<{ status: number; text: string } | null> {
  try { const response = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: "manual" }); return { status: response.status, text: (await response.text()).slice(0, 20_000) }; } catch { return null; }
}
function listener(port: number, env: DoctorOptions["env"]): string | null {
  const lsof = which("lsof", env);
  if (!lsof) return null;
  const run = spawnSync(lsof, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], { encoding: "utf8", timeout: 2000 });
  const pid = /^p(\d+)/m.exec(run.stdout ?? "")?.[1], command = /^c(.+)$/m.exec(run.stdout ?? "")?.[1];
  return pid ? `${command ?? "a process"} (pid ${pid})` : null;
}
/** What is on a loopback port: the Laya adapter, the viewer, something else, or nothing. GET only. */
export async function identify(port: number): Promise<{ kind: "free" | "adapter" | "viewer" | "other"; health?: Record<string, unknown> }> {
  if (await portFree(port)) return { kind: "free" };
  const health = await read(`http://127.0.0.1:${port}/healthz`);
  if (health?.status === 200) {
    try { const value = JSON.parse(health.text) as Record<string, unknown>; if (value.backend === "laya") return { kind: "adapter", health: value }; } catch { /* not the adapter */ }
  }
  const page = await read(`http://127.0.0.1:${port}/`);
  if (page?.status === 200 && /<title>Layaview<\/title>/i.test(page.text)) return { kind: "viewer" };
  return { kind: "other" };
}
/** Non-loopback addresses of this machine where the port answers. */
async function exposedOn(port: number): Promise<string[]> {
  const addresses = Object.values(networkInterfaces()).flat().filter((entry) => entry && !entry.internal && !entry.address.startsWith("fe80")).map((entry) => entry!.address);
  const open = await Promise.all(addresses.map(async (address) => (await reachable(address, port)) ? address : null));
  return open.filter((address) => address !== null);
}

async function checkPort(role: "viewer" | "adapter", port: number, env: DoctorOptions["env"]): Promise<Check[]> {
  const found = await identify(port), name = role === "viewer" ? "viewer" : "Laya adapter", other = role === "viewer" ? "adapter" : "viewer";
  const checks: Check[] = [];
  if (found.kind === "free") checks.push({ id: `port-${role}`, status: "pass", title: `Port ${port} is free for the ${name}`, detail: `Nothing listens on 127.0.0.1:${port}.` });
  else if (found.kind === role) checks.push({ id: `port-${role}`, status: "pass", title: `The ${name} is already running on ${port}`, detail: role === "adapter" ? `GET /healthz: model ${String(found.health?.model)}, revision ${String(found.health?.revision ?? "unpinned")}, device ${String(found.health?.device)}.` : `GET / answers with the Layaview page at http://127.0.0.1:${port}/.` });
  else {
    const who = found.kind === other ? `the Layaview ${other === "viewer" ? "viewer" : "Laya adapter"}` : listener(port, env) ?? "another program";
    checks.push({ id: `port-${role}`, status: "fail", title: `Port ${port} is taken by ${who}`, detail: `The ${name} cannot start on 127.0.0.1:${port}.`, fix: role === "viewer" ? `Stop ${who}, or start Layaview on another port: LAYAVIEW_PORT=${port + 2} ./scripts/run-layaview.sh (or --port ${port + 2})` : `Stop ${who}, or run the adapter on another port: LAYA_PORT=${port + 2} ./scripts/run-layaview.sh` });
  }
  if (found.kind === "adapter" && role === "adapter" && !found.health?.revision) checks.push({ id: "adapter-revision", status: "warn", title: "The running adapter has no pinned revision", detail: "Its /healthz reports revision null.", fix: "Restart it with LAYA_REVISION=<commit sha> set." });
  if (found.kind !== "free") {
    const wide = await exposedOn(port);
    checks.push(wide.length
      ? { id: `exposure-${role}`, status: "fail", title: `Port ${port} answers on ${wide.join(", ")}`, detail: "Something on this port is reachable from other machines, not just loopback. Layaview has no authentication.", fix: `Stop whatever binds 0.0.0.0:${port} (${listener(port, env) ?? "check: lsof -nP -iTCP:" + port + " -sTCP:LISTEN"}); Layaview itself binds only 127.0.0.1.` }
      : { id: `exposure-${role}`, status: "pass", title: `Port ${port} is loopback only`, detail: "It does not answer on this machine's network addresses." });
  }
  return checks;
}

// ---------- text coverage ----------
// "A model shouldn't need vision to see what Layaview shows." Text coverage is the share of the viewer's controls and
// view elements that can be reached in words: every one needs an accessible name (aria-label, aria-labelledby, title,
// a <label for>, or its own text). The same words are what a screen reader says and what an agent reads.
//   text coverage = elements with a name / all controls and view elements
// The map's state (run, zoom, layout, questions, answers) is covered by its text twin, the describe-view description,
// whose own test fails when a field of the view state is missing from the words.
export type Coverage = { total: number; covered: number; score: number; missing: string[] };
const NAMED_ROLES = new Set(["button", "link", "menuitem", "menuitemradio", "menuitemcheckbox", "switch", "tab", "checkbox", "radio", "slider", "dialog", "application", "img", "region", "menu", "listbox", "option", "status", "tooltip"]);
const OWN_TEXT = new Set(["button", "a", "summary", "option", "label"]);
const textRoles = new Set(["button", "link", "menuitem", "menuitemradio", "menuitemcheckbox", "switch", "tab", "option", "checkbox", "radio"]);
const attrsOf = (raw: string) => {
  const attrs: Record<string, string> = {};
  for (const m of raw.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g)) attrs[m[1]!.toLowerCase()] = (m[2] ?? "").replace(/^["']|["']$/g, "");
  return attrs;
};
const plainText = (html: string) => html.replace(/<svg\b[\s\S]*?<\/svg>/gi, "").replace(/<[^>]*>/g, "").replace(/&[a-z#0-9]+;/gi, "x").trim();
/** Every control and view element in a page, and which of them have words. */
export function textCoverage(html: string): Coverage {
  const page = html.replace(/<!--[\s\S]*?-->/g, "");
  const ids = new Set([...page.matchAll(/\sid\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]!));
  const labelled = new Set([...page.matchAll(/<label\b[^>]*\sfor\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]!));
  let total = 0, covered = 0;
  const missing: string[] = [];
  for (const m of page.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g)) {
    const tag = m[1]!.toLowerCase(), a = attrsOf(m[2]!), role = a.role?.split(/\s+/)[0] ?? "";
    if (a["aria-hidden"] === "true" || role === "presentation" || role === "none") continue;
    const control = ["button", "select", "textarea", "canvas", "dialog"].includes(tag) || (tag === "a" && "href" in a) || (tag === "input" && a.type !== "hidden") || NAMED_ROLES.has(role) || a.tabindex === "0";
    if (!control) continue;
    total++;
    let named = !!(a["aria-label"]?.trim() || a.title?.trim() || (a.id && labelled.has(a.id)) || (a["aria-labelledby"] && a["aria-labelledby"].split(/\s+/).every((id) => ids.has(id))));
    if (!named && (OWN_TEXT.has(tag) || textRoles.has(role))) {
      const end = page.toLowerCase().indexOf(`</${tag}>`, m.index! + m[0].length);
      named = end > 0 && plainText(page.slice(m.index! + m[0].length, end)).length > 0;
    }
    if (role === "status" || role === "tooltip") named = true; // a live region's words are what it announces
    if (named) covered++;
    else missing.push(`<${tag}${a.id ? ` id="${a.id}"` : ""}${role ? ` role="${role}"` : ""}>`);
  }
  return { total, covered, score: total ? covered / total : 1, missing };
}
function checkTextCoverage(root: string): Check | null {
  const file = join(root, "ui", "index.html");
  if (!existsSync(file)) return null;
  const c = textCoverage(readFileSync(file, "utf8")), percent = Math.floor(c.score * 1000) / 10;
  return c.covered === c.total
    ? { id: "text-coverage", status: "pass", title: `Text coverage ${percent}%`, detail: `All ${c.total} controls and view elements have words a screen reader or an agent can read; the map itself is described by layaview_describe_view.`, score: c.score }
    : { id: "text-coverage", status: "warn", title: `Text coverage ${percent}%`, detail: `${c.total - c.covered} of ${c.total} controls have no words: ${c.missing.join(", ")}.`, fix: "Give each one an aria-label, aria-labelledby, a <label for>, or visible text.", score: c.score };
}

/** The whole diagnosis. Never loads, imports or calls the model. */
export async function doctor(options: DoctorOptions = {}): Promise<Report> {
  const root = options.root ?? ROOT, env = options.env ?? process.env;
  const port = options.port ?? (Number(env.LAYAVIEW_PORT) || VIEWER_PORT), layaPort = options.layaPort ?? (Number(env.LAYA_PORT) || ADAPTER_PORT);
  const checks: Check[] = [checkNode(options.nodeVersion ?? process.versions.node)];
  checks.push(...checkPython(root, env, options.probePython).checks);
  checks.push(checkRevision(env, modelCache(env).main), checkModel(env));
  if (options.network !== false) checks.push(...await checkPort("viewer", port, env), ...await checkPort("adapter", layaPort, env));
  checks.push(checkFunnel((options.funnelStatus ?? (() => readFunnelStatus(env)))(), [port, layaPort]));
  const allow = checkAllowHost(env.LAYAVIEW_ALLOW_HOST);
  if (allow) checks.push(allow);
  checks.push(...checkData(options.dir ?? defaultDir(env)));
  const coverage = checkTextCoverage(root);
  if (coverage) checks.push(coverage);
  return done(checks);
}

// ---------- guard ----------
export type GuardResult = { ok: boolean; blocks: Check[]; warnings: Check[] };
const option = (args: string[], name: string) => {
  for (const [i, argument] of args.entries()) {
    if (argument === name) return args[i + 1];
    if (argument.startsWith(`${name}=`)) return argument.slice(name.length + 1);
  }
  return undefined;
};

/** Pre-flight for the launchers. `stack` also checks the Python side, for scripts/run-layaview.sh. */
export function guard(options: DoctorOptions & { args?: string[]; stack?: boolean } = {}): GuardResult {
  const root = options.root ?? ROOT, env = options.env ?? process.env, args = options.args ?? [];
  const port = Number(option(args, "--port")) || options.port || Number(env.LAYAVIEW_PORT) || VIEWER_PORT, layaPort = options.layaPort ?? (Number(env.LAYA_PORT) || ADAPTER_PORT);
  const blocks: Check[] = [], warnings: Check[] = [];
  const bind = bindProblems(args);
  if (bind.length) blocks.push({ id: "bind", status: "fail", title: `Refusing a non-loopback bind: ${bind.join(", ")}`, detail: "Layaview listens on 127.0.0.1 only and has no authentication. There is no supported way to bind another interface.", fix: "Drop that argument. For your other devices use Tailscale Serve on your tailnet with --allow-host <node>.<tailnet>.ts.net." });
  const allow = checkAllowHost(option(args, "--allow-host") ?? env.LAYAVIEW_ALLOW_HOST);
  if (allow?.status === "warn") warnings.push(allow);
  const funnel = checkFunnel((options.funnelStatus ?? (() => readFunnelStatus(env)))(), [port, layaPort]);
  if (funnel.status === "fail") blocks.push(funnel);
  for (const check of checkData(resolve(option(args, "--dir")?.replace(/^~(?=\/|$)/, home(env)) ?? options.dir ?? defaultDir(env)))) if (check.status === "fail") blocks.push(check);
  if (options.stack) {
    for (const check of checkPython(root, env, options.probePython).checks) {
      if (check.status !== "fail") continue;
      if (check.id === "deps" && env.LAYAVIEW_ALLOW_UNPINNED === "1") warnings.push({ ...check, status: "warn", detail: `${check.detail} (allowed by LAYAVIEW_ALLOW_UNPINNED=1)` });
      else blocks.push(check);
    }
    const revision = checkRevision(env, modelCache(env).main);
    if (revision.status !== "pass") warnings.push(revision);
  }
  return { ok: blocks.length === 0, blocks, warnings };
}

// ---------- shots ----------
export type ShotAction = { id: string; title: string; status: "planned" | "applied" | "skipped" | "manual" | "failed"; command?: string; detail?: string };
/** What `shots --apply` would do for this report, without doing it. */
export function planShots(report: Report, options: { install?: boolean } = {}): ShotAction[] {
  const actions: ShotAction[] = [];
  for (const check of report.checks) {
    if (check.status === "pass") continue;
    if (check.shot === "permissions") actions.push({ id: `chmod-${check.id}`, title: `Make private: ${check.title}`, status: "planned", detail: check.detail });
    else if (check.shot === "install") actions.push(options.install
      ? { id: "install", title: "Create ./.venv and install the pinned adapter dependencies", status: "planned", command: "python3 -m venv .venv; .venv/bin/python -m pip install torch==<pin> --index-url " + TORCH_CPU_INDEX + "; .venv/bin/python -m pip install -r adapter/requirements.txt" }
      : { id: "install", title: "Create ./.venv and install the pinned adapter dependencies", status: "skipped", detail: "Installing packages needs an explicit opt-in.", command: "npm run shots -- --apply --install" });
    else actions.push({ id: check.id, title: check.title, status: "manual", ...(check.fix ? { command: check.fix } : {}) });
  }
  return actions;
}

function chmodInside(dir: string): ShotAction[] {
  const actions: ShotAction[] = [], database = join(dir, DATABASE), backups = join(dir, "backups");
  const targets: [string, number][] = [[dir, 0o700], [database, 0o600], [`${database}-wal`, 0o600], [`${database}-shm`, 0o600]];
  if (existsSync(backups)) targets.push([backups, 0o700], ...readdirSync(backups).map((name): [string, number] => [join(backups, name), 0o600]));
  for (const [path, mode] of targets) {
    let actual: number;
    try { actual = statSync(path).mode & 0o777; } catch { continue; }
    if (!(actual & 0o077)) continue;
    try { chmodSync(path, mode); actions.push({ id: "chmod", title: `${path}: ${actual.toString(8)} -> ${mode.toString(8)}`, status: "applied", command: `chmod ${mode.toString(8)} ${path}` }); }
    catch (error) { actions.push({ id: "chmod", title: `${path}: could not chmod`, status: "failed", detail: (error as Error).message }); }
  }
  return actions;
}

function run(command: string, args: string[], cwd: string): { ok: boolean; output: string } {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 60 * 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`;
  return { ok: result.status === 0, output: output.slice(-1500) };
}

function install(root: string, env: DoctorOptions["env"], python: string | null): ShotAction[] {
  const actions: ShotAction[] = [], venvPython = join(root, ".venv/bin/python"), torch = pins(root).torch;
  if (!existsSync(venvPython)) {
    const base = python && python !== venvPython ? python : which("python3", env);
    if (!base) return [{ id: "venv", title: "Create ./.venv", status: "failed", detail: "No python3 to create it with. Install Python 3.11 first." }];
    const made = run(base, ["-m", "venv", join(root, ".venv")], root);
    actions.push({ id: "venv", title: "Create ./.venv", status: made.ok ? "applied" : "failed", command: `${base} -m venv .venv`, ...(made.ok ? {} : { detail: made.output }) });
    if (!made.ok) return actions;
  }
  if (torch) {
    const step = run(venvPython, ["-m", "pip", "install", `torch==${torch}`, "--index-url", TORCH_CPU_INDEX], root);
    actions.push({ id: "torch", title: `Install torch ${torch} (CPU wheel)`, status: step.ok ? "applied" : "failed", command: `.venv/bin/python -m pip install torch==${torch} --index-url ${TORCH_CPU_INDEX}`, ...(step.ok ? {} : { detail: step.output }) });
    if (!step.ok) return actions;
  }
  const step = run(venvPython, ["-m", "pip", "install", "-r", join(root, "adapter/requirements.txt")], root);
  actions.push({ id: "requirements", title: "Install adapter/requirements.txt", status: step.ok ? "applied" : "failed", command: ".venv/bin/python -m pip install -r adapter/requirements.txt", ...(step.ok ? {} : { detail: step.output }) });
  return actions;
}

/** Apply the safe fixes. Packages are installed only with `install: true`, and only into ./.venv. Nothing is deleted. */
export async function shots(options: DoctorOptions & { install?: boolean } = {}): Promise<{ before: Report; actions: ShotAction[]; after: Report }> {
  const root = options.root ?? ROOT, env = options.env ?? process.env, dir = options.dir ?? defaultDir(env);
  const before = await doctor(options), actions: ShotAction[] = [];
  if (before.checks.some((check) => check.shot === "permissions" && check.status === "fail")) actions.push(...chmodInside(dir));
  if (before.checks.some((check) => check.shot === "install" && check.status === "fail")) {
    if (options.install) actions.push(...install(root, env, resolvePython(root, env).python));
    else actions.push({ id: "install", title: "Create ./.venv and install the pinned adapter dependencies", status: "skipped", detail: "Installing packages needs an explicit opt-in.", command: "npm run shots -- --apply --install" });
  }
  for (const check of before.checks) if (check.status !== "pass" && !check.shot) actions.push({ id: check.id, title: check.title, status: "manual", ...(check.fix ? { command: check.fix } : {}) });
  const after = await doctor(options);
  return { before, actions, after };
}

// ---------- text output ----------
export function formatReport(report: Report): string {
  const lines = ["Layaview doctor (the model is not loaded)", ""];
  for (const check of report.checks) {
    lines.push(`${check.status.toUpperCase().padEnd(4)}  ${check.title}`);
    if (check.status !== "pass") lines.push(`      ${check.detail}`);
    if (check.fix && check.status !== "pass") lines.push(`      fix: ${check.fix}`);
  }
  lines.push("", `${report.summary.fail} fail, ${report.summary.warn} warn, ${report.summary.pass} pass`);
  return lines.join("\n");
}
