// Layaview. Laya sits in the centre; the questions it is asked sit around it, each labelled with the question itself;
// every answer a question can get sits beyond it, showing the probability Laya last gave it. A question asked after an
// answer (its request named that answer's event id as its trigger) grows as a branch off that answer. A call flies in
// from the edge and out along its whole path, drawing anything new as it passes. A question that has not been asked
// for a while fades off the map. The corner lists recent calls and reads one question at a time; a call opens in the
// drawer, with the answer that triggered it and the calls it led to.
"use strict";
(() => {
  const WINDOW = 20000; // how many calls the page opens on: the latest. Search and links reach the older ones
  const INVALID = "\u0000invalid", POLL_MS = 1000, TAU = Math.PI * 2, FADE_AFTER = 2000, GONE_AFTER = 10000, LAYER_LINGER = 5000, HOLD_GONE = 6000, RECENT = 80;
  const $ = (selector) => document.querySelector(selector);
  const SVG = "http://www.w3.org/2000/svg";
  function h(tag, attrs, ...children) {
    const node = tag.startsWith("svg:") ? document.createElementNS(SVG, tag.slice(4)) : document.createElement(tag);
    for (const [name, value] of Object.entries(attrs || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (name === "class") node.setAttribute("class", value);
      else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
      else node.setAttribute(name, value === true ? "" : String(value));
    }
    for (const child of children.flat(Infinity)) if (child !== undefined && child !== null && child !== false) node.append(child instanceof Node ? child : String(child));
    return node;
  }
  const human = (value) => String(value).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  const kindOf = (id) => id.replace(/_\d+$/, "");
  /** A question in plain words: `company_guidance` reads as "company guidance", `rows[0].text` as "rows 1 text". */
  const plainQuestion = (asks) => String(asks ?? "").replace(/`([^`]+)`/g, (_, path) => human(path.replace(/\[(\d+)\]/g, (m, n) => ` ${Number(n) + 1} `).replace(/\./g, " "))).replace(/\s+([?,.])/g, "$1").trim();
  const clip = (value, n) => value.length > n ? value.slice(0, n - 1).trimEnd() + "…" : value;
  const questionOf = (q) => plainQuestion(q.asks) || human(kindOf(q.id));
  const pct = (n) => `${Math.round(n * 100)}%`;
  const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
  const text = (value) => typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
  const seconds = (ms) => ms === null ? "–" : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
  const median = (values) => { if (!values.length) return null; const s = [...values].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const finished = (record) => Date.parse(record.at) + (record.elapsedMs || 0);
  const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
  function ago(time) {
    const s = Math.max(0, (Date.now() - time) / 1000);
    if (s < 5) return "just now";
    if (s < 60) return `${Math.round(s)} s ago`;
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(time).toLocaleDateString();
  }
  /** The answer dot an answer lands on: a choice's option, yes or no for a yes/no, the nearest level for a ranking. */
  function landing(q) {
    if (q.choice !== undefined) return q.choice;
    if (q.noul !== undefined) return q.noul >= 0.5 ? "yes" : "no";
    if (q.score !== undefined) return `level ${Math.round(q.score)}`;
    return null;
  }
  /** An answer in its own terms, in a few words. */
  function answerWords(q, record) {
    if (q.choice !== undefined) return q.choice === "none" ? "none of the options" : nameOf(record?.label, kindOf(q.id), q.choice);
    if (q.noul !== undefined) return `${pct(q.noul)} yes`;
    if (q.score !== undefined) return `${q.score.toFixed(2)}${q.levels ? ` of ${q.levels - 1}` : ""}`;
    return "no answer";
  }
  const typeWords = (q) => q.type === "choice" ? `Pick one${q.options ? ` of ${q.options.length} options` : ""}` : q.type === "noul" ? "Yes or no, as a probability" : q.type === "score" ? `A ranking${q.levels ? ` on ${q.levels} levels` : ""}` : "Question";
  const failed = (record) => record.status !== 200 || !!record.error;
  const hash = (value) => { let x = 2166136261; for (const c of String(value)) x = Math.imul(x ^ c.charCodeAt(0), 16777619); return (x >>> 0) / 4294967296; };

  // ---------- data ----------
  // per-viewer toggles, remembered in this browser when it lets us
  const remembered = (name, fallback) => { try { const value = localStorage.getItem(`jeview.${name}`); return value === null ? fallback : value === "1"; } catch { return fallback; } };
  const remember = (name, on) => { try { localStorage.setItem(`jeview.${name}`, on ? "1" : "0"); } catch { /* not remembered, still applied */ } };
  const data = { records: [], byId: new Map(), cursor: 0, older: 0, meta: null, run: null, full: new Map(), selected: null, focus: null, tab: "recent", clock: 0, traces: remembered("traces", true), colours: remembered("colours", true), dedupe: remembered("dedupe", true) };
  const visible = (record) => data.run === null || record.label === data.run;
  const eventOf = (record, q) => `${record.id}:${q.id}`;
  /** The call and question an event id names, when that call is here. */
  function eventCall(event) {
    const call = event ? data.byId.get(Number(String(event).split(":")[0])) : undefined;
    return call ? { call, q: call.questions.find((q) => eventOf(call, q) === event) } : null;
  }
  /** Calls older than the ones the page opened on are fetched when something names them: a search, a link, a trigger.
   * They can be opened and listed, and stay off the map. */
  async function known(ids) {
    const missing = data.older ? ids.filter((id) => !data.byId.has(id)).slice(0, 1000) : []; // with nothing older, what is not here does not exist
    if (!missing.length) return;
    try { for (const record of (await (await fetch(`/_/api/records?ids=${missing.join(",")}`)).json()).records) if (!data.byId.has(record.id)) data.byId.set(record.id, record); } catch { /* listed without them */ }
  }
  // ---------- an option's name ----------
  // An option is shown by its key, unless the call said in a Layaview-Display header which part of its criteria to show
  // instead. The names are not in the summaries: they are read once, from one whole call that carries the header, and then
  // hold for that question in that run, earlier calls included. Another run may hang other things on the same keys, so it
  // keeps its own names, or its keys. An option without that part keeps its key (null here, so it is not looked for again).
  const labels = new Map(), fields = new Map(), learning = new Set();
  const scopeOf = (run, question) => `${run}\u0000${question}`;
  const dig = (value, path) => path.split(".").reduce((part, key) => (part && typeof part === "object" ? part[key] : undefined), value);
  const labelIn = (value, field) => { const part = field ? dig(value, field) : undefined; return typeof part === "string" && part.trim() ? part.trim() : typeof part === "number" ? String(part) : null; };
  const fieldFor = (record, qid) => record.display?.[qid] ?? record.display?.[kindOf(qid)] ?? record.display?.["*"];
  /** What an answer is called in a run: `question` is the question's name, as `kindOf` gives it. */
  const nameOf = (run, question, key) => labels.get(scopeOf(run, question))?.get(key) ?? human(key);
  async function learn(record, q) {
    const scope = scopeOf(record.label, kindOf(q.id)), field = fieldFor(record, q.id);
    if (!field || q.choice === undefined || learning.has(scope) || (fields.get(scope) === field && labels.get(scope)?.has(q.choice))) return;
    learning.add(scope);
    try {
      const criteria = (await fullRecord(record.id)).request?.questions?.[q.id]?.criteria, known = fields.get(scope) === field ? labels.get(scope) : new Map();
      for (const [key, value] of Object.entries(criteria && typeof criteria === "object" ? criteria : {})) known.set(key, labelIn(value, field));
      if (!known.has(q.choice)) known.set(q.choice, null);
      labels.set(scope, known); fields.set(scope, field); renderCorner(true); // the map measures its labels again by itself
    } catch { /* shown by their keys */ } finally { learning.delete(scope); }
  }
  async function fullRecord(id) {
    if (!data.full.has(id)) { const response = await fetch(`/_/api/records/${id}`); if (!response.ok) throw Error(`Call ${id} could not be read`); data.full.set(id, await response.json()); }
    return data.full.get(id);
  }

  // ---------- the map model: questions and the answers they got ----------
  // Every question and answer is a body: a box around its dot and its text, centred on (x, y). Laya is a fixed body.
  const world = { kinds: new Map(), events: new Map(), families: new Map(), lineages: new Map(), jev: { x: 0, y: 0, w: 76, h: 76, fixed: true }, area: { l: 0, t: 0, r: 0, b: 0 }, shown: "" };
  /** How present a question is: 1 while it is being asked, then fading gradually from FADE_AFTER without a request
   * until it is gone at GONE_AFTER. Time is the latest activity, not the wall clock, so a finished run keeps its
   * final picture instead of emptying. */
  // the wall clock while calls are coming in (so fades run smoothly between polls), held once they stop
  const clockNow = () => Math.min(Date.now(), data.clock + 1500);
  function presence(kind, now = clockNow()) {
    const later = LAYER_LINGER * (kind.depth ?? 0); // every layer of a tree lingers five seconds longer
    const t = clamp((now - kind.lastSeen - FADE_AFTER - later) / (GONE_AFTER - FADE_AFTER), 0, 1);
    const own = 1 - t * t * (3 - 2 * t); // smoothstep: a soft start and a soft end
    return kind.kids?.size ? Math.max(own, ...[...kind.kids].map((kid) => presence(kid, now))) : own; // a question stays while a branch off it does
  }
  const present = () => [...world.kinds.values()].filter((kind) => presence(kind) > 0);
  /** What the layout keeps room for: everything on show, and what faded out in the last few seconds, so the rest
   * stays where it is for a while before the map tidies up. */
  const held = (kind) => presence(kind, clockNow() - HOLD_GONE) > 0;
  const kept = () => [...world.kinds.values()].filter(held);
  /** A question on the map. A question asked after an answer (its request named that answer as its trigger) is a
   * branch off that answer: the same question after "no" and after "yes" are two nodes. With Deduplicate on they are
   * one node, reached from each answer that led to it. */
  function node(q, when, parent = null) {
    const option = landing(q);
    if (option === null) return null;
    const name = kindOf(q.id), key = !parent ? name : data.dedupe ? `${parent.kind.key}>${name}` : `${parent.kind.key}>${parent.name}>${name}`;
    let kind = world.kinds.get(key);
    if (!kind) {
      const from = parent ?? world.jev;
      kind = { key, name, parent, parents: new Set(), depth: parent ? parent.kind.depth + 1 : 0, kids: new Set(), type: q.type, count: 0, options: new Map(), asked: [], x: from.x, y: from.y, w: 0, h: 0, r: 0, asks: "", lastSeen: when, placed: false, revealed: false };
      world.kinds.set(key, kind); parent?.kind.kids.add(kind);
      if (kind.depth === 1) { // a new branch off a first-asked question: that question's colour family, the next shade of it
        const root = parent.kind.key;
        if (!world.families.has(root)) world.families.set(root, { family: world.families.size % 6, branches: 0 });
        const family = world.families.get(root);
        world.lineages.set(key, { family: family.family, shade: 1 + family.branches++ }); // the family's own colour is the root's
      }
    }
    if (parent) kind.parents.add(parent); // every answer that led here; the first is the one it grows from
    if (q.asks) kind.asks = plainQuestion(q.asks); // the latest wording of this question
    if (!held(kind)) { kind.placed = false; for (const b of [kind, ...kind.options.values()]) b.tx = b.ty = undefined; } // coming back long after it went: a fresh spot
    kind.lastSeen = Math.max(kind.lastSeen, when);
    for (let up = parent; up; up = up.kind.parent) up.kind.lastSeen = Math.max(up.kind.lastSeen, when); // the path to a branch stays on the map
    data.clock = Math.max(data.clock, when);
    if (!kind.placed) place(kind);
    for (const name of candidates(q)) candidate(kind, name);
    return { kind, option: candidate(kind, option), q, via: parent ?? undefined };
  }
  /** The answer node a call's trigger names, when that answer is on the map. */
  function parentOf(record) {
    const event = record.trigger ? world.events.get(record.trigger) : undefined;
    return event ? candidate(event.kind, event.name) : null;
  }
  /** Where each of a call's answers lands, and each answer's event id remembered for the calls it may trigger. */
  function targetsOf(record) {
    const parent = data.traces ? parentOf(record) : null, when = finished(record); // traces off: every question straight off Laya
    return record.questions.map((q) => {
      const target = node(q, when, parent);
      if (target) world.events.set(eventOf(record, q), { kind: target.kind, name: target.option.name });
      return target;
    }).filter(Boolean);
  }
  /** The one Invalid dot: every call Laya rejected lands here. It sits in the ring like a question, with no answers. */
  function invalidNode(when) {
    let node = world.kinds.get(INVALID);
    if (!node) { node = { key: INVALID, name: INVALID, parent: null, depth: 0, special: "invalid", count: 0, ids: [], options: new Map(), x: world.jev.x, y: world.jev.y, w: 0, h: 0, r: 0, asks: "Invalid", lastSeen: when, placed: false, revealed: false }; world.kinds.set(INVALID, node); }
    if (!held(node)) { node.placed = false; node.tx = node.ty = undefined; }
    node.lastSeen = Math.max(node.lastSeen, when); data.clock = Math.max(data.clock, when);
    if (!node.placed) place(node);
    return node;
  }
  const refuse = (record, node) => { node.count++; node.ids.push(record.id); };
  /** Map only outcomes Laya actually returned: the chosen outcome plus alternatives carrying a supplied distribution. */
  function candidates(q) {
    const chosen = landing(q), names = [];
    if (q.probabilities) for (const [key, value] of Object.entries(q.probabilities)) if (typeof value === "number") names.push(q.score !== undefined ? `level ${key}` : key);
    if (q.noul !== undefined) names.push("yes", "no");
    if (chosen !== null) names.push(chosen);
    return [...new Set(names)].slice(0, MAX_CANDIDATES);
  }
  function candidate(kind, name) {
    let answer = kind.options.get(name);
    if (!answer) { answer = { name, kind, count: 0, ids: [], observedIds: [], derivedIds: [], x: kind.x, y: kind.y, w: 0, h: 0, r: 0, revealed: false }; kind.options.set(name, answer); placeAnswer(answer); }
    return answer;
  }
  /** A numeric probability and whether it came from model output or viewer arithmetic. */
  function probabilityOf(q, name) {
    if (q.noul !== undefined) return name === "yes" ? { value: q.noul, origin: "observed" } : name === "no" ? { value: 1 - q.noul, origin: "derived" } : null;
    const key = q.score !== undefined ? name.replace(/^level /, "") : name;
    if (q.probabilities && typeof q.probabilities[key] === "number") return { value: q.probabilities[key], origin: "observed" };
    return name === landing(q) && typeof q.p === "number" ? { value: q.p, origin: "derived" } : null;
  }
  /** A body appears when the ball reaches it; `born` times its growing in. */
  function reveal(body, now = performance.now()) { if (!body.revealed) { body.revealed = true; body.born = now; } }
  function land(record, target) {
    target.kind.count++; target.option.count++; target.option.ids.push(record.id); target.kind.asked.push({ q: target.q, record });
    target.kind.run = record.label; void learn(record, target.q);
    for (const o of target.kind.options.values()) {
      const probability = probabilityOf(target.q, o.name);
      if (!probability) continue;
      o.latest = probability.value; o.latestOrigin = probability.origin;
      const ids = probability.origin === "observed" ? o.observedIds : o.derivedIds;
      if (!ids.includes(record.id)) ids.push(record.id);
    }
  }
  /** A new answer lights its dot up; it cools back over two seconds, whatever lands after it. */
  const bump = (option) => { option.hot = performance.now(); };
  function rebuild() {
    if (world.kinds.size) saveLayout(); // what is on show now, for when it comes back
    world.kinds.clear(); world.events.clear(); world.families.clear(); world.lineages.clear(); particles.length = 0; pulses.length = 0; data.clock = 0;
    for (const record of data.records.filter(visible)) {
      if (failed(record)) { refuse(record, invalidNode(finished(record))); continue; }
      for (const target of targetsOf(record)) land(record, target);
    }
    layout();
    // the same history always gives the same picture: questions go round in the order they first appeared, at their
    // final sizes, and start where they belong
    const kinds = present(), roots = kinds.filter((kind) => !kind.parent);
    roots.forEach((kind, i) => { const angle = -Math.PI / 2 + (i * TAU) / roots.length; kind.x = world.jev.x + Math.cos(angle) * reach(); kind.y = world.jev.y + Math.sin(angle) * reach(); kind.placed = true; });
    for (const kind of kinds.filter((k) => k.parent).sort((a, b) => a.depth - b.depth)) place(kind);
    for (const kind of kinds) for (const o of kind.options.values()) placeAnswer(o);
    measure(true); arrange(!restoreLayout()); // where it all last sat, and room found nearby for anything new
    for (const kind of kinds) for (const b of [kind, ...kind.options.values()]) { b.x = b.tx; b.y = b.ty; b.revealed = kind.count > 0; b.born = undefined; }
  }
  /** The free area for the map: clear of the corner, the header and footer, and an open drawer on a wide screen. */
  function layout() {
    const wide = innerWidth > 1100, drawerOpen = document.getElementById("drawer").classList.contains("open") && innerWidth > 900;
    const area = { l: wide ? 388 : 12, t: 72, r: innerWidth - (drawerOpen ? Math.min(460, innerWidth) : 0) - 16, b: innerHeight - (wide ? 56 : Math.min(innerHeight * 0.38, 320) + 70) };
    const dx = (area.l + area.r) / 2 - world.jev.x, dy = (area.t + area.b) / 2 - world.jev.y;
    world.area = area; world.jev.x += dx; world.jev.y += dy;
    for (const kind of world.kinds.values()) for (const b of [kind, ...kind.options.values()]) { b.x += dx; b.y += dy; if (b.tx !== undefined) { b.tx += dx; b.ty += dy; } } // the map moves as one
  }
  const reach = () => Math.min(world.area.r - world.area.l, world.area.b - world.area.t) * 0.34;
  /** A new question goes into the widest gap around Laya; a branch starts just beyond the answer that led to it. */
  function place(kind) {
    if (kind.parent) {
      const a = kind.parent, angle = Math.atan2(a.y - a.kind.y, a.x - a.kind.x);
      kind.x = a.x + Math.cos(angle) * 90; kind.y = a.y + Math.sin(angle) * 90; kind.placed = true;
      return;
    }
    const others = kept().filter((k) => k !== kind && k.placed && !k.parent).map((k) => Math.atan2(k.y - world.jev.y, k.x - world.jev.x)).sort((a, b) => a - b);
    let angle = -Math.PI / 2 + (hash(kind.name) - 0.5) * 0.6;
    if (others.length) {
      let best = -1;
      others.forEach((a, i) => { const next = i + 1 < others.length ? others[i + 1] : others[0] + TAU, gap = next - a; if (gap > best) { best = gap; angle = a + gap / 2; } });
    }
    kind.x = world.jev.x + Math.cos(angle) * reach() * 0.6; kind.y = world.jev.y + Math.sin(angle) * reach() * 0.6; kind.placed = true;
  }
  /** A new answer starts just beyond its question, away from Laya. */
  function placeAnswer(option) {
    const k = option.kind, from = k.parent ?? world.jev, dx = k.x - from.x, dy = k.y - from.y, d = Math.hypot(dx, dy) || 1, spread = (hash(option.name) - 0.5) * 1.4;
    const angle = Math.atan2(dy / d, dx / d) + spread;
    option.x = k.x + Math.cos(angle) * 70; option.y = k.y + Math.sin(angle) * 70;
  }

  // ---------- sizes and the slow shuffle ----------
  const Q_R = 6, Q_SIZE = 12.5, Q_LINE = 16.5, A_SIZE = 11.5, ANSWER_R = 13, INVALID_R = 11, MAX_CANDIDATES = 8, COOL_MS = 2000;
  function textWidth(textValue, size, weight) { ctx.font = `${weight} ${size}px ${colors.body}`; return ctx.measureText(textValue).width; }
  function wrap(textValue, width, maxLines, size, weight) {
    ctx.font = `${weight} ${size}px ${colors.body}`;
    const lines = []; let line = "";
    for (const word of textValue.split(/\s+/)) { const next = line ? `${line} ${word}` : word; if (line && ctx.measureText(next).width > width) { lines.push(line); line = word; } else line = next; }
    if (line) lines.push(line);
    if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] = lines[maxLines - 1].replace(/\s*\S*$/, "") + "…"; }
    return lines;
  }
  /** Grow dots towards their counts and size each box to its dot and its text: at most three lines for a question. */
  function measure(snap = false) {
    const grow = snap ? 1 : 0.12;
    const width = innerWidth < 720 ? 120 : 160;
    for (const kind of present()) {
      if (kind.special) {
        kind.r += (INVALID_R - kind.r) * grow; kind.R = INVALID_R;
        if (kind.wrapKey !== colors.body) { kind.lines = ["Invalid"]; kind.textW = textWidth("Invalid", Q_SIZE, 400); kind.wrapKey = colors.body; }
        kind.w = Math.max(kind.R * 2, kind.textW) + 10; kind.h = kind.R * 2 + 6 + Q_LINE + 4;
        continue;
      }
      kind.r += (Q_R - kind.r) * grow; kind.R = Q_R;
      const key = `${kind.asks}|${width}|${colors.body}`;
      if (kind.wrapKey !== key) { kind.lines = wrap(kind.asks || human(kind.name), width, 3, Q_SIZE, 400); kind.textW = Math.max(...kind.lines.map((l) => textWidth(l, Q_SIZE, 400))); kind.wrapKey = key; }
      kind.w = Math.max(kind.R * 2, kind.textW) + 10; kind.h = kind.R * 2 + 6 + kind.lines.length * Q_LINE + 4;
      for (const o of kind.options.values()) {
        o.r += (ANSWER_R - o.r) * grow; o.R = ANSWER_R; // one size for every answer, reserved before it shows: it carries its latest probability
        const labelText = clip(nameOf(kind.run, kind.name, o.name), 28), okey = `${labelText}|${colors.body}`;
        if (o.labelKey !== okey) { o.label = labelText; o.labelW = textWidth(labelText, A_SIZE, 400); o.labelKey = okey; }
        o.w = Math.max(o.R * 2, o.labelW) + 8; o.h = o.R * 2 + 4 + 16;
      }
    }
  }
  const dot = (body) => [body.x, body.y - body.h / 2 + (body.R ?? body.r)]; // where a body's dot sits in its box
  const GAP_X = 12, GAP_Y = 8, CLUSTER_X = 30, CLUSTER_Y = 22, ANSWER_OUT = 34, BRANCH_OUT = 44, NEAR = 10, TURNS = [0, 0.3, -0.3, 0.6, -0.6, 0.9, -0.9]; // something new looks this many 14px steps round where it belongs before the map re-arranges

  /** Where everything should sit. Worked out only when the picture changes (a question comes or goes, an answer or a
   * branch is added, a box outgrows its spot); the bodies then ease there and stay still.
   *
   * Everything already on the map keeps its spot. Something new looks for room close to where it belongs: a first
   * question in its gap round Laya, a branch onward from the answer that led to it, an answer fanned beyond its
   * question. Only when there is no room nearby does the whole map re-arrange: the questions asked first evenly
   * spaced round Laya in the order they already stand, branches outward, parents first, each box stepping out until
   * it clears every box already placed, so nothing overlaps. The view then fits the whole map. */
  /** Where a branch grows from: the answers that led to it (one, or with Deduplicate several), and onward in their
   * direction from their question. Null until they have spots. */
  function anchor(k) {
    const ps = [...k.parents].filter((a) => a.tx !== undefined);
    if (!ps.length) return null;
    const x = ps.reduce((n, a) => n + a.tx, 0) / ps.length, y = ps.reduce((n, a) => n + a.ty, 0) / ps.length, q = k.parent.kind;
    return { x, y, angle: Math.atan2(y - q.ty, x - q.tx), h: Math.max(...ps.map((a) => a.h)) };
  }
  /** The direction a question faces: away from Laya, or from the answers that led to it. */
  function awayAngle(k) {
    const at = k.parent ? anchor(k) : null;
    return Math.atan2(k.ty - (at ? at.y : world.jev.y), k.tx - (at ? at.x : world.jev.x));
  }
  /** An answer's direction from its question: fanned round the way the question faces. */
  const fanOf = (k, o) => { const options = [...k.options.keys()], n = options.length, fan = Math.min(0.55, 1.6 / Math.max(n, 1)); return k.angle + (options.indexOf(o.name) - (n - 1) / 2) * fan; };
  function arrange(full = false) {
    const kinds = kept(), roots = kinds.filter((k) => !k.parent), jev = world.jev;
    world.arranged = shape(); world.unsaved = true;
    if (!kinds.length) return;
    jev.tx = jev.x; jev.ty = jev.y;
    const placed = [jev];
    const cluster = (body) => body.kind ?? body, apart = (o, b) => cluster(o) !== cluster(b); // a question and its answers are one cluster
    const hits = (b) => placed.some((o) => Math.abs(o.tx - b.tx) < (o.w + b.w) / 2 + (apart(o, b) ? CLUSTER_X : GAP_X) && Math.abs(o.ty - b.ty) < (o.h + b.h) / 2 + (apart(o, b) ? CLUSTER_Y : GAP_Y));
    /** The nearest free spot to where a box belongs: a step further out each time, trying a little either side of its
     * direction at each distance before going further, so a crowded answer settles beside its question instead of
     * running off along one line. False when there is none within that many steps. */
    const out = (b, x, y, angle, from, steps = 80, turns = TURNS) => {
      for (let step = 0; step < steps; step++) for (const turn of turns) {
        b.tx = x + Math.cos(angle + turn) * (from + step * 14); b.ty = y + Math.sin(angle + turn) * (from + step * 14);
        if (!hits(b)) { b.from = [x, y]; placed.push(b); return true; }
      }
      b.from = [x, y]; placed.push(b); return false;
    };
    // a question moved by hand stays where it was put, and its answers fan out on its far side
    for (const k of kinds) if (k.pin) { k.tx = jev.tx + k.pin.dx; k.ty = jev.ty + k.pin.dy; k.angle = awayAngle(k); placed.push(k); }
    const pinned = placed.length;
    if (full || !settle()) {
      placed.length = pinned;
      world.pace = world.bounds ? 0.035 : 0.06; // a whole re-arrange eases over slowly
      // a question, then its answers fanned beyond it, each stepping out until clear
      const put = (k, x, y, angle, from) => { if (!k.pin) { k.angle = angle; out(k, x, y, angle, from); } for (const o of k.options.values()) out(o, k.tx, k.ty, fanOf(k, o), (k.h + o.h) / 2 + ANSWER_OUT); };
      // the questions asked first: evenly spaced round Laya, in the order they already stand, turned as little as possible
      const angleOf = (k) => Math.atan2(k.y - jev.y, k.x - jev.x);
      roots.sort((a, b) => angleOf(a) - angleOf(b));
      const slice = TAU / Math.max(roots.length, 1);
      let sx = 0, sy = 0;
      roots.forEach((k, i) => { sx += Math.cos(angleOf(k) - i * slice); sy += Math.sin(angleOf(k) - i * slice); });
      const turn = roots.length > 1 ? Math.atan2(sy, sx) : roots.length ? angleOf(roots[0]) : 0;
      roots.forEach((k, i) => { if (!k.pin) { k.angle = turn + i * slice; out(k, jev.tx, jev.ty, k.angle, reach(), 80, [0]); } for (const o of k.options.values()) out(o, k.tx, k.ty, fanOf(k, o), (k.h + o.h) / 2 + ANSWER_OUT); }); // a first question keeps its place in the circle
      // branches, parents first: onward from the answer that led to them, in that answer's direction; siblings side by side
      const branches = kinds.filter((k) => k.parent).sort((a, b) => a.depth - b.depth || (a.key < b.key ? -1 : 1));
      for (const k of branches) {
        const at = anchor(k) ?? { x: k.parent.x, y: k.parent.y, angle: Math.atan2(k.parent.y - k.parent.kind.y, k.parent.x - k.parent.kind.x), h: k.parent.h }, siblings = branches.filter((b) => b.parent === k.parent), i = siblings.indexOf(k);
        const angle = at.angle + (i - (siblings.length - 1) / 2) * 0.45; // on in the answer's own direction, so sibling branches spread
        put(k, at.x, at.y, angle, (at.h + k.h) / 2 + BRANCH_OUT);
      }
    } else world.pace = 0.06;
    let l = jev.tx - jev.w / 2, r = jev.tx + jev.w / 2, t = jev.ty - jev.h / 2, b = jev.ty + jev.h / 2;
    for (const body of placed) { l = Math.min(l, body.tx - body.w / 2); r = Math.max(r, body.tx + body.w / 2); t = Math.min(t, body.ty - body.h / 2); b = Math.max(b, body.ty + body.h / 2); }
    world.bounds = { l, r, t, b };

    /** Everything keeps its spot; what is new, or has outgrown its spot, takes the nearest free one close to where it
     * belongs. False when something finds no room nearby. */
    function settle() {
      const near = (body, x, y, angle, from) => out(body, x, y, angle, from, NEAR);
      /** A spot left behind: what it hangs off has moved (or it was remembered from another arrangement), and it is now
       * further from it than it could have been put. A first question can sit anywhere round Laya. */
      const strayed = (body) => {
        const at = body.kind ? { x: body.kind.tx, y: body.kind.ty, h: body.kind.h } : body.parent ? anchor(body) : null;
        if (!at) return false;
        const moved = !body.from || Math.hypot(at.x - body.from[0], at.y - body.from[1]) > 40;
        return moved && Math.hypot(body.tx - at.x, body.ty - at.y) > (at.h + body.h) / 2 + (body.kind ? ANSWER_OUT : BRANCH_OUT) + NEAR * 14 + 40;
      };
      const order = [...kinds].sort((a, b) => a.depth - b.depth || (a.key < b.key ? -1 : 1)), fresh = [], moving = new Set();
      for (const k of order) {
        // a question moves when it is new, overlaps, has strayed, or the answer it grows from is moving; its answers move with it
        const goes = !k.pin && (k.tx === undefined || [...(k.parents ?? [])].some((a) => moving.has(a)) || hits(k) || strayed(k));
        if (goes) { fresh.push(k); moving.add(k); } else if (!k.pin) placed.push(k);
        for (const o of k.options.values()) {
          if (!goes && o.tx !== undefined && !hits(o) && !strayed(o)) placed.push(o);
          else { fresh.push(o); moving.add(o); }
        }
      }
      for (const body of fresh) {
        if (!body.kind) { // a question: round Laya, or onward from the answer that led to it
          const at = body.parent ? anchor(body) : null;
          if (body.parent && !at) return false;
          body.angle = at ? at.angle : Math.atan2(body.y - jev.y, body.x - jev.x);
          if (!(at ? near(body, at.x, at.y, body.angle, (at.h + body.h) / 2 + BRANCH_OUT) : near(body, jev.tx, jev.ty, body.angle, reach()))) return false;
        } else { // an answer, fanned beyond its question
          const k = body.kind;
          if (k.tx === undefined) return false;
          k.angle ??= Math.atan2(k.ty - jev.ty, k.tx - jev.tx);
          if (!near(body, k.tx, k.ty, fanOf(k, body), (k.h + body.h) / 2 + ANSWER_OUT)) return false;
        }
      }
      return true;
    }
  }
  // ---------- the layout, remembered in this browser across reloads ----------
  const LAYOUT = "jeview.layout", LAYOUT_MAX = 1000;
  const bodyKey = (b) => (b.kind ? `${b.kind.key}::${b.name}` : b.key);
  function savedLayout() { try { return new Map(Object.entries(JSON.parse(localStorage.getItem(LAYOUT) ?? "{}"))); } catch { return new Map(); } }
  /** Each spot as an offset from Laya, so a different window size moves the map as one; a hand-placed question is marked. */
  function saveLayout() {
    world.unsaved = false;
    const saved = savedLayout();
    for (const k of kept()) for (const b of [k, ...k.options.values()]) {
      if (b.tx === undefined) continue;
      const key = bodyKey(b);
      saved.delete(key); saved.set(key, [Math.round(b.tx - world.jev.x), Math.round(b.ty - world.jev.y), b.pin ? 1 : 0]); // newest last
    }
    while (saved.size > LAYOUT_MAX) saved.delete(saved.keys().next().value);
    try { localStorage.setItem(LAYOUT, JSON.stringify(Object.fromEntries(saved))); } catch { /* not remembered, still drawn */ }
  }
  /** Put everything back where it last sat. How many spots came back. */
  function restoreLayout() {
    const saved = savedLayout();
    let restored = 0;
    for (const k of kept()) for (const b of [k, ...k.options.values()]) {
      const spot = saved.get(bodyKey(b));
      if (!spot) continue;
      b.tx = world.jev.x + spot[0]; b.ty = world.jev.y + spot[1]; restored++;
      if (spot[2] && !b.kind) b.pin = { dx: spot[0], dy: spot[1] };
    }
    return restored;
  }
  let resetting = false; // a view reset clears the saved layout; leaving the page must not write it straight back
  addEventListener("pagehide", () => { if (world.kinds.size && !resetting) saveLayout(); });

  /** What the arrangement depends on: which questions and answers are on the map, and the space for it. */
  const shape = () => `${kept().map((k) => `${k.key}:${[...k.options.keys()].join(",")}`).join("|")}#${Math.round(world.area.l)},${Math.round(world.area.r)},${Math.round(world.area.b)}`;
  /** Re-arrange only when the picture changed, or when boxes have grown since (a dot growing in, a longer label). */
  function keepArranged(now) {
    if (world.arranged !== shape()) return arrange();
    if (now - (world.checked ?? 0) < 1000) return;
    world.checked = now;
    const size = kept().reduce((n, k) => n + k.w + k.h + [...k.options.values()].reduce((m, o) => m + o.w + o.h, 0), 0);
    if (Math.abs(size - (world.size ?? 0)) > 8) { world.size = size; arrange(); }
    if (world.unsaved) saveLayout(); // at most once a second
  }
  /** Ease every body towards where it should sit; nothing moves once it is there. */
  function glide() {
    for (const b of present().flatMap((k) => [k, ...k.options.values()])) {
      if (!b.revealed) { b.x = b.tx ?? b.x; b.y = b.ty ?? b.y; continue; } // not on show yet: wait where it will appear
      b.x += ((b.tx ?? b.x) - b.x) * (world.pace ?? 0.06); b.y += ((b.ty ?? b.y) - b.y) * (world.pace ?? 0.06);
    }
  }

  // ---------- motion: calls fly in, answers fly out ----------
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)"), motion = () => !reducedMotion.matches; // read each time: the setting can change while the page is open
  const particles = [], pulses = [];
  let flash = 0;
  const lerp = (a, b, t) => a + (b - a) * t, ease = (t) => 1 - Math.pow(1 - t, 3);
  function bend(ax, ay, bx, by, amount) { const mx = (ax + bx) / 2, my = (ay + by) / 2, dx = bx - ax, dy = by - ay; return [mx - dy * amount, my + dx * amount]; }
  function at(p, u) {
    const pts = p.path(), seg = Math.min(pts.length - 1, Math.floor(u * pts.length)), t = u * pts.length - seg, [a, c, b] = pts[seg];
    return [lerp(lerp(a[0], c[0], t), lerp(c[0], b[0], t), t), lerp(lerp(a[1], c[1], t), lerp(c[1], b[1], t), t)];
  }
  // every path runs from Laya: to a first question, or on through each answer that led to a branch
  const leg = (from, to, amount) => [from, bend(from[0], from[1], to[0], to[1], amount), to];
  // `via` is the answer a call came through, for a question more than one answer leads to; otherwise its first
  const legsTo = (kind, via = kind.parent) => via ? [...legsTo(via.kind), leg(dot(via.kind), dot(via), 0.1), leg(dot(via), dot(kind), 0)] : [leg([world.jev.x, world.jev.y], dot(kind), 0)];
  const stopsTo = (kind, via = kind.parent) => via ? [...stopsTo(via.kind), via, kind] : [kind];
  const legs = (kind, option, via) => [...legsTo(kind, via), leg(dot(kind), dot(option), 0.1)];
  function fly(record, delay) {
    const invalid = failed(record) ? invalidNode(finished(record)) : null;
    const targets = invalid ? [] : targetsOf(record);
    const angle = hash(record.trigger ?? record.id) * TAU, far = Math.hypot(innerWidth, innerHeight) / 2 + 20;
    const from = [world.jev.x + Math.cos(angle) * far, world.jev.y + Math.sin(angle) * far], curve = hash(record.id) > 0.5 ? 0.18 : -0.18;
    particles.push({
      start: performance.now() + delay, duration: 900, tone: failed(record) ? "red" : "ink",
      path: () => { const core = [world.jev.x, world.jev.y]; return [[from, bend(from[0], from[1], core[0], core[1], curve), core]]; },
      done: () => {
        flash = performance.now();
        if (invalid) {
          particles.push({ start: performance.now(), duration: 800, tone: "red", invalid, kind: invalid, path: () => legsTo(invalid),
            done: () => { refuse(record, invalid); reveal(invalid); bump(invalid); pulses.push({ at: () => dot(invalid), start: performance.now(), tone: "red", r: 8 }); renderCorner(); } });
          return;
        }
        targets.forEach((target, i) => particles.push({ // along the whole path, revealing each new stop as it passes
          start: performance.now() + i * 70, duration: 500 * (stopsTo(target.kind, target.via).length + 1), tone: "ink", kind: target.kind, target, stops: [...stopsTo(target.kind, target.via), target.option], path: () => legs(target.kind, target.option, target.via),
          done: () => {
            land(record, target); reveal(target.kind); reveal(target.option); bump(target.option);
            for (const o of target.kind.options.values()) if (!o.revealed && o.revealAt === undefined) o.revealAt = performance.now() + 500; pulses.push({ at: () => dot(target.option), start: performance.now(), tone: "ink", r: 6 }); renderCorner(); },
        }));
      },
    });
  }
  function arrive(records) {
    const animate = motion() && !document.hidden;
    records.forEach((record, i) => {
      if (!visible(record)) return;
      if (animate && i >= records.length - 40) fly(record, (i - Math.max(0, records.length - 40)) * 90);
      else if (failed(record)) { const invalid = invalidNode(finished(record)); refuse(record, invalid); reveal(invalid); bump(invalid); }
      else for (const target of targetsOf(record)) { land(record, target); for (const b of [...stopsTo(target.kind, target.via), ...target.kind.options.values()]) reveal(b); bump(target.option); }
    });
  }

  // ---------- drawing ----------
  const canvas = $("#map"), ctx = canvas.getContext("2d"), empty = $("#empty");
  let colors = {}, hover = null;
  // the view over the map: the wheel zooms towards the pointer, a drag pans, a double click resets
  const view = { k: 1, x: 0, y: 0, user: !remembered("autozoom", true) };
  /** Until someone zooms or pans, the view eases to fit the whole map into the free area. */
  function fit() {
    const B = world.bounds, A = world.area;
    if (view.user || !B || hover) return; // never moves under the pointer
    const k = clamp(Math.min((A.r - A.l) / (B.r - B.l + 40), (A.b - A.t) / (B.b - B.t + 40)), 0.35, 1);
    const x = (A.l + A.r) / 2 - ((B.l + B.r) / 2) * k, y = (A.t + A.b) / 2 - ((B.t + B.b) / 2) * k;
    const pace = k < view.k - 0.001 ? 0.06 : 0.025; // room for something new straight away; closing in after things go, gently
    view.k += (k - view.k) * pace; view.x += (x - view.x) * pace; view.y += (y - view.y) * pace;
  }
  const toWorld = (x, y) => [(x - view.x) / view.k, (y - view.y) / view.k];
  // shades within one colour family: lighter or darker, turned a little; measured at least 7 (OKLab ×100) apart in both modes
  const SHADES = [[0, 0], [-0.12, 16], [0.12, -16], [-0.2, -12], [0.2, 12], [0.02, -30]];
  /** A hex colour moved in OKLCH lightness (dL) and hue (dh degrees), brought into sRGB by easing its chroma. */
  function shade(hex, [dL, dh]) {
    const m = /^#([0-9a-f]{6})$/i.exec(hex);
    if (!m) return hex;
    const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4), srgb = (c) => clamp(c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055, 0, 1);
    const [r, g, b] = [0, 2, 4].map((i) => lin(parseInt(m[1].slice(i, i + 2), 16) / 255));
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), mm = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const L = clamp(0.2104542553 * l + 0.793617785 * mm - 0.0040720468 * s + dL, 0.32, 0.86), A = 1.9779984951 * l - 2.428592205 * mm + 0.4505937099 * s, B = 0.0259040371 * l + 0.7827717662 * mm - 0.808675766 * s;
    const h = Math.atan2(B, A) + (dh * Math.PI) / 180;
    const rgb = (C) => {
      const a = C * Math.cos(h), bb = C * Math.sin(h);
      const [l3, m3, s3] = [L + 0.3963377774 * a + 0.2158037573 * bb, L - 0.1055613458 * a - 0.0638541728 * bb, L - 0.0894841775 * a - 1.291485548 * bb].map((x) => x ** 3);
      return [4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3, -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3, -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3];
    };
    let C = Math.hypot(A, B), out = rgb(C);
    while (out.some((c) => c < -0.0005 || c > 1.0005) && C > 0.001) out = rgb((C *= 0.97)); // less saturated until the screen can show it, rather than clipped
    return `#${out.map((c) => Math.round(srgb(c) * 255).toString(16).padStart(2, "0")).join("")}`;
  }
  function readColors() {
    const css = getComputedStyle(document.documentElement), v = (name) => css.getPropertyValue(name).trim();
    colors = { families: [1, 2, 3, 4, 5, 6].map((i) => SHADES.map((step) => shade(v(`--tree-${i}`), step))), paper: v("--paper"), ink: v("--ink"), muted: v("--muted"), dull: v("--dull"), hairline: v("--hairline"), strong: v("--hairline-strong"), accent: v("--accent"), glow: v("--glow"), red: v("--red"), body: v("--body"), display: v("--display"), aura: v("--aura") };
  }
  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    canvas.width = innerWidth * dpr; canvas.height = innerHeight * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    layout();
  }
  const tone = (name) => ({ ink: colors.ink, red: colors.red, accent: colors.accent }[name] ?? colors.ink);
  function stroke(path) { ctx.beginPath(); ctx.moveTo(path[0][0][0], path[0][0][1]); for (const [, c, b] of path) ctx.quadraticCurveTo(c[0], c[1], b[0], b[1]); ctx.stroke(); }
  /** Text with a thin halo of the paper colour, so the lines behind it stop at the words. */
  function write(value, x, y) { ctx.lineJoin = "round"; ctx.lineWidth = 4; ctx.strokeStyle = colors.paper; ctx.strokeText(value, x, y); ctx.fillText(value, x, y); }
  /** A plate of the page's colour under a label, so a line passing behind it stops at the words. */
  function plate(x, top, width, height) { const fill = ctx.fillStyle; ctx.fillStyle = colors.paper; ctx.beginPath(); ctx.roundRect(x - width / 2 - 4, top, width + 8, height, 4); ctx.fill(); ctx.fillStyle = fill; }
  function lines(list, x, top, size, color, weight) {
    ctx.font = `${weight} ${size}px ${colors.body}`; ctx.fillStyle = color; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    plate(x, top, Math.max(...list.map((line) => ctx.measureText(line).width)), list.length * Q_LINE);
    list.forEach((line, i) => write(line, x, top + (i + 0.5) * Q_LINE));
  }
  /** A call's paths: from Laya, through each answer that led to it, to each answer it got. */
  function callPaths(id) {
    const record = data.byId.get(id), paths = [], via = record && data.traces ? parentOf(record) ?? undefined : undefined;
    for (const q of record?.questions ?? []) {
      const event = world.events.get(eventOf(record, q)), option = event?.kind.options.get(event.name);
      if (option?.revealed && presence(event.kind) > 0) paths.push({ kind: event.kind, option, via: event.kind.parents?.has(via) ? via : undefined });
    }
    return paths;
  }
  /** A tree's tint: the question it grew from wears its colour family, and each branch off it a shade of that family,
   * shared by everything that grows from the branch. A question nothing has branched from stays in ink, and so does
   * everything with Colours off. */
  function tint(kind) {
    if (!data.colours) return null;
    if (kind.depth === 0) { const family = world.families.get(kind.key); return family ? colors.families[family.family][0] : null; }
    let k = kind;
    while (k.depth > 1) k = k.parent.kind;
    const lineage = world.lineages.get(k.key);
    return lineage ? colors.families[lineage.family][lineage.shade % SHADES.length] : null;
  }
  const heat = (option, now) => option.hot === undefined ? 0 : clamp(1 - (now - option.hot) / COOL_MS, 0, 1);
  /** One frame after another. A frame that fails must not be the last one: the canvas is put back as it was (resizing
   * it clears whatever the failed frame left behind) and the next frame is drawn. */
  function draw(now) {
    try { paint(now); } catch (error) { console.error(error); resize(); }
    requestAnimationFrame(draw);
  }
  function paint(now) {
    measure();
    keepArranged(now);
    glide();
    fit();
    const names = present().map((k) => k.key).join("|");
    if (names !== world.shown) { world.shown = names; renderCorner(); }
    const { x: cx, y: cy } = world.jev, A = world.area;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    ctx.save(); ctx.translate(view.x, view.y); ctx.scale(view.k, view.k);
    const kinds = present();
    // a quiet ticked rim around the map
    const rim = Math.min(A.r - A.l, A.b - A.t) / 2 + 12;
    ctx.lineWidth = 1; ctx.strokeStyle = colors.hairline;
    for (let i = 0; i < 120; i++) { const a = (i / 120) * TAU, long = i % 10 === 0 ? 7 : 3; ctx.beginPath(); ctx.moveTo(cx + Math.cos(a) * rim, cy + Math.sin(a) * rim); ctx.lineTo(cx + Math.cos(a) * (rim + long), cy + Math.sin(a) * (rim + long)); ctx.stroke(); }

    const chain = data.selected ? callPaths(data.selected.id) : [];
    const lit = new Set(chain.flatMap((p) => [...stopsTo(p.kind, p.via), p.option]));
    const light = (kind) => { lit.add(kind); for (const o of kind.options.values()) lit.add(o); };
    const hovered = hover?.kind === "question" ? hover.node : hover?.kind === "answer" ? hover.node.kind : null; // the Invalid dot fades nothing
    if (hovered) { lit.clear(); light(hovered); } // hovering a question: it and its answers, everything else fades
    else if (data.focus && world.kinds.has(data.focus)) light(world.kinds.get(data.focus));
    for (const k of [...lit]) if (k.options) for (const up of stopsTo(k)) lit.add(up); // a lit branch lights the way to it
    const born = (body) => body.born === undefined ? 1 : clamp((now - body.born) / 350, 0, 1); // growing in after its ball arrives
    const alpha = (item, kind) => presence(kind) * born(item) * (lit.size && !lit.has(item) ? 0.14 : 1);
    // lines: into each question (from Laya, or from the answer that led to it), and out to its answers
    for (const kind of kinds) {
      if (!kind.revealed) continue;
      if (kind.special) { ctx.strokeStyle = colors.red; ctx.lineWidth = 1; ctx.globalAlpha = alpha(kind, kind) * 0.45; stroke(legsTo(kind)); continue; }
      const hue = tint(kind);
      ctx.strokeStyle = hue ?? colors.strong; ctx.lineWidth = 1; ctx.globalAlpha = alpha(kind, kind) * (hue ? 0.55 : 1);
      if (kind.parents?.size) { for (const a of kind.parents) if (a.revealed) stroke([leg(dot(a), dot(kind), 0)]); } // from every answer that led here
      else stroke([legsTo(kind).at(-1)]);
      for (const o of kind.options.values()) {
        if (!o.revealed) continue;
        const alternative = o.count === 0, derivedAlternative = alternative && !o.observedIds.length && o.derivedIds.length;
        ctx.setLineDash(alternative ? (derivedAlternative ? [1, 4] : [4, 4]) : []);
        ctx.globalAlpha = alpha(o, kind) * (alternative ? 0.5 : 0.45 + 0.55 * heat(o, now)) * (hue ? 0.55 : 1); ctx.lineWidth = alternative ? 1 : 0.8;
        stroke([legs(kind, o).at(-1)]); ctx.setLineDash([]);
      }
    }
    // a ball on its way to something new draws the line behind it
    ctx.strokeStyle = colors.strong; ctx.lineWidth = 1;
    for (const p of particles) {
      const u = (now - p.start) / p.duration;
      if (p.invalid && !p.invalid.revealed && u > 0 && u < 1) {
        ctx.globalAlpha = 0.6; ctx.strokeStyle = colors.red; ctx.beginPath();
        for (let t = 0; t <= ease(u); t += 0.02) { const [x, y] = at(p, t); t === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
        ctx.stroke(); ctx.strokeStyle = colors.strong;
        continue;
      }
      if (!p.stops || u <= 0 || u >= 1) continue;
      const e = ease(u), n = p.stops.length;
      p.stops.forEach((stop, i) => { if (i < n - 1 && !stop.revealed && e >= (i + 1) / n) reveal(stop, now); }); // passing through it
      const first = p.stops.findIndex((stop) => !stop.revealed);
      if (first < 0) continue;
      const from = first / n;
      if (e <= from) continue;
      ctx.globalAlpha = presence(p.target.kind) * (hovered && p.kind !== hovered ? 0.14 : 1);
      ctx.beginPath();
      for (let t = from; t <= e; t += 0.02) { const [x, y] = at(p, Math.min(t, e)); t === from ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
      ctx.lineTo(...at(p, e)); ctx.stroke();
    }
    ctx.globalAlpha = 1;
    // the open call: its whole path from Laya, in the one orange, its answers ringed
    if (chain.length && !hovered) {
      ctx.globalAlpha = 1; ctx.strokeStyle = colors.accent; ctx.lineWidth = 1.8;
      for (const p of chain) stroke(legs(p.kind, p.option, p.via));
      for (const p of chain) { const [ox, oy] = dot(p.option); ctx.fillStyle = colors.accent; ctx.globalAlpha = 0.22; ctx.beginPath(); ctx.arc(ox, oy, p.option.r + 7, 0, TAU); ctx.fill(); }
      ctx.globalAlpha = 1;
    }
    // calls in flight, each with a short fading tail: on the lines, under the questions and answers
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i], u = (now - p.start) / p.duration;
      if (u < 0) continue;
      if (u >= 1) { particles.splice(i, 1); p.done(); continue; }
      const e = ease(u);
      for (let k = 7; k >= 0; k--) {
        const [x, y] = at(p, Math.max(0, e - k * 0.018));
        ctx.globalAlpha = (1 - k / 8) * 0.9 * (hovered && p.kind !== hovered ? 0.14 : 1); ctx.fillStyle = tone(p.tone);
        ctx.beginPath(); ctx.arc(x, y, Math.max(0.6, 2.6 - k * 0.28), 0, TAU); ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    // questions: a dot and up to three lines of the question
    for (const kind of kinds) {
      if (!kind.revealed) continue;
      if (kind.special) { // the Invalid dot: red, with how many calls Laya rejected
        const hot = heat(kind, now), [ix, iy] = dot(kind), r = kind.r * (0.6 + 0.4 * presence(kind)) * ease(born(kind)) * (1 + 0.22 * ease(hot));
        ctx.globalAlpha = alpha(kind, kind) * (0.6 + 0.4 * hot); ctx.fillStyle = colors.red; ctx.beginPath(); ctx.arc(ix, iy, r, 0, TAU); ctx.fill();
        ctx.font = `600 ${(9.5 * r) / INVALID_R}px ${colors.body}`; ctx.fillStyle = colors.paper; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(String(kind.count), ix, iy + 0.5);
        ctx.globalAlpha = alpha(kind, kind); lines(kind.lines, kind.x, iy + kind.R + 6, Q_SIZE, colors.red, 400);
        continue;
      }
      const [kx, ky] = dot(kind), fade = presence(kind), r = kind.r * (0.6 + 0.4 * fade) * ease(born(kind));
      ctx.globalAlpha = alpha(kind, kind); ctx.fillStyle = colors.paper; ctx.strokeStyle = tint(kind) ?? colors.ink; ctx.lineWidth = 1.3;
      ctx.beginPath(); ctx.arc(kx, ky, r, 0, TAU); ctx.fill(); ctx.stroke();
      if (data.focus === kind.key) { ctx.strokeStyle = colors.accent; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(kx, ky, r + 4, 0, TAU); ctx.stroke(); }
      if (kind !== hovered) lines(kind.lines, kind.x, ky + kind.R + 6, Q_SIZE, colors.ink, 400);
    }
    // answers: a dot sized by how often it came back, and its name
    for (const kind of kinds) {
      for (const o of kind.options.values()) {
        if (!o.revealed && o.revealAt !== undefined && now >= o.revealAt) reveal(o, now);
        if (!o.revealed || o.r < 0.5) continue;
        const hot = heat(o, now), [ox, oy] = dot(o), r = o.r * (0.6 + 0.4 * presence(kind)) * ease(born(o)) * (1 + 0.22 * ease(hot));
        if (hot > 0) {
          ctx.globalAlpha = alpha(o, kind) * hot;
          const aura = ctx.createRadialGradient(ox, oy, r * 0.6, ox, oy, r * 3);
          aura.addColorStop(0, colors.aura); aura.addColorStop(1, "transparent");
          ctx.fillStyle = aura; ctx.beginPath(); ctx.arc(ox, oy, r * 3, 0, TAU); ctx.fill();
        }
        const alternative = o.count === 0, derivedAlternative = alternative && !o.observedIds.length && o.derivedIds.length, answerTone = tint(kind) ?? colors.ink;
        ctx.globalAlpha = alpha(o, kind) * (alternative ? 0.8 : 0.45 + 0.55 * hot);
        ctx.beginPath(); ctx.arc(ox, oy, r, 0, TAU);
        if (alternative) { ctx.fillStyle = colors.paper; ctx.fill(); ctx.strokeStyle = answerTone; ctx.lineWidth = 1.4; ctx.setLineDash(derivedAlternative ? [1, 3] : [3, 3]); ctx.stroke(); ctx.setLineDash([]); }
        else { ctx.fillStyle = answerTone; ctx.fill(); }
        // the probability shrinks and grows with its dot; hollow alternatives remain visibly distinct from the chosen path
        if (typeof o.latest === "number" && r > ANSWER_R * 0.45) { ctx.font = `600 ${(9.5 * r) / ANSWER_R}px ${colors.body}`; ctx.fillStyle = alternative ? answerTone : colors.paper; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(pct(o.latest), ox, oy + 0.5); }
        ctx.globalAlpha = alpha(o, kind) * (0.7 + 0.3 * hot);
        ctx.font = `400 ${A_SIZE}px ${colors.body}`; ctx.fillStyle = lit.has(o) || hot > 0.5 ? colors.ink : colors.muted; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        plate(o.x, oy + o.R + 4 + 8 - 8, o.labelW, 16); write(o.label, o.x, oy + o.R + 4 + 8);
      }
    }
    ctx.globalAlpha = 1;
    // landings (none with reduced motion)
    if (!motion()) pulses.length = 0;
    for (let i = pulses.length - 1; i >= 0; i--) {
      const p = pulses[i], t = Math.max(0, (now - p.start) / 900), [px, py] = p.at(); // a landing is stamped during the frame, and `now` is the frame's start: never a negative age, which would be a negative radius
      if (t >= 1) { pulses.splice(i, 1); continue; }
      ctx.strokeStyle = tone(p.tone); ctx.globalAlpha = (1 - t) * 0.8 * (hovered ? 0.3 : 1); ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(px, py, p.r + ease(t) * 18, 0, TAU); ctx.stroke();
    }
    ctx.globalAlpha = 1;
    // Laya, above the calls flying in and out of it
    const still = !motion(), since = still ? Infinity : Math.max(0, now - flash), breathe = still ? 0.5 : (Math.sin(now / 900) + 1) / 2; // reduced motion: Laya holds still
    const halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, 34 + breathe * 6);
    halo.addColorStop(0, colors.glow); halo.addColorStop(1, "transparent");
    ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(cx, cy, 40 + breathe * 6, 0, TAU); ctx.fill();
    if (since < 700) { const t = since / 700; ctx.strokeStyle = colors.accent; ctx.globalAlpha = 1 - t; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(cx, cy, 10 + ease(t) * 34, 0, TAU); ctx.stroke(); ctx.globalAlpha = 1; }
    ctx.fillStyle = colors.accent; ctx.beginPath(); ctx.arc(cx, cy, 8 + (since < 300 ? (1 - since / 300) * 3 : 0), 0, TAU); ctx.fill();
    ctx.font = `italic 300 15px ${colors.display}`; ctx.fillStyle = colors.ink; ctx.textAlign = "center"; ctx.textBaseline = "top";
    ctx.fillText("Laya", cx, cy + 16);
    ctx.restore();
    if (hovered) card(hovered);
    if (!empty.hidden) { empty.style.left = `${view.x + world.jev.x * view.k}px`; empty.style.top = `${view.y + world.jev.y * view.k + 56}px`; } // under the Laya dot
  }

  /** The hovered question, whole, on a card above everything else: right beside its dot, on the side its line comes
   * in from (its answers fan out the other way). Drawn on the screen, so it reads the same at any zoom. */
  function card(kind) {
    const [kx, ky] = dot(kind), [fx, fy] = kind.parent ? dot(kind.parent) : [world.jev.x, world.jev.y];
    const sx = view.x + kx * view.k, sy = view.y + ky * view.k, sr = kind.R * view.k + 8;
    const full = wrap(kind.asks || human(kind.name), 260, 12, 13, 400), note = kind.pin ? "Click to reset position" : "";
    const w = Math.max(...full.map((l) => textWidth(l, 13, 400)), note ? textWidth(note, 11.5, 400) : 0) + 24, hgt = full.length * 17 + 18 + (note ? 18 : 0);
    const dx = fx - kx, dy = fy - ky;
    let x, y;
    if (Math.abs(dx) > Math.abs(dy)) { x = dx < 0 ? sx - sr - w : sx + sr; y = sy - hgt / 2; }
    else { x = sx - w / 2; y = dy < 0 ? sy - sr - hgt : sy + sr; }
    x = clamp(x, 12, innerWidth - 12 - w); y = clamp(y, 12, innerHeight - 12 - hgt);
    ctx.fillStyle = colors.paper; ctx.strokeStyle = colors.strong; ctx.lineWidth = 1; ctx.globalAlpha = 1;
    ctx.beginPath(); ctx.roundRect(x, y, w, hgt, 10); ctx.fill(); ctx.stroke();
    ctx.font = `400 13px ${colors.body}`; ctx.fillStyle = colors.ink; ctx.textAlign = "left"; ctx.textBaseline = "middle";
    full.forEach((line, i) => ctx.fillText(line, x + 12, y + 9 + (i + 0.5) * 17));
    if (note) { ctx.font = `400 11.5px ${colors.body}`; ctx.fillStyle = colors.dull; ctx.fillText(note, x + 12, y + 9 + (full.length + 0.5) * 17 + 2); }
  }

  // ---------- hover and click on the map ----------
  const inside = (body, x, y, pad = 4) => Math.abs(x - body.x) <= body.w / 2 + pad && Math.abs(y - body.y) <= body.h / 2 + pad;
  function nodeAt(x, y) {
    if (Math.hypot(world.jev.x - x, world.jev.y - y) < 18) return { node: world.jev, kind: "jev" };
    for (const kind of present()) {
      if (kind.special) { if (kind.revealed && inside(kind, x, y)) return { node: kind, kind: "invalid" }; continue; }
      for (const o of kind.options.values()) if (o.revealed && inside(o, x, y)) return { node: o, kind: "answer" };
      if (kind.revealed && inside(kind, x, y)) return { node: kind, kind: "question" };
    }
    return null;
  }
  const tip = $("#tip");
  function showTip(x, y, ...content) { tip.replaceChildren(...content); tip.hidden = false; const w = tip.offsetWidth, hgt = tip.offsetHeight; tip.style.left = `${Math.min(innerWidth - w - 8, x + 14)}px`; tip.style.top = `${Math.max(8, y - hgt - 12)}px`; }
  function hideTip() { tip.hidden = true; }
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    view.user = true; showToggles();
    const k = clamp(view.k * Math.exp(-event.deltaY * 0.0015), 0.2, 4);
    view.x = event.clientX - (event.clientX - view.x) * (k / view.k); view.y = event.clientY - (event.clientY - view.y) * (k / view.k); view.k = k;
  }, { passive: false });
  let drag = null;
  canvas.addEventListener("pointerdown", (event) => {
    const [wx, wy] = toWorld(event.clientX, event.clientY), hit = nodeAt(wx, wy), node = hit?.kind === "question" ? hit.node : null; // a question is picked up, anything else pans
    drag = { x: event.clientX, y: event.clientY, vx: view.x, vy: view.y, moved: false, node, grab: node ? [node.x - wx, node.y - wy] : null };
  });
  addEventListener("pointerup", () => {
    if (drag?.moved) canvas.style.cursor = "default";
    if (drag?.moved && drag.node) world.arranged = null; // dropped: its answers and anything under it find room
    setTimeout(() => { drag = null; });
  });
  /** A question moved by hand: it stays where it is put, and its answers swing round to its far side as it goes. */
  function carry(k, event) {
    const [wx, wy] = toWorld(event.clientX, event.clientY), x = wx + drag.grab[0], y = wy + drag.grab[1];
    k.pin = { dx: x - world.jev.x, dy: y - world.jev.y }; k.x = k.tx = x; k.y = k.ty = y; k.angle = awayAngle(k);
    for (const o of k.options.values()) { const a = fanOf(k, o), d = (k.h + o.h) / 2 + ANSWER_OUT; o.tx = x + Math.cos(a) * d; o.ty = y + Math.sin(a) * d; o.from = [x, y]; }
    hover = { node: k, kind: "question" }; world.unsaved = true;
  }
  /** Back to where the map would put it. */
  function release(k) {
    delete k.pin;
    for (const b of [k, ...k.options.values()]) b.tx = b.ty = undefined;
    world.arranged = null;
  }
  canvas.addEventListener("dblclick", () => { view.user = false; showToggles(); }); // back to fitting the whole map
  // the map from the keyboard: arrows pan, plus and minus zoom, 0 fits the whole map again (as a double click does)
  canvas.addEventListener("keydown", (event) => {
    const step = 60, pan = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[event.key];
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (pan) { view.user = true; showToggles(); view.x += pan[0]; view.y += pan[1]; }
    else if (event.key === "+" || event.key === "=") zoomBy(1.25);
    else if (event.key === "-" || event.key === "_") zoomBy(0.8);
    else if (event.key === "0") { view.user = false; showToggles(); announce("Fitting the whole map."); }
    else return;
    event.preventDefault();
  });
  // zoom in and out about the middle of the map; back to Laya, in the middle
  const middle = () => [(world.area.l + world.area.r) / 2, (world.area.t + world.area.b) / 2];
  function zoomBy(factor) {
    const [mx, my] = middle(), k = clamp(view.k * factor, 0.2, 4);
    view.user = true; showToggles();
    view.x = mx - (mx - view.x) * (k / view.k); view.y = my - (my - view.y) * (k / view.k); view.k = k;
  }
  $("#zoom-in").addEventListener("click", () => zoomBy(1.25));
  $("#arrange").addEventListener("click", () => { for (const k of world.kinds.values()) delete k.pin; arrange(true); }); // tidy it all afresh, hand-moved questions too
  $("#zoom-out").addEventListener("click", () => zoomBy(0.8));
  $("#centre").addEventListener("click", () => { const [mx, my] = middle(); view.user = true; showToggles(); view.x = mx - world.jev.x * view.k; view.y = my - world.jev.y * view.k; });
  // the layout menu's switches: traces (chains as branches, or everything straight off Laya), deduplicate, colours and auto zoom
  function showToggles() { for (const [id, on] of [["traces", data.traces], ["dedupe", data.dedupe], ["colours", data.colours], ["autozoom", !view.user]]) $(`#${id}`).setAttribute("aria-checked", String(on)); }
  $("#traces").addEventListener("click", () => { data.traces = !data.traces; remember("traces", data.traces); showToggles(); rebuild(); renderCorner(true); });
  $("#dedupe").addEventListener("click", () => { data.dedupe = !data.dedupe; remember("dedupe", data.dedupe); showToggles(); rebuild(); renderCorner(true); });
  $("#colours").addEventListener("click", () => { data.colours = !data.colours; remember("colours", data.colours); showToggles(); });
  $("#autozoom").addEventListener("click", () => { view.user = !view.user; remember("autozoom", !view.user); showToggles(); });
  showToggles();
  canvas.addEventListener("pointermove", (event) => {
    if (drag && (drag.moved || Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4)) {
      drag.moved = true; canvas.style.cursor = "grabbing"; hideTip();
      if (drag.node) return carry(drag.node, event);
      view.user = true; showToggles();
      view.x = drag.vx + event.clientX - drag.x; view.y = drag.vy + event.clientY - drag.y;
      return;
    }
    hover = nodeAt(...toWorld(event.clientX, event.clientY));
    canvas.style.cursor = hover?.kind === "question" ? "grab" : hover ? "pointer" : "default";
    if (!hover || hover.kind === "question") return hideTip(); // a hovered question shows itself whole on the map
    if (hover.kind === "invalid") showTip(event.clientX, event.clientY, h("b", {}, "Invalid"), ` · ${plural(hover.node.count, "call")} Laya rejected`, h("div", { class: "sub" }, "Click to see them"));
    else if (hover.kind === "jev") showTip(event.clientX, event.clientY, h("b", {}, "Laya"), h("div", { class: "sub" }, `${plural(data.records.filter(visible).length, "call")} so far`));
    else {
      const o = hover.node, called = nameOf(o.kind.run, o.kind.name, o.name), ids = [...new Set([...o.ids, ...o.observedIds, ...o.derivedIds])];
      const status = o.count ? `chosen ${plural(o.count, "time")}` : o.observedIds.length ? `supplied alternative in ${plural(o.observedIds.length, "call")}` : `viewer-derived alternative in ${plural(o.derivedIds.length, "call")}`;
      const probability = typeof o.latest === "number" ? `${o.latestOrigin === "observed" ? "Laya's" : "Viewer-derived"} latest probability ${pct(o.latest)}. ` : "";
      showTip(event.clientX, event.clientY, h("b", {}, called), ` · ${status}`, h("div", { class: "sub" }, `${called === human(o.name) ? "" : `Its key is ${o.name}. `}${probability}${ids.length ? "Click for the source calls" : ""}`));
    }
  });
  canvas.addEventListener("pointerleave", () => { hover = null; hideTip(); });
  canvas.addEventListener("click", (event) => {
    if (drag?.moved) return; // the end of a pan, not a click
    const hit = nodeAt(...toWorld(event.clientX, event.clientY));
    if (!hit) { if (drawer.classList.contains("open")) closeDrawer(); else focus(null); return; }
    if (hit.kind === "invalid") openList("Invalid calls", "Calls Laya rejected, newest first", [...hit.node.ids].reverse());
    else if (hit.kind === "answer") {
      const ids = [...new Set([...hit.node.ids, ...hit.node.observedIds, ...hit.node.derivedIds])].reverse();
      const relation = hit.node.count ? `${plural(hit.node.count, "time")} chosen` : hit.node.observedIds.length ? `${plural(hit.node.observedIds.length, "call")} included this alternative` : `${plural(hit.node.derivedIds.length, "call")} included this derived alternative`;
      openList(nameOf(hit.node.kind.run, hit.node.kind.name, hit.node.name), `${relation} · ${hit.node.kind.asks || human(hit.node.kind.name)}`, ids);
    }
    else if (hit.kind === "question") { if (hit.node.pin) release(hit.node); else focus(hit.node.key); } // moved by hand: a click puts it back
    else { data.tab = "recent"; data.focus = null; renderCorner(true); }
  });

  // ---------- the run picker, beside the title: every label seen ----------
  const runName = (label) => label === null ? "All runs" : label || "No label";
  function showRuns(labels) {
    $("#runs").hidden = labels.length < 2;
    $("#run-name").textContent = runName(data.run);
    if (!$("#run-menu").hidden) fillRuns(); // open: keep it current
  }
  function fillRuns() {
    const counts = new Map();
    for (const r of data.records) counts.set(r.label, (counts.get(r.label) ?? 0) + 1);
    const item = (label, count) => h("button", { class: "run-item", role: "option", "aria-selected": String(data.run === label), onclick: () => pickRun(label) },
      h("span", { class: "run-check" }, data.run === label ? "✓" : ""), h("span", { class: "run-label" }, runName(label)), h("span", { class: "run-count" }, count.toLocaleString()));
    $("#run-menu").replaceChildren(item(null, data.records.length), ...[...counts].map(([label, count]) => item(label, count)));
  }
  function pickRun(label) { const fromMenu = $("#run-menu").contains(document.activeElement); data.run = label; openRuns(false); rebuild(); closeDrawer(); renderCorner(true); if (fromMenu) $("#run-button").focus(); announce(`Showing ${runName(label)}.`); }
  function openRuns(open) { $("#run-menu").hidden = !open; $("#run-button").setAttribute("aria-expanded", String(open)); if (open) fillRuns(); }
  $("#run-button").addEventListener("click", (event) => {
    const opening = $("#run-menu").hidden;
    openRuns(opening);
    if (opening && event.detail === 0) ($("#run-menu").querySelector('[aria-selected="true"]') ?? $("#run-menu").querySelector("button"))?.focus(); // opened from the keyboard: into the list
  });
  // in the list: up and down, Home and End; Escape closes it and goes back to the button
  $("#run-menu").addEventListener("keydown", (event) => {
    const items = [...$("#run-menu").querySelectorAll("button")], at = items.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[event.key];
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); openRuns(false); $("#run-button").focus(); return; }
    if (to === undefined || !items.length) return;
    event.preventDefault(); items[(to + items.length) % items.length].focus();
  });
  addEventListener("pointerdown", (event) => { if (!$("#runs").contains(event.target)) openRuns(false); });
  addEventListener("keydown", (event) => { if (event.key === "Escape") openRuns(false); });

  // ---------- the corner: recent calls, and one question at a time ----------
  const corner = $("#corner");
  function focus(key) { data.focus = key; if (key) data.tab = "questions"; renderCorner(true); }
  /** Where a branch grows from, in words: "after no to <question>". */
  const after = (kind) => {
    if (!kind.parent) return "";
    const answers = [...kind.parents].map((a) => `“${nameOf(a.kind.run, a.kind.name, a.name)}”`), shown = answers.slice(0, 3).join(" or ") + (answers.length > 3 ? ` or ${answers.length - 3} more` : "");
    return `after ${shown} to ${clip(kind.parent.kind.asks || human(kind.parent.kind.name), 48)}`;
  };
  function bins(values, count, lo, hi) { const b = new Array(count).fill(0); for (const v of values) b[Math.min(count - 1, Math.max(0, Math.floor(((v - lo) / (hi - lo)) * count)))]++; return b; }
  /** A small histogram: thin bars, the tallest at full height; each bar says its range and count on hover. */
  function histogram(counts, labelOf, height = 56) {
    const top = Math.max(1, ...counts), width = 300, gap = 2, bar = (width - gap * (counts.length - 1)) / counts.length;
    return h("svg:svg", { class: "hist", viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: "none", role: "img", "aria-label": counts.map((n, i) => `${labelOf(i)}: ${n}`).join(", ") },
      counts.map((n, i) => { const barHeight = n ? Math.max(2, (n / top) * (height - 2)) : 0; return h("svg:g", { "data-tip": `${labelOf(i)}: ${plural(n, "answer")}` },
        h("svg:rect", { x: i * (bar + gap), y: 0, width: bar, height, class: "hit" }),
        n ? h("svg:rect", { x: i * (bar + gap), y: height - barHeight, width: bar, height: barHeight, rx: 1.5, class: "bar" }) : h("svg:rect", { x: i * (bar + gap), y: height - 1, width: bar, height: 1, class: "base" })); }));
  }
  function share(name, count, total, ids, extra) {
    const focused = world.kinds.get(data.focus), called = nameOf(focused?.run, focused?.name, name);
    return h("button", { class: "share", onclick: () => ids.length && openList(called, `${plural(count, "time")} the answer to: ${world.kinds.get(data.focus)?.asks ?? ""}`, [...ids].reverse()) },
      h("span", { class: "name" }, called, extra ? h("small", {}, extra) : null), h("span", { class: "n" }, `${count} · ${pct(total ? count / total : 0)}`),
      h("span", { class: "track" }, h("i", { style: `width:${total ? (count / total) * 100 : 0}%` })));
  }
  function questionStats(key) {
    const kind = world.kinds.get(key), rows = kind?.asked ?? [], latest = rows.at(-1)?.q;
    const back = h("button", { class: "back", onclick: () => focus(null) }, "← All questions");
    if (!latest) return [back, h("p", { class: "quiet" }, "No answers yet.")];
    const calls = [...new Set(rows.map((r) => r.record))];
    const head = [back, h("p", { class: "eyebrow" }, typeWords(latest)), h("h3", { class: "stats-q" }, questionOf(latest)), kind.parent ? h("p", { class: "stats-meta" }, `Asked ${after(kind)}`) : null,
      h("p", { class: "stats-meta" }, `Asked ${plural(rows.length, "time")} · last ${ago(finished(rows.at(-1).record))} · median ${seconds(median(calls.map((c) => c.elapsedMs)))} per call`)];
    const byAnswer = (option) => rows.filter((r) => landing(r.q) === option).map((r) => r.record.id);
    const confidence = rows.map((r) => r.q.confidence).filter((c) => typeof c === "number");
    const confidenceBlock = confidence.length ? [h("p", { class: "chart-label" }, `Laya's confidence · median ${pct(median(confidence))}`), histogram(bins(confidence, 10, 0, 1), (i) => `${i * 10}–${i * 10 + 10}%`), h("div", { class: "axis" }, h("span", {}, "0%"), h("span", {}, "100%"))] : [];
    if (latest.type === "noul") {
      const p = rows.map((r) => r.q.noul), yes = p.filter((v) => v >= 0.5).length;
      return [head, h("p", { class: "chart-label" }, `Laya's probability of yes · mean ${pct(p.reduce((a, b) => a + b, 0) / p.length)}`),
        histogram(bins(p, 10, 0, 1), (i) => `${i * 10}–${i * 10 + 10}% yes`), h("div", { class: "axis" }, h("span", {}, "0%, no"), h("span", {}, "100%, yes")),
        h("div", { class: "shares" }, share("yes", yes, p.length, byAnswer("yes"), "above 50%"), share("no", p.length - yes, p.length, byAnswer("no"), "below 50%"))];
    }
    if (latest.type === "score") {
      const levels = latest.levels ?? Math.max(...rows.map((r) => Math.ceil(r.q.score))) + 1, scores = rows.map((r) => r.q.score), per = 4, span = Math.max(1, levels - 1);
      return [head, h("p", { class: "chart-label" }, `Where the scores fall · mean ${(scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2)}`),
        histogram(bins(scores, span * per, 0, span), (i) => `${(i / per).toFixed(2)}–${((i + 1) / per).toFixed(2)}`), h("div", { class: "axis" }, Array.from({ length: levels }, (_, i) => h("span", {}, `level ${i}`))),
        h("div", { class: "shares" }, Array.from({ length: levels }, (_, i) => share(`level ${i}`, byAnswer(`level ${i}`).length, rows.length, byAnswer(`level ${i}`), "nearest level"))), confidenceBlock];
    }
    const offered = [...new Set([...(latest.options ?? []), ...(kind ? kind.options.keys() : [])])];
    const counts = offered.map((option) => [option, byAnswer(option)]).sort((a, b) => b[1].length - a[1].length);
    return [head, h("p", { class: "chart-label" }, "How often each option came back"), h("div", { class: "shares" }, counts.map(([option, ids]) => share(option, ids.length, rows.length, ids))), confidenceBlock];
  }
  function questionList() {
    const kinds = [...world.kinds.values()].filter((k) => k.count && !k.special).sort((a, b) => presence(b) - presence(a) || b.count - a.count);
    return kinds.length ? h("ol", { class: "qlist" }, kinds.map((kind) => h("li", { class: presence(kind) > 0 ? "" : "idle" }, h("button", { onclick: () => focus(kind.key) },
      h("span", { class: "qtext" }, kind.asks || human(kind.name)),
      kind.parent ? h("span", { class: "qmeta" }, after(kind)) : null,
      h("span", { class: "qmeta" }, `${plural(kind.count, "answer")} · ${plural(kind.options.size, "outcome")}${presence(kind) > 0 ? "" : " · idle"}`))))) : h("p", { class: "quiet" }, "Questions appear here as calls come in.");
  }
  function recentRow(record) {
    const q = record.questions.find((item) => landing(item) !== null);
    return h("li", { "data-id": record.id, class: data.selected?.id === record.id ? "here" : "" }, h("button", { onclick: () => openCall(record.id) },
      h("span", { class: "what" }, h("span", { class: `mark-dot${failed(record) ? " failed" : ""}` }), h("span", {}, headline(record))),
      h("span", { class: "when", "data-at": finished(record) }, ago(finished(record))),
      h("span", { class: "sub" }, failed(record) ? "Laya rejected the call" : [q ? answerWords(q, record) : "no answer", ...record.questions.filter((item) => item !== q).slice(0, 2).map((item) => answerWords(item, record))].join(" · ") + (record.questions.length > 3 ? ` · +${record.questions.length - 3}` : ""))));
  }
  /** New calls pile onto the top of the recent list without redrawing the rows already there. */
  function pileUp(records) {
    const list = corner.querySelector(".recent");
    if (data.tab !== "recent") return;
    if (!list) return renderCorner(true); // the first calls into an empty viewer: there is no list to pile onto yet
    for (const record of records.filter(visible)) list.prepend(recentRow(record));
    while (list.children.length > RECENT) list.lastChild.remove();
    const shown = data.records.filter(visible);
    corner.querySelector("#n-recent").textContent = shown.length.toLocaleString();
    corner.querySelector("#totals").textContent = totals(shown);
  }
  const totals = (shown) => `${plural(shown.length, "call")} · median ${seconds(median(shown.map((r) => r.elapsedMs)))}`;
  let cornerKey = "";
  function renderCorner(force = false) {
    const shown = data.records.filter(visible), labels = [...new Set(data.records.map((r) => r.label))];
    const key = `${data.tab}|${data.focus}|${data.run}|${shown.length}|${[...world.kinds.values()].reduce((n, k) => n + k.count, 0)}|${world.shown}`;
    if (!force && key === cornerKey) return;
    if (!force && data.tab === "recent" && cornerKey.startsWith(`recent|${data.focus}|${data.run}|`)) { cornerKey = key; return; } // pileUp keeps the list current
    cornerKey = key;
    const scroll = corner.querySelector(".corner-body")?.scrollTop ?? 0; // redraws while calls stream in keep the reader's place
    const tab = (name, words, count) => h("button", { class: "tab", "aria-pressed": String(data.tab === name), onclick: () => { data.tab = name; if (name === "recent") data.focus = null; renderCorner(true); } }, words, h("span", { class: "count", id: `n-${name}` }, count));
    showRuns(labels);
    corner.replaceChildren(h("div", { class: "corner-inner" },
      h("div", { class: "tabs" }, tab("recent", "Recent", shown.length.toLocaleString()), tab("questions", "Questions", [...world.kinds.values()].filter((k) => k.count && !k.special).length)),
      h("p", { class: "stats-meta corner-totals", id: "totals" }, totals(shown)),
      data.older ? h("p", { class: "stats-meta corner-totals" }, `The latest calls. Search reaches the ${data.older.toLocaleString()} before them.`) : null,
      h("div", { class: "corner-body" }, data.tab === "recent"
        ? (shown.length ? h("ol", { class: "list recent" }, shown.slice(-RECENT).reverse().map(recentRow)) : h("p", { class: "quiet" }, "Calls pile up here as they come in."))
        : data.focus ? questionStats(data.focus) : questionList())));
    const bodyEl = corner.querySelector(".corner-body");
    if (bodyEl && !force) bodyEl.scrollTop = scroll;
  }
  setInterval(() => { for (const el of corner.querySelectorAll("[data-at]")) el.textContent = ago(Number(el.dataset.at)); }, 5000);

  // ---------- the drawer: one call, or the calls behind one answer ----------
  const drawer = $("#drawer"), body = $("#drawer-body");
  // h() flattens lists and drops empty parts, which replaceChildren would print as text
  // Focus: a call or list opened from a button moves the keyboard into the drawer, to its title, and closing it goes
  // back to that button. Typing in search keeps the focus in the search box.
  let drawerReturn = null;
  function openDrawer(...content) {
    const wasOpen = drawer.classList.contains("open"), active = document.activeElement, inside = drawer.contains(active), searching = active?.id === "query";
    body.replaceChildren(h("div", {}, content)); drawer.classList.add("open"); drawer.inert = false; drawer.setAttribute("aria-hidden", "false"); drawer.scrollTop = 0; layout();
    if (!wasOpen && !searching) drawerReturn = active;
    if (inside || (!wasOpen && !searching)) body.querySelector(".d-title")?.focus({ preventScroll: true });
  }
  // where you have been in the drawer, newest last, for Back; it starts afresh each time the drawer opens
  const trail = [];
  let here = null;
  function visit(view, back) {
    if (!back && here && drawer.classList.contains("open") && JSON.stringify(here) !== JSON.stringify(view)) trail.push(here);
    here = view; $("#back").hidden = !trail.length;
  }
  $("#back").addEventListener("click", () => { const view = trail.pop(); if (view) view.call ? openCall(view.call, true) : openList(...view.list, true); });
  function closeDrawer() {
    const inside = drawer.contains(document.activeElement);
    trail.length = 0; here = null; $("#back").hidden = true; drawer.classList.remove("open"); drawer.inert = true; drawer.setAttribute("aria-hidden", "true"); data.selected = null; markSelected(); layout();
    if (inside) (drawerReturn?.isConnected && drawerReturn !== document.body ? drawerReturn : canvas).focus({ preventScroll: true });
    drawerReturn = null;
  }
  function markSelected() { for (const li of corner.querySelectorAll(".recent li")) li.classList.toggle("here", Number(li.dataset.id) === data.selected?.id); }
  $("#close").addEventListener("click", closeDrawer);
  addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      const from = POPOVERS.find(([, p]) => !$(p).hidden && $(p).contains(document.activeElement)), inSearch = document.activeElement?.id === "query";
      closeDrawer(); $("#search").hidden = true; closePopovers();
      if (from) $(from[0]).focus(); else if (inSearch) $("#find").focus(); // back to the button that opened it
    }
    if (event.key === "/" && document.activeElement?.tagName !== "INPUT") { event.preventDefault(); openSearch(); }
  });

  /** When a call was made: the time today, or the day and time before that. */
  function clock(at) {
    const when = new Date(at), today = when.toDateString() === new Date().toDateString();
    return today ? when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : when.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  }
  function headline(record) { const first = record.questions[0]; return first ? clip(questionOf(first), 110) : "A call Laya could not read"; }
  function brief(record) {
    const q = record.questions.find((item) => landing(item) !== null);
    if (failed(record) || !q) return [h("span", { class: "mark-dot failed" }), h("span", {}, clip(headline(record), 58), " ", h("b", {}, failed(record) ? "→ failed" : "→ no answer"))];
    return [h("span", { class: "mark-dot" }), h("span", {}, clip(questionOf(q), 58), " ", h("b", {}, `→ ${answerWords(q, record)}`), record.questions.length > 1 ? ` +${record.questions.length - 1}` : "")];
  }
  function openList(title, subtitle, ids, back = false) {
    visit({ list: [title, subtitle, ids] }, back);
    data.selected = null; markSelected();
    const records = ids.map((id) => data.byId.get(id)).filter(Boolean);
    openDrawer(h("p", { class: "eyebrow" }, "Calls"), h("h2", { class: "d-title", tabindex: "-1" }, title), h("p", { class: "d-meta" }, subtitle),
      records.length ? h("ol", { class: "list" }, records.slice(0, 300).map((record) => h("li", {}, h("button", { onclick: () => openCall(record.id) },
        h("span", { class: "what" }, brief(record)), h("span", { class: "when" }, ago(finished(record))),
        h("span", { class: "sub" }, [record.label || "no run label", `call ${record.id}`].join(" · ")))))) : h("p", { class: "quiet" }, "Nothing here yet."));
  }

  /** The question in plain words: a `field` it points at reads as the field's name. Extra context sits behind a toggle. */
  function questionText(instructions, words = true) {
    const object = instructions && typeof instructions === "object" && !Array.isArray(instructions);
    const rest = object ? Object.entries(instructions).filter(([key]) => key !== "question") : [];
    return [words ? plainQuestion(text(object ? instructions.question ?? "" : instructions)) : null, rest.length ? h("details", { class: "more" }, h("summary", {}, "Context in the question"), doc(Object.fromEntries(rest))) : null];
  }
  const meter = (value, words) => h("div", { class: "conf" }, h("span", { class: "meter" }, h("i", { style: `width:${pct(value)}` })), words);
  function options(list) {
    return list.length ? h("details", { class: "more" }, h("summary", {}, `All ${list.length} ${list[0].level ? "levels" : "options"}`),
      list.map((o) => h("div", { class: `option${o.chosen ? " chosen" : ""}` },
        h("span", { class: "name" }, o.name, o.description ? h("small", {}, text(o.description)) : null),
        h("span", { class: "p" }, typeof o.p === "number" ? pct(o.p) : "–"),
        h("span", { class: "track" }, h("i", { style: `width:${typeof o.p === "number" ? o.p * 100 : 0}%` }))))) : null;
  }
  /** One question's answer. In a call with one question the title already asks it, so it is not repeated; in a call
   * with several, each is numbered. */
  function answerBlock(question, answer, alone, n, field) {
    const type = question?.type, parts = [h("p", { class: alone ? "q quiet-q" : "q" }, questionText(question?.instructions, !alone))];
    const block = (content) => alone ? h("div", { class: "qa" }, content) : h("div", { class: "qa numbered" }, h("span", { class: "num" }, String(n)), h("div", {}, content));
    if (!answer) return block([parts, h("p", { class: "a" }, "No answer")]);
    if (type === "choice") {
      const called = (key) => labelIn(question.criteria?.[key], field) ?? human(key);
      // an option that is a whole object is described by its description, if it has one, not by its JSON
      const described = (value) => (value && typeof value === "object" && typeof value.description === "string" ? value.description : value);
      parts.push(h("p", { class: "a" }, answer.choice === "none" ? "None of the options" : called(answer.choice)),
        typeof answer.confidence === "number" ? meter(answer.confidence, `Laya's reported confidence ${pct(answer.confidence)}`) : null,
        options(Object.entries(question.criteria || {}).map(([name, description]) => ({ name: called(name), description: described(description), p: answer.probabilities?.[name], chosen: name === answer.choice }))));
    } else if (type === "noul") {
      parts.push(h("p", { class: "a" }, `${pct(answer.noul)} yes`), meter(answer.noul, "Laya's probability that the answer is yes"),
        question.criteria ? options([{ name: "Yes", description: question.criteria.true, p: answer.noul, chosen: answer.noul >= 0.5 }, { name: "No", description: question.criteria.false, p: 1 - answer.noul, chosen: answer.noul < 0.5 }]) : null);
    } else if (type === "score") {
      const levels = question.criteria || [], near = Math.round(answer.score);
      parts.push(h("p", { class: "a" }, text(levels[near] ?? `Level ${near}`), h("small", { class: "derived-note" }, " nearest level, viewer-derived")),
        meter(levels.length > 1 ? answer.score / (levels.length - 1) : 0, `Laya's score ${Number(answer.score).toFixed(2)} of ${Math.max(0, levels.length - 1)}`),
        typeof answer.confidence === "number" ? meter(answer.confidence, `Laya's reported confidence ${pct(answer.confidence)}`) : null,
        options(levels.map((description, i) => ({ name: `Level ${i}`, level: true, description, p: answer.probabilities?.[String(i)], chosen: i === near }))));
    } else parts.push(h("pre", { class: "raw" }, JSON.stringify(answer, null, 2)));
    return block(parts);
  }
  function doc(value) {
    if (value === null || typeof value !== "object") return h("div", { class: "value" }, longText(value));
    const entries = Array.isArray(value) ? value.map((v, i) => [String(i + 1), v]) : Object.entries(value);
    if (!entries.length) return h("div", { class: "value quiet" }, "empty");
    return h("div", { class: "doc" }, entries.map(([key, v]) => h("div", { class: "field" }, h("div", { class: "key" }, human(key)), v !== null && typeof v === "object" ? h("div", { class: "nest" }, doc(v)) : h("div", { class: "value" }, longText(v)))));
  }
  function longText(value) {
    const s = value === null ? "–" : typeof value === "string" ? value : String(value);
    if (s.length <= 420) return s;
    const box = h("div", { class: "clip" }, s);
    return [box, h("button", { class: "expand", onclick: (event) => { box.classList.toggle("clip"); event.target.textContent = box.classList.contains("clip") ? "Show all" : "Show less"; } }, "Show all")];
  }
  /** Where a call sits in its chain: the answer that triggered it, and the calls its own answers triggered. */
  function chainLinks(record) {
    const parent = eventCall(record.trigger), children = data.records.filter((r) => r.trigger?.startsWith(`${record.id}:`));
    if (!record.trigger && !children.length) return null;
    const link = (call, words) => h("button", { class: "link", onclick: () => openCall(call.id) }, words);
    return h("div", { class: "chain" },
      record.trigger ? [h("p", { class: "eyebrow" }, "Triggered by"), parent?.q ? link(parent.call, [clip(questionOf(parent.q), 90), " ", h("b", {}, `→ ${answerWords(parent.q, parent.call)}`)]) : h("p", { class: "quiet" }, `${record.trigger}, which is not recorded here`)] : null,
      children.length ? [h("p", { class: "eyebrow" }, "Led to"), children.map((child) => { const via = eventCall(child.trigger)?.q, q = child.questions[0]; return link(child, [via ? h("b", {}, `${answerWords(via, record)} → `) : null, clip(q ? questionOf(q) : "a call", 90)]); })] : null);
  }

  async function openCall(id, back = false) {
    const record = data.byId.get(id);
    if (!record) return;
    visit({ call: id }, back);
    data.selected = { id }; markSelected();
    openDrawer(h("p", { class: "eyebrow" }, `Call ${id}`), h("h2", { class: "d-title", tabindex: "-1" }, headline(record)), h("p", { class: "d-meta" }, "Loading…"));
    let full;
    try { full = await fullRecord(id); } catch (error) { body.append(h("div", { class: "notice" }, error.message)); return; }
    if (record.trigger) await known([Number(String(record.trigger).split(":")[0])]); // the call that triggered it may be an older one
    if (data.selected?.id !== id) return;
    const questions = full.request?.questions || {}, answers = full.response?.answers || {};
    const panel = h("div", { class: "panel" }), toggles = [];
    const toggle = (labelText, build) => {
      const button = h("button", { class: "ghost small", "aria-pressed": "false", onclick: async () => {
        const opening = button.getAttribute("aria-pressed") !== "true";
        toggles.forEach((b) => b.setAttribute("aria-pressed", "false"));
        panel.replaceChildren();
        if (opening) { button.setAttribute("aria-pressed", "true"); panel.append(h("div", {}, await build())); }
      } }, labelText);
      toggles.push(button);
      return button;
    };
    const copy = (value, labelText) => h("button", { class: "ghost small", onclick: (event) => navigator.clipboard.writeText(value).then(() => { announce(`${labelText}: copied`); event.target.textContent = "Copied"; setTimeout(() => (event.target.textContent = labelText), 1200); }) }, labelText);
    const errorText = failed(record) ? (full.response?.detail?.message ?? full.response?.error ?? record.error ?? `Status ${record.status}`) : null;
    const entries = Object.entries(questions), alone = entries.length === 1, source = record.source ?? { kind: "legacy" };
    const runtimeWarnings = Array.isArray(full.response?.runtime?.warnings) ? full.response.runtime.warnings.filter((value) => typeof value === "string") : [];
    const unverified = source.trust === "caller-supplied-unverified";
    const sourceBlock = source.kind === "live" ? null : h("div", { class: "provenance" }, h("p", { class: "eyebrow" }, "Source provenance"), unverified ? h("p", { class: "unverified" }, "Unverified — caller-supplied provenance: the importer supplied this source and LayaView has not checked it.") : null, doc(source));
    const uncertaintyBlock = runtimeWarnings.length ? h("div", { class: "uncertainty" }, h("p", { class: "eyebrow" }, "Runtime uncertainty"), runtimeWarnings.map((warning) => h("p", {}, warning))) : null;
    // the state sent with the call, opened under the title
    const state = h("div", { class: "state" }), viewState = h("button", { class: "ghost small", "aria-pressed": "false", onclick: () => {
      const open = state.hidden;
      state.hidden = !open; viewState.setAttribute("aria-pressed", String(open));
      if (open && !state.childElementCount) state.append(doc(full.request?.state));
    } }, "View state");
    state.hidden = true;
    openDrawer(
      h("p", { class: "d-meta" }, [clock(record.at), `answered in ${seconds(record.elapsedMs)}`].join(" · ")),
      h("div", { class: "d-head" }, h("h2", { class: "d-title", tabindex: "-1" }, alone && record.questions[0] ? questionOf(record.questions[0]) : entries.length ? `${entries.length} questions in one call` : headline(record)), viewState),
      state,
      h("p", { class: "truth-boundary" }, "Model-observed fields are shown as returned. Event ids, selected-probability labels, nearest score levels, and graph styling are LayaView-derived."),
      sourceBlock,
      uncertaintyBlock,
      errorText ? h("div", { class: "notice" }, `Laya did not answer: ${text(errorText)}`) : null,
      entries.map(([qid, question], i) => answerBlock(question, answers[qid], alone, i + 1, fieldFor(record, qid) ?? fields.get(scopeOf(record.label, kindOf(qid))))),
      chainLinks(record),
      h("div", { class: "actions" },
        toggle("Details", () => h("dl", { class: "facts" },
          h("dt", {}, "Call"), h("dd", {}, String(id)),
          h("dt", {}, "Run label"), h("dd", {}, record.label || "none"),
          h("dt", {}, "Source"), h("dd", {}, unverified ? `${source.kind} — caller-supplied, unverified` : source.kind),
          h("dt", {}, "Schema"), h("dd", { class: "mono" }, record.events?.[0]?.schema ?? "legacy"),
          h("dt", {}, "Model"), h("dd", {}, record.answeredBy && record.answeredBy !== record.model ? `${record.model} → ${record.answeredBy}` : record.model ?? "–"),
          h("dt", {}, "Input"), h("dd", {}, record.inputTokens === null ? "–" : `${record.inputTokens.toLocaleString()} tokens`),
          h("dt", {}, "Time"), h("dd", {}, `${new Date(record.at).toLocaleString()} · ${(record.elapsedMs / 1000).toFixed(2)} s`),
          h("dt", {}, "Size"), h("dd", {}, `${(record.bytes / 1024).toFixed(1)} KiB sent`),
          h("dt", {}, "Status"), h("dd", {}, String(record.status)),
          h("dt", {}, "Trigger"), h("dd", { class: "mono" }, record.trigger ?? "none"),
          h("dt", {}, "Event ids"), h("dd", { class: "mono" }, record.questions.map((q) => eventOf(record, q)).join(", ") || "–"),
          h("dt", {}, "Cache key"), h("dd", { class: "mono", title: "The sha256 of the exact body sent to Laya: the same request always has the same key" }, record.key))),
        toggle("Raw", () => [h("p", { class: "eyebrow" }, "Sent to Laya"), h("pre", { class: "raw" }, JSON.stringify(full.request, null, 2)), copy(JSON.stringify(full.request, null, 2), "Copy request"),
          h("p", { class: "eyebrow", style: "margin-top:16px" }, "Returned by Laya"), h("pre", { class: "raw" }, JSON.stringify(full.response, null, 2)), copy(JSON.stringify(full.response, null, 2), "Copy response")])),
      panel);
  }

  // ---------- chrome: about, search, tooltips ----------
  function about() {
    const m = data.meta; if (!m) return;
    $("#run-line").textContent = `${location.origin}/v1/systemone`;
    $("#about-facts").replaceChildren(h("span", {}, "Each call is saved whole, what was asked and what Laya answered, in a database ", h("span", { class: "hint", tabindex: "0", "data-tip": m.database, "aria-description": m.database }, "on this computer"), "."));
    $("#empty").hidden = data.records.length > 0;
  }
  // one popover at a time: how to use, or the layout menu
  const POPOVERS = [["#about", "#about-panel"], ["#layout", "#layout-panel"]];
  function closePopovers() { for (const [b, p] of POPOVERS) { $(p).hidden = true; $(b).setAttribute("aria-expanded", "false"); } }
  function popover(button, panel) {
    const open = $(panel).hidden;
    closePopovers();
    $(panel).hidden = !open; $(button).setAttribute("aria-expanded", String(open));
  }
  addEventListener("pointerdown", (event) => { if (!POPOVERS.some(([b, p]) => $(b).contains(event.target) || $(p).contains(event.target))) closePopovers(); }); // a press anywhere else closes them
  $("#about").addEventListener("click", (event) => { popover("#about", "#about-panel"); if (event.detail === 0 && !$("#about-panel").hidden) $("#about-panel").querySelector("button, a")?.focus(); }); // from the keyboard: into the panel
  // the layout menu opens under a mouse and closes a moment after it leaves; a tap or the keyboard toggles it
  let layoutClose = 0;
  const layoutOpen = () => !$("#layout-panel").hidden;
  for (const el of [$("#layout"), $("#layout-panel")]) {
    el.addEventListener("pointerenter", (event) => { if (event.pointerType !== "mouse") return; clearTimeout(layoutClose); if (!layoutOpen()) popover("#layout", "#layout-panel"); });
    el.addEventListener("pointerleave", (event) => { if (event.pointerType !== "mouse") return; clearTimeout(layoutClose); layoutClose = setTimeout(() => { if (layoutOpen()) popover("#layout", "#layout-panel"); }, 300); });
  }
  $("#layout").addEventListener("click", (event) => { if (event.pointerType !== "mouse") popover("#layout", "#layout-panel"); if (event.detail === 0 && layoutOpen()) $("#traces").focus(); });
  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-copy]");
    if (button) navigator.clipboard.writeText($("#" + button.dataset.copy).textContent).then(() => { announce("Copied"); button.textContent = "Copied"; setTimeout(() => (button.textContent = "Copy"), 1200); });
  });
  function openSearch() { $("#search").hidden = false; $("#query").focus(); $("#query").select(); }
  $("#find").addEventListener("click", () => ($("#search").hidden ? openSearch() : ($("#search").hidden = true)));
  let searchTimer;
  $("#query").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const q = $("#query").value.trim();
      if (!q) return closeDrawer();
      const ids = (await (await fetch(`/_/api/search?q=${encodeURIComponent(q)}`)).json()).ids;
      await known(ids);
      if ($("#query").value.trim() === q) openList(`“${q}”`, `${plural(ids.length, "call")} mention${ids.length === 1 ? "s" : ""} it`, ids.filter((id) => visible(data.byId.get(id) ?? {})));
    }, 250);
  });
  function tipFor(el) {
    const r = el.getBoundingClientRect(); tip.replaceChildren(el.getAttribute("data-tip")); tip.hidden = false;
    tip.style.left = `${Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, r.left + r.width / 2 - tip.offsetWidth / 2))}px`;
    tip.style.top = `${r.bottom + 8 + tip.offsetHeight > innerHeight ? r.top - tip.offsetHeight - 8 : r.bottom + 8}px`;
  }
  document.addEventListener("pointerover", (event) => { const el = event.target.closest?.("[data-tip]"); if (el) tipFor(el); });
  document.addEventListener("pointerout", (event) => { if (event.target.closest?.("[data-tip]")) hideTip(); });
  // the same tips for the keyboard, and in words for a screen reader where the tip says more than the button's name
  document.addEventListener("focusin", (event) => { const el = event.target.closest?.("[data-tip]"); if (el && el.getClientRects().length) tipFor(el); });
  document.addEventListener("focusout", (event) => { if (event.target.closest?.("[data-tip]")) hideTip(); });
  for (const el of document.querySelectorAll("[data-tip]")) if (el.getAttribute("role") !== "img" && !el.hasAttribute("aria-description") && el.getAttribute("aria-label") !== el.dataset.tip) el.setAttribute("aria-description", el.dataset.tip);

  // ---------- reset ----------
  // Reset view puts this browser's view back to its defaults: the layout switches, hand-moved questions, the run
  // filter, a search, an open call. Clear history is the server's: it backs the whole database up first, then clears
  // the recorded calls. Both reload the page. webmcp.js reaches the same two through window.layaviewReset.
  const VIEW_KEYS = ["traces", "dedupe", "colours", "autozoom", "layout"];
  function reload() { history.replaceState(null, "", location.pathname); location.reload(); }
  function resetView() {
    resetting = true;
    for (const name of VIEW_KEYS) { try { localStorage.removeItem(`jeview.${name}`); } catch { /* nothing was remembered */ } }
    reload();
  }
  async function clearHistory() {
    const response = await fetch("/_/api/reset", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: "clear-history" }) });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(value.error ?? `status ${response.status}`);
    return value;
  }
  window.layaviewReset = { view: resetView, clearHistory, reload };
  $("#reset-view").addEventListener("click", resetView);
  $("#clear-history").addEventListener("click", () => { $("#clear-confirm").hidden = false; $("#clear-yes").disabled = false; $("#clear-no").focus(); }); // the safe choice first
  $("#clear-no").addEventListener("click", () => { $("#clear-confirm").hidden = true; $("#clear-history").focus(); });
  $("#clear-yes").addEventListener("click", async () => {
    $("#clear-yes").disabled = true;
    try {
      const { cleared, backup } = await clearHistory();
      $("#clear-words").replaceChildren(`Cleared ${plural(cleared, "call")}. Backup: `, h("span", { class: "mono" }, backup));
      announce(`Cleared ${plural(cleared, "call")}. A backup was kept.`);
      setTimeout(reload, 1500);
    } catch (error) { $("#clear-words").textContent = `Nothing was cleared: ${error.message}`; announce(`Nothing was cleared: ${error.message}`); $("#clear-yes").disabled = false; }
  });

  // ---------- the text twin, Save image and Crop ----------
  // One description of what the map shows backs everything that is not the picture: the screen reader's words for the
  // map and the crop box, the agent's describe tool, and the text saved inside each PNG. A model or a person who cannot
  // see the map reads the same thing the picture shows. Nothing leaves this browser: an image is a download, never an
  // upload, and the browser names it afresh rather than overwrite a file.
  const cap = globalThis.layaviewCapture;
  const announcer = $("#announce");
  /** Words for a screen reader, said once: the live region is emptied first so the same words twice are said twice. */
  function announce(words) { announcer.textContent = ""; setTimeout(() => { announcer.textContent = words; }, 50); }
  let liveState = null;
  function setLive(on) {
    if (on === liveState) return;
    const before = liveState; liveState = on;
    $("#pulse").setAttribute("aria-label", on ? "Live" : "The proxy is not answering");
    if (before !== null) announce(on ? "Live again." : "The proxy is not answering.");
  }
  const screenBox = (body) => ({ x: Math.round(view.x + (body.x - body.w / 2) * view.k), y: Math.round(view.y + (body.y - body.h / 2) * view.k), w: Math.round(body.w * view.k), h: Math.round(body.h * view.k) });
  const drawerWords = () => !here || !drawer.classList.contains("open") ? null : here.call ? `call ${here.call}` : `the list "${here.list[0]}"`;
  /** What the map shows now, as JSON: the same things the picture shows, with where each sits on the screen. */
  function describeView() {
    const now = clockNow(), questions = [];
    let invalid = null;
    for (const kind of present()) {
      if (!kind.revealed) continue;
      if (kind.special) { invalid = { count: kind.count, box: screenBox(kind) }; continue; }
      const asks = kind.asks || human(kind.name), from = kind.parent;
      questions.push({
        key: kind.key, asks, asked: kind.count, fading: presence(kind, now) < 1, box: screenBox(kind),
        after: from ? `after ${from.label ?? human(from.name)} to "${clip(from.kind.asks || human(from.kind.name), 60)}"` : null,
        answers: [...kind.options.values()].filter((o) => o.revealed).map((o) => ({
          name: o.name, label: o.label ?? human(o.name), chosen: o.count, latest: typeof o.latest === "number" ? o.latest : null,
          origin: o.count ? "chosen" : o.latestOrigin ?? "derived", box: screenBox(o),
        })),
      });
    }
    const shown = data.records.filter(visible).length, jev = world.jev;
    return {
      schema: cap.SCHEMA, at: new Date().toISOString(),
      viewport: { width: innerWidth, height: innerHeight },
      view: { zoom: Math.round(view.k * 1000) / 1000, panX: Math.round(view.x), panY: Math.round(view.y), autoZoom: !view.user },
      layout: { traces: data.traces, dedupe: data.dedupe, colours: data.colours },
      run: runName(data.run), calls: { shown, total: data.records.length + data.older, older: data.older },
      selected: data.selected?.id ?? null, drawer: drawerWords(), focus: data.focus && world.kinds.has(data.focus) ? world.kinds.get(data.focus).asks || human(data.focus) : null,
      region: null,
      laya: { box: { x: Math.round(view.x + (jev.x - 18) * view.k), y: Math.round(view.y + (jev.y - 18) * view.k), w: Math.round(36 * view.k), h: Math.round(36 * view.k) }, inView: true },
      questions, questionCount: questions.length, invalid,
    };
  }
  const screen = () => ({ width: innerWidth, height: innerHeight });
  /** The description of the whole view, or of a region of it; an error for a region that cannot be used. */
  function describe(region) {
    const checked = cap.checkRegion(region, screen());
    if (checked.error) return { error: checked.error };
    const description = checked.region ? cap.inRegion(describeView(), checked.region) : describeView();
    return { description, text: cap.describeText(description) };
  }
  /** The map as it is now, drawn afresh without the hover card, on the page's own colour. */
  function frame() {
    const was = hover; hover = null; hideTip();
    try { paint(performance.now()); } finally { hover = was; }
    const shot = h("canvas", { width: canvas.width, height: canvas.height }), c = shot.getContext("2d");
    c.fillStyle = colors.paper; c.fillRect(0, 0, shot.width, shot.height); c.drawImage(canvas, 0, 0);
    return { shot, scale: canvas.width / innerWidth, description: describeView() };
  }
  function cut({ shot, scale }, region) {
    if (!region) return shot;
    const out = h("canvas", { width: Math.max(1, Math.round(region.width * scale)), height: Math.max(1, Math.round(region.height * scale)) });
    out.getContext("2d").drawImage(shot, region.x * scale, region.y * scale, region.width * scale, region.height * scale, 0, 0, out.width, out.height);
    return out;
  }
  /** A PNG with its description inside it: the plain words under "Description", the JSON under "layaview:view". */
  async function pngOf(picture, description) {
    const blob = await new Promise((resolve, reject) => picture.toBlob((b) => (b ? resolve(b) : reject(Error("the browser could not make the image"))), "image/png"));
    return cap.withText(new Uint8Array(await blob.arrayBuffer()), { Description: cap.describeText(description), "layaview:view": JSON.stringify(description) });
  }
  function download(bytes, name) {
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    const a = h("a", { href: url, download: name }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  function base64(bytes) { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); }
  /** A picture of the view or a region of it, with its description. Saved as a download only when asked. */
  async function capture({ region = null, save = false, snap = null } = {}) {
    const checked = cap.checkRegion(region, screen());
    if (checked.error) return { error: checked.error };
    const taken = snap ?? frame(), description = checked.region ? cap.inRegion(taken.description, checked.region) : taken.description;
    const bytes = await pngOf(cut(taken, checked.region), description), name = cap.fileName(new Date(), !!checked.region);
    if (save) download(bytes, name);
    return { bytes, base64: base64(bytes), fileName: name, saved: save, description, text: cap.describeText(description) };
  }
  window.layaviewView = { describe, capture: (options) => capture(options).then(({ bytes, ...rest }) => rest) };
  const said = (result) => `${result.description.questionCount === 1 ? "1 question" : `${result.description.questionCount} questions`} described inside the image`;
  $("#save-image").addEventListener("click", async () => {
    try { const result = await capture({ save: true }); announce(`Saved ${result.fileName}, ${said(result)}.`); }
    catch (error) { announce(`The image was not saved: ${error.message}`); }
  });

  // Crop: the map holds still while you draw a box over it (what you see is what is saved). A drag draws a new box,
  // drags the box to move it, or its corner to resize it. From the keyboard, arrows move it, Shift with arrows resizes
  // it, Alt makes each step one pixel, Enter saves and Escape cancels.
  const crop = { el: $("#crop"), box: $("#crop-box"), rect: null, snap: null, back: null, inerted: [], drag: null };
  const cropOpen = () => !crop.el.hidden;
  function showCrop() {
    const r = crop.rect, inside = cap.inRegion(crop.snap.description, r).questionCount;
    Object.assign(crop.box.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` });
    crop.box.setAttribute("aria-label", `Crop area ${r.width} by ${r.height} pixels at ${r.x}, ${r.y}; ${inside === 1 ? "1 question" : `${inside} questions`} inside`);
    $("#crop-size").textContent = `${r.width} × ${r.height} · ${inside === 1 ? "1 question" : `${inside} questions`}`;
  }
  function openCrop() {
    if (cropOpen()) return;
    closePopovers(); hideTip();
    crop.snap = frame(); crop.back = document.activeElement;
    const shot = $("#crop-shot");
    shot.width = crop.snap.shot.width; shot.height = crop.snap.shot.height; shot.style.width = `${innerWidth}px`; shot.style.height = `${innerHeight}px`;
    shot.getContext("2d").drawImage(crop.snap.shot, 0, 0);
    const A = world.area, w = (A.r - A.l) * 0.6, hh = (A.b - A.t) * 0.6;
    crop.rect = cap.clampRect({ x: (A.l + A.r - w) / 2, y: (A.t + A.b - hh) / 2, width: w, height: hh }, screen());
    crop.inerted = [...document.body.children].filter((el) => el !== crop.el && el !== announcer && !el.inert);
    for (const el of crop.inerted) el.inert = true; // the dialog alone, for the keyboard and a screen reader
    crop.el.hidden = false; showCrop(); crop.box.focus();
  }
  function closeCrop() {
    crop.el.hidden = true; crop.drag = null;
    for (const el of crop.inerted) el.inert = false;
    crop.inerted = []; crop.snap = null;
    (crop.back?.isConnected && crop.back !== document.body ? crop.back : $("#crop-open")).focus();
  }
  async function saveCrop() {
    try { const result = await capture({ region: crop.rect, save: true, snap: crop.snap }); closeCrop(); announce(`Saved ${result.fileName}, ${said(result)}.`); }
    catch (error) { announce(`The crop was not saved: ${error.message}`); }
  }
  $("#crop-open").addEventListener("click", openCrop);
  $("#crop-save").addEventListener("click", saveCrop);
  $("#crop-cancel").addEventListener("click", () => { closeCrop(); announce("Crop cancelled."); });
  $("#crop-copy").addEventListener("click", () => {
    const text = cap.describeText(cap.inRegion(crop.snap.description, crop.rect));
    navigator.clipboard.writeText(text).then(() => announce("Description copied."), () => announce("The description could not be copied."));
  });
  crop.el.addEventListener("keydown", (event) => {
    if (event.key === "Tab") return;
    event.stopPropagation(); // the page's own keys (Escape closing the drawer, / for search) wait until the crop is done
    if (event.key === "Escape") { event.preventDefault(); closeCrop(); announce("Crop cancelled."); return; }
    if (event.target !== crop.box) return;
    if (event.key === "Enter") { event.preventDefault(); saveCrop(); return; }
    const next = cap.nudge(crop.rect, event.key, { shift: event.shiftKey, alt: event.altKey }, screen());
    if (next) { event.preventDefault(); crop.rect = next; showCrop(); }
  });
  crop.el.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest(".crop-bar")) return;
    const r = crop.rect, mode = event.target === $("#crop-handle") ? "resize" : event.target === crop.box ? "move" : "draw";
    crop.drag = { mode, x: event.clientX, y: event.clientY, start: { ...r } };
    crop.el.setPointerCapture(event.pointerId); crop.box.focus(); event.preventDefault();
  });
  crop.el.addEventListener("pointermove", (event) => {
    const d = crop.drag; if (!d) return;
    const dx = event.clientX - d.x, dy = event.clientY - d.y, s = d.start;
    const next = d.mode === "move" ? { ...s, x: s.x + dx, y: s.y + dy } : d.mode === "resize" ? { ...s, width: s.width + dx, height: s.height + dy } : cap.fromCorners(d.x, d.y, event.clientX, event.clientY);
    crop.rect = cap.clampRect(next, screen()); showCrop();
  });
  crop.el.addEventListener("pointerup", () => { crop.drag = null; });
  crop.el.addEventListener("pointercancel", () => { crop.drag = null; });

  // the map's words for a screen reader, kept to what the map shows now; the whole description is a tool and a PNG away
  let lastWords = "";
  setInterval(() => {
    if (!drawn || cropOpen()) return;
    const words = cap.describeText(describeView()).split("\n");
    const short = words.length > 13 ? [...words.slice(0, 12), `…and ${words.length - 12} more lines in the full description.`].join("\n") : words.join("\n");
    if (short !== lastWords) { lastWords = short; $("#map-description").textContent = short; }
  }, 2000);

  // ---------- live ----------
  let drawn = false, fresh = []; // calls read and not yet shown: kept across polls, so a page that failed loses none of the pages before it
  async function poll() {
    try {
      const first = !drawn; // once a page: an empty viewer's first call then flies in like any other
      do { // a long history opens on its latest calls, and comes a page at a time
        const response = await fetch(`/_/api/records?${data.meta === null ? `latest=${WINDOW}` : `since=${data.cursor}`}`);
        if (!response.ok) throw Error(String(response.status));
        const next = await response.json();
        if (data.meta === null) data.older = next.older ?? 0;
        data.meta = next; data.cursor = next.cursor;
        for (const record of next.records) { data.records.push(record); data.byId.set(record.id, record); fresh.push(record); }
      } while (data.meta.more);
      if (first) { await document.fonts?.ready; readColors(); rebuild(); renderCorner(true); canvas.classList.add("ready"); drawn = true; const wanted = Number(location.hash.slice(1)); if (wanted) { await known([wanted]); if (data.byId.has(wanted)) openCall(wanted); } }
      else if (fresh.length) { arrive(fresh); pileUp(fresh); renderCorner(); }
      fresh = [];
      about();
      // the first visit in this browser opens on what Layaview is and how to use it
      if (first && !remembered("welcomed", false) && $("#about-panel").hidden && !drawer.classList.contains("open")) { remember("welcomed", true); popover("#about", "#about-panel"); } // not over a call a link opened: next time
      $("#pulse").className = "pulse on"; $("#pulse").dataset.tip = "Live"; setLive(true);
    } catch { $("#pulse").className = "pulse"; $("#pulse").dataset.tip = "The proxy is not answering"; setLive(false); }
    setTimeout(poll, POLL_MS);
  }
  readColors();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", readColors);
  new MutationObserver(readColors).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  addEventListener("resize", resize);
  resize();
  document.fonts?.ready.then(readColors);
  requestAnimationFrame(draw);
  poll();
})();
