// End-to-end proof, with no mocks: a real `pi --mode rpc` session opened on a
// session file a second real process holds, and a prompt sent into it.
//
//   node scripts/e2e-rpc-check.mjs
//
// What it asserts, from what pi itself answers:
//   - the held session answers the prompt with disposition "handled" (refused),
//   - a session nobody else holds is not refused,
//   - /orca-sessions still answers in a host with no panel to draw.
//
// Nothing here needs a model, a key, or a network.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.join(here, "..");
const piCli = path.join(packageRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
const extensionEntry = path.join(packageRoot, "index.ts");

const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-orca-e2e-"));
const projectDir = path.join(agentDir, "sessions", "--home-dev-work--");
fs.mkdirSync(projectDir, { recursive: true });
const sessionFile = path.join(projectDir, "2026-12-10T00-00-00-000Z_01a257cb-ac48-767e-bec1-d460a82c0d85.jsonl");
fs.writeFileSync(
  sessionFile,
  [
    JSON.stringify({ type: "session", version: 3, id: "01a257cb-ac48-767e-bec1-d460a82c0d85", timestamp: "2026-12-10T00:00:00.000Z", cwd: packageRoot }),
    JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "t1", message: { role: "user", content: "held run prompt" } }),
  ].join("\n") + "\n",
  "utf8",
);

/** A process whose argv says it holds `sessionFile`, exactly like an orchestrated run. */
function startHolder() {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sync-orca-bin-"));
  const script = path.join(bin, "pi");
  fs.writeFileSync(script, "#!/bin/sh\nsleep 120\n", { mode: 0o755 });
  const child = spawn(script, ["--session", sessionFile, "--mode", "rpc"], { stdio: "ignore" });
  return { child, bin };
}

/** One `pi --mode rpc` run: send the commands, then stop it once it has answered. */
function runRpc(lines, waitMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [piCli, "--mode", "rpc", "--session", sessionFile, "-e", extensionEntry], {
      cwd: packageRoot,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk.toString(); });
    child.stderr.on("data", (chunk) => { err += chunk.toString(); });
    for (const line of lines) child.stdin.write(`${JSON.stringify(line)}\n`);
    // An rpc pi stays open until told to stop, so "answered" means: the last
    // command's response is on the wire, or the wait is over.
    const poll = setInterval(() => {
      if (out.includes('"type":"response"')) {
        clearInterval(poll);
        clearTimeout(hard);
        child.kill("SIGKILL");
      }
    }, 250);
    const hard = setTimeout(() => {
      clearInterval(poll);
      child.kill("SIGKILL");
    }, waitMs);
    child.on("close", () => {
      clearInterval(poll);
      clearTimeout(hard);
      resolve({ out, err });
    });
  });
}

function dispositions(out, needle) {
  // The response for a prompt carries data.disposition; find the ones near a marker.
  const lines = out.split("\n").filter((line) => line.includes('"command":"prompt"') || line.includes('"command":"extension_command"'));
  return lines.filter((line) => line.includes(needle));
}

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : `\n      ${detail}`}`);
  if (!ok) failures += 1;
}

try {
  const holder = startHolder();
  await new Promise((resolve) => setTimeout(resolve, 500));
  console.log(`holder pid ${holder.child.pid} holds ${path.basename(sessionFile)}`);

  const held = await runRpc([{ type: "prompt", message: "please rewrite everything here" }]);
  const heldLines = held.out.split("\n").filter((line) => line.includes('"disposition"'));
  check("a held session refuses the prompt", heldLines.some((line) => line.includes('"handled"')), heldLines.join("\n      ").slice(0, 400) || `stdout:\n${held.out.slice(0, 600)}\nstderr:\n${held.err.slice(0, 300)}`);

  const quiet = await runRpc([{ type: "prompt", message: "/orca-sessions" }]);
  const answered = quiet.out
    .split("\n")
    .filter((line) => line.includes('"command":"extension_command"') || line.includes("extension_ui_request") || line.includes("notify"));
  check(
    "/orca-sessions answers, and names the held file where no panel can be drawn",
    answered.length > 0 && quiet.out.includes(sessionFile),
    answered.slice(0, 3).map((line) => line.slice(0, 300)).join("\n      ") || `stdout:\n${quiet.out.slice(0, 800)}`,
  );
  check("no extension error escaped", !quiet.out.includes("extension_error") && !quiet.err.includes("Extension error"), quiet.err.slice(0, 300));

  // Now stop the holder and ask again: the same prompt is no longer refused.
  holder.child.kill("SIGKILL");
  fs.rmSync(holder.bin, { recursive: true, force: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const free = await runRpc([{ type: "prompt", message: "please rewrite everything here" }]);
  const freeHandled = free.out.split("\n").some((line) => line.includes('"disposition":"handled"'));
  check("with the holder gone, the prompt is not refused", !freeHandled, free.out.split("\n").filter((l) => l.includes("disposition")).join("\n      ").slice(0, 300));
} catch (error) {
  check("the run completed", false, error instanceof Error ? error.message : String(error));
} finally {
  fs.rmSync(agentDir, { recursive: true, force: true });
}

process.exit(failures === 0 ? 0 : 1);
