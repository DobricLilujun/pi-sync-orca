// The panel controller: what it shows, what its messages do, and that one
// refresh never outgrows a single web card message.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { SessionsPanelController, SessionsTuiComponent } = await jiti.import("../src/panel.ts");

const ID = "01a257cb-ac48-767e-bec1-d460a82c0d85";

function makeAgentDir() {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-orca-panel-"));
  const projectDir = path.join(agentDir, "sessions", "--home-dev-work--");
  fs.mkdirSync(projectDir, { recursive: true });
  return { agentDir, projectDir };
}

function writeSession(projectDir, name, rows) {
  const file = path.join(projectDir, `${name}_${ID}.jsonl`);
  const lines = [JSON.stringify({ type: "session", version: 3, id: ID, timestamp: "t", cwd: "/home/dev/work" })];
  for (let index = 0; index < rows; index += 1) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `m${index}`,
        parentId: "x",
        timestamp: `t${index}`,
        message: { role: "assistant", content: [{ type: "text", text: "z".repeat(900) }] },
      }),
    );
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

function harness(options = {}) {
  const { agentDir, projectDir } = makeAgentDir();
  let redraws = 0;
  const sent = [];
  const pi = { sendUserMessage: (text) => sent.push(text) };
  const ctx = {
    mode: "tui",
    cwd: "/home/dev/work",
    sessionManager: { getSessionFile: () => options.selfFile },
    ui: { notify: () => {}, setStatus: () => {}, confirm: async () => true, custom: async () => undefined },
  };
  const controller = new SessionsPanelController(pi, () => ctx, () => { redraws += 1; }, agentDir, options.scan ?? (() => []));
  return { agentDir, projectDir, controller, sent, redraws: () => redraws, cleanup: () => fs.rmSync(agentDir, { recursive: true, force: true }) };
}

test("the panel lists what a scan found, and names the current session", () => {
  const made = harness({
    selfFile: "/other/session.jsonl",
    scan: () => [
      { pid: 10, sessionFile: "/a/one.jsonl", sessionId: "one", processCwd: "/home/dev/work", mode: "rpc", argv: ["pi"] },
      { pid: 11, sessionFile: "/other/session.jsonl", sessionId: "two", argv: ["pi"] },
    ],
  });
  try {
    const state = made.controller.state();
    assert.equal(state.holds.length, 2);
    assert.equal(state.holds.find((hold) => hold.sessionId === "one").project, "dev/work");
    assert.equal(state.holds.find((hold) => hold.sessionId === "two").isCurrent, true);
    assert.equal(state.selfHeld, true);
    assert.deepEqual(state.selfHolder, { pid: 11 });
    assert.equal(state.guard, "block");
  } finally {
    made.cleanup();
  }
});

test("select reads a session's newest turns; clear drops them", () => {
  const made = harness();
  try {
    const file = writeSession(made.projectDir, "2026-01-01T00-00-00-000Z", 5);
    made.controller.handleMessage({ type: "select", sessionFile: file });
    let state = made.controller.state();
    assert.equal(state.selectedFile, file);
    assert.equal(state.peek.rows.length, 5);
    made.controller.handleMessage({ type: "clear" });
    state = made.controller.state();
    assert.equal(state.selectedFile, undefined);
    assert.equal(state.peek, undefined);
  } finally {
    made.cleanup();
  }
});

test("one refresh stays inside one web card message", () => {
  const made = harness();
  try {
    const file = writeSession(made.projectDir, "2026-01-01T00-00-00-000Z", 400);
    made.controller.select(file);
    const state = made.controller.state();
    const json = JSON.stringify(state);
    assert.ok(json.length < 64 * 1024, `props() is ${json.length} chars; the cap is 64 KiB`);
    assert.ok(state.peek.rows.length > 0);
    assert.equal(state.peek.hasOlder, true);
  } finally {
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

test("Ask agent hands over the path and says not to write it", () => {
  const made = harness();
  try {
    const file = writeSession(made.projectDir, "2026-01-01T00-00-00-000Z", 3);
    made.controller.handleMessage({ type: "tell-agent", sessionFile: file });
    assert.equal(made.sent.length, 1);
    assert.match(made.sent[0], new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(made.sent[0], /Do not write to it: the other process owns it\./);
  } finally {
    made.cleanup();
  }
});

test("the TUI draws the same state and names the panel on its first line", () => {
  const made = harness({
    scan: () => [{ pid: 42, sessionFile: "/a/one.jsonl", sessionId: "one", processCwd: "/home/dev/work", mode: "rpc", argv: ["pi"] }],
  });
  try {
    const theme = { bold: (value) => value, fg: (_color, value) => value };
    const component = new SessionsTuiComponent(made.controller, theme, () => {});
    const lines = component.render();
    assert.match(lines[0], /External pi sessions/);
    assert.match(lines.join("\n"), /pid 42/);
    component.handleInput("ArrowDown");
    assert.match(component.render().join("\n"), /pid 42/);
  } finally {
    made.cleanup();
  }
});

test("a broken config file is reported, not swallowed", () => {
  const { agentDir, projectDir } = makeAgentDir();
  fs.writeFileSync(path.join(agentDir, "sync-orca.json"), "{ nope", "utf8");
  const controller = new SessionsPanelController({ sendUserMessage: () => {} }, () => ({ mode: "tui", cwd: "/x", sessionManager: { getSessionFile: () => undefined }, ui: { notify: () => {}, setStatus: () => {} } }), () => {}, agentDir, () => []);
  try {
    const state = controller.state();
    assert.match(state.configError, /not valid JSON/);
    assert.equal(state.guard, "block");
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});
