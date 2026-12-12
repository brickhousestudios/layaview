// Layaview shots: fix what the doctor finds, and guard launches against unsafe starts.
//   node shots.ts                     show what would be fixed (changes nothing)
//   node shots.ts --apply             apply the safe fixes: private permissions on the data folder and database
//   node shots.ts --apply --install   also create ./.venv and install the pinned adapter dependencies
//   node shots.ts guard [--stack] [-- <launcher arguments>]   the pre-flight the launchers run; exits 1 to block
// Add --json for machine-readable output, --dir to point at another data folder. Shots never delete anything.
import { parseArgs } from "node:util";
import { doctor, guard, planShots, shots, type Check } from "./src/doctor.ts";

const argv = process.argv.slice(2);
if (argv[0] === "guard") {
  const split = argv.indexOf("--"), own = split === -1 ? argv.slice(1) : argv.slice(1, split), launcher = split === -1 ? [] : argv.slice(split + 1);
  const result = guard({ stack: own.includes("--stack"), args: launcher });
  const say = (kind: string, check: Check) => console.error([`Layaview guard: ${kind}: ${check.title}`, `  ${check.detail}`, ...(check.fix ? [`  fix: ${check.fix}`] : [])].join("\n"));
  for (const check of result.warnings) say("warning", check);
  for (const check of result.blocks) say("refusing to start", check);
  if (!result.ok) console.error("Layaview guard: run `npm run doctor` for the full diagnosis.");
  process.exit(result.ok ? 0 : 1);
}

const { values } = parseArgs({ args: argv, options: { apply: { type: "boolean" }, install: { type: "boolean" }, json: { type: "boolean" }, dir: { type: "string" } } });
const options = { ...(values.dir ? { dir: values.dir } : {}), install: Boolean(values.install) };
if (!values.apply) {
  const report = await doctor(options), plan = planShots(report, options);
  if (values.json) console.log(JSON.stringify({ applied: false, plan, report }, null, 2));
  else {
    console.log(plan.length ? "Layaview shots: what --apply would do (nothing changed yet)\n" : "Layaview shots: nothing to fix.");
    for (const action of plan) console.log(`${action.status.toUpperCase().padEnd(7)}  ${action.title}${action.command ? `\n         ${action.command}` : ""}`);
    if (plan.some((action) => action.status === "planned" || action.id === "install")) console.log("\nRun with --apply to fix" + (plan.some((action) => action.id === "install") && !values.install ? " (add --install to set up ./.venv)." : "."));
  }
  process.exitCode = report.ok ? 0 : 1;
} else {
  const result = await shots(options);
  if (values.json) console.log(JSON.stringify({ applied: true, ...result }, null, 2));
  else {
    for (const action of result.actions) console.log(`${action.status.toUpperCase().padEnd(7)}  ${action.title}${action.command && action.status !== "applied" ? `\n         ${action.command}` : ""}${action.detail && action.status === "failed" ? `\n         ${action.detail}` : ""}`);
    if (!result.actions.length) console.log("Layaview shots: nothing to fix.");
    console.log(`\nAfter: ${result.after.summary.fail} fail, ${result.after.summary.warn} warn, ${result.after.summary.pass} pass`);
  }
  process.exitCode = result.after.ok ? 0 : 1;
}
