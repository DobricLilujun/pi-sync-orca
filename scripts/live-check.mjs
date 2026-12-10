// A manual check against the machine you are on: what can this package see right
// now? Run `node scripts/live-check.mjs`. It writes nothing, loads nothing from
// pi except the agent directory, and prints one block per pi run it can find —
// by its own claim first, by its command line second.

import fs from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { defaultSessionsDir, getExternalSessionHolds } = await jiti.import("../src/detect.ts");
const { liveDirFor, readLiveLocks, tailJournal, describeLock } = await jiti.import("../src/live.ts");
const { peekSession } = await jiti.import("../src/transcript.ts");

const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(process.env.HOME ?? "", ".pi", "agent");
const liveDir = liveDirFor(agentDir);
console.log(`agent dir   ${agentDir}`);
console.log(`live        ${liveDir} (${fs.existsSync(liveDir) ? "readable" : "not there yet"})`);
console.log(`/proc       ${fs.existsSync("/proc") ? "readable" : "not present here"}`);

const locks = readLiveLocks(liveDir, { force: true });
const found = new Set(locks.map((entry) => path.resolve(entry.lock.sessionFile)));
const holds = getExternalSessionHolds({ sessionsDirs: [defaultSessionsDir(agentDir)], selfPid: process.pid, force: true });
const argvOnly = holds.filter((hold) => !found.has(path.resolve(hold.sessionFile)));

const total = locks.length + argvOnly.length;
if (total === 0) {
  console.log("\nnothing found: no pi run here publishes a claim, and no command line names a session.");
  console.log("A pi run without this package installed is only visible while its argv carries --session.");
  process.exit(0);
}

console.log(`\n${total} pi run(s) outside this one:`);

for (const entry of locks) {
  const claim = entry.stale ? "stale" : "live";
  console.log(`\n  pid ${entry.lock.pid}${entry.lock.mode ? ` (--mode ${entry.lock.mode})` : ""}  [${claim}]  ${describeLock(entry.lock)}`);
  console.log(`    file     ${entry.lock.sessionFile}`);
  console.log(`    claim    ${entry.ageMs < 1000 ? "beat now" : `beat ${Math.round(entry.ageMs / 1000)}s ago`}${entry.lock.model ? ` · ${entry.lock.model}` : ""}${entry.lock.collision ? " · CLAIMED TWICE" : ""}`);
  if (entry.lock.host) console.log(`    host     ${entry.lock.host}`);
  const tail = tailJournal(liveDir, entry.lock.sessionId, { offset: 0 }, { maxBytes: 16 * 1024 });
  if (tail.records.length === 0) {
    console.log("    journal  (empty)");
    continue;
  }
  console.log(`    journal  ${tail.records.length} record(s)${tail.truncated ? ", older dropped" : ""}`);
  for (const rec of tail.records.slice(-12)) {
    const label = rec.name ? `${rec.t}:${rec.name}` : rec.t;
    console.log(`      ${label.padEnd(18)} ${(rec.text ?? "").replace(/\s+/g, " ").slice(0, 140)}`);
  }
}

for (const hold of argvOnly) {
  console.log(`\n  pid ${hold.pid}${hold.mode ? ` (--mode ${hold.mode})` : ""}  [argv]  ${hold.sessionFile}`);
  if (hold.processCwd) console.log(`    cwd ${hold.processCwd}`);
  const peek = peekSession(hold.sessionFile, { rowLimit: 3 });
  if (peek.model) console.log(`    model ${peek.model}`);
  for (const row of peek.rows) {
    console.log(`    ${row.kind}${row.toolName ? `:${row.toolName}` : ""}: ${row.text.replace(/\s+/g, " ").slice(0, 120)}`);
  }
  console.log("    (found by its command line: that pi runs without this package, so it publishes nothing)");
}
