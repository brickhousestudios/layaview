import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

import { demoAccess, pageHeaders } from "../demo/access.ts";

const read = (name: string) => readFileSync(new URL("../" + name, import.meta.url), "utf8");

test("CI actions use exact full commits from the three reviewed repositories", () => {
  const actions = [...read(".github/workflows/test.yml").matchAll(/uses:\s*(\S+)/g)].map(match => match[1]);
  assert.deepEqual(actions, [
    "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
    "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020",
    "actions/setup-python@a26af69be951a213d495a4c3e4e4022e16d87065",
  ]);
});

test("both demos use unframeable pages, an intentional start and a protected stream", () => {
  assert.equal(pageHeaders["x-frame-options"], "DENY");
  assert.match(pageHeaders["content-security-policy"], /frame-ancestors 'none'/);
  for (const [server, page, script] of [["pixel-knight", "index", "game"], ["support-desk", "support-desk", "support-desk"]]) {
    const code = read(`demo/${server}.ts`);
    assert.match(code, /\.\.\.pageHeaders/);
    assert.match(code, /access\.page\(body\)/);
    assert.ok(code.includes("access.allowEvents(req, target)") && code.indexOf("access.allowEvents") < code.indexOf("watchers.add("));
    assert.match(read(`demo/${script}.js`), /startDemo\(/);
    assert.doesNotMatch(read(`demo/${script}.js`), /new EventSource/);
    const access = demoAccess();
    const html = access.page(read(`demo/${page}.html`));
    assert.match(html, /src="\/start.js"/);
    const ticket = /data-ticket="([^"]+)"/.exec(html)![1]!;
    assert.match(ticket, /^[a-f0-9-]{36}$/);
    const host = "127.0.0.1:4781", origin = "http://" + host;
    const url = new URL("/events?ticket=" + ticket, origin);
    const allowed = { method: "GET", headers: { host, origin, "sec-fetch-site": "same-origin" } };
    assert.equal(access.allowEvents(allowed, url), true);
    assert.equal(access.allowEvents({ method: "GET", headers: { host } }, url), true);
    assert.equal(access.allowEvents(allowed, new URL("/events", origin)), false);
    assert.equal(demoAccess().allowEvents(allowed, url), false);
    assert.equal(access.allowEvents({ ...allowed, method: "POST" }, url), false);
    assert.equal(access.allowEvents({ method: "GET", headers: { host, origin: "http://localhost:4782" } }, url), false);
    assert.equal(access.allowEvents({ method: "GET", headers: { host, "sec-fetch-site": "cross-site" } }, url), false);
  }
});

test("demo start stays inert until a trusted top-level click; only one subscription", () => {
  const opened: string[] = [];
  let click!: (e: { isTrusted: boolean }) => void;
  const button = { dataset: { ticket: "test" }, addEventListener(type: string, handler: typeof click) {
    assert.equal(type, "click"); click = handler;
  } };
  const window: { top?: object } = {};
  runInNewContext(read("demo/start.js") + "\nstartDemo(() => {});", {
    window, document: { getElementById: () => button },
    EventSource: class { constructor(url: string) { opened.push(url); } },
  });
  assert.equal(opened.length, 0);
  click({ isTrusted: true });
  window.top = window;
  click({ isTrusted: false });
  assert.equal(opened.length, 0);
  click({ isTrusted: true });
  click({ isTrusted: true });
  assert.deepEqual(opened, ["/events?ticket=test"]);
});
