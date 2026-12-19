import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { textCoverage } from "../src/doctor.ts";

type Rect = { x: number; y: number; width: number; height: number };
type Box = { x: number; y: number; w: number; h: number };
type Capture = {
  SCHEMA: string; MIN: number;
  fromCorners(x1: number, y1: number, x2: number, y2: number): Rect;
  clampRect(rect: Partial<Rect>, bounds: { width: number; height: number }): Rect;
  checkRegion(region: unknown, bounds: { width: number; height: number }): { region?: Rect | null; error?: string };
  nudge(rect: Rect, key: string, mods: { shift?: boolean; alt?: boolean }, bounds: { width: number; height: number }): Rect | null;
  fileName(date: Date, crop?: boolean, extension?: string): string;
  inRegion(description: View, region: Rect): View;
  describeText(description: View): string;
  withText(png: Uint8Array, entries: Record<string, string>): Uint8Array;
  readText(png: Uint8Array): Record<string, string>;
  crc32(bytes: Uint8Array): number;
};
type View = {
  schema: string; region: Rect | null; run: string; calls: { shown: number; total: number; older: number };
  view: { zoom: number; panX: number; panY: number; autoZoom: boolean }; layout: { traces: boolean; dedupe: boolean; colours: boolean };
  selected: number | null; drawer: string | null; focus: string | null; laya: { box: Box; inView: boolean };
  questions: { key: string; asks: string; after: string | null; asked: number; fading: boolean; box: Box; answers: { name: string; label: string; chosen: number; latest: number | null; origin: string; box: Box }[] }[];
  questionCount: number; invalid: { count: number; box: Box } | null;
};

const sandbox: Record<string, unknown> = { TextEncoder, TextDecoder };
sandbox.globalThis = sandbox;
runInNewContext(readFileSync(new URL("../ui/capture.js", import.meta.url), "utf8"), sandbox);
const cap = sandbox.layaviewCapture as Capture;
const screen = { width: 1200, height: 800 };
const same = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown; // values from the other context, compared as plain data

test("capture: crop boxes stay on the screen, at least 16 pixels, whole pixels", () => {
  assert.deepEqual(same(cap.fromCorners(50, 40, 10, 20)), { x: 10, y: 20, width: 40, height: 20 });
  assert.deepEqual(same(cap.clampRect({ x: -20, y: 790, width: 4, height: 3 }, screen)), { x: 0, y: 784, width: 16, height: 16 });
  assert.deepEqual(same(cap.clampRect({ x: 100.4, y: 10.6, width: 5000, height: 99.5 }, screen)), { x: 0, y: 11, width: 1200, height: 100 });
  assert.deepEqual(same(cap.checkRegion(undefined, screen)), { region: null });
  assert.deepEqual(same(cap.checkRegion({ x: 10, y: 20, width: 300, height: 200 }, screen)), { region: { x: 10, y: 20, width: 300, height: 200 } });
  assert.match(cap.checkRegion({ x: 1, y: 1, width: "wide", height: 20 }, screen).error ?? "", /width/);
  assert.match(cap.checkRegion({ x: 1300, y: 1, width: 20, height: 20 }, screen).error ?? "", /screen|outside/);
});

test("capture: arrows move the crop, Shift resizes it, Alt steps one pixel, other keys do nothing", () => {
  const r = { x: 100, y: 100, width: 200, height: 100 };
  assert.deepEqual(same(cap.nudge(r, "ArrowRight", {}, screen)), { ...r, x: 110 });
  assert.deepEqual(same(cap.nudge(r, "ArrowUp", { alt: true }, screen)), { ...r, y: 99 });
  assert.deepEqual(same(cap.nudge(r, "ArrowLeft", { shift: true }, screen)), { ...r, width: 190 });
  assert.deepEqual(same(cap.nudge(r, "ArrowDown", { shift: true, alt: true }, screen)), { ...r, height: 101 });
  assert.deepEqual(same(cap.nudge({ x: 0, y: 0, width: 16, height: 16 }, "ArrowLeft", {}, screen)), { x: 0, y: 0, width: 16, height: 16 }, "stops at the edge");
  assert.deepEqual(same(cap.nudge({ x: 0, y: 0, width: 16, height: 16 }, "ArrowLeft", { shift: true }, screen)), { x: 0, y: 0, width: 16, height: 16 }, "never smaller than 16");
  assert.equal(cap.nudge(r, "a", {}, screen), null);
});

test("capture: file names carry the time, so a new image never takes an old one's name", () => {
  const at = new Date(2026, 11, 13, 9, 5, 7);
  assert.equal(cap.fileName(at), "layaview-20261213-090507.png");
  assert.equal(cap.fileName(at, true), "layaview-crop-20261213-090507.png");
});

const box = (x: number, y: number, w = 40, h = 40): Box => ({ x, y, w, h });
function sample(): View {
  return {
    schema: cap.SCHEMA, region: null, run: "nightly", calls: { shown: 42, total: 1042, older: 1000 },
    view: { zoom: 0.75, panX: 10, panY: -20, autoZoom: false }, layout: { traces: true, dedupe: false, colours: true },
    selected: 7, drawer: "call 7", focus: "Is this a bug?", laya: { box: box(580, 380, 36, 36), inView: true },
    questions: [
      { key: "kind", asks: "Is this a bug?", after: null, asked: 12, fading: false, box: box(100, 100), answers: [
        { name: "yes", label: "yes", chosen: 9, latest: 0.81, origin: "chosen", box: box(60, 160) },
        { name: "no", label: "no", chosen: 0, latest: 0.19, origin: "derived", box: box(140, 160) },
      ] },
      { key: "kind>sev", asks: "How severe is it?", after: "after yes to \"Is this a bug?\"", asked: 3, fading: true, box: box(900, 600), answers: [
        { name: "high", label: "high", chosen: 3, latest: 0.6, origin: "chosen", box: box(950, 700) },
      ] },
    ],
    questionCount: 2, invalid: { count: 4, box: box(1100, 50) },
  };
}

test("capture: the text twin says everything the view state holds (state coverage 100%)", () => {
  const d = sample(), words = cap.describeText(d);
  // every field of the view state, and the words that carry it
  const fields: [string, string][] = [
    ["run", "nightly"], ["calls.shown", "42 calls shown"], ["calls.older", "1000 older"], ["view.zoom", "Zoom 75%"], ["view.autoZoom", "auto zoom off"],
    ["layout.traces", "Traces on"], ["layout.dedupe", "deduplicate off"], ["layout.colours", "colours on"], ["selected", "call 7"], ["focus", "Focused question: Is this a bug?"],
    ["questions.count", "2 questions on the map"], ["questions.asks", "1. Is this a bug?"], ["questions.asked", "asked 12 times"], ["questions.after", "[after yes to"],
    ["questions.fading", ", fading"], ["answers.label+latest", "yes 81%"], ["answers.chosen", "(chosen 9 times)"], ["answers.alternative", "no 19% (alternative)"], ["invalid", "Invalid: 4 calls"],
  ];
  const missing = fields.filter(([, expected]) => !words.includes(expected)).map(([field]) => field);
  assert.equal((fields.length - missing.length) / fields.length, 1, `state coverage below 100%: ${missing.join(", ")}\n${words}`);
  const drawerOnly = cap.describeText({ ...d, selected: null, drawer: "the list \"Recent\"" });
  assert.match(drawerOnly, /Open: the list "Recent"/);
  assert.match(cap.describeText({ ...d, questions: [], questionCount: 0, calls: { shown: 0, total: 0, older: 0 }, invalid: null }), /waiting for Laya calls/);
});

test("capture: a crop keeps what is inside it, and says so", () => {
  const region = { x: 0, y: 0, width: 300, height: 300 }, inside = cap.inRegion(sample(), region);
  assert.equal(inside.questionCount, 1);
  assert.deepEqual(same(inside.questions.map((q) => q.asks)), ["Is this a bug?"]);
  assert.equal(inside.laya.inView, false);
  assert.equal(inside.invalid, null);
  const words = cap.describeText(inside);
  assert.match(words, /cropped to 300 × 300 at 0, 0/);
  assert.match(words, /1 question in this part of the map/);
  assert.doesNotMatch(words, /severe/);
  assert.match(cap.describeText(cap.inRegion(sample(), { x: 400, y: 0, width: 50, height: 50 })), /No questions in this part of the map/);
});

const pixel = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
test("capture: the description goes inside the PNG as valid text chunks and reads back exactly", () => {
  const text = "Layaview map. 1 question: Ünïcode ✓ \"quoted\"", json = JSON.stringify(sample());
  const png = cap.withText(pixel, { Description: text, "layaview:view": json });
  assert.deepEqual([...png.subarray(0, 8)], [...pixel.subarray(0, 8)], "still a PNG");
  assert.deepEqual([...png.subarray(-12)], [...pixel.subarray(-12)], "IEND stays last");
  // every chunk's CRC is right, so image viewers accept the file
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let at = 8, chunks = 0;
  while (at < png.length) {
    const length = view.getUint32(at);
    assert.equal(cap.crc32(png.subarray(at + 4, at + 8 + length)), view.getUint32(at + 8 + length), `chunk ${chunks} CRC`);
    at += 12 + length; chunks++;
  }
  assert.equal(at, png.length);
  assert.deepEqual(same(cap.readText(png)), { Description: text, "layaview:view": json });
  assert.deepEqual(same(cap.readText(pixel)), {}, "a plain PNG has no description");
});

test("text coverage: every control and view element in the viewer has words (100%)", () => {
  const c = textCoverage(readFileSync(new URL("../ui/index.html", import.meta.url), "utf8"));
  assert.ok(c.total > 20, "the viewer's controls were found");
  assert.deepEqual(c.missing, []);
  assert.equal(c.score, 1);
});

test("short windows: the info panel scrolls itself instead of covering Save image and Crop, and the Live badge passes contrast", () => {
  const css = readFileSync(new URL("../ui/app.css", import.meta.url), "utf8");
  const popover = css.match(/\.popover \{[^}]*\}/)?.[0] ?? "";
  assert.match(popover, /max-height: calc\(100dvh - 140px\)/, "the panel is capped clear of the footer");
  assert.match(popover, /overflow-y: auto/, "the panel scrolls its own content");
  assert.match(css, /\.pulse\.on \{ background: var\(--accent-deep\)/, "the Live dot uses the contrast-passing accent");
  const lum = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (a: string, b: string) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  assert.ok(ratio("#a84300", "#f6f6f6") >= 4.5, "light accent-deep passes 4.5:1 on paper");
  assert.ok(ratio("#ff5c00", "#111111") >= 4.5, "dark accent-deep passes 4.5:1 on paper");
});

test("text coverage: fails a control without a label, and counts each way of naming one", () => {
  const bare = textCoverage(`<button id="mystery"><svg><path d="M0 0"/></svg></button><div role="switch" tabindex="0"></div>`);
  assert.deepEqual([bare.covered, bare.total], [0, 2]);
  assert.deepEqual(bare.missing, ['<button id="mystery">', '<div role="switch">']);
  const named = textCoverage(`<button aria-label="Save image"></button><button>Save crop</button><label for="q">Search</label><input id="q"><div role="dialog" aria-labelledby="t"><p id="t">Crop</p></div><canvas aria-label="Map"></canvas><span aria-hidden="true" tabindex="0"></span><input type="hidden">`);
  assert.deepEqual([named.covered, named.total, named.score], [5, 5, 1]);
  assert.equal(textCoverage(`<div role="dialog" aria-labelledby="missing"></div>`).score, 0, "a label that points nowhere is no label");
});
