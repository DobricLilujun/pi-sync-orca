// What two pi processes on one session file actually do, measured against pi's own
// SessionManager — no mocks, no model, no network.
//
//   node scripts/repro-double-writer.mjs
//
// This is the harm `pi-sync-orca` exists to prevent, and the reason its guard
// refuses writes to a session another process holds. It opens one session file
// twice — the shape of a Pi Web window and an Orca run both pointed at the same
// `.jsonl`, or two `pi -c` runs in one directory — and appends from each.
//
// The truncation case is not reproduced here, because the window sits inside
// `SessionManager.open()`: `_loadEntries()` reads the file, and if the entries need
// migrating, `_rewriteFile()` opens the same path with "w" and writes out what this
// process read. A second process that appended in between is then gone, not
// branched. In pi 1.8.0's `dist/core/session-manager.js` that is line 776
// (`openSync(this.sessionFile, "w")`), reached from line 745. It was reported with
// the same reading in https://github.com/earendil-works/pi/issues/12266.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-orca-double-"));
const sessionsDir = path.join(dir, "sessions");
const cwd = dir;

function message(text) {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function summarize(file, label) {
  const reopened = SessionManager.open(file);
  const entries = reopened.getEntries();
  const roots = reopened.getTree();
  const byParent = new Map();
  for (const entry of entries) {
    const key = entry.parentId ?? "null";
    byParent.set(key, (byParent.get(key) ?? []).concat(entry));
  }
  const forks = [...byParent.entries()].filter(([, kids]) => kids.length > 1);
  const leaf = reopened.getLeafEntry();
  const textOf = (entry) => {
    if (!entry) return "?";
    const content = entry.message?.content;
    const first = Array.isArray(content) ? content.find((block) => block.type === "text") : undefined;
    return first && typeof first.text === "string" ? first.text : String(entry.type);
  };
  const branch = reopened.getBranch();
  console.log(`\n${label}`);
  console.log(`  entries in file : ${entries.length}`);
  console.log(`  roots           : ${roots.length}`);
  console.log(`  fork points     : ${forks.length}${forks.length === 0 ? "" : `  (${forks.map(([, kids]) => kids.length).join(", ")} children each)`}`);
  console.log(`  resume lands on : ${branch.length} entr(s), ending at ${textOf(leaf)}`);
  console.log(`  visible branch  : ${branch.map((entry) => textOf(entry).slice(0, 14)).join(" -> ")}`);
  const lost = entries.filter((entry) => !branch.some((kept) => kept.id === entry.id));
  console.log(`  not on it       : ${lost.length} (${lost.map((entry) => textOf(entry).slice(0, 14)).join(", ")})`);
  return { entries: entries.length, forks: forks.length, offBranch: lost.length };
}

try {
  // One session, seeded by a first run.
  const seed = SessionManager.create(cwd, sessionsDir);
  const file = seed.getSessionFile();
  seed.appendMessage(message("seed"));
  console.log(`one session file: ${path.basename(file)}`);

  // Two processes open it. Each keeps its own leaf from the moment it loaded.
  const a = SessionManager.open(file);
  const b = SessionManager.open(file);

  a.appendMessage(message("A1 from run A"));
  b.appendMessage(message("B1 from run B"));
  a.appendMessage(message("A2 from run A"));
  b.appendMessage(message("B2 from run B"));

  const after = summarize(file, "after both runs appended, reopening the file");
  const ok = after.forks > 0 && after.offBranch > 0;
  console.log(
    ok
      ? `\nCONFIRMED: the file forked, and ${after.offBranch} entr(s) sit on a branch the next resume does not show. Neither run was told the other exists.`
      : `\nNot reproduced here: no fork appeared, so pi's behaviour differs from what this script expects.`,
  );
  process.exitCode = ok ? 0 : 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
