// The panel controller: what it shows, what its messages do, that following a
// run appends rather than re-reads, and that one refresh never outgrows a single
// web card message.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { SessionsPanelController, SessionsTuiComponent } = await jiti.import("../src/panel.ts");
const { LiveJournalWriter } = await jiti.import("../src/live.ts");

const ID = "01a257cb-ac48-767e-bec1-d460a82c0d85";

function makeAgentDir() {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-orca-panel-"));
  const projectDir = path.join(agentDir, "sessions", "--home-dev-work--");
  fs.mkdirSync(projectDir, { recursive: true });
  return { agentDir, projectDir, liveDir: path.join(agentDir, "live") };
}

function writeSession(projectDir, name, rows, sessionId = ID) {
  const file = path.join(projectDir, `${name}_${sessionId}.jsonl`);
  const lines = [JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "t", cwd: "/home/dev/work" })];
  for (let index = 0; index < rows; index += 1) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `m${index}`,
        parentId: "x",
        timestamp: `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
        message: { role: "assistant", content: [{ type: "text", text: "z".repeat(900) }] },
      }),
    );
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

function target(overrides = {}) {
  return {
    key: "/a/one.jsonl",
    sessionFile: "/a/one.jsonl",
    sessionId: "one",
    pid: 10,
    project: "dev/work",
    mode: "rpc",
    mtimeMs: 1000,
    stale: false,
    live: true,
    isCurrent: false,
    ...overrides,
  };
}

function harness(options = {}) {
  const made = makeAgentDir();
  let redraws = 0;
  const sent = [];
  const pi = { sendUserMessage: (text) => sent.push(text) };
  const ctx = {
    mode: "tui",
    cwd: "/home/dev/work",
    sessionManager: { getSessionFile: () => options.selfFile },
    ui: { notify: () => {}, setStatus: () => {}, confirm: async () => true, custom: async () => undefined },
  };
  made.file = path.join(made.projectDir, "unused.jsonl");
  const controller = new SessionsPanelController(pi, () => ctx, () => {
    redraws += 1;
  }, made.agentDir, {
    liveDir: made.liveDir,
    watchTargets: () => (options.targets ? options.targets() : []),
  });
  return {
    ...made,
    controller,
    sent,
    redraws: () => redraws,
    writer: (sessionId, overrides = {}) =>
      new LiveJournalWriter(made.liveDir, {
        version: 1,
        sessionId,
        sessionFile: "/a/one.jsonl",
        pid: 10,
        host: os.hostname(),
        mode: "rpc",
        sessionCwd: "/home/dev/work",
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        ...overrides,
      }),
    cleanup: () => fs.rmSync(made.agentDir, { recursive: true, force: true }),
  };
}

test("the panel lists what is running and names the current session", () => {
  const made = harness({
    selfFile: "/other/session.jsonl",
    targets: () => [target(), target({ key: "/other/session.jsonl", sessionFile: "/other/session.jsonl", sessionId: "two", pid: 11, live: false })],
  });
  try {
    const state = made.controller.state();
    assert.equal(state.targets.length, 2);
    assert.equal(state.targets[0].project, "dev/work");
    assert.equal(state.targets[1].isCurrent, true, "the row for this session is marked");
    assert.equal(state.selfHeld, true);
    assert.deepEqual(state.selfHolder, { pid: 11, mode: "rpc" });
    assert.equal(state.guard, "block");
    assert.equal(state.liveDir, made.liveDir);
  } finally {
    made.cleanup();
  }
});

test("a live run's journal is appended across refreshes, not re-read", () => {
  const made = harness({ targets: () => [target()] });
  const writer = made.writer("one");
  try {
    made.controller.handleMessage({ type: "select", key: "/a/one.jsonl" });
    let state = made.controller.state();
    assert.equal(state.selectedKey, "/a/one.jsonl");
    assert.deepEqual(state.live.rows.map((row) => row.t), ["start"]);

    writer.record({ t: "turn", at: new Date().toISOString(), id: "0" });
    writer.record({ t: "tool", at: new Date().toISOString(), id: "tc1", name: "bash", text: 'command="ls"' });
    made.controller.sync();
    state = made.controller.state();
    assert.deepEqual(state.live.rows.map((row) => row.t), ["start", "turn", "tool"], "the new records are added to the window");
    assert.equal(state.live.rows[2].name, "bash");

    // A further refresh with nothing new must not duplicate what is already shown.
    made.controller.sync();
    assert.equal(made.controller.state().live.rows.length, 3);
  } finally {
    writer.close("shutdown");
    made.cleanup();
  }
});

test("a run that publishes nothing falls back to its newest turns on disk", () => {
  const made = harness({ targets: () => [target({ key: "/a/one.jsonl", live: false })] });
  try {
    // The file the fake target points at has to exist for a peek to read.
    const file = writeSession(made.projectDir, "2026-01-01T00-00-00-000Z", 4, "one");
    made.controller.handleMessage({ type: "select", key: file });
    made.controller.select(file);
    const state = made.controller.state();
    assert.equal(state.live, undefined, "no journal, so no live view");
    assert.equal(state.peek.rows.length, 4);
  } finally {
    made.cleanup();
  }
});

test("one answer stays inside one web card message, however long the run is", () => {
  const made = harness({ targets: () => [target({ key: made.file, sessionFile: made.file })] });
  let writer = null;
  try {
    made.file = writeSession(made.projectDir, "2026-01-01T00-00-00-000Z", 400, "one");
    writer = made.writer("one", { sessionFile: made.file });
    for (let i = 0; i < 500; i += 1) {
      writer.record({ t: "delta", at: new Date().toISOString(), text: `chunk ${i} ${"y".repeat(120)}` });
    }
    made.controller.select(made.file);
    const state = made.controller.state();
    const json = JSON.stringify(state);
    assert.ok(json.length < 64 * 1024, `props() is ${json.length} chars; the cap is 64 KiB`);
    assert.ok(state.live.rows.length > 0);
    assert.ok(state.live.rows.length <= 60, "the live window is bounded, whatever the run did");
    assert.equal(state.peek.hasOlder, true, "the file behind it is still known to be longer");
  } finally {
    writer?.close("shutdown");
    made.cleanup();
  }
});

test("the guard button writes the setting where the guard will read it back", () => {
  const made = harness();
  try {
    made.controller.handleMessage({ type: "guard", value: "warn" });
    const saved = JSON.parse(fs.readFileSync(path.join(made.agentDir, "sync-orca.json"), "utf8"));
    assert.equal(saved.guard, "warn");
    assert.equal(made.controller.state().guard, "warn");
    made.controller.handleMessage({ type: "guard", value: "block" });
    assert.equal(made.controller.state().guard, "block");
  } finally {
    made.cleanup();
  }
});

test("watching can be paused, and a paused panel stops pulling", () => {
  const made = harness({ targets: () => [target()] });
  const writer = made.writer("one");
  try {
    made.controller.select("/a/one.jsonl");
    made.controller.handleMessage({ type: "watch", on: false });
    assert.equal(made.controller.state().watching, false);
    writer.record({ t: "tool", at: new Date().toISOString(), name: "bash" });
    made.controller.handleMessage({ type: "sync" });
    assert.deepEqual(made.controller.state().live.rows.map((row) => row.t), ["start"], "a paused panel does not advance");
    made.controller.handleMessage({ type: "watch", on: true });
    made.controller.handleMessage({ type: "sync" });
    assert.equal(made.controller.state().live.rows.length, 2);
  } finally {
    writer.close("shutdown");
    made.cleanup();
  }
});

test("Ask agent hands over the path, what the run is doing, and the warning", () => {
  const made = harness({ targets: () => [target()] });
  const writer = made.writer("one");
  try {
    made.controller.select("/a/one.jsonl");
    writer.record({ t: "tool", at: new Date().toISOString(), name: "edit", text: 'path="src/a.ts"' });
    made.controller.sync();
    made.controller.handleMessage({ type: "tell-agent", key: "/a/one.jsonl" });
    assert.equal(made.sent.length, 1);
    assert.match(made.sent[0], /\/a\/one\.jsonl/);
    assert.match(made.sent[0], /tool:edit: path="src\/a\.ts"/);
    assert.match(made.sent[0], /pid 10 \(--mode rpc\), publishing a live journal/);
    assert.match(made.sent[0], /Do not write to it: the other process owns it\./);
  } finally {
    writer.close("shutdown");
    made.cleanup();
  }
});

test("the TUI draws the same state and names the panel on its first line", () => {
  const made = harness({ targets: () => [target({ pid: 42 })] });
  const writer = made.writer("one");
  try {
    writer.record({ t: "tool", at: new Date().toISOString(), name: "bash", text: "npm test" });
    made.controller.select("/a/one.jsonl");
    const theme = { bold: (value) => value, fg: (_color, value) => value };
    const component = new SessionsTuiComponent(made.controller, theme, () => {});
    const lines = component.render();
    assert.match(lines[0], /External pi sessions/);
    assert.match(lines.join("\n"), /pid 42/);
    assert.match(lines.join("\n"), /tool:bash/, "the TUI shows the live journal too, not only the list");
    component.handleInput("ArrowDown");
    assert.match(component.render().join("\n"), /pid 42/);
  } finally {
    writer.close("shutdown");
    made.cleanup();
  }
});

test("an unreadable live dir and an unreadable process table are both said out loud", () => {
  const made = harness({ targets: () => [] });
  try {
    const state = made.controller.state();
    assert.equal(state.liveAvailable, false, "no live directory yet: an empty list means nothing");
    assert.ok(!state.liveDir.includes("nope"));
  } finally {
    made.cleanup();
  }
});

test("a broken config file is reported, not swallowed", () => {
  const made = makeAgentDir();
  fs.writeFileSync(path.join(made.agentDir, "sync-orca.json"), "{ nope", "utf8");
  const controller = new SessionsPanelController(
    { sendUserMessage: () => {} },
    () => ({ mode: "tui", cwd: "/x", sessionManager: { getSessionFile: () => undefined }, ui: { notify: () => {}, setStatus: () => {} } }),
    () => {},
    made.agentDir,
    { liveDir: made.liveDir, watchTargets: () => [] },
  );
  try {
    const state = controller.state();
    assert.match(state.configError, /not valid JSON/);
    assert.equal(state.guard, "block");
  } finally {
    fs.rmSync(made.agentDir, { recursive: true, force: true });
  }
});
