// Layaview capture: the pieces behind Save image, Crop, and the text twin of the view. Plain functions with no DOM,
// so the page, the WebMCP tools and the tests share them. A model does not need vision to see what the viewer shows:
// every image Layaview saves carries a description of the same view in its PNG text chunks, and the same words back
// the map's screen-reader description and the WebMCP describe tool. Nothing here makes a network request.
"use strict";
(() => {
  const SCHEMA = "layaview.view/1";
  const MIN = 16; // the smallest crop, in CSS pixels
  const round = (n) => Math.round(n);

  /** A rectangle from two corners in any order, as { x, y, width, height }. */
  const fromCorners = (x1, y1, x2, y2) => ({ x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) });
  /** A rectangle kept inside the bounds (0, 0, width, height) and at least MIN on each side; whole pixels. */
  function clampRect(rect, bounds) {
    const width = round(Math.min(bounds.width, Math.max(MIN, Number(rect.width) || 0)));
    const height = round(Math.min(bounds.height, Math.max(MIN, Number(rect.height) || 0)));
    const x = round(Math.min(Math.max(0, Number(rect.x) || 0), bounds.width - width));
    const y = round(Math.min(Math.max(0, Number(rect.y) || 0), bounds.height - height));
    return { x, y, width, height };
  }
  /** A region an agent asked for, checked: null for none, or an error message for one that cannot be used. */
  function checkRegion(region, bounds) {
    if (region === undefined || region === null) return { region: null };
    if (typeof region !== "object") return { error: "region must be an object { x, y, width, height } in CSS pixels" };
    const values = ["x", "y", "width", "height"].map((key) => Number(region[key]));
    if (values.some((n) => !Number.isFinite(n))) return { error: "region needs numeric x, y, width and height in CSS pixels" };
    if (values[2] <= 0 || values[3] <= 0) return { error: "region width and height must be above 0" };
    if (values[0] >= bounds.width || values[1] >= bounds.height || values[0] + values[2] <= 0 || values[1] + values[3] <= 0) return { error: `region lies outside the view (${bounds.width} × ${bounds.height})` };
    const x = Math.max(0, values[0]), y = Math.max(0, values[1]);
    return { region: clampRect({ x, y, width: Math.min(values[0] + values[2], bounds.width) - x, height: Math.min(values[1] + values[3], bounds.height) - y }, bounds) };
  }
  /** The crop box after a key: arrows move it, Shift+arrows resize it from its bottom-right corner; Alt steps 1 px,
   * otherwise 10 px. Null for a key that does not move it. */
  function nudge(rect, key, { shift = false, alt = false } = {}, bounds) {
    const step = alt ? 1 : 10, d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[key];
    if (!d) return null;
    if (shift) return clampRect({ ...rect, width: rect.width + d[0], height: rect.height + d[1] }, bounds);
    return clampRect({ ...rect, x: rect.x + d[0], y: rect.y + d[1] }, bounds);
  }
  /** A file name that says when, and for a crop, which part: layaview-20261213-204500.png, -crop-… for a crop. A
   * browser download never replaces a file already there; it adds a number. */
  function fileName(date, crop = false, extension = "png") {
    const two = (n) => String(n).padStart(2, "0");
    const stamp = `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
    return `layaview-${crop ? "crop-" : ""}${stamp}.${extension}`;
  }

  const meets = (box, region) => box && box.x < region.x + region.width && box.x + box.w > region.x && box.y < region.y + region.height && box.y + box.h > region.y;
  /** The same description, cut down to what lies in a region: a question stays when it or any of its answers is in it,
   * with only the answers that are. Laya and the Invalid dot stay when they are in it. */
  function inRegion(description, region) {
    if (!region) return description;
    const questions = [];
    for (const q of description.questions) {
      const answers = q.answers.filter((a) => meets(a.box, region));
      if (meets(q.box, region) || answers.length) questions.push({ ...q, answers, inRegion: meets(q.box, region) });
    }
    return { ...description, region, questions, questionCount: questions.length, laya: { ...description.laya, inView: !!description.laya && meets(description.laya.box, region) }, invalid: description.invalid && meets(description.invalid.box, region) ? description.invalid : null };
  }

  const pct = (n) => `${Math.round(n * 100)}%`;
  const times = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const MAX_LINES = 60;
  /** The view in plain words: what a sighted person sees on the map, for a screen reader, a text-only model or a log. */
  function describeText(d) {
    const head = [];
    head.push(`Layaview map${d.region ? `, cropped to ${d.region.width} × ${d.region.height} at ${d.region.x}, ${d.region.y}` : ""}.`);
    head.push(`Run: ${d.run}. ${times(d.calls.shown, "call")} shown${d.calls.older ? `, ${d.calls.older} older ones off the map` : ""}.`);
    head.push(`Zoom ${pct(d.view.zoom)}, auto zoom ${d.view.autoZoom ? "on" : "off"}. Traces ${d.layout.traces ? "on" : "off"}, deduplicate ${d.layout.dedupe ? "on" : "off"}, colours ${d.layout.colours ? "on" : "off"}.`);
    if (d.selected) head.push(`Open: call ${d.selected}.`);
    else if (d.drawer) head.push(`Open: ${d.drawer}.`);
    if (d.focus) head.push(`Focused question: ${d.focus}.`);
    const lines = [head.join(" ")];
    if (!d.questions.length) lines.push(d.region ? "No questions in this part of the map." : d.calls.shown ? "No questions on the map right now." : "The map is empty: waiting for Laya calls.");
    else lines.push(`${times(d.questions.length, "question")} ${d.region ? "in this part of the map" : "on the map"}:`);
    d.questions.slice(0, MAX_LINES).forEach((q, i) => {
      const answers = q.answers.map((a) => `${a.label}${typeof a.latest === "number" ? ` ${pct(a.latest)}` : ""}${a.chosen ? ` (chosen ${times(a.chosen, "time")})` : " (alternative)"}`);
      lines.push(`${i + 1}. ${q.asks}${q.after ? ` [${q.after}]` : ""}, asked ${times(q.asked, "time")}${q.fading ? ", fading" : ""}${answers.length ? `: ${answers.join("; ")}` : ""}.`);
    });
    if (d.questions.length > MAX_LINES) lines.push(`…and ${d.questions.length - MAX_LINES} more questions.`);
    if (d.invalid) lines.push(`Invalid: ${times(d.invalid.count, "call")} Laya rejected.`);
    return lines.join("\n");
  }

  // ---------- PNG text chunks: the description travels inside the image ----------
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (bytes) => { let c = 0xffffffff; for (const b of bytes) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const utf8 = (s) => new TextEncoder().encode(s);
  /** An iTXt chunk (uncompressed UTF-8 text) under a keyword. */
  function itxt(keyword, value) {
    const data = new Uint8Array([...utf8(keyword), 0, 0, 0, 0, 0, ...utf8(value)]); // keyword, null, no compression, method 0, no language, no translated keyword
    const chunk = new Uint8Array(12 + data.length), view = new DataView(chunk.buffer);
    view.setUint32(0, data.length);
    chunk.set(utf8("iTXt"), 4); chunk.set(data, 8);
    view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
    return chunk;
  }
  /** The PNG with text chunks added just before IEND. Returns the bytes unchanged when they are not a PNG. */
  function withText(png, entries) {
    const bytes = png instanceof Uint8Array ? png : new Uint8Array(png);
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (bytes.length < 20 || signature.some((b, i) => bytes[i] !== b)) return bytes;
    const end = bytes.length - 12; // IEND is always the last 12 bytes
    if (String.fromCharCode(...bytes.subarray(end + 4, end + 8)) !== "IEND") return bytes;
    const chunks = Object.entries(entries).map(([k, v]) => itxt(k, v));
    const out = new Uint8Array(bytes.length + chunks.reduce((n, c) => n + c.length, 0));
    out.set(bytes.subarray(0, end));
    let at = end;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    out.set(bytes.subarray(end), at);
    return out;
  }
  /** The text chunks of a PNG, keyword to text: what an agent reads back from a saved image. */
  function readText(png) {
    const bytes = png instanceof Uint8Array ? png : new Uint8Array(png), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), found = {};
    for (let at = 8; at + 12 <= bytes.length;) {
      const length = view.getUint32(at), type = String.fromCharCode(...bytes.subarray(at + 4, at + 8)), data = bytes.subarray(at + 8, at + 8 + length);
      if (type === "iTXt" || type === "tEXt") {
        const zero = data.indexOf(0), keyword = new TextDecoder().decode(data.subarray(0, zero));
        if (type === "tEXt") found[keyword] = new TextDecoder("latin1").decode(data.subarray(zero + 1));
        else { let i = zero + 3; i = data.indexOf(0, i) + 1; i = data.indexOf(0, i) + 1; found[keyword] = new TextDecoder().decode(data.subarray(i)); }
      }
      at += 12 + length;
    }
    return found;
  }

  globalThis.layaviewCapture = { SCHEMA, MIN, fromCorners, clampRect, checkRegion, nudge, fileName, inRegion, describeText, withText, readText, crc32 };
})();
