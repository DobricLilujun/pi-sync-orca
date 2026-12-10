// A manual check against the machine you are on: what does the scan see right
// now? Run `node scripts/live-check.mjs`. It loads nothing from pi except the
// agent directory, writes nothing, and prints one line per held session.

import fs from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { defaultSessionsDir, getExternalSessionHolds } = await jiti.import("../src/detect.ts");
const { peekSession } = await jiti.import("../src/transcript.ts");

const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(process.env.HOME ?? "", ".pi", "agent");
const sessionsDirs = [defaultSessionsDir(agentDir)];
console.log(`agent dir   ${agentDir}`);
console.log(`sessions    ${sessionsDirs.join(", ")}`);
console.log(`/proc       ${fs.existsSync("/proc") ? "readable" : "not present here"}`);

const holds = getExternalSessionHolds({ sessionsDirs, selfPid: process.pid, force: true });
if (holds.length === 0) {
  console.log("\nno pi process outside this script holds a session file.");
  process.exit(0);
}
console.log(`\n${holds.length} held session(s):`);
for (const hold of holds) {
  const peek = peekSession(hold.sessionFile, { rowLimit: 3 });
  console.log(`\n  pid ${hold.pid}${hold.mode ? ` (--mode ${hold.mode})` : ""}  ${hold.sessionFile}`);
  if (hold.processCwd) console.log(`    cwd ${hold.processCwd}`);
  if (peek.model) console.log(`    model ${peek.model}`);
  for (const row of peek.rows) {
    console.log(`    ${row.kind}${row.toolName ? `:${row.toolName}` : ""}: ${row.text.replace(/\s+/g, " ").slice(0, 120)}`);
  }
}
