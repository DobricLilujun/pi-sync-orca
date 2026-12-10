# pi-sync-orca

See the pi runs Pi Web did not start — and keep out of their way.

You start a long run in **Orca**, in another terminal, or from a script: `pi --mode rpc --session ~/.pi/agent/sessions/…/<id>.jsonl`. Then you open Pi Web in the browser, and that run is invisible: the session row says nothing is happening, the transcript stops wherever it was last loaded, and if you type into it, Pi Web starts its own agent over the same file. Two processes, two in-memory sessions, one `.jsonl`: the appends interleave and the branch forks under both.

`pi-sync-orca` fixes that from inside pi, as a pi package. Nothing in Pi Web changes, and the same install works in the pi CLI, in Pi Web, and in a host like Orca.

```bash
pi install npm:pi-sync-orca
```

Then reload (`/reload` in Pi Web, restart pi).

## What you get

### `/orca-sessions` — a live view of every other pi run

In Pi Web this opens as a right-panel tab; in the pi CLI it draws in place.

- Every pi process on this machine outside your session, with the session file it holds, its folder, its `--mode`, its pid, when the file was last written and how big it is.
- Click any one to read its **newest turns** — user prompts, replies, tool calls, tool results — read from disk. The other run is never touched, so a monitor can't disturb it.
- It refreshes on its own, so an Orca run watched from Pi Web keeps moving.
- **Ask agent** hands the path and its last turns to your own session's agent, so a supervising run can report on another.

### The write guard — a held session is not written to from here

When the session you are looking at is the file another pi process is appending to, `pi-sync-orca` says so in the session itself and refuses the things that would write:

| Attempt | Result |
| --- | --- |
| typing a prompt | refused, with the pid that holds the file and what to do instead |
| `/compact` | cancelled |
| fork, `/new`, resume | cancelled |
| tree navigation | cancelled |
| renaming, `/help`, read-only commands | allowed, so you are never stuck |

The guard is deliberately not silent: every refusal names the pid and the file. Three settings, `block` (default), `warn` (say it, then send), `off`:

```
/orca-guard block | warn | off
/orca-allow 15      # this session may write anyway, for 15 minutes
```

### The status line

The extension status bar shows what is running elsewhere — `⚠ held by pid 136668` when it is *this* session that is held, or `2 pi elsewhere: lb-drift/logit-lens, pi-web` — and clears itself when there is nothing to report.

### The `external_sessions` tool

So an agent can answer "what is that other run doing?":

- `action: list` — every pi process outside this session and the file it holds.
- `action: peek, sessionFile` — the newest turns of one of them.

The tool's instructions tell the model to read those files and never write them.

## Configuration

Optional file, `<agent dir>/sync-orca.json` (`~/.pi/agent/sync-orca.json` by default):

```json
{
  "extraSessionDirs": ["/root/.pi/agent/sessions"],
  "guard": "block",
  "refreshMs": 2000
}
```

`extraSessionDirs` is how you watch a second pi home on the same host — for example a Pi Web running as root next to one running as your user.

## How it knows

Nothing pi records says "this file is being written right now", so the answer comes from the process table:

- Every argv on the machine is read once per 1.5 s (`/proc/*/cmdline`, cached).
- A process counts when some token in its argv is a pi binary **and** `--session <path>` (or `--session-id <id>`) lands strictly inside a pi sessions directory. A wrapper launcher (`orca-provider-exec -- pi --mode rpc …`) and the pi it starts collapse into one entry.
- A relative `--session` is resolved against that process's own cwd (`/proc/<pid>/cwd`), and is left unknown when the cwd is not readable — guessing which file a session is would be worse than saying nothing.
- The newest turns come from reading the **end** of the `.jsonl` (bounded, and every line in that file is independent). pi's `SessionManager` is never opened on another process's file, because attaching a leaf to it is exactly the second-writer problem.
- Your own pid is skipped: the session you are in is held by whoever opened it, not by a flag on its own command line.

Where `/proc` cannot be read the scan returns nothing, and the panel says so out loud rather than claiming the machine is quiet.

## Limits, stated plainly

- **What can be identified.** A process counts when its argv names pi and a session: `--session <path>`, `--session <full or partial id>`, or `--session-id <id>`. That covers an orchestrated host such as Orca and a hand-typed `pi --session 01a257cb`.
- **What cannot.** `pi -c`, `pi -r`, plain `pi` then `/resume`: those open a session without ever naming the file on the command line, and pi leaves no record of who has it open. They are simply not listed — and the panel and the tool say that in those words rather than implying the machine is quiet.
- **Needs a readable process table.** Detection works on Linux. On macOS and Windows the package still loads, the commands still run, and the panel says "no readable process table" instead of "no runs".
- **The guard protects the session it runs inside.** It refuses this session's prompts, compaction, fork, resume and tree navigation. It cannot stop a shell command, an editor, or a different program from writing that file, and it cannot stop the *other* process from writing — only pi itself could.
- **A rename through Pi Web's session API is not covered**, since that write path bypasses pi's extension events.

## Where this should really live

The clean fix for two processes appending to one `.jsonl` is a lock inside pi, which would protect the CLI, Orca and Pi Web at once. This package is what is possible *today* with pi's extension API and a process table: it makes the common orchestrated case visible and safe, and it is honest about the cases it cannot see. If pi ever records "this session is open elsewhere" in a public way, `pi-sync-orca` will read that instead of guessing from argv — the scan is one function behind one interface.

## Why a package rather than a Pi Web change

Pi Web tracks only the sessions it holds in its own process, and upstream keeps Pi Web core deliberately thin. So instead of patching Pi Web, this lives in a package and uses pi's own extension API — events, tools, commands, `ctx.ui.custom`, and pi's one documented web-card channel. No core patch, the same behaviour in every pi host, and it can be removed without a trace.

## Development

```bash
npm install
npm run typecheck
npm test                     # 30 tests: the scan, the reader, the guard, the panel
node scripts/live-check.mjs  # what the scan sees on this machine, right now
node scripts/e2e-rpc-check.mjs
```

`e2e-rpc-check.mjs` is the honest one. It starts a real process whose argv holds a
session file, opens a real `pi --mode rpc` session on that same file with this
extension loaded, and sends a prompt over the wire — the path Pi Web itself uses.
pi answers `{"disposition":"handled"}`: the prompt was refused. Kill the holder,
send it again, and it is not refused. No mocks, no model, no network.

MIT licensed.
