import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

type Reply = { jsonrpc: string; id: number | null; result?: Record<string, unknown> & { content?: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean; tools?: { name: string; inputSchema: { required?: string[] } }[] }; error?: { code: number; message: string } };

/** The MCP server as an agent would run it: newline-delimited JSON-RPC over stdio. */
function server(t: { after(fn: () => unknown): void }) {
  const home = mkdtempSync(join(tmpdir(), "layaview-mcp-"));
  const child = spawn(process.execPath, [new URL("../mcp/server.ts", import.meta.url).pathname], { env: { ...process.env, HOME: home, PATH: "" }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { child.kill(); rmSync(home, { recursive: true, force: true }); });
  const waiting = new Map<number | null, (reply: Reply) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const reply = JSON.parse(line) as Reply;
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  });
  let next = 1;
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const call = (method: string, params: object = {}) => new Promise<Reply>((accept) => { const id = next++; waiting.set(id, accept); send({ jsonrpc: "2.0", id, method, params }); });
  const raw = (line: string) => new Promise<Reply>((accept) => { waiting.set(null, accept); child.stdin.write(`${line}\n`); });
  return { home, call, send, raw };
}

test("mcp: initializes, lists the tools, and only the apply tool requires confirm", async (t) => {
  const { call, send } = server(t);
  const init = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  assert.equal(init.result?.protocolVersion, "2025-06-18");
  assert.deepEqual((init.result?.serverInfo as { name: string }).name, "layaview");
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const old = await call("initialize", { protocolVersion: "1999-01-01" });
  assert.equal(old.result?.protocolVersion, "2025-06-18", "an unknown version gets the newest supported one");
  const tools = (await call("tools/list")).result?.tools ?? [];
  assert.deepEqual(tools.map((tool) => tool.name), ["layaview_doctor", "layaview_guard", "layaview_shots_plan", "layaview_shots_apply", "layaview_read_image"]);
  assert.deepEqual(tools.find((tool) => tool.name === "layaview_shots_apply")?.inputSchema.required, ["confirm"]);
  assert.deepEqual((await call("ping")).result, {});
});

test("mcp: doctor reports checks with fixes; apply refuses without confirm and fixes permissions with it", async (t) => {
  const { home, call } = server(t);
  const dir = join(home, "data");
  mkdirSync(dir);
  chmodSync(dir, 0o755);
  writeFileSync(join(dir, "layaview.sqlite"), "");
  chmodSync(join(dir, "layaview.sqlite"), 0o644);
  const doctor = (await call("tools/call", { name: "layaview_doctor", arguments: { dir, port: 1, laya_port: 2 } })).result!;
  const checks = (doctor.structuredContent as { checks: { id: string; status: string; fix?: string }[] }).checks;
  assert.equal(checks.find((check) => check.id === "data-dir")?.status, "fail");
  assert.match(checks.find((check) => check.id === "data-dir")?.fix ?? "", /shots/);
  assert.match(doctor.content![0]!.text, /FAIL/);

  const refused = (await call("tools/call", { name: "layaview_shots_apply", arguments: { dir } })).result!;
  assert.equal(refused.isError, true);
  assert.equal(statSync(dir).mode & 0o777, 0o755, "nothing changed without confirm");

  const plan = (await call("tools/call", { name: "layaview_shots_plan", arguments: { dir } })).result!;
  assert.match(plan.content![0]!.text, /PLANNED/);
  assert.equal(statSync(dir).mode & 0o777, 0o755, "planning changes nothing");

  const applied = (await call("tools/call", { name: "layaview_shots_apply", arguments: { dir, confirm: true } })).result!;
  assert.equal(applied.isError, undefined);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "layaview.sqlite")).mode & 0o777, 0o600);
});

test("mcp: guard blocks a wide bind; errors are JSON-RPC errors", async (t) => {
  const { call, raw } = server(t);
  const guard = (await call("tools/call", { name: "layaview_guard", arguments: { args: ["--host", "0.0.0.0"] } })).result!;
  assert.equal((guard.structuredContent as { ok: boolean }).ok, false);
  assert.match(guard.content![0]!.text, /Launch blocked/);
  assert.equal((await call("tools/call", { name: "layaview_nope", arguments: {} })).error?.code, -32602);
  assert.equal((await call("resources/list")).error?.code, -32601);
  assert.equal((await raw("{not json")).error?.code, -32700);
});

test("mcp: read_image reads the description Layaview saved inside a PNG, and refuses anything else", async (t) => {
  const { home, call } = server(t);
  const sandbox: Record<string, unknown> = { TextEncoder, TextDecoder };
  sandbox.globalThis = sandbox;
  runInNewContext(readFileSync(new URL("../ui/capture.js", import.meta.url), "utf8"), sandbox);
  const capture = sandbox.layaviewCapture as { withText(png: Uint8Array, entries: Record<string, string>): Uint8Array };
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const view = { schema: "layaview.view/1", questionCount: 1, questions: [{ asks: "Is this a bug?" }] };
  writeFileSync(join(home, "shot.png"), capture.withText(new Uint8Array(pixel), { Description: "Layaview map. 1 question on the map: Is this a bug?", "layaview:view": JSON.stringify(view) }));
  const read = (await call("tools/call", { name: "layaview_read_image", arguments: { path: join(home, "shot.png") } })).result!;
  assert.equal(read.isError, undefined);
  assert.match(read.content![0]!.text, /Is this a bug\?/);
  assert.deepEqual((read.structuredContent as { view: unknown }).view, view);

  writeFileSync(join(home, "plain.png"), pixel);
  assert.match((await call("tools/call", { name: "layaview_read_image", arguments: { path: join(home, "plain.png") } })).result!.content![0]!.text, /no Layaview description/);
  writeFileSync(join(home, "notes.txt"), "hello");
  assert.equal((await call("tools/call", { name: "layaview_read_image", arguments: { path: join(home, "notes.txt") } })).result!.isError, true);
  writeFileSync(join(home, "fake.png"), "hello");
  assert.match((await call("tools/call", { name: "layaview_read_image", arguments: { path: join(home, "fake.png") } })).result!.content![0]!.text, /Not a PNG/);
  assert.equal((await call("tools/call", { name: "layaview_read_image", arguments: {} })).result!.isError, true);
});
