// The guard, end to end: a real process whose argv names a session file under a
// sessions directory, and what the extension then refuses to do in that session.
//
// Nothing here mocks the scan. A helper script named `pi` is started for real,
// so the process-table read, the path containment, the config file and every
// handler are the same code that runs in pi.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const onLinux = process.platform === "linux" && fs.existsSync("/proc");

/** Start a process that looks, from the process table, exactly like a held run. */
function startFakeHolder(sessionsDir, sessionFile) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-orca-bin-"));
  const script = path.join(bin, "pi");
  fs.writeFileSync(script, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
  const child = spawn(script, ["--session", sessionFile, "--mode", "rpc"], { stdio: "ignore" });
  return {
    child,
    stop() {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      fs.rmSync(bin, { recursive: true, force: true });
    },
  };
}

function makeEnv() {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-orca-agent-"));
  const projectDir = path.join(agentDir, "sessions", "--home-dev-work--");
  fs.mkdirSync(projectDir, { recursive: true });
  const sessionFile = path.join(projectDir, "2026-12-08T22-34-55-432Z_01a257cb-ac48-767e-bec1-d460a82c0d85.jsonl");
  fs.writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "01a257cb-ac48-767e-bec1-d460a82c0d85", timestamp: "t", cwd: "/home/dev/work" }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "t1", message: { role: "user", content: "run the sweep" } }),
      JSON.stringify({ type: "message", id: "m1", parentId: "u1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "starting" }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "sweep" } }] } }),
    ].join("\n") + "\n",
    "utf8",
  );
  return { agentDir, sessionFile };
}

/** The smallest pi that satisfies what the extension registers. */
function fakePi() {
  const handlers = new Map();
  const tools = [];
  const commands = new Map();
  const emitted = [];
  return {
    handlers,
    tools,
    commands,
    emitted,
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerTool(tool) {
      tools.push(tool);
    },
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    events: { emit(channel, payload) { emitted.push({ channel, payload }); } },
    sendUserMessage(text) {
      emitted.push({ channel: "sendUserMessage", payload: text });
    },
    fire(event, ...args) {
      const list = handlers.get(event) ?? [];
      return list.map((handler) => handler(...args));
    },
  };
}

function fakeCtx(sessionFile, notes) {
  return {
    mode: "tui",
    cwd: "/home/dev/work",
    sessionManager: { getSessionFile: () => sessionFile },
    ui: {
      notify: (text, level) => notes.push({ text, level }),
      setStatus: () => {},
      confirm: async () => true,
      custom: async () => undefined,
    },
  };
}

test("a session another pi process holds is read-only here, and stays inspectable", async (t) => {
  if (!onLinux) {
    t.skip("needs /proc");
    return;
  }
  const env = makeEnv();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = env.agentDir;
  const holder = startFakeHolder(env.agentDir, env.sessionFile);
  // Let the child's argv reach the process table.
  await new Promise((resolve) => setTimeout(resolve, 200));

  try {
    const { default: extension } = await jiti.import("../src/index.ts");
    const { clearScanCache } = await jiti.import("../src/detect.ts");
    const pi = fakePi();
    extension(pi);
    clearScanCache();
    const notes = [];
    const ctx = fakeCtx(env.sessionFile, notes);

    // The list is visible before anything is refused.
    const listTool = pi.tools.find((tool) => tool.name === "external_sessions");
    assert.ok(listTool);
    const listed = await listTool.execute("t1", { action: "list" }, undefined, undefined, ctx);
    assert.match(listed.content[0].text, /1 pi run elsewhere/);
    assert.match(listed.content[0].text, new RegExp(`pid ${holder.child.pid}`));
    assert.match(listed.content[0].text, /--mode rpc|mode=rpc/);

    assert.match(listed.content[0].text, /argv\]/, "a run found only in the process table is marked as such");

    const peeked = await listTool.execute("t2", { action: "peek", sessionFile: env.sessionFile }, undefined, undefined, ctx);
    assert.match(peeked.content[0].text, /run the sweep/);
    assert.match(peeked.content[0].text, /tool:bash/);

    // That holder runs without this package, so it publishes no journal, and the
    // tool says so instead of inventing a live feed.
    const liveless = await listTool.execute("t2b", { action: "live", sessionFile: env.sessionFile }, undefined, undefined, ctx);
    assert.match(liveless.content[0].text, /publishes no live journal/);
    // peeking a path no process here holds is refused, not guessed at.
    const stranger = await listTool.execute("t3", { action: "peek", sessionFile: "/etc/passwd" }, undefined, undefined, ctx);
    assert.match(stranger.content[0].text, /No pi process here holds/);

    // Typing into it from here is refused.
    const [blocked] = pi.fire("input", { type: "input", text: "please rewrite this", source: "rpc" }, ctx);
    assert.deepEqual(blocked, { action: "handled" });
    assert.match(notes.at(-1).text, /another pi process already holds this session file/);
    assert.match(notes.at(-1).text, new RegExp(`pid ${holder.child.pid}`));

    // Read-only commands still work, so the user is never stuck.
    const [allowed] = pi.fire("input", { type: "input", text: "/help", source: "interactive" }, ctx);
    assert.deepEqual(allowed, { action: "continue" });

    // The paths that rewrite history are refused too.
    for (const event of ["session_before_compact", "session_before_fork", "session_before_switch", "session_before_tree"]) {
      const [result] = pi.fire(event, { type: event }, ctx);
      assert.equal(result.cancel, true, `${event} must be refused while held`);
    }

    // The guard modes decide first; `/orca-allow` then overrides them for a while.
    clearScanCache();
    await pi.commands.get("orca-guard").handler("off", ctx);
    const [guardOff] = pi.fire("input", { type: "input", text: "still mine", source: "rpc" }, ctx);
    assert.deepEqual(guardOff, { action: "continue" });
    const written = JSON.parse(fs.readFileSync(path.join(env.agentDir, "sync-orca.json"), "utf8"));
    assert.equal(written.guard, "off");

    // `/orca-guard block` closes it again.
    await pi.commands.get("orca-guard").handler("block", ctx);
    const [guardBlock] = pi.fire("input", { type: "input", text: "mine again", source: "rpc" }, ctx);
    assert.deepEqual(guardBlock, { action: "handled" });

    // `warn` says it and lets it through.
    await pi.commands.get("orca-guard").handler("warn", ctx);
    const [warned] = pi.fire("input", { type: "input", text: "risky", source: "rpc" }, ctx);
    assert.deepEqual(warned, { action: "continue" });
    assert.match(notes.at(-1).text, /guard is set to "warn"/);

    // An extension's own message is never blocked: it is how the panel talks.
    const [fromExtension] = pi.fire("input", { type: "input", text: "about that run", source: "extension" }, ctx);
    assert.deepEqual(fromExtension, { action: "continue" });

    // `/orca-allow` opens a held session on purpose, with the risk said out loud.
    await pi.commands.get("orca-allow").handler("5", ctx);
    assert.match(notes.at(-1).text, /Writes allowed here for 5 minutes/);
    const [afterAllow] = pi.fire("input", { type: "input", text: "now write", source: "rpc" }, ctx);
    assert.deepEqual(afterAllow, { action: "continue" });
    const [allowCompact] = pi.fire("session_before_compact", { type: "session_before_compact" }, ctx);
    assert.equal(allowCompact.cancel, false, "/orca-allow opens the history-rewriting paths too");
  } finally {
    holder.stop();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(env.agentDir, { recursive: true, force: true });
  }
});

test("a session nobody else holds is left completely alone", async (t) => {
  if (!onLinux) {
    t.skip("needs /proc");
    return;
  }
  const env = makeEnv();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = env.agentDir;
  try {
    const { default: extension } = await jiti.import("../src/index.ts");
    const { clearScanCache } = await jiti.import("../src/detect.ts");
    const pi = fakePi();
    extension(pi);
    clearScanCache();
    const notes = [];
    const ctx = fakeCtx(env.sessionFile, notes);

    const [allowed] = pi.fire("input", { type: "input", text: "carry on", source: "rpc" }, ctx);
    assert.deepEqual(allowed, { action: "continue" });
    const [compact] = pi.fire("session_before_compact", { type: "session_before_compact" }, ctx);
    assert.equal(compact.cancel, false);
    assert.equal(notes.length, 0, "a quiet machine stays quiet");

    const listTool = pi.tools.find((tool) => tool.name === "external_sessions");
    const listed = await listTool.execute("t1", { action: "list" }, undefined, undefined, ctx);
    assert.match(listed.content[0].text, /No pi process outside this one/);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(env.agentDir, { recursive: true, force: true });
  }
});

test("the panel command opens a card module and a TUI component", async () => {
  const env = makeEnv();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = env.agentDir;
  try {
    const { default: extension } = await jiti.import("../src/index.ts");
    const pi = fakePi();
    extension(pi);
    const notes = [];
    const ctx = fakeCtx(env.sessionFile, notes);
    let opened;
    ctx.ui.custom = async (factory) => {
      const tui = { requestRender: () => {} };
      const theme = { bold: (s) => s, fg: (_c, s) => s };
      opened = factory(tui, theme, {}, () => {});
      return undefined;
    };
    await pi.commands.get("orca-sessions").handler("", ctx);
    assert.ok(opened, "the command opened a custom component");
    assert.equal(typeof opened.render, "function");
    const lines = opened.render();
    assert.match(lines[0], /External pi sessions/);
    // The first line is what names Pi Web's right-panel tab.
    const claim = pi.emitted.find((item) => item.channel === "pi-web/v1/claim-ui");
    assert.ok(claim, "the command claimed a web card");
    assert.equal(claim.payload.placement, "panel");
    assert.equal(claim.payload.entry, "./web/sessions.ts");
    const state = claim.payload.props();
    assert.ok(Array.isArray(state.targets), "the card is handed the runs to list");
    assert.equal(state.guard, "block");
    assert.ok(state.liveDir.endsWith("live"), "and where the live journals live");
    opened.dispose?.();
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(env.agentDir, { recursive: true, force: true });
  }
});
