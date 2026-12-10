// The live layer: a running pi says what it holds and what it is doing, and any
// other process reads it. These tests use a scratch agent dir and fake pids —
// what matters is the contract between the two files, not who wrote them.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const live = await jiti.import("../src/live.ts");

function scratchDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sync-orca-live-"));
}

function lockOf(overrides = {}) {
  const startedAt = new Date().toISOString();
  return {
    version: 1,
    sessionId: "sess-1",
    sessionFile: "/sessions/project/2026-12-10T00-00-00-000Z_sess-1.jsonl",
    pid: process.pid,
    host: os.hostname(),
    mode: "rpc",
    processCwd: "/home/dev/work",
    sessionCwd: "/home/dev/work",
    startedAt,
    heartbeatAt: startedAt,
    ...overrides,
  };
}

test("a running pi leaves a lock another process can read", () => {
  const dir = scratchDir();
  try {
    const writer = new live.LiveJournalWriter(dir, lockOf());
    const entry = live.readLock(dir, "sess-1");
    assert.ok(entry, "the lock must be readable");
    assert.equal(entry.lock.pid, process.pid, "the writer's own pid is on the lock");
    assert.equal(entry.lock.mode, "rpc");
    assert.equal(entry.stale, false, "a fresh lock is a live claim");
    assert.deepEqual(live.readLiveLocks(dir).map((item) => item.lock.pid), [process.pid]);
    writer.close("shutdown");
    assert.equal(live.readLock(dir, "sess-1"), undefined, "a clean exit removes the claim");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock whose heartbeat went quiet is reported stale, not live", () => {
  const dir = scratchDir();
  try {
    const writer = new live.LiveJournalWriter(dir, lockOf());
    const old = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(
      path.join(dir, "sess-1.lock.json"),
      JSON.stringify({ ...lockOf(), heartbeatAt: old }),
      "utf8",
    );
    const entry = live.readLock(dir, "sess-1");
    assert.ok(entry);
    assert.equal(entry.stale, true, "a dead run must not look alive forever");
    assert.ok(entry.ageMs > 50_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the journal is appended one record per event and tailed from a cursor", () => {
  const dir = scratchDir();
  try {
    const writer = new live.LiveJournalWriter(dir, lockOf());
    writer.record({ t: "turn", at: new Date().toISOString(), id: "0" });
    writer.record({ t: "tool", at: new Date().toISOString(), id: "tc1", name: "bash", text: 'command="ls"' });
    writer.record({ t: "result", at: new Date().toISOString(), id: "tc1", name: "bash", ok: true, text: "README.md" });

    const first = live.tailJournal(dir, "sess-1", { offset: 0 });
    assert.deepEqual(first.records.map((rec) => rec.t), ["start", "turn", "tool", "result"]);
    assert.equal(first.records[2].name, "bash");
    assert.equal(first.rotated, false);

    // A second tail from the cursor carries only what came after.
    writer.record({ t: "settled", at: new Date().toISOString() });
    const second = live.tailJournal(dir, "sess-1", first.cursor);
    assert.deepEqual(second.records.map((rec) => rec.t), ["settled"]);

    // A record still being written is not shown half.
    fs.appendFileSync(path.join(dir, "sess-1.ndjson"), '{"t":"tool","at":"x","name":"re', "utf8");
    const third = live.tailJournal(dir, "sess-1", second.cursor);
    assert.deepEqual(third.records, [], "a partial line is left for the next read");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a reader that fell behind is told the journal rotated", () => {
  const dir = scratchDir();
  try {
    const writer = new live.LiveJournalWriter(dir, lockOf(), { maxJournalBytes: 400 });
    for (let i = 0; i < 40; i += 1) writer.record({ t: "delta", at: new Date().toISOString(), text: `chunk ${i} keeps the line long enough to matter` });
    const tail = live.tailJournal(dir, "sess-1", { offset: 100_000 }, { maxBytes: 120 });
    assert.equal(tail.rotated, true, "the reader's offset is past the end: the journal shrank");
    assert.ok(tail.records.length > 0, "reading restarts from a bounded tail instead of failing");
    assert.ok(tail.truncated, "and says records were skipped");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a second claim on the same session file is recorded, not hidden", () => {
  const dir = scratchDir();
  try {
    const first = new live.LiveJournalWriter(dir, lockOf({ pid: 111 }));
    const second = new live.LiveJournalWriter(dir, lockOf({ pid: 222 }));
    assert.equal(second.lock.collision, true, "the second writer knows it is a collision");
    const entry = live.readLock(dir, "sess-1");
    assert.equal(entry.lock.pid, 222, "the newest claim wins the lock file");
    const notes = live.tailJournal(dir, "sess-1", { offset: 0 }).records.filter((rec) => rec.t === "note");
    assert.match(notes[0].text ?? "", /already claims/);
    first.close("superseded");
    second.close("shutdown");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock left behind by a process that is gone reads as stale", () => {
  const dir = scratchDir();
  try {
    // A pid no one can signal: the crash case, where the heartbeat is fresh but
    // the run is over.
    fs.writeFileSync(
      path.join(dir, "gone.lock.json"),
      JSON.stringify({ ...lockOf({ pid: 2_147_483_646 }), sessionId: "gone" }),
      "utf8",
    );
    const entry = live.readLock(dir, "gone");
    assert.ok(entry, "the lock is still readable");
    assert.equal(entry.stale, true, "but it is not a live claim");
    assert.equal(live.processAlive(process.pid), true, "our own pid is alive");
    assert.equal(live.processAlive(2_147_483_646), false);
    assert.equal(live.processAlive(-1), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the lock on a session file is found by the file, not by the id", () => {
  const dir = scratchDir();
  try {
    const writer = new live.LiveJournalWriter(dir, lockOf({ sessionFile: "/sessions/project/a_sess-9.jsonl", sessionId: "sess-9" }));
    const found = live.readLockForSession(dir, "/sessions/project/a_sess-9.jsonl");
    assert.ok(found);
    assert.equal(found.lock.pid, process.pid);
    assert.equal(live.readLockForSession(dir, "/sessions/project/other.jsonl"), undefined);
    assert.equal(live.readLockForSession(dir, undefined), undefined);
    writer.close("shutdown");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock from another machine is not treated as a run on this one", () => {
  const entry = { ...lockOf(), host: "somewhere-else" };
  assert.equal(live.lockIsLocal(lockOf()), true, "a same-host lock is local");
  assert.equal(live.lockIsLocal({ ...lockOf(), host: undefined }), true, "no host recorded: assume local");
  assert.equal(live.lockIsLocal(entry), false);
});

test("records carry text the watcher can read, not the whole payload", () => {
  const long = "x".repeat(900);
  const writerDir = scratchDir();
  try {
    const writer = new live.LiveJournalWriter(writerDir, lockOf());
    writer.record({ t: "assistant", at: new Date().toISOString(), text: long });
    const records = live.tailJournal(writerDir, "sess-1", { offset: 0 }).records;
    const assistant = records.find((rec) => rec.t === "assistant");
    assert.ok((assistant.text ?? "").length < 500, "a record is a summary, bounded");
    assert.ok((assistant.text ?? "").endsWith("…"), "and says it was cut");
    writer.close("shutdown");
  } finally {
    fs.rmSync(writerDir, { recursive: true, force: true });
  }
});

test("arguments and content are flattened into one readable line", () => {
  assert.equal(live.argsToLine({ path: "src/a.ts", offset: 12 }), 'path="src/a.ts", offset=12');
  assert.equal(live.argsToLine({ urls: ["a", "b", "c"] }), "urls[3]");
  assert.equal(live.contentToText([{ type: "text", text: "first" }, { type: "image", mimeType: "image/png" }, { type: "text", text: "second" }]), "first\n[image image/png]\nsecond");
});

test("a label names the project, not the whole path", () => {
  assert.equal(live.describeLock(lockOf({ sessionCwd: "/home/dev/projects/lb-drift" })), "projects/lb-drift");
  assert.equal(live.describeLock(lockOf({ sessionCwd: undefined, processCwd: undefined, sessionFile: "/s/--home-dev-work--/2026-12-10_sess-1.jsonl" })), "home-dev-work");
});

test("a broken lock file is ignored rather than trusted", () => {
  const dir = scratchDir();
  try {
    fs.writeFileSync(path.join(dir, "broken.lock.json"), "{ not json", "utf8");
    fs.writeFileSync(path.join(dir, "partial.lock.json"), JSON.stringify({ pid: 1 }), "utf8");
    assert.deepEqual(live.readLiveLocks(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a live directory that does not exist reads as no runs, and says so", () => {
  const dir = path.join(scratchDir(), "live");
  assert.deepEqual(live.readLiveLocks(dir), []);
  assert.deepEqual(live.tailJournal(dir, "nope", { offset: 0 }).records, []);
});
