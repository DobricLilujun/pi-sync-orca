// Reading the tail of a session file another process owns: bounded, read-only,
// and honest about what it left out.

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { peekSession, peekByteSize, projectLabelFor, DEFAULT_ROW_LIMIT } = await jiti.import("../src/transcript.ts");

const ID = "01a257cb-ac48-767e-bec1-d460a82c0d85";

async function fixture(lines) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-sync-orca-peek-"));
  const file = path.join(dir, `--home-dev-work--`, `2026-12-08T22-34-55-432Z_${ID}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${lines.join("\n")}\n`, "utf8");
  return { dir, file };
}

const header = JSON.stringify({ type: "session", version: 3, id: ID, timestamp: "2026-12-08T22:34:55.432Z", cwd: "/home/dev/work" });

test("a peek reads the header and the newest turns, oldest first", async () => {
  const made = await fixture([
    header,
    JSON.stringify({ type: "model_change", id: "a1", parentId: null, provider: "anthropic", modelId: "claude-sonnet-4-6", timestamp: "t0" }),
    JSON.stringify({ type: "message", id: "u1", parentId: "a1", timestamp: "t1", message: { role: "user", content: "why is this slow?" } }),
    JSON.stringify({
      type: "message",
      id: "m1",
      parentId: "u1",
      timestamp: "t2",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "secret reasoning" },
          { type: "text", text: "The log write is per row." },
          { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "tail -f run.log", timeout: 30 } },
        ],
      },
    }),
    JSON.stringify({
      type: "message",
      id: "r1",
      parentId: "m1",
      timestamp: "t3",
      message: { role: "toolResult", toolCallId: "call_1", content: [{ type: "text", text: "row 1 done\nrow 2 done" }] },
    }),
    JSON.stringify({ type: "session_info", id: "n1", parentId: "r1", name: "Logit lens triage" }),
  ]);
  try {
    const peek = peekSession(made.file);
    assert.equal(peek.sessionId, ID);
    assert.equal(peek.cwd, "/home/dev/work");
    assert.equal(peek.name, "Logit lens triage");
    assert.equal(peek.model, "anthropic/claude-sonnet-4-6");
    assert.equal(peek.hasOlder, false);
    assert.equal(peek.unreadableLines, 0);
    assert.deepEqual(
      peek.rows.map((row) => row.kind),
      ["user", "thinking", "assistant", "tool", "tool"],
    );
    assert.equal(peek.rows[0].text, "why is this slow?");
    assert.equal(peek.rows[1].kind, "thinking");
    assert.equal(peek.rows[1].text, "", "thinking text is never copied out of the file");
    assert.equal(peek.rows[2].kind, "assistant");
    assert.equal(peek.rows[2].text, "The log write is per row.");
    assert.equal(peek.rows[3].toolName, "bash");
    assert.match(peek.rows[3].text, /tail -f run\.log/);
    assert.match(peek.rows[4].text, /row 2 done/);
    assert.equal(projectLabelFor(made.file, peek.cwd), "dev/work");
  } finally {
    await fs.rm(made.dir, { recursive: true, force: true });
  }
});

test("a long file is read from the end and says older entries were left out", async () => {
  const lines = [header];
  for (let index = 0; index < 400; index += 1) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `u${index}`,
        parentId: "x",
        timestamp: `t${index}`,
        message: { role: "user", content: `turn ${index} ${"pad".repeat(200)}` },
      }),
    );
  }
  const made = await fixture(lines);
  try {
    const peek = peekSession(made.file);
    assert.equal(peek.rows.length, DEFAULT_ROW_LIMIT);
    assert.equal(peek.hasOlder, true);
    assert.match(peek.rows.at(-1).text, /^turn 399 /);
    assert.ok(peek.sizeBytes > 256 * 1024, "the file is bigger than the window it read");
    // Two independent peeks of an unchanged file agree.
    assert.deepEqual(peek.rows.map((row) => row.id), peekSession(made.file).rows.map((row) => row.id));
  } finally {
    await fs.rm(made.dir, { recursive: true, force: true });
  }
});

test("a row longer than the budget is clamped and marked", async () => {
  const made = await fixture([
    header,
    JSON.stringify({
      type: "message",
      id: "m1",
      parentId: null,
      message: { role: "assistant", content: [{ type: "text", text: "x".repeat(5000) }] },
    }),
  ]);
  try {
    const peek = peekSession(made.file);
    assert.equal(peek.rows.length, 1);
    assert.equal(peek.rows[0].truncated, true);
    assert.ok(peek.rows[0].text.length < 1300);
  } finally {
    await fs.rm(made.dir, { recursive: true, force: true });
  }
});

test("a half-written line, a vanished file and a huge file are all just states", async () => {
  const made = await fixture([header, '{"type":"message","id":"u1","parentI']);
  try {
    const peek = peekSession(made.file);
    assert.equal(peek.unreadableLines, 1);
    assert.deepEqual(peek.rows, []);
  } finally {
    await fs.rm(made.dir, { recursive: true, force: true });
  }

  const gone = peekSession("/nowhere/at/all/2026-01-01T00-00-00-000Z_11111111-2222-3333-4444-555555555555.jsonl");
  assert.equal(gone.rows.length, 0);
  assert.equal(gone.sizeBytes, 0);
  assert.equal(gone.sessionId, "11111111-2222-3333-4444-555555555555");
});

test("a peek stays small enough for one web card message", async () => {
  const lines = [header];
  for (let index = 0; index < 60; index += 1) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `m${index}`,
        parentId: "x",
        timestamp: `t${index}`,
        message: { role: "assistant", content: [{ type: "text", text: "y".repeat(3000) }] },
      }),
    );
  }
  const made = await fixture(lines);
  try {
    const peek = peekSession(made.file);
    const bytes = peekByteSize(peek);
    assert.ok(bytes < 48 * 1024, `peek is ${bytes} bytes; the card message cap is 64 KiB`);
  } finally {
    await fs.rm(made.dir, { recursive: true, force: true });
  }
});
