// Layaview MCP server: doctor, guard and shots as tools, so an agent can diagnose and repair a setup. Dependency-free:
// newline-delimited JSON-RPC 2.0 over stdio. Nothing here loads, imports or calls the model.
//   node mcp/server.ts
// Register it with an agent, for example: claude mcp add layaview -- node /path/to/layaview/mcp/server.ts
// stdout carries protocol messages only; anything for a person goes to stderr.
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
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
];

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
