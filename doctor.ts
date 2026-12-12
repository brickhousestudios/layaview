// Layaview doctor: diagnose the setup without loading or calling the model. Each check says pass, warn or fail, what
// is wrong and the exact fix. Exits 1 when any check fails.
//   node doctor.ts [--json] [--dir ~/.local/share/layaview] [--port 4777] [--laya-port 4778]
import { parseArgs } from "node:util";
import { doctor, formatReport } from "./src/doctor.ts";

const { values } = parseArgs({ options: { json: { type: "boolean" }, dir: { type: "string" }, port: { type: "string" }, "laya-port": { type: "string" } } });
const report = await doctor({
  ...(values.dir ? { dir: values.dir } : {}),
  ...(values.port ? { port: Number(values.port) } : {}),
  ...(values["laya-port"] ? { layaPort: Number(values["laya-port"]) } : {}),
});
console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
process.exitCode = report.ok ? 0 : 1;
