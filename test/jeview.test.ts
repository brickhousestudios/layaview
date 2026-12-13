import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

import { createJeview, IMPORT_QUESTIONS, IMPORT_SHARED_BYTES, IMPORT_SUMMARY_BYTES, DATABASE, DECISION_EVENT_SCHEMA, llmsText, requestDisplay, summarize, type JeviewSummary } from "../src/jeview.ts";

type Seen = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };
type Hooks = { after(fn: () => unknown): void };
const listen = (server: Server) => new Promise<number>((accept) => server.listen(0, "127.0.0.1", () => accept((server.address() as AddressInfo).port)));

/** A stand-in for the local Laya adapter: records what it was sent and answers with `reply`. */
async function laya(t: Hooks, reply: (seen: Seen) => { status?: number; headers?: Record<string, string>; body: string }) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const call = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(call);
      const { status = 200, headers = { "content-type": "application/json" }, body } = reply(call);
      res.writeHead(status, headers);
      res.end(body);
    });
  });
  const port = await listen(server);
  t.after(() => server.close());
  return { seen, url: `http://127.0.0.1:${port}/v1/systemone` };
}

async function proxy(t: Hooks, layaEndpoint: string, { dir = mkdtempSync(join(tmpdir(), "layaview-")), allowHost }: { dir?: string; allowHost?: string } = {}) {
  const made = createJeview({ dir, layaEndpoint, ...(allowHost ? { allowHost } : {}) });
  t.after(() => { made.server.close(); rmSync(dir, { recursive: true, force: true }); });
  const port = await listen(made.server);
  return { ...made, dir, port, base: `http://127.0.0.1:${port}` };
}

const question = { type: "choice", instructions: "What kind of message is `ticket`?", criteria: { bug_report: "a report of something broken", none: "none of the listed options fits" } };
const layaBody = JSON.stringify({
  model: "laya-typed-decisions",
  state: { ticket: { subject: "LOGIN broken", plan: "pro" } },
  questions: {
    kind: question,
    is_urgent: { type: "noul", instructions: "Is it urgent?" },
    severity: { type: "score", instructions: "How severe?", criteria: ["none", "low", "medium", "high"] },
  },
});
const layaAnswer = JSON.stringify({
  model: "convaiinnovations/laya-typed-decisions",
  answers: {
    kind: { type: "choice", choice: "bug_report", probabilities: { bug_report: 0.9, none: 0.1 }, confidence: 0.9 },
    is_urgent: { type: "noul", noul: 0.04 },
    severity: { type: "score", score: 2.1, probabilities: { "0": 0.03, "1": 0.17, "2": 0.7, "3": 0.1 }, confidence: 0.7 },
  },
  usage: { input_tokens: 1000 },
});
const privateGet = (url: string) => fetch(url, { headers: { origin: new URL(url).origin } });
const records = async (base: string) => (await (await privateGet(`${base}/_/api/records`)).json()) as {
  cursor: number; records: JeviewSummary[]; database: string; laya: string;
};

test("the stable decision-event schema separates observed model output from viewer-derived metadata", () => {
  const request = { model: "laya-typed-decisions", state: { text: "source" }, questions: { assessment: { type: "choice", instructions: "Classify it", criteria: { a: "A", b: "B" } } } };
  const response = { model: "convaiinnovations/laya-typed-decisions", answers: { assessment: { choice: "a", probabilities: { a: 0.51234567, b: 0.48765433 } } }, runtime: { calibration: "warning", warnings: ["temperature entry is outside range and will be clamped"] } };
  const body = Buffer.from(JSON.stringify(request));
  const summary = summarize({ id: 7, at: "2026-10-03T00:00:00.000Z", label: "schema", trigger: null, status: 200, elapsedMs: 9 }, body, request, response);
  assert.equal(summary.events[0]!.schema, DECISION_EVENT_SCHEMA);
  assert.deepEqual(summary.events[0]!.model.observed, { choice: "a", probabilities: { a: 0.51234567, b: 0.48765433 } });
  assert.equal("confidence" in summary.events[0]!.model.observed, false);
  assert.deepEqual(summary.events[0]!.derived, { landing: "a", selectedProbability: 0.51234567, uncertainty: { confidence: "missing", calibration: "warning", warnings: ["temperature entry is outside range and will be clamped"] } });
  assert.equal(summary.questions[0]!.probabilities!.a, 0.51234567);
  assert.equal(summary.questions[0]!.p, 0.51234567);
  assert.deepEqual(summary.source, { kind: "live" });
});

test("transcript/history ingestion uses the same Laya path and preserves source provenance", async (t) => {
  const answer = JSON.stringify({ model: "convaiinnovations/laya-typed-decisions", answers: { kind: { choice: "bug_report", probabilities: { bug_report: 0.61234567, none: 0.38765433 } } } });
  const upstream = await laya(t, () => ({ body: answer }));
  const { base } = await proxy(t, upstream.url);
  const importedRequest = { model: "laya-typed-decisions", state: { excerpt: "original transcript line" }, questions: { kind: question } };
  const source = { kind: "transcript", id: "turn-17", at: "2026-10-02T23:15:00Z", text: "agent said deployment succeeded", uri: "local://run/17" };
  const imported = await fetch(`${base}/_/api/ingest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: "imported-run", source, request: importedRequest }) });
  assert.equal(imported.status, 200);
  assert.deepEqual((await imported.json() as { events: Record<string, string> }).events, { kind: "1:kind" });
  assert.equal(upstream.seen[0]!.body, JSON.stringify(importedRequest));
  const [summary] = (await records(base)).records;
  assert.deepEqual(summary!.source, { ...source, trust: "caller-supplied-unverified" });
  assert.equal(summary!.events[0]!.provenance.source.trust, "caller-supplied-unverified");
  assert.equal(summary!.events[0]!.provenance.source.text, source.text);
  assert.equal(summary!.events[0]!.model.observed.probabilities!.bug_report, 0.61234567);
  assert.equal(summary!.events[0]!.derived.selectedProbability, 0.61234567);
  assert.equal(summary!.events[0]!.derived.uncertainty.confidence, "missing");
  const full = await (await privateGet(`${base}/_/api/records/1`)).json() as { request: unknown; response: unknown };
  assert.deepEqual(full.request, importedRequest);
  assert.deepEqual(full.response, JSON.parse(answer));
  assert.deepEqual(((await (await privateGet(`${base}/_/api/search?q=deployment+succeeded`)).json()) as { ids: number[] }).ids, [1]);
  const before = upstream.seen.length;
  const refused = await fetch(`${base}/_/api/ingest`, { method: "POST", headers: { origin: "https://attacker.example", "content-type": "application/json" }, body: JSON.stringify({ source, request: importedRequest }) });
  assert.equal(refused.status, 403);
  assert.equal(upstream.seen.length, before);
});
test("import counts questions and expanded UTF-8 metadata before forwarding; adapter metadata is bounded too", async (t) => {
  let warnings = ["ok"];
  const upstream = await laya(t, ({ body }) => {
    const answers = Object.fromEntries(Object.keys(JSON.parse(body).questions).map(id => [id, { noul: 0.5 }]));
    return { body: JSON.stringify({ answers, runtime: { warnings } }) };
  });
  const { base, store } = await proxy(t, upstream.url);
  const post = async (count: number, text: string) => {
    const questions = Object.fromEntries(Array.from({ length: count }, (_, i) => ["q" + i, { type: "noul" }]));
    const res = await fetch(`${base}/_/api/ingest`, { method: "POST", body: JSON.stringify({
      source: { kind: "history", text }, request: { model: "local", state: {}, questions },
    }) });
    await res.text();
    return res.status;
  };
  assert.equal(await post(IMPORT_QUESTIONS + 1, "ok"), 413);
  const chars = Math.ceil(IMPORT_SHARED_BYTES / (IMPORT_QUESTIONS + 1) / 2);
  assert.equal(await post(IMPORT_QUESTIONS, "é".repeat(chars)), 413);
  assert.equal(upstream.seen.length, 0);
  warnings = ["é".repeat(chars)];
  assert.equal(await post(IMPORT_QUESTIONS, "ok"), 502);
  assert.equal(store.count(), 0);
  warnings = ["ok"];
  assert.equal(await post(IMPORT_QUESTIONS, "ok"), 200);
  assert.equal(store.list(0, 1).records[0]!.events.length, IMPORT_QUESTIONS);
});

test("history keeps one copy of shared metadata on disk, expands all reads and bounds the final summary", async (t) => {
  const response = { ...JSON.parse(layaAnswer), runtime: { warnings: ["single-warning"] } };
  const upstream = await laya(t, () => ({ body: JSON.stringify(response) }));
  const { base, store } = await proxy(t, upstream.url);
  const source = { kind: "transcript", text: "single-provenance" };
  const request = JSON.parse(layaBody);
  const res = await fetch(`${base}/_/api/ingest`, { method: "POST", body: JSON.stringify({ source, request, label: "review" }) });
  assert.equal(res.status, 200);
  await res.json();
  const db = new DatabaseSync(store.database, { readOnly: true });
  try {
    const compact = String(db.prepare("SELECT summary FROM calls WHERE id = 1").get()!.summary);
    for (const item of ["single-provenance", "single-warning"]) assert.equal(compact.split(item).length, 2);
  } finally { db.close(); }
  const first = store.read(1)!.summary;
  const expected = summarize({ id: 1, at: first.at, status: 200, elapsedMs: first.elapsedMs, label: "review", trigger: null,
    source: { ...source, trust: "caller-supplied-unverified" } }, Buffer.from(layaBody), request, response);
  for (const result of [first, store.list(0, 1).records[0], store.summariesOf([1])[0]]) assert.deepEqual(result, expected);
  const large = { ...first, id: 2, questions: [{ ...first.questions[0]!, asks: "x".repeat(IMPORT_SUMMARY_BYTES) }] };
  assert.throws(() => store.save({ summary: large, request, response }), /summary exceeds/);
  assert.equal(store.count(), 1);
});

test("a distribution wider than the display cap survives whole in the canonical event", () => {
  const criteria: Record<string, string> = {}, spread: Record<string, number> = {};
  for (let i = 0; i < 75; i++) { criteria[`opt_${i}`] = `option ${i}`; spread[`opt_${i}`] = i === 74 ? 0.5 : 0.5 / 74; }
  const request = { model: "laya-typed-decisions", state: {}, questions: { wide: { type: "choice", instructions: "Pick one of many", criteria } } };
  const response = { model: "convaiinnovations/laya-typed-decisions", answers: { wide: { choice: "opt_74", probabilities: spread } } };
  const summary = summarize({ id: 9, at: "2026-10-03T00:00:00.000Z", label: "wide", trigger: null, status: 200, elapsedMs: 3 }, Buffer.from(JSON.stringify(request)), request, response);
  const observed = summary.events[0]!.model.observed;
  assert.equal(Object.keys(observed.probabilities!).length, 75);
  assert.equal(observed.probabilities!.opt_74, 0.5);
  assert.equal(observed.probabilities!.opt_73, 0.5 / 74);
  assert.equal(summary.events[0]!.derived.selectedProbability, 0.5);
  assert.equal(summary.events[0]!.request.options!.length, 75);
  assert.equal(Object.keys(summary.questions[0]!.probabilities!).length, 60);
  assert.equal(summary.questions[0]!.options!.length, 60);
  assert.equal(summary.questions[0]!.p, 0.5);
});

test("ingest refuses malformed envelopes unrecorded, records adapter failure with provenance, and links imports in order across a restart", async (t) => {
  const answer = JSON.stringify({ model: "convaiinnovations/laya-typed-decisions", answers: { kind: { choice: "bug_report", probabilities: { bug_report: 0.8, none: 0.2 } } } });
  const upstream = await laya(t, () => ({ body: answer }));
  const dir = mkdtempSync(join(tmpdir(), "layaview-"));
  const first = createJeview({ dir, layaEndpoint: upstream.url });
  t.after(() => { first.server.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${await listen(first.server)}`;
  const post = (baseUrl: string, body: unknown) => fetch(`${baseUrl}/_/api/ingest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const source = { kind: "history", id: "run-9", text: "imported history marker quixotic" };
  const req = { model: "laya-typed-decisions", state: {}, questions: { kind: question } };
  for (const bad of [{}, { source }, { request: req }, { source: { kind: "chat" }, request: req }, { source, request: req, trigger: "x".repeat(201) }, "not an object"]) {
    assert.equal((await post(base, bad)).status, 400);
  }
  assert.equal(upstream.seen.length, 0);
  assert.deepEqual((await records(base)).records, []);
  const one = await (await post(base, { label: "chain", source, request: req })).json() as { events: Record<string, string> };
  assert.equal(one.events.kind, "1:kind");
  const two = await post(base, { label: "chain", source, request: req, trigger: one.events.kind });
  assert.equal(two.status, 200);
  await new Promise((accept) => first.server.close(accept));
  const reopened = await proxy(t, upstream.url, { dir });
  const listed = (await records(reopened.base)).records;
  assert.deepEqual(listed.map((r) => [r.id, r.trigger]), [[1, null], [2, "1:kind"]]);
  assert.equal(listed[1]!.events[0]!.parentEventId, "1:kind");
  assert.deepEqual(((await (await privateGet(`${reopened.base}/_/api/search?q=quixotic`)).json()) as { ids: number[] }).ids, [2, 1]);
  const dead = await proxy(t, "http://127.0.0.1:9/v1/systemone", { dir });
  const failedImport = await post(dead.base, { label: "chain", source, request: req });
  assert.equal(failedImport.status, 502);
  const after = (await records(dead.base)).records;
  assert.equal(after.length, 3);
  assert.deepEqual([after[2]!.status, after[2]!.source], [502, { ...source, trust: "caller-supplied-unverified" }]);
  assert.match(after[2]!.error ?? "", /Laya unreachable/);
});


test("a Laya request needs no key, keeps the body whole, strips caller auth, adds events, and records local metadata", async (t) => {
  const upstream = await laya(t, () => ({ body: layaAnswer, headers: { "content-type": "application/json", "x-request-id": "r-1" } }));
  const { base, dir } = await proxy(t, upstream.url);
  const response = await fetch(`${base}/mythos/stage-2/v1/systemone`, {
    method: "POST",
    headers: { authorization: "Bearer caller-secret", "proxy-authorization": "Basic proxy-secret", "content-type": "application/json" },
    body: layaBody,
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-request-id"), "r-1");
  assert.deepEqual(await response.json(), {
    ...JSON.parse(layaAnswer),
    events: { kind: "1:kind", is_urgent: "1:is_urgent", severity: "1:severity" },
  });

  assert.equal(upstream.seen.length, 1);
  const sent = upstream.seen[0]!;
  assert.deepEqual([sent.method, sent.url, sent.body, sent.headers.authorization, sent.headers["proxy-authorization"]], ["POST", "/v1/systemone", layaBody, undefined, undefined]);

  const listed = await records(base), summary = listed.records[0]!;
  assert.deepEqual([listed.cursor, summary.label, summary.trigger], [1, "mythos/stage-2", null]);
  assert.match(listed.laya, /^127\.0\.0\.1:/);
  assert.equal(summary.key, createHash("sha256").update(layaBody).digest("hex"));
  assert.deepEqual([summary.model, summary.answeredBy, summary.inputTokens, summary.cost], [
    "laya-typed-decisions", "convaiinnovations/laya-typed-decisions", 1000, null,
  ]);
  assert.deepEqual(summary.questions, [
    { id: "kind", type: "choice", asks: "What kind of message is `ticket`?", options: ["bug_report", "none"], choice: "bug_report", confidence: 0.9, p: 0.9, probabilities: { bug_report: 0.9, none: 0.1 } },
    { id: "is_urgent", type: "noul", asks: "Is it urgent?", noul: 0.04, p: 0.96 },
    { id: "severity", type: "score", asks: "How severe?", levels: 4, score: 2.1, confidence: 0.7, p: 0.7, probabilities: { "0": 0.03, "1": 0.17, "2": 0.7, "3": 0.1 } },
  ]);
  const record = await (await privateGet(`${base}/_/api/records/${summary.id}`)).json() as { request: unknown; response: unknown };
  assert.deepEqual([record.request, record.response], [JSON.parse(layaBody), JSON.parse(layaAnswer)]);

  await fetch(`${base}/june/laya/v1/systemone`, { method: "POST", body: layaBody });
  assert.equal((await records(base)).records[1]!.label, "june");

  const database = join(dir, DATABASE);
  assert.ok(!readFileSync(database).includes("caller-secret"));
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(database).mode & 0o777, 0o600);
});

test("Layaview-Trigger links a later call to an answer; legacy Jeview-Trigger is accepted and neither reaches Laya", async (t) => {
  const upstream = await laya(t, () => ({ body: layaAnswer }));
  const { base } = await proxy(t, upstream.url);
  const ask = (trigger?: string, legacy = false) => fetch(`${base}/v1/systemone`, {
    method: "POST",
    headers: trigger === undefined ? {} : { [legacy ? "Jeview-Trigger" : "Layaview-Trigger"]: trigger, "Layaview-Anything": "ours", "Jeview-Anything": "legacy" },
    body: layaBody,
  });

  const first = await (await ask()).json() as { events: Record<string, string> };
  assert.equal(first.events.kind, "1:kind");
  const second = await (await ask(first.events.kind)).json() as { events: Record<string, string> };
  assert.equal(second.events.kind, "2:kind");
  await ask(first.events.is_urgent, true);

  assert.deepEqual(upstream.seen.map((seen) => [seen.url, seen.body]), Array(3).fill(["/v1/systemone", layaBody]));
  assert.deepEqual(upstream.seen.flatMap((seen) => Object.keys(seen.headers).filter((name) => name.startsWith("layaview-") || name.startsWith("jeview-"))), []);
  assert.deepEqual((await records(base)).records.map((r) => [r.id, r.trigger]), [[1, null], [2, "1:kind"], [3, "1:is_urgent"]]);

  for (const bad of ["", "x".repeat(201)]) {
    const refused = await ask(bad);
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: string }).error, /trigger must be the event id of an earlier answer/);
  }
  assert.equal(upstream.seen.length, 3);
});

test("Layaview-Display and legacy Jeview-Display are visualization-only aliases and never reach Laya", async (t) => {
  const upstream = await laya(t, () => ({ body: layaAnswer }));
  const { base } = await proxy(t, upstream.url);
  const ask = (display?: string, legacy = false) => fetch(`${base}/v1/systemone`, {
    method: "POST",
    headers: display === undefined ? {} : { [legacy ? "Jeview-Display" : "Layaview-Display"]: display },
    body: layaBody,
  });
  await ask();
  await ask("name");
  await ask("kind=name, is_urgent=meta.title");
  await ask("kind=label", true);
  assert.deepEqual((await records(base)).records.map((r) => r.display ?? null), [
    null, { "*": "name" }, { kind: "name", is_urgent: "meta.title" }, { kind: "label" },
  ]);
  assert.deepEqual(upstream.seen.flatMap((seen) => Object.keys(seen.headers).filter((name) => name.startsWith("layaview-") || name.startsWith("jeview-"))), []);
  assert.deepEqual([requestDisplay(null), requestDisplay(""), requestDisplay("a.b-c_d"), requestDisplay("a..b"), requestDisplay("q=a=b")], [null, null, { "*": "a.b-c_d" }, null, { q: "a" }]);
});

test("Laya refusals pass through without an API-key gate, while unsupported routes and methods remain closed", async (t) => {
  const upstream = await laya(t, () => ({ status: 429, headers: { "content-type": "application/json", "retry-after": "2" }, body: JSON.stringify({ error: "slow down" }) }));
  const { base } = await proxy(t, upstream.url);
  const busy = await fetch(`${base}/v1/systemone`, { method: "POST", body: layaBody });
  assert.equal(busy.status, 429);
  assert.equal(busy.headers.get("retry-after"), "2");
  assert.equal((await records(base)).records[0]!.status, 429);
  assert.equal(upstream.seen.length, 1);

  assert.equal((await fetch(`${base}/v1/systemone`)).status, 405);
  assert.equal((await fetch(`${base}/openrouter/api/v1/chat/completions`, { method: "POST", body: "{}" })).status, 405);
  assert.equal((await privateGet(`${base}/_/api/settings`)).status, 404);
  assert.equal(upstream.seen.length, 1);
});

test("adapter redirects and browser-sensitive headers never reach the caller, while the headers a caller needs still do", async (t) => {
  const modes: Record<string, { status?: number; headers?: Record<string, string>; body: string }> = {
    redirect: { status: 302, headers: { "content-type": "application/json", location: "http://127.0.0.1:9/elsewhere", "set-cookie": "session=adapter-set" }, body: JSON.stringify({ answers: {} }) },
    sensitive: { headers: { "content-type": "application/json", "set-cookie": "session=adapter-set", "content-security-policy": "default-src *", "x-adapter-evil": "adapter-set", "retry-after": "7" }, body: layaAnswer },
  };
  let mode = "redirect";
  const upstream = await laya(t, () => modes[mode]!);
  const { base } = await proxy(t, upstream.url);
  const ask = () => fetch(`${base}/v1/systemone`, { method: "POST", body: layaBody, redirect: "manual" });

  const redirected = await ask();
  assert.equal(redirected.status, 502); // a viewer-owned refusal, not the adapter's redirect
  assert.equal(redirected.headers.get("location"), null);
  assert.equal(redirected.headers.get("set-cookie"), null);
  assert.match(((await redirected.json()) as { error: string }).error, /redirect/);

  mode = "sensitive";
  const answered = await ask();
  assert.equal(answered.status, 200);
  assert.deepEqual([answered.headers.get("set-cookie"), answered.headers.get("content-security-policy"), answered.headers.get("x-adapter-evil")], [null, null, null]);
  assert.equal(answered.headers.get("retry-after"), "7");
  assert.equal(answered.headers.get("content-type"), "application/json");
  assert.deepEqual((await answered.json() as { events: Record<string, string> }).events, { kind: "2:kind", is_urgent: "2:is_urgent", severity: "2:severity" });
  // a live call's provenance is the call itself: it carries no imported-provenance marker
  assert.deepEqual((await records(base)).records[1]!.source, { kind: "live" });
});

test("the viewer marks imported provenance as caller-supplied and unverified, in the API and in its own UI source", async (t) => {
  const ui = readFileSync(new URL("../ui/app.js", import.meta.url), "utf8");
  assert.ok(ui.includes("caller-supplied-unverified"), "the viewer UI checks the provenance trust marker");
  assert.ok(ui.includes("Unverified"), "the viewer UI shows the unverified marking as visible text");
  const upstream = await laya(t, () => ({ body: layaAnswer }));
  const { base } = await proxy(t, upstream.url);
  const imported = await fetch(`${base}/_/api/ingest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: "trust", source: { kind: "history", id: "claimed-1", text: "claimed text" }, request: JSON.parse(layaBody) }) });
  assert.equal(imported.status, 200);
  const [summary] = (await records(base)).records;
  assert.equal(summary!.source.trust, "caller-supplied-unverified");
  const full = await (await privateGet(`${base}/_/api/records/${summary!.id}`)).json() as { summary: JeviewSummary };
  assert.equal(full.summary.source.trust, "caller-supplied-unverified");
  assert.equal(full.summary.events[0]!.provenance.source.trust, "caller-supplied-unverified");
});

test("a page on another site cannot send model calls or read the private API, and adapter CORS grants are not passed on", async (t) => {
  const upstream = await laya(t, () => ({ body: layaAnswer, headers: { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-expose-headers": "x-request-id" } }));
  const { base } = await proxy(t, upstream.url);
  const from = (origin?: string) => fetch(`${base}/run/v1/systemone`, { method: "POST", headers: { "content-type": "text/plain", ...(origin === undefined ? {} : { origin }) }, body: layaBody });
  for (const origin of ["https://attacker.example", "http://attacker.example:4777", "null"]) {
    const refused = await from(origin);
    assert.equal(refused.status, 403);
    assert.match(((await refused.json()) as { error: string }).error, /cannot come from a page on another site/);
  }
  assert.deepEqual([upstream.seen.length, (await records(base)).records.length], [0, 0]);

  for (const origin of [undefined, base, "http://localhost:3000"]) {
    const answered = await from(origin);
    assert.equal(answered.status, 200);
    assert.deepEqual([answered.headers.get("access-control-allow-origin"), answered.headers.get("access-control-expose-headers")], [null, null]);
  }
  assert.deepEqual([upstream.seen.length, (await records(base)).records.length], [3, 3]);

  const get = (path: string, site: string) => new Promise<number>((accept, reject) => httpRequest({ host: "127.0.0.1", port: new URL(base).port, path, headers: { "sec-fetch-site": site } }, (res) => { res.resume(); accept(res.statusCode ?? 0); }).on("error", reject).end());
  assert.deepEqual(await Promise.all([get("/_/api/search?q=login", "cross-site"), get("/_/api/records", "cross-site")]), [403, 403]);
  assert.deepEqual(await Promise.all([get("/_/api/search?q=login", "same-origin"), get("/_/api/records", "same-site"), get("/", "cross-site"), get("/llms.txt", "cross-site")]), [200, 403, 200, 200]);
});

test("private GETs without proven browser origin stop before records, detail or search work", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "layaview-"));
  const { server, store } = createJeview({ dir });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const reads = (["latest", "list", "summariesOf", "read", "search"] as const).map(name => t.mock.method(store, name));
  const host = "127.0.0.1:4777";
  // In-process request/response doubles: no socket, adapter or browser.
  const status = (url: string, headers: Record<string, string>) => new Promise<number>(resolve => {
    let code = 0;
    server.emit("request", { method: "GET", url, headers: { host, ...headers } }, {
      writeHead(value: number) { code = value; }, end() { resolve(code); },
    });
  });
  for (const path of ["/_/api/records", "/_/api/records?latest=1", "/_/api/records?ids=1", "/_/api/records/1", "/_/api/search?q=ok"]) {
    assert.equal(await status(path, {}), 403);
    assert.equal(await status(path, { accept: "application/json", referer: `http://${host}/` }), 403);
    for (const site of ["same-site", "none", "unknown", ""]) {
      assert.equal(await status(path, { "sec-fetch-site": site }), 403);
      assert.equal(await status(path, { origin: `http://${host}`, "sec-fetch-site": site }), 403);
    }
  }
  for (const read of reads) assert.equal(read.mock.callCount(), 0);
  for (const path of ["/", "/_/ui/app.js", "/_/ui/app.css", "/_/ui/webmcp.js", "/llms.txt"])
    assert.equal(await status(path, {}), 200);
  assert.equal(await status("/_/api/records?latest=1", { "sec-fetch-site": "same-origin" }), 200);
  assert.equal(await status("/_/api/records?since=0", { "sec-fetch-site": "same-origin" }), 200);
  assert.equal(await status("/_/api/search?q=ok", { origin: `http://${host}` }), 200);
  assert.deepEqual(reads.map(read => read.mock.callCount()), [1, 2, 0, 0, 1]);
});

test("private GETs accept the viewer's own origin or same-origin fetches and reject conflicting signals", async (t) => {
  const { base, port } = await proxy(t, "http://127.0.0.1:9/v1/systemone", { allowHost: "node.tail1234.ts.net" });
  const get = (path: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
    httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, res => {
      res.resume();
      resolve(res.statusCode ?? 0);
    }).on("error", reject).end();
  });
  for (const path of ["/_/api/records", "/_/api/records/1", "/_/api/search?q=ok"]) {
    for (const origin of ["https://foreign.example", "null", "http://localhost:3000", "http://127.0.0.1:1", base.replace("http:", "https:")])
      assert.equal(await get(path, { origin }), 403);
  }
  for (const path of ["/_/api/records", "/_/api/search?q=ok"]) {
    assert.equal(await get(path, { origin: base }), 200);
    assert.equal(await get(path, { "sec-fetch-site": "same-origin" }), 200);
    assert.equal(await get(path, { origin: base, "sec-fetch-site": "same-origin" }), 200);
    assert.equal(await get(path, { origin: base, "sec-fetch-site": "cross-site" }), 403);
    assert.equal(await get(path, { origin: "https://foreign.example", "sec-fetch-site": "same-origin" }), 403);
    assert.equal(await get(path, { host: "node.tail1234.ts.net:443", origin: "https://node.tail1234.ts.net" }), 200);
  }
  assert.equal(await get("/", { origin: "https://foreign.example" }), 200);
});

test("an unreachable Laya adapter is a recorded 502, and Layaview refuses to proxy to itself", async (t) => {
  const { base } = await proxy(t, "http://127.0.0.1:9/v1/systemone");
  const down = await fetch(`${base}/run/v1/systemone`, { method: "POST", body: layaBody });
  assert.equal(down.status, 502);
  const [summary] = (await records(base)).records;
  assert.deepEqual([summary!.status, summary!.label], [502, "run"]);
  assert.match(summary!.error ?? "", /Laya unreachable/);
  const selfDir = mkdtempSync(join(tmpdir(), "layaview-"));
  t.after(() => rmSync(selfDir, { recursive: true, force: true }));
  assert.throws(() => createJeview({ dir: selfDir, layaEndpoint: "http://localhost:4777/v1/systemone", port: 4777 }), /is this proxy/);
});

test("the viewer answers loopback hosts only, serves Layaview, and a non-JSON body is kept as sent", async (t) => {
  const upstream = await laya(t, () => ({ status: 400, body: "bad request" }));
  const { base } = await proxy(t, upstream.url);
  const port = new URL(base).port;
  const status = (host: string) => new Promise<number>((accept, reject) => httpRequest({ host: "127.0.0.1", port, path: "/_/api/records", headers: { host, "sec-fetch-site": "same-origin" } }, (res) => { res.resume(); accept(res.statusCode ?? 0); }).on("error", reject).end());
  assert.equal(await status(`localhost:${port}`), 200);
  assert.equal(await status("attacker.example"), 403);
  assert.deepEqual(await Promise.all([`layaview.localhost:${port}`, "my.layaview.localhost"].map(status)), [200, 200]);
  assert.deepEqual(await Promise.all(["localhost.attacker.example", `layaview.localhost.attacker.example:${port}`, "attackerlocalhost", "layaview.localhost@attacker.example", ".localhost"].map(status)), [403, 403, 403, 403, 403]);
  const page = await fetch(`${base}/`);
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'self'/);
  assert.equal(page.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.match(await page.text(), /<title>Layaview<\/title>/);
  assert.equal((await fetch(`${base}/_/ui/app.js`)).headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal((await fetch(`${base}/_/ui/app.css`)).status, 200);

  await fetch(`${base}/v1/systemone`, { method: "POST", body: "not json" });
  const [summary] = (await records(base)).records;
  const record = await (await privateGet(`${base}/_/api/records/${summary!.id}`)).json() as { request: unknown; response: unknown };
  assert.deepEqual([summary!.status, summary!.questions, record.request, record.response], [400, [], "not json", "bad request"]);
});

test("calls survive a restart in the database, ids continue, and search reads every request and answer", async (t) => {
  const upstream = await laya(t, () => ({ body: layaAnswer }));
  const dir = mkdtempSync(join(tmpdir(), "layaview-"));
  const first = createJeview({ dir, layaEndpoint: upstream.url });
  t.after(() => { first.server.close(); rmSync(dir, { recursive: true, force: true }); });
  const firstBase = `http://127.0.0.1:${await listen(first.server)}`;
  await fetch(`${firstBase}/v1/systemone`, { method: "POST", body: layaBody });
  await fetch(`${firstBase}/v1/systemone`, { method: "POST", body: layaBody.replace("LOGIN broken", "Other_Thing 100%") });
  await new Promise((accept) => first.server.close(accept));

  const { base } = await proxy(t, upstream.url, { dir });
  assert.deepEqual((await records(base)).records.map((r) => r.id), [1, 2]);
  await fetch(`${base}/v1/systemone`, { method: "POST", body: layaBody });
  const listed = await records(base);
  assert.deepEqual(listed.records.map((r) => r.id), [1, 2, 3]);
  assert.equal(listed.records[0]!.stateKey, listed.records[2]!.stateKey);
  assert.notEqual(listed.records[0]!.stateKey, listed.records[1]!.stateKey);
  const search = async (q: string) => ((await (await privateGet(`${base}/_/api/search?q=${encodeURIComponent(q)}`)).json()) as { ids: number[] }).ids;
  assert.deepEqual(await search("login"), [3, 1]);
  assert.deepEqual(await search("other_THING"), [2]);
  assert.deepEqual(await search("100%"), [2]);
  assert.deepEqual(await search("convaiinnovations bug_report"), [3, 2, 1]);
  assert.deepEqual(await search(""), []);
});

test("a long history is paged from the latest calls when asked, and calls are found by id", async (t) => {
  const upstream = await laya(t, () => ({ body: layaAnswer }));
  const { base } = await proxy(t, upstream.url);
  for (let i = 0; i < 5; i++) await fetch(`${base}/v1/systemone`, { method: "POST", body: layaBody });
  type Page = { records: JeviewSummary[]; cursor: number; more: boolean; older?: number };
  const page = async (query: string) => (await (await privateGet(`${base}/_/api/records?${query}`)).json()) as Page;
  const shape = ({ records, cursor, more, older }: Page) => [records.map((r) => r.id), cursor, more, older ?? null];

  assert.deepEqual(shape(await page("since=0&limit=2")), [[1, 2], 2, true, null]);
  assert.deepEqual(shape(await page("since=2&limit=2")), [[3, 4], 4, true, null]);
  assert.deepEqual(shape(await page("since=4&limit=2")), [[5], 5, false, null]);
  assert.deepEqual(shape(await page("since=99")), [[], 5, false, null]);
  assert.deepEqual(shape(await page("latest=2")), [[4, 5], 5, false, 3]);
  assert.deepEqual(shape(await page("latest=3&limit=2")), [[3, 4], 4, true, 2]);
  assert.deepEqual((await page("ids=5,2,2,nope,77")).records.map((r) => r.id), [2, 5]);
});

test("two Layaviews sharing a folder never hand out the same call id, and each shows the calls of both", async (t) => {
  const upstream = await laya(t, () => ({ body: layaAnswer }));
  const one = await proxy(t, upstream.url);
  const two = await proxy(t, upstream.url, { dir: one.dir });
  const ask = (base: string) => fetch(`${base}/v1/systemone`, { method: "POST", body: layaBody }).then((response) => response.json()) as Promise<{ events: Record<string, string> }>;
  const answers = await Promise.all([one, two, one, two, two, one].map(({ base }) => ask(base)));
  assert.deepEqual(answers.map((answer) => answer.events.kind).sort(), ["1:kind", "2:kind", "3:kind", "4:kind", "5:kind", "6:kind"]);
  for (const { base } of [one, two]) assert.deepEqual((await records(base)).records.map((r) => r.id).sort(), [1, 2, 3, 4, 5, 6]);
  assert.equal(one.store.allocate(), 7);
  const three = await proxy(t, upstream.url, { dir: one.dir });
  assert.equal(three.store.allocate(), 8);
  const request = JSON.parse(layaBody) as unknown, response = JSON.parse(layaAnswer) as unknown;
  one.store.save({ summary: summarize({ id: 20, at: new Date().toISOString(), label: "", trigger: null, status: 200, elapsedMs: 1 }, Buffer.from(layaBody), request, response), request, response });
  assert.deepEqual([two.store.allocate(), three.store.allocate()], [21, 22]);
});

test("the generated llms.txt matches the repository copy", () => {
  assert.equal(readFileSync(new URL("../llms.txt", import.meta.url), "utf8"), llmsText("http://127.0.0.1:4777"));
});

test("the local guide and metadata are Laya-native: no key gate, TypeSafe endpoint, or fake dollar cost", async (t) => {
  const upstream = await laya(t, () => ({ body: layaAnswer }));
  const { base } = await proxy(t, upstream.url);
  const guide = await fetch(`${base}/llms.txt`);
  assert.equal(guide.headers.get("content-type"), "text/plain; charset=utf-8");
  const text = await guide.text();
  assert.ok(text.includes(`${base}/v1/systemone`) && text.includes(`${base}/<label>/v1/systemone`) && text.includes("Layaview-Trigger: <event id>"));
  assert.ok(text.includes(`Origin: ${base}`));
  assert.ok(!/TypeSafe|Jev key|api\.typesafe\.ai/.test(text));

  const meta = await records(base);
  assert.match(meta.laya, /^127\.0\.0\.1:/);
  assert.ok(!("keyed" in meta));
  await fetch(`${base}/v1/systemone`, { method: "POST", body: layaBody });
  assert.equal((await records(base)).records[0]!.cost, null);
});

test("allowHost permits one explicit hostname (e.g. Tailscale Serve) while still rejecting other non-loopback hosts", async (t) => {
  const upstream = await laya(t, () => ({ body: layaAnswer }));
  const { port } = await proxy(t, upstream.url, { allowHost: "node.tail1234.ts.net" });
  const raw = (host: string, path = "/_/api/records", method = "GET", headers: Record<string, string> = {}) => new Promise<number>((accept, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers: { host, "sec-fetch-site": "same-origin", ...headers } }, (res) => { res.resume(); res.on("end", () => accept(res.statusCode ?? 0)); });
    req.on("error", reject);
    req.end();
  });
  assert.equal(await raw("node.tail1234.ts.net"), 200);
  assert.equal(await raw("node.tail1234.ts.net:443"), 200);
  assert.equal(await raw("other.tail1234.ts.net"), 403);
  assert.equal(await raw("evil.example"), 403);
  assert.throws(() => createJeview({ dir: mkdtempSync(join(tmpdir(), "layaview-")), layaEndpoint: upstream.url, allowHost: "https://node.tail1234.ts.net" }), /bare hostname/);
});

test("malformed percent-encoding in the label path returns 400 unrecorded instead of 500", async (t) => {
  const upstream = await laya(t, () => ({ body: layaAnswer }));
  const { base } = await proxy(t, upstream.url);
  const res = await fetch(`${base}/%E0%A4%A/v1/systemone`, { method: "POST", body: layaBody });
  assert.equal(res.status, 400);
  assert.equal(upstream.seen.length, 0);
  assert.equal((await records(base)).records.length, 0);
});

test("clearing history backs the database up first, keeps ids increasing, and only this viewer's own page may ask", async (t) => {
  const upstream = await laya(t, () => ({ body: layaAnswer }));
  const { base, dir, port } = await proxy(t, upstream.url);
  await fetch(`${base}/v1/systemone`, { method: "POST", body: layaBody });
  await fetch(`${base}/v1/systemone`, { method: "POST", body: layaBody });
  const reset = (headers: Record<string, string>, body = JSON.stringify({ confirm: "clear-history" }), method = "POST") => new Promise<{ status: number; body: string }>((accept, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/_/api/reset", method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => accept({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    }).on("error", reject);
    req.end(method === "GET" ? undefined : body);
  });
  const json = { "content-type": "application/json" };
  // refused, and nothing cleared
  assert.equal((await reset(json, undefined, "GET")).status, 405);
  assert.equal((await reset({ ...json, origin: "https://attacker.example" })).status, 403);
  assert.equal((await reset({ ...json, origin: "http://127.0.0.1:1" })).status, 403, "another port on this machine is another site");
  assert.equal((await reset({ ...json, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await reset({ ...json, "sec-fetch-site": "same-site" })).status, 403);
  assert.equal((await reset({ "content-type": "text/plain" })).status, 415);
  assert.equal((await reset(json, JSON.stringify({ confirm: true }))).status, 400);
  assert.equal((await reset(json, "{")).status, 400);
  assert.equal((await records(base)).records.length, 2);

  const cleared = await reset({ ...json, origin: base, "sec-fetch-site": "same-origin" });
  assert.equal(cleared.status, 200);
  const outcome = JSON.parse(cleared.body) as { cleared: number; backup: string };
  assert.equal(outcome.cleared, 2);
  assert.equal(join(dir, "backups"), outcome.backup.slice(0, outcome.backup.lastIndexOf("/")));
  assert.equal(statSync(outcome.backup).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "backups")).mode & 0o777, 0o700);
  const backup = new DatabaseSync(outcome.backup, { readOnly: true });
  assert.equal(Number(backup.prepare("SELECT COUNT(*) AS n FROM calls").get()!.n), 2);
  backup.close();
  assert.equal((await records(base)).records.length, 0);

  await fetch(`${base}/v1/systemone`, { method: "POST", body: layaBody });
  assert.deepEqual((await records(base)).records.map((r) => r.id), [3], "ids keep counting after a clear");
  const again = JSON.parse((await reset(json)).body) as { cleared: number; backup: string };
  assert.equal(again.cleared, 1);
  assert.notEqual(again.backup, outcome.backup, "each clear keeps its own backup");
});

test("the WebMCP tools register only when navigator.modelContext exists, call the same-origin API, and need confirm to clear", async () => {
  const source = readFileSync(new URL("../ui/webmcp.js", import.meta.url), "utf8");
  const load = (navigator: object) => {
    const sandbox: Record<string, unknown> = { navigator, console, setTimeout: (fn: () => void) => fn(), fetch: () => { throw Error("no network in this test"); } };
    sandbox.globalThis = sandbox;
    runInNewContext(source, sandbox);
    return sandbox as { layaviewWebMCP: { register(context: unknown, fetchImpl: unknown, reset: unknown): string[] }; layaviewReset?: unknown };
  };
  assert.ok(load({}).layaviewWebMCP, "loads without WebMCP and registers nothing");

  const registered: { name: string; execute(input: unknown): Promise<{ content: { text: string }[]; isError?: boolean }> }[] = [];
  const page = load({ modelContext: { registerTool: (tool: never) => registered.push(tool) } });
  assert.deepEqual([...registered.map((tool) => tool.name)], ["layaview_list_recent", "layaview_search_calls", "layaview_read_record", "layaview_reset_view", "layaview_clear_history"]);

  const asked: { path: string; init?: { method?: string; body?: string } }[] = [];
  const answers: Record<string, unknown> = {
    "/_/api/records?latest=5": { records: [{ id: 7, label: "run", status: 200, questions: [{ id: "kind", choice: "bug_report" }] }] },
    "/_/api/search?q=login%20bug": { ids: [7] },
    "/_/api/records?ids=7": { records: [{ id: 7, label: "run", status: 200, questions: [] }] },
    "/_/api/records/7": { summary: { id: 7 }, request: {}, response: {} },
    "/_/api/reset": { cleared: 1, backup: "/data/backups/x.sqlite" },
  };
  const fetchImpl = async (path: string, init?: { method?: string; body?: string }) => { asked.push({ path, init }); return { ok: path in answers, status: path in answers ? 200 : 404, json: async () => answers[path] ?? { error: "not found" } }; };
  let viewReset = 0, reloaded = 0;
  const tools = Object.fromEntries((page.layaviewWebMCP as unknown as { tools(f: unknown, r: unknown): typeof registered }).tools(fetchImpl, { view: () => viewReset++, reload: () => reloaded++ }).map((tool) => [tool.name, tool]));
  assert.match((await tools.layaview_list_recent!.execute({ limit: 5 })).content[0]!.text, /bug_report/);
  assert.match((await tools.layaview_search_calls!.execute({ query: "login bug" })).content[0]!.text, /"id": 7/);
  assert.match((await tools.layaview_read_record!.execute({ id: 7 })).content[0]!.text, /request/);
  assert.equal((await tools.layaview_read_record!.execute({ id: "x" })).isError, true);
  await tools.layaview_reset_view!.execute({});
  assert.equal(viewReset, 1);

  const before = asked.length;
  assert.equal((await tools.layaview_clear_history!.execute({})).isError, true);
  assert.equal((await tools.layaview_clear_history!.execute({ confirm: "yes" })).isError, true);
  assert.equal(asked.length, before, "no request without the exact confirm");
  assert.match((await tools.layaview_clear_history!.execute({ confirm: "clear-history" })).content[0]!.text, /backup/);
  assert.deepEqual(JSON.parse(JSON.stringify(asked.at(-1))), { path: "/_/api/reset", init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: "clear-history" }) } });
  assert.equal(reloaded, 1);
  assert.ok(asked.every((call) => call.path.startsWith("/_/api/")), "only this viewer's own API");

  const provided: unknown[] = [];
  assert.equal(page.layaviewWebMCP.register({ provideContext: (context: unknown) => provided.push(context) }, fetchImpl, {}).length, 5);
  assert.equal(provided.length, 1);
});
