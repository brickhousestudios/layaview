// Layaview MCP server: doctor, guard and shots as tools, so an agent can diagnose and repair a setup, and read_image,
// which reads the description Layaview saves inside every PNG, so no vision is needed to know what one shows. Dependency-free:
// newline-delimited JSON-RPC 2.0 over stdio. Nothing here loads, imports or calls the model.
//   node mcp/server.ts
// Register it with an agent, for example: claude mcp add layaview -- node /path/to/layaview/mcp/server.ts
// stdout carries protocol messages only; anything for a person goes to stderr.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { doctor, formatReport, guard, planShots, shots, type Check, type DoctorOptions } from "../src/doctor.ts";

const SUPPORTED = ["2025-06-18", "2025-03-26", "2024-11-05"];
const location = { dir: { type: "string", description: "Layaview data folder. Default ~/.local/share/layaview." }, port: { type: "integer", description: "Viewer port. Default 4777." }, laya_port: { type: "integer", description: "Adapter port. Default 4778." } };

export const TOOLS = [
  {
    name: "layaview_doctor",
    title: "Diagnose Layaview",
    description: "Diagnose the Layaview setup without loading or calling the model: Node, Python, adapter packages against their pins, model revision pin, local model cache, ports 4777/4778 (and what holds them), loopback-only exposure, Tailscale Funnel, data folder and database permissions. Each check returns pass/warn/fail, what is wrong, and the exact fix. Read-only.",
    inputSchema: { type: "object", properties: location, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "layaview_guard",
    title: "Pre-flight check a Layaview launch",
    description: "Run the launch guard the launchers use: blocks a non-loopback bind, a Tailscale Funnel in front of the ports, a data folder others can read, and (with stack: true) adapter packages off their pins. Returns blocks and warnings with fixes. Read-only.",
    inputSchema: { type: "object", properties: { ...location, stack: { type: "boolean", description: "Also check the Python adapter side, as scripts/run-layaview.sh does." }, args: { type: "array", items: { type: "string" }, description: "Launcher arguments to check, e.g. [\"--port\", \"4777\"]." } }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "layaview_shots_plan",
    title: "Plan Layaview fixes",
    description: "List what layaview_shots_apply would change for the problems the doctor finds, and the manual fix for everything it cannot change. Changes nothing.",
    inputSchema: { type: "object", properties: { ...location, install: { type: "boolean", description: "Include creating ./.venv and installing the pinned adapter dependencies." } }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "layaview_shots_apply",
    title: "Apply Layaview fixes",
    description: "Apply the safe, reversible fixes: private permissions (0700 folder, 0600 database and backups). With install: true it also creates ./.venv in the repository and pip-installs the pinned adapter dependencies (downloads packages; ask the user first). Never deletes anything. Requires confirm: true.",
    inputSchema: { type: "object", properties: { ...location, confirm: { type: "boolean", const: true, description: "Must be true: the user agreed to these changes." }, install: { type: "boolean", description: "Also create ./.venv and install the pinned adapter dependencies." } }, required: ["confirm"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "layaview_read_image",
    title: "Read a saved Layaview image",
    description: "Read what a PNG saved by Layaview's Save image or Crop shows, without vision: the plain-text description and the JSON view (run, zoom, layout, every question and answer in the picture) stored inside the file. Reads the one file and changes nothing.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "The .png file, e.g. ~/Downloads/layaview-20261213-142200.png." } }, required: ["path"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

const MAX_IMAGE = 64 * 1024 * 1024;
/** The same reader the page writes with (ui/capture.js), loaded into its own context with nothing but text coding. */
function captureTools() {
  const sandbox: Record<string, unknown> = { TextEncoder, TextDecoder };
  sandbox.globalThis = sandbox;
  runInNewContext(readFileSync(new URL("../ui/capture.js", import.meta.url), "utf8"), sandbox);
  return sandbox.layaviewCapture as { readText(png: Uint8Array): Record<string, string> };
}
function readImage(path: unknown) {
  if (typeof path !== "string" || !path.trim()) return result("Give path: the .png file to read.", { read: false }, true);
  const file = resolve(path.startsWith("~/") ? `${homedir()}/${path.slice(2)}` : path);
  if (!/\.png$/i.test(file)) return result(`Not a .png file: ${file}`, { read: false }, true);
  let size: number;
  try { const stat = statSync(file); if (!stat.isFile()) throw Error("not a file"); size = stat.size; } catch { return result(`No such file: ${file}`, { read: false }, true); }
  if (size > MAX_IMAGE) return result(`Too large to be a Layaview image: ${file}`, { read: false }, true);
  const bytes = new Uint8Array(readFileSync(file));
  if (![137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b)) return result(`Not a PNG: ${file}`, { read: false }, true);
  let found: Record<string, string>;
  try { found = captureTools().readText(bytes); } catch (error) { return result(`Could not read ${file}: ${(error as Error).message}`, { read: false }, true); }
  if (!found.Description && !found["layaview:view"]) return result(`${file} has no Layaview description: it was not saved by Layaview's Save image or Crop.`, { read: false, file }, true);
  let view: unknown = null;
  try { view = found["layaview:view"] ? JSON.parse(found["layaview:view"]) : null; } catch { view = null; }
  return result(found.Description ?? "(no plain-text description)", { read: true, file, description: found.Description ?? null, view });
}

type Args = Record<string, unknown>;
const where = (args: Args): DoctorOptions => ({
  ...(typeof args.dir === "string" ? { dir: args.dir } : {}),
  ...(Number.isInteger(args.port) ? { port: args.port as number } : {}),
  ...(Number.isInteger(args.laya_port) ? { layaPort: args.laya_port as number } : {}),
});
const lines = (checks: Check[]) => checks.map((check) => `${check.status.toUpperCase()}  ${check.title}\n  ${check.detail}${check.fix ? `\n  fix: ${check.fix}` : ""}`).join("\n");
const result = (text: string, structured: Record<string, unknown>, isError = false) => ({ content: [{ type: "text", text }], structuredContent: structured, ...(isError ? { isError: true } : {}) });

export async function callTool(name: string, args: Args) {
  switch (name) {
    case "layaview_doctor": { const report = await doctor(where(args)); return result(formatReport(report), report); }
    case "layaview_guard": {
      const outcome = guard({ ...where(args), stack: args.stack === true, args: Array.isArray(args.args) ? args.args.map(String) : [] });
      return result(outcome.ok ? `Launch allowed.${outcome.warnings.length ? `\n${lines(outcome.warnings)}` : ""}` : `Launch blocked.\n${lines(outcome.blocks)}${outcome.warnings.length ? `\n${lines(outcome.warnings)}` : ""}`, outcome);
    }
    case "layaview_shots_plan": {
      const report = await doctor(where(args)), plan = planShots(report, { install: args.install === true });
      return result(plan.length ? plan.map((action) => `${action.status.toUpperCase()}  ${action.title}${action.command ? `\n  ${action.command}` : ""}`).join("\n") : "Nothing to fix.", { plan, report });
    }
    case "layaview_shots_apply": {
      if (args.confirm !== true) return result("Refused: layaview_shots_apply changes files and needs confirm: true. Show the user layaview_shots_plan first.", { applied: false }, true);
      const outcome = await shots({ ...where(args), install: args.install === true });
      const text = [...outcome.actions.map((action) => `${action.status.toUpperCase()}  ${action.title}${action.command && action.status !== "applied" ? `\n  ${action.command}` : ""}${action.detail && action.status === "failed" ? `\n  ${action.detail}` : ""}`), `After: ${outcome.after.summary.fail} fail, ${outcome.after.summary.warn} warn, ${outcome.after.summary.pass} pass`].join("\n");
      return result(text, { applied: true, ...outcome });
    }
    case "layaview_read_image": return readImage(args.path);
    default: return null;
  }
}

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
const write = (message: unknown) => { process.stdout.write(`${JSON.stringify(message)}\n`); };
const reply = (id: Message["id"], value: unknown) => write({ jsonrpc: "2.0", id, result: value });
const fail = (id: Message["id"], code: number, message: string) => write({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function handle(message: Message) {
  const { id, method, params = {} } = message;
  if (id === undefined) return; // a notification, such as notifications/initialized: nothing to answer
  switch (method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return reply(id, { protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: "layaview", version: "0.1.1" }, instructions: "Diagnose and repair a local Layaview setup without loading the model. Start with layaview_doctor; layaview_shots_apply needs confirm: true and the user's agreement." });
    }
    case "ping": return reply(id, {});
    case "tools/list": return reply(id, { tools: TOOLS });
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments as Args : {};
      try {
        const outcome = await callTool(name, args);
        return outcome ? reply(id, outcome) : fail(id, -32602, `Unknown tool: ${name}`);
      } catch (error) { return reply(id, result(`Layaview tool failed: ${(error as Error).message}`, { error: (error as Error).message }, true)); }
    }
    default: return fail(id, -32601, `Method not found: ${method}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  // One message at a time, in order: an apply with install can take minutes, and answers must not overtake it.
  let queue = Promise.resolve();
  createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    let message: Message;
    try { message = JSON.parse(line) as Message; } catch { return fail(null, -32700, "Parse error"); }
    queue = queue.then(async () => { await handle(message); }).catch((error: unknown) => console.error(`layaview mcp: ${(error as Error).message}`));
  });
}
