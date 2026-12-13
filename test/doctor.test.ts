import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DEFAULT_REVISION, bindProblems, checkData, checkModel, checkNode, checkPython, checkRevision, doctor, funnelPorts, guard, identify, planShots, probePython, resolvePython, shots, type PythonInfo } from "../src/doctor.ts";

type Hooks = { after(fn: () => unknown): void };
const SHA = "0123456789abcdef0123456789abcdef01234567";
const PINS = "laya==0.3.14\ntorch==2.2.2  # cpu wheel\ntransformers==4.57.6\n";
const mode = (path: string) => statSync(path).mode & 0o777;

function temp(t: Hooks) {
  const dir = mkdtempSync(join(tmpdir(), "layaview-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
/** A repository stand-in: just adapter/requirements.txt. */
function repo(t: Hooks, requirements = PINS) {
  const root = temp(t);
  mkdirSync(join(root, "adapter"));
  writeFileSync(join(root, "adapter/requirements.txt"), requirements);
  return root;
}
const probe = (version: number[], packages: Record<string, string | null>) => (python: string): PythonInfo => ({ executable: python, version, packages });
const pinned = { laya: "0.3.14", torch: "2.2.2", transformers: "4.57.6" };
/** A data folder with the given modes. */
function data(t: Hooks, dirMode: number, dbMode?: number) {
  const dir = join(temp(t), "data");
  mkdirSync(dir);
  chmodSync(dir, dirMode);
  if (dbMode !== undefined) { writeFileSync(join(dir, "layaview.sqlite"), ""); chmodSync(join(dir, "layaview.sqlite"), dbMode); }
  return dir;
}
const quiet = { network: false, funnelStatus: () => null } as const;

test("node: 24 and later pass, older fails with an install line", () => {
  assert.equal(checkNode("24.1.0").status, "pass");
  assert.equal(checkNode("25.0.0").status, "pass");
  const old = checkNode("22.11.0");
  assert.equal(old.status, "fail");
  assert.match(old.fix ?? "", /Node 24/);
});

test("python: resolved in launcher order, LAYAVIEW_PYTHON, then ./.venv, then python3 on PATH", (t) => {
  const root = repo(t), bin = temp(t);
  writeFileSync(join(bin, "python3"), "");
  assert.deepEqual(resolvePython(root, { PATH: bin }), { python: join(bin, "python3"), from: "python3 on PATH" });
  mkdirSync(join(root, ".venv/bin"), { recursive: true });
  writeFileSync(join(root, ".venv/bin/python"), "");
  assert.equal(resolvePython(root, { PATH: bin }).from, "./.venv");
  assert.deepEqual(resolvePython(root, { PATH: bin, LAYAVIEW_PYTHON: "/opt/py" }), { python: "/opt/py", from: "LAYAVIEW_PYTHON" });
  assert.equal(resolvePython(repo(t), { PATH: "" }).python, null);
});

test("python: packages at their pins pass, torch's +cpu wheel counts as the pin", (t) => {
  const root = repo(t);
  const { checks } = checkPython(root, { LAYAVIEW_PYTHON: "/py" }, probe([3, 11, 9], { ...pinned, torch: "2.2.2+cpu" }));
  assert.deepEqual(checks.map((check) => [check.id, check.status]), [["python", "pass"], ["deps", "pass"]]);
});

test("python: missing and off-pin packages fail with an install fix; only an own ./.venv gets the install shot", (t) => {
  const root = repo(t);
  const deps = (env: Record<string, string>) => checkPython(root, env, probe([3, 12, 0], { laya: null, torch: "2.4.0", transformers: "4.57.6" })).checks.find((check) => check.id === "deps")!;
  const own = deps({ PATH: "/usr/bin" });
  assert.equal(own.status, "fail");
  assert.match(own.title, /missing: laya/);
  assert.match(own.title, /off their pins: torch/);
  assert.match(own.detail, /torch 2\.4\.0 installed, pin is 2\.2\.2/);
  assert.equal(own.shot, "install");
  const theirs = deps({ LAYAVIEW_PYTHON: "/their/python" });
  assert.equal(theirs.shot, undefined, "never pip-install into an interpreter the user chose");
  assert.match(theirs.fix ?? "", /\/their\/python -m pip install torch==2\.2\.2/);
});

test("python: too old, missing, or not starting each fail", (t) => {
  const root = repo(t);
  const old = checkPython(root, { LAYAVIEW_PYTHON: "/py" }, probe([3, 9, 6], pinned)).checks;
  assert.equal(old[0]!.status, "fail");
  assert.match(old[0]!.title, /3\.9\.6 is too old/);
  assert.equal(checkPython(repo(t), { PATH: "" }).checks[0]!.title, "No Python found");
  assert.match(checkPython(root, { LAYAVIEW_PYTHON: "/py" }, () => null).checks[0]!.title, /did not run/);
});

test("python: the real probe reads versions without importing anything", () => {
  const python = resolvePython("/nonexistent", process.env).python;
  if (!python) return;
  const info = probePython(python, ["pip", "layaview-no-such-package"]);
  assert.ok(info);
  assert.equal(info.version[0], 3);
  assert.equal(info.packages["layaview-no-such-package"], null);
});

test("revision: default is pinned independently of cache; custom repos need an explicit full commit", () => {
  assert.equal(DEFAULT_REVISION, "4d97aac55f30519d9a992818523e81cd33eedc94");
  assert.equal(checkRevision({}, SHA).detail, `LAYA_REVISION=${DEFAULT_REVISION}`);
  const custom = { LAYA_MODEL: "test/alternate" };
  assert.equal(checkRevision(custom, SHA).status, "fail");
  assert.match(checkRevision(custom, null).fix ?? "", /^export LAYA_REVISION=<commit sha/);
  assert.equal(checkRevision({ LAYA_REVISION: "main" }, null).status, "fail");
  assert.equal(checkRevision({ ...custom, LAYA_REVISION: SHA }, null).status, "pass");
  assert.equal(checkRevision({ LAYA_MODEL: "./local" }, null).status, "warn");
  assert.equal(checkRevision({ LAYA_MODEL: "./local", LAYA_REVISION: SHA }, null).status, "fail");
});

test("model: reads the Hugging Face cache folders only", (t) => {
  const hf = temp(t), env = { HF_HOME: hf };
  assert.equal(checkModel(env).status, "warn");
  const folder = join(hf, "hub/models--convaiinnovations--laya-typed-decisions");
  mkdirSync(join(folder, "snapshots", SHA), { recursive: true });
  mkdirSync(join(folder, "refs"));
  writeFileSync(join(folder, "refs/main"), `${SHA}\n`);
  assert.equal(checkModel(env).status, "warn", "cached main is not the pinned snapshot");
  mkdirSync(join(folder, "snapshots", DEFAULT_REVISION));
  assert.equal(checkModel(env).status, "pass");
  assert.equal(checkModel({ ...env, LAYA_REVISION: "f".repeat(40) }).status, "warn");
  assert.equal(checkModel({ ...env, LAYA_REVISION: SHA }).status, "pass");
  assert.equal(checkModel({ LAYA_MODEL: join(hf, "nowhere") }).status, "fail");
  assert.equal(checkModel({ LAYA_MODEL: folder }).status, "pass");
});

test("data: a folder or database others can read fails with the permissions shot", (t) => {
  assert.deepEqual(checkData(join(temp(t), "absent")).map((check) => check.status), ["pass"]);
  assert.deepEqual(checkData(data(t, 0o700, 0o600)).map((check) => check.status), ["pass", "pass"]);
  const open = checkData(data(t, 0o755, 0o644));
  assert.deepEqual(open.map((check) => [check.id, check.status, check.shot]), [["data-dir", "fail", "permissions"], ["database", "fail", "permissions"]]);
  assert.match(open[1]!.detail, /0644/);
});

test("funnel: only Funnel entries proxying to our ports count, not Serve", () => {
  const status = `# Funnel on:
#     - https://node.tail1.ts.net

https://node.tail1.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:4777

https://node.tail1.ts.net:8443 (tailnet only)
|-- / proxy http://127.0.0.1:4778
`;
  assert.deepEqual(funnelPorts(status, [4777, 4778]), [4777]);
  assert.deepEqual(funnelPorts(status.replace("4777", "9000"), [4777, 4778]), []);
});

test("bind: anything widening past loopback is caught, once each", () => {
  assert.deepEqual(bindProblems(["--host", "0.0.0.0", "--port", "4777"]), ["--host 0.0.0.0"]);
  assert.deepEqual(bindProblems(["--bind=::"]), ["--bind ::"]);
  assert.deepEqual(bindProblems(["0.0.0.0:4777"]), ["0.0.0.0:4777"]);
  assert.deepEqual(bindProblems(["--port", "4777", "--allow-host", "node.tail1.ts.net"]), []);
});

test("guard: blocks bind, Funnel and open data; warns on a non-tailnet allow-host", (t) => {
  const dir = data(t, 0o700, 0o600), base = { dir, env: { HOME: temp(t) }, funnelStatus: () => null };
  assert.deepEqual(guard(base), { ok: true, blocks: [], warnings: [] });
  assert.deepEqual(guard({ ...base, args: ["--host", "0.0.0.0"] }).blocks.map((check) => check.id), ["bind"]);
  assert.deepEqual(guard({ ...base, funnelStatus: () => "https://n.t.ts.net (Funnel on)\n|-- / proxy http://127.0.0.1:4777\n" }).blocks.map((check) => check.id), ["funnel"]);
  assert.deepEqual(guard({ ...base, dir: data(t, 0o755) }).blocks.map((check) => check.id), ["data-dir"]);
  const allowed = guard({ ...base, args: ["--allow-host", "layaview.example.com"] });
  assert.equal(allowed.ok, true);
  assert.deepEqual(allowed.warnings.map((check) => check.id), ["allow-host"]);
  assert.equal(guard({ ...base, args: ["--allow-host", "node.tail1.ts.net"] }).warnings.length, 0);
});

test("guard --stack: unpinned packages block unless LAYAVIEW_ALLOW_UNPINNED=1; floating model revisions always block", (t) => {
  const root = repo(t), dir = data(t, 0o700), off = probe([3, 11, 0], { ...pinned, torch: "2.5.0" });
  const env = { HOME: temp(t), LAYAVIEW_PYTHON: "/py" };
  const blocked = guard({ root, dir, env, stack: true, probePython: off, funnelStatus: () => null });
  assert.deepEqual(blocked.blocks.map((check) => check.id), ["deps"]);
  assert.equal(blocked.warnings.length, 0);
  for (const override of [{ LAYA_REVISION: "main" }, { LAYA_MODEL: "owner/alternate" }]) {
    const bad = guard({ root, dir, env: { ...env, ...override, LAYAVIEW_ALLOW_UNPINNED: "1" }, stack: true, probePython: off, funnelStatus: () => null });
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.blocks.map((check) => check.id), ["revision"]);
  }
  const allowed = guard({ root, dir, env: { ...env, LAYAVIEW_ALLOW_UNPINNED: "1" }, stack: true, probePython: off, funnelStatus: () => null });
  assert.equal(allowed.ok, true);
  assert.ok(allowed.warnings.some((check) => check.id === "deps"));
  assert.equal(guard({ root, dir, env: { ...env, LAYA_REVISION: SHA }, stack: true, probePython: probe([3, 11, 0], pinned), funnelStatus: () => null }).warnings.length, 0);
});

async function serve(t: Hooks, handler: Parameters<typeof createServer>[1]) {
  const server: Server = createServer(handler);
  const port = await new Promise<number>((accept) => server.listen(0, "127.0.0.1", () => accept((server.address() as AddressInfo).port)));
  t.after(() => server.close());
  return port;
}

test("ports: tells the adapter, the viewer and a stranger apart with GETs only", async (t) => {
  const methods: string[] = [];
  const adapter = await serve(t, (req, res) => { methods.push(req.method ?? ""); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ backend: "laya", model: "m", revision: null, device: "cpu" })); });
  const viewer = await serve(t, (req, res) => { methods.push(req.method ?? ""); res.writeHead(req.url === "/" ? 200 : 404); res.end("<title>Layaview</title>"); });
  const other = await serve(t, (_req, res) => { res.writeHead(404); res.end(); });
  assert.equal((await identify(adapter)).kind, "adapter");
  assert.equal((await identify(viewer)).kind, "viewer");
  assert.equal((await identify(other)).kind, "other");
  assert.ok(methods.every((method) => method === "GET"));
  const report = await doctor({ root: repo(t), env: { HOME: temp(t), LAYAVIEW_PYTHON: "/py" }, probePython: probe([3, 11, 0], pinned), dir: join(temp(t), "d"), port: other, layaPort: adapter, funnelStatus: () => null });
  const byId = Object.fromEntries(report.checks.map((check) => [check.id, check]));
  assert.equal(byId["port-viewer"]!.status, "fail");
  assert.match(byId["port-viewer"]!.fix ?? "", /--port/);
  assert.equal(byId["port-adapter"]!.status, "pass");
  assert.equal(byId["adapter-revision"]!.status, "warn");
  assert.equal(byId["exposure-adapter"]!.status, "pass");
  assert.equal(report.ok, false);
});

test("shots: plan changes nothing; apply fixes permissions, skips installs without opt-in, deletes nothing", async (t) => {
  const dir = data(t, 0o755, 0o644);
  mkdirSync(join(dir, "backups"));
  writeFileSync(join(dir, "backups/old.sqlite"), "keep");
  chmodSync(join(dir, "backups/old.sqlite"), 0o644);
  const options = { ...quiet, root: repo(t), dir, env: { HOME: temp(t), PATH: "/usr/bin:/bin" }, probePython: probe([3, 11, 0], { laya: null, torch: null, transformers: null }) };
  const before = await doctor(options);
  const plan = planShots(before);
  assert.ok(plan.some((action) => action.id === "chmod-data-dir" && action.status === "planned"));
  assert.ok(plan.some((action) => action.id === "install" && action.status === "skipped"));
  assert.equal(mode(dir), 0o755, "planning changes nothing");
  const outcome = await shots(options);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(join(dir, "layaview.sqlite")), 0o600);
  assert.equal(mode(join(dir, "backups/old.sqlite")), 0o600);
  assert.deepEqual(readdirSync(dir).sort(), ["backups", "layaview.sqlite"]);
  assert.deepEqual(readdirSync(join(dir, "backups")), ["old.sqlite"]);
  assert.ok(outcome.actions.some((action) => action.id === "install" && action.status === "skipped"));
  assert.ok(outcome.after.checks.filter((check) => check.shot === "permissions").every((check) => check.status === "pass"));
});

test("cli: doctor --json and the launcher guard exit non-zero on a failure", (t) => {
  const dir = data(t, 0o755), root = new URL("..", import.meta.url).pathname;
  const env = { ...process.env, HOME: temp(t), PATH: "" };
  const run = (...args: string[]) => spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8" });
  const report = run("doctor.ts", "--json", "--dir", dir, "--port", "1", "--laya-port", "2");
  assert.equal(report.status, 1);
  const parsed = JSON.parse(report.stdout) as { ok: boolean; checks: { id: string; status: string }[] };
  assert.equal(parsed.ok, false);
  assert.ok(parsed.checks.some((check) => check.id === "data-dir" && check.status === "fail"));
  const blocked = run("shots.ts", "guard", "--", "--host", "0.0.0.0", "--dir", join(temp(t), "fresh"));
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /non-loopback bind/);
  assert.equal(run("shots.ts", "guard", "--", "--dir", join(temp(t), "fresh")).status, 0);
});
