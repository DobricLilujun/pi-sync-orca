// End-to-end proof of the live layer, with two real pi processes and no mocks.
//
//   node scripts/e2e-live-check.mjs
//
// Process A is a plain `pi --mode rpc` run: its command line names no session,
// so nothing about it could be learned from the process table. It carries this
// package, so it publishes a lock and a journal for the session it opened.
//
// Process B is a second real pi, asked `/orca-sessions`. What it prints is the
// whole claim: it found A by A's own claim, marked it live, and read the records
// A published. Then A is killed, and B is asked again.
//
// Needs no model, no API key, and no network.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.join(here, "..");
const piCli = path.join(packageRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
const extensionEntry = path.join(packageRoot, "index.ts");

const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-orca-live-e2e-"));
const projectDir = path.join(agentDir, "sessions", "--home-dev-work--");
fs.mkdirSync(projectDir, { recursive: true });
const observerSession = path.join(projectDir, "2026-12-10T00-00-00-000Z_01a257cb-ac48-767e-bec1-d460a82c0d85.jsonl");
fs.writeFileSync(
  observerSession,
  `${JSON.stringify({ type: "session", version: 3, id: "01a257cb-ac48-767e-bec1-d460a82c0d85", timestamp: "2026-12-10T00:00:00.000Z", cwd: packageRoot })}\n`,
  "utf8",
);

const liveDir = path.join(agentDir, "live");

/** A real pi run with this extension loaded. `noSession` means its argv says nothing about a session. */
function startPi(label, { sessionFile }) {
  const args = [piCli, "--mode", "rpc", ...(sessionFile ? ["--session", sessionFile] : []), "-e", extensionEntry];
  const child = spawn(process.execPath, args, {
    cwd: packageRoot,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const log = { out: "", err: "" };
  child.stdout.on("data", (chunk) => {
    log.out += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    log.err += chunk.toString();
  });
  child.on("exit", (code, signal) => {
    log.exit = `${code ?? signal}`;
  });
  return { label, child, log };
}

/** Ask one rpc pi a question and read what it answers, without waiting for it to exit. */
function ask(run, message, waitMs = 20_000) {
  return new Promise((resolve) => {
    const before = run.log.out.length;
    run.child.stdin.write(`${JSON.stringify({ type: "prompt", message })}\n`);
    const started = Date.now();
    const poll = setInterval(() => {
      const tail = run.log.out.slice(before);
      if (tail.includes('"command":"prompt"') && tail.includes('"type":"response"')) {
        clearInterval(poll);
        resolve(tail);
      } else if (Date.now() - started > waitMs) {
        clearInterval(poll);
        resolve(tail);
      }
    }, 300);
  });
}

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : `\n      ${detail.replace(/\n/g, "\n      ")}`}`);
  if (!ok) failures += 1;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  const holder = startPi("holder", {});
  console.log(`holder: pi --mode rpc (pid ${holder.child.pid}), argv names no session`);
  await sleep(4000);

  const locks = fs.existsSync(liveDir) ? fs.readdirSync(liveDir) : [];
  check("the running pi published a lock", locks.some((name) => name.endsWith(".lock.json")), locks.join(", ") || `no ${liveDir}`);
  check("and a journal beside it", locks.some((name) => name.endsWith(".ndjson")), locks.join(", "));

  const observer = startPi("observer", { sessionFile: observerSession });
  await sleep(2500);
  const answer = await ask(observer, "/orca-sessions");

  const namedHolder = answer.includes(`pid ${holder.child.pid}`);
  check("a second pi found that run by its own claim, not its command line", namedHolder, answer.slice(0, 700));
  check("and marked it live", /\[.*live.*\]/.test(answer), answer.slice(0, 400));
  check("and read the records it published", answer.includes(".jsonl") && /\b(start|note|turn)\b/.test(answer), answer.slice(0, 700));
  check("no extension error escaped", !answer.includes("extension_error") && !observer.log.err.includes("Extension error"), observer.log.err.slice(0, 400));

  // A run that dies without saying so must stop looking alive.
  holder.child.kill("SIGKILL");
  await sleep(1500);
  const after = await ask(observer, "/orca-sessions");
  const stillLive = new RegExp(`pid ${holder.child.pid}\\s+\\S+\\s+\\[[^\\]]*live`).test(after);
  check("once it is killed, it is no longer presented as a live run", !stillLive, after.slice(0, 700));

  observer.child.kill("SIGKILL");
  await sleep(400);
} catch (error) {
  check("the run completed", false, error instanceof Error ? error.message : String(error));
} finally {
  fs.rmSync(agentDir, { recursive: true, force: true });
}

process.exit(failures === 0 ? 0 : 1);
