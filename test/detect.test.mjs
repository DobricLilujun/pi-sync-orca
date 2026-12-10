// The detection core: which argv names a held session, and what a scan does
// with a process table it is handed.

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import test from "node:test";
import path from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  clearScanCache,
  defaultSessionsDir,
  extractSessionFileFromArgv,
  extractSessionIdFromFilePath,
  findHoldForSession,
  getExternalSessionHolds,
  looksLikePiInvocation,
  parseProcCmdline,
  readSessionFlags,
  scanProcsForExternalSessions,
} = await jiti.import("../src/detect.ts");

const SESSIONS = "/home/dev/.pi/agent/sessions";
const PROJECT_DIR = path.join(SESSIONS, "--home-dev-work--");
const FILE_A = path.join(PROJECT_DIR, "2026-12-08T22-34-55-432Z_01a257cb-ac48-767e-bec1-d460a82c0d85.jsonl");
const FILE_B = path.join(PROJECT_DIR, "2026-11-01T09-00-00-000Z_11111111-2222-3333-4444-555555555555.jsonl");
const ORCA_ID = "01a257cb-ac48-767e-bec1-d460a82c0d85";

test("parseProcCmdline splits NUL-delimited argv and keeps an empty argument", () => {
  assert.deepEqual(parseProcCmdline("/usr/bin/pi\u0000--mode\u0000rpc\u0000"), ["/usr/bin/pi", "--mode", "rpc"]);
  assert.deepEqual(parseProcCmdline(Buffer.from("pi\u0000\u0000-x\u0000", "utf8")), ["pi", "", "-x"]);
  assert.deepEqual(parseProcCmdline(""), []);
});

test("readSessionFlags reads pi's session flags in both value forms", () => {
  assert.deepEqual(readSessionFlags(["pi", "--mode", "rpc", "--session", FILE_A]), {
    session: FILE_A,
    mode: "rpc",
    noSession: false,
  });
  assert.deepEqual(readSessionFlags(["pi", `--session=${FILE_B}`, "--session-dir", "/tmp/sessions"]), {
    session: FILE_B,
    sessionDir: "/tmp/sessions",
    noSession: false,
  });
  assert.deepEqual(readSessionFlags(["pi", "--no-session", "--mode", "text"]), { mode: "text", noSession: true });
});

test("looksLikePiInvocation finds pi past a wrapper's own argv[0]", () => {
  assert.equal(looksLikePiInvocation(["/home/dev/.local/bin/pi", "--mode", "rpc"]), true);
  assert.equal(
    looksLikePiInvocation(["/opt/orca/bin/orca-provider-exec", "--", "/home/dev/.local/bin/pi", "--mode", "rpc"]),
    true,
  );
  assert.equal(looksLikePiInvocation(["bun", "/usr/local/lib/pi/cli.js", "--session", FILE_A]), true);
  assert.equal(looksLikePiInvocation(["node", "server.js", "--session", FILE_A]), false);
  assert.equal(looksLikePiInvocation(["pip", "install", "--session", FILE_A]), false);
});

test("extractSessionFileFromArgv accepts only paths strictly inside a sessions directory", () => {
  assert.equal(extractSessionFileFromArgv(["pi", "--session", FILE_A], [SESSIONS]), FILE_A);
  // Outside every known sessions directory: not ours to claim.
  assert.equal(extractSessionFileFromArgv(["pi", "--session", "/tmp/other/run.jsonl"], [SESSIONS]), undefined);
  // Not a session file.
  assert.equal(extractSessionFileFromArgv(["pi", "--session", path.join(SESSIONS, "notes.txt")], [SESSIONS]), undefined);
  // A directory is not a file.
  assert.equal(extractSessionFileFromArgv(["pi", "--session", PROJECT_DIR], [SESSIONS]), undefined);
  // `--no-session` opts out of session files entirely.
  assert.equal(extractSessionFileFromArgv(["pi", "--no-session", "--session", FILE_A], [SESSIONS]), undefined);
  // No session flag at all.
  assert.equal(extractSessionFileFromArgv(["pi", "-c"], [SESSIONS]), undefined);
});

test("a relative --session resolves against the process's own cwd, not this one", () => {
  const relative = path.relative("/home/dev/other-cwd", FILE_A);
  assert.equal(
    extractSessionFileFromArgv(["pi", "--session", relative], [SESSIONS], "/home/dev/other-cwd"),
    FILE_A,
  );
  // The same relative path read against this process's cwd would land nowhere:
  // without a readable /proc/<pid>/cwd the honest answer is "unknown".
  assert.equal(extractSessionFileFromArgv(["pi", "--session", relative], [SESSIONS]), undefined);
});

test("--session-id resolves to the newest matching file under a sessions directory", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-sync-orca-scan-"));
  try {
    const project = path.join(dir, "--home-dev-work--");
    await fs.mkdir(project, { recursive: true });
    const older = path.join(project, `2026-01-01T00-00-00-000Z_${ORCA_ID}.jsonl`);
    const newer = path.join(project, `2026-06-06T06-06-06-000Z_${ORCA_ID}.jsonl`);
    await fs.writeFile(older, "{}");
    await fs.writeFile(newer, "{}");
    await fs.utimes(older, new Date(1000), new Date(1000));
    await fs.utimes(newer, new Date(9000), new Date(9000));
    assert.equal(extractSessionFileFromArgv(["pi", "--session-id", ORCA_ID], [dir]), newer);
    // An id with no file is unknown, not guessed.
    assert.equal(extractSessionFileFromArgv(["pi", "--session-id", "99999999-2222-3333-4444-555555555555"], [dir]), undefined);
    // Not an id at all.
    assert.equal(extractSessionFileFromArgv(["pi", "--session-id", "latest"], [dir]), undefined);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("--session also accepts an id, whole or partial, the way pi does", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-sync-orca-id-"));
  try {
    const project = path.join(dir, "--home-dev-work--");
    await fs.mkdir(project, { recursive: true });
    const file = path.join(project, `2026-06-06T06-06-06-000Z_${ORCA_ID}.jsonl`);
    await fs.writeFile(file, "{}");
    assert.equal(extractSessionFileFromArgv(["pi", "--session", ORCA_ID], [dir]), file);
    // A hand-typed prefix of the id, which is how people actually open a run.
    assert.equal(extractSessionFileFromArgv(["pi", "--session", "01a257cb"], [dir]), file);
    // An id that matches nothing is unknown, not guessed.
    assert.equal(extractSessionFileFromArgv(["pi", "--session", "zzzz"], [dir]), undefined);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("extractSessionIdFromFilePath reads pi's file name and falls back to the header", () => {
  assert.equal(extractSessionIdFromFilePath(FILE_A), ORCA_ID);
  const header = JSON.stringify({ type: "session", version: 3, id: ORCA_ID, timestamp: "x", cwd: "/x" });
  assert.equal(extractSessionIdFromFilePath("/somewhere/hand-named.jsonl", () => header), ORCA_ID);
  // A corrupt header leaves the stem, so the hold still names something usable.
  assert.equal(extractSessionIdFromFilePath("/somewhere/hand-named.jsonl", () => "{ not json"), "hand-named");
});

test("scanProcsForExternalSessions maps an Orca launcher and its pi to one hold", () => {
  const procs = [
    {
      pid: 100,
      cmdline: [
        "/opt/orca/bin/orca-provider-exec",
        "--",
        "/home/dev/.local/bin/pi",
        "--mode",
        "rpc",
        "--session",
        FILE_A,
      ],
      cwd: "/home/dev/work",
    },
    { pid: 101, cmdline: ["/home/dev/.local/bin/pi", "--mode", "rpc", "--session", FILE_A], cwd: "/home/dev/work" },
    { pid: 102, cmdline: ["/home/dev/.local/bin/pi", "--session", FILE_B], cwd: "/home/dev/work" },
    // This process, and a non-pi process with a look-alike flag, are both ignored.
    { pid: 7, cmdline: ["/home/dev/.local/bin/pi", "--session", FILE_A], cwd: "/home/dev/work" },
    { pid: 103, cmdline: ["/usr/bin/node", "worker.js", "--session", FILE_B], cwd: "/home/dev/work" },
    // An unrelated pi with no session flag holds nothing.
    { pid: 104, cmdline: ["/home/dev/.local/bin/pi", "--no-session", "hello"], cwd: "/tmp" },
  ];
  const holds = scanProcsForExternalSessions(procs, { sessionsDirs: [SESSIONS], selfPid: 7 });
  assert.equal(holds.length, 2);
  const a = holds.find((hold) => hold.sessionId === ORCA_ID);
  assert.ok(a);
  // The wrapper and pi share one entry, and the lower pid wins.
  assert.equal(a.pid, 100);
  assert.equal(a.mode, "rpc");
  assert.equal(a.processCwd, "/home/dev/work");
  assert.ok(!a.argv.includes("--session"));
  assert.equal(findHoldForSession(holds, FILE_B)?.sessionId, "11111111-2222-3333-4444-555555555555");
  assert.equal(findHoldForSession(holds, undefined), undefined);
  assert.equal(findHoldForSession(holds, "/nowhere/x.jsonl"), undefined);
});

test("a scan returns nothing where there is no readable process table", () => {
  clearScanCache();
  const holds = getExternalSessionHolds({
    sessionsDirs: [SESSIONS],
    selfPid: 1,
    readProcs: () => {
      throw new Error("EACCES /proc");
    },
    now: () => 1_000,
  });
  assert.deepEqual(holds, []);
  assert.equal(defaultSessionsDir("/home/dev/.pi/agent"), path.join("/home/dev/.pi/agent", "sessions"));
});

test("the scan cache is reused inside its ttl and replaced outside it", () => {
  clearScanCache();
  let reads = 0;
  const clock = { at: 5_000 };
  const options = {
    sessionsDirs: [SESSIONS],
    selfPid: 1,
    ttlMs: 1_500,
    now: () => clock.at,
    readProcs: () => {
      reads += 1;
      return reads === 1
        ? [{ pid: 10, cmdline: ["/usr/bin/pi", "--session", FILE_A], cwd: "/home/dev/work" }]
        : [];
    },
  };
  assert.equal(getExternalSessionHolds(options).length, 1);
  clock.at = 5_400;
  assert.equal(getExternalSessionHolds(options).length, 1);
  assert.equal(reads, 1);
  clock.at = 6_600;
  assert.equal(getExternalSessionHolds(options).length, 0);
  assert.equal(reads, 2);
});
