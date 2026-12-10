# pi-sync-orca

See the pi runs Pi Web did not start — and keep out of their way.

You start a long run in **Orca**, in another terminal, or from a script: `pi --mode rpc --session ~/.pi/agent/sessions/…/<id>.jsonl`. Then you open Pi Web in the browser, and that run is invisible: the session row says nothing is happening, the transcript stops wherever it was last loaded, and if you type into it, Pi Web starts its own agent over the same file. Two processes, two in-memory sessions, one `.jsonl`. Each one parents its entries to its own idea of the end of the conversation, so the tree forks under both and the next resume lands on whichever branch was written last; and when the second run opens a file that needs migrating, pi rewrites it from that run's own entries, which quietly deletes what the first run appended since.

`pi-sync-orca` fixes that from inside pi, as a pi package. Nothing in Pi Web changes, and the same install works in the pi CLI, in Pi Web, and in a host like Orca.

```bash
pi install npm:pi-sync-orca
```

Then reload (`/reload` in Pi Web, restart pi). A run only publishes what it is doing if pi loaded this package when it started, so restart a run to bring it into view; a run that predates the install is still found the older way.

## The idea

Two halves, both inside pi's extension API:

1. **A run says what it holds, and what it is doing.** Each pi that loads this package writes two small transient files under `<agent dir>/live/`:

   ```
   <session id>.lock.json    who holds this session file — pid, mode, host, folder, model, heartbeat
   <session id>.ndjson       what it is doing — one short record per turn, tool call, result, reply chunk
   ```

   and removes them when it exits.

2. **Any other pi reads them.** That gives a live watch of the other run, and a refusal, in a held session, of anything that would write to it.

Because the running side declares itself, detection is exact rather than a guess from a command line, works wherever pi runs (no `/proc` needed), and covers sessions opened with `-c`, `-r` or `/resume`. The process-table scan stays as a fallback for a pi that publishes nothing.

## What you get

### `/orca-sessions` — a live view of every other pi run

In Pi Web this opens as a right-panel tab; in the pi CLI it draws in place; in a host with nothing to draw it answers in text, journal records included.

- Every pi run outside yours, marked `[live]` when it publishes its own journal and `[argv]` when it had to be found in the process table. A claim whose heartbeat went quiet, or whose pid is gone, is shown as stale, not alive.
- Pick one and watch its **journal**: turns, tool calls with their arguments, results and errors, and reply chunks — appended as they arrive, not re-read from the session file.
- For a run that publishes nothing, the same row falls back to its newest turns on disk.
- **Ask agent** hands the path and what that run is doing to your own session's agent, so a supervising run can report on another.

### The ticker above the composer

While another run is live, a widget above the editor keeps a line for it — `lb-drift/logit-lens (rpc) · pid 136668 · tool bash command="pytest -q"`. The status line carries the short version (`2 pi elsewhere: …`, or `⚠ held by pid 136668` when it is *this* session that is held).

### The write guard — a held session is not written to from here

When the session you are looking at is the file another pi process is appending to, the package says so in the session itself and refuses the things that would write:

| Attempt | Result |
| --- | --- |
| typing a prompt | refused, with the pid that holds the file and what to do instead |
| `/compact` | cancelled |
| fork, `/new`, resume | cancelled |
| tree navigation | cancelled |
| renaming, `/help`, read-only commands | allowed, so you are never stuck |

Every refusal names the pid and the file. Three settings, `block` (default), `warn` (say it, then send), `off`:

```
/orca-guard block | warn | off
/orca-allow 15      # this session may write anyway, for 15 minutes
```

A claim that has gone stale — the run crashed, its terminal was closed, it was `kill -9`ed — stops blocking writes on its own.

### The `external_sessions` tool

So an agent can answer "what is that other run doing?":

- `action: list` — every pi run outside this session, what file it holds, and how it was found.
- `action: live, sessionFile` — that run's journal: its turns, tools and results in order.
- `action: peek, sessionFile` — its newest turns on disk, for a run that publishes nothing.

The tool's instructions tell the model to read those files and never write them.

## Configuration

Optional file, `<agent dir>/sync-orca.json` (`~/.pi/agent/sync-orca.json` by default):

```json
{
  "extraSessionDirs": ["/root/.pi/agent/sessions"],
  "guard": "block",
  "refreshMs": 2000,
  "journal": true,
  "deltas": true,
  "heartbeatMs": 5000
}
```

- `journal: false` stops this run publishing, so a machine can watch others without being watched itself.
- `deltas: false` leaves reply chunks out and keeps only turns, tools and results.
- `extraSessionDirs` is how you watch a second pi home on the same host — for example a Pi Web running as root next to one running as your user.

## How it knows

- Locks are read from `<agent dir>/live/`; a lock is a live claim while its heartbeat is recent **and** its pid still exists. A lock from another host (a shared home directory) is not treated as a run on this machine.
- Two claims on one session file are recorded as a collision instead of hidden — that is the exact race the package exists to make visible.
- Then the process table: every argv is read once per 1.5 s (`/proc/*/cmdline`, cached). A process counts when some token is a pi binary **and** `--session <path>` (or `--session-id <id>`, full or partial) lands strictly inside a pi sessions directory. A wrapper launcher (`orca-provider-exec -- pi --mode rpc …`) and the pi it starts collapse into one entry. A relative `--session` is resolved against that process's own cwd, and left unknown when the cwd is not readable — guessing which file a session is would be worse than saying nothing.
- Your own pid is skipped: the session you are in is not an external run.
- The newest turns come from the **end** of the `.jsonl` (bounded; every line in that file stands alone). pi's `SessionManager` is never opened on another process's file, because attaching a leaf to it is exactly the second-writer problem.
- The journal is transient and bounded: it rotates to keep its newest half, and the panel says when records were dropped. The past is always in the session file.

Where neither the live directory nor a process table can be read, the panel says so out loud rather than claiming the machine is quiet.

## Limits, stated plainly

- **A run publishes only if pi loaded this package when it started.** Otherwise it is found by its command line, which means `--session <path>`, `--session <full or partial id>` or `--session-id <id>` — and not `pi -c`, `pi -r`, or plain `pi` then `/resume`. Those are simply not listed, and the panel and the tool say that in those words.
- **Live watching needs the lock; watching without it needs `/proc`.** Detection of publishing runs works on any platform pi runs on. The argv fallback needs a readable process table (Linux).
- **The guard protects the session it runs inside.** It refuses this session's prompts, compaction, fork, resume and tree navigation. It cannot stop a shell command, an editor, or another program from writing that file, and it cannot stop the *other* process from writing — only pi itself could.
- **A rename through Pi Web's session API is not covered**, since that write path bypasses pi's extension events.
- **The journal is a window, not an archive.** It is bounded so that a long run cannot outgrow the messages a watch can carry; for what happened before the window, read the session file.

## Where this should really live

The clean fix for two processes appending to one `.jsonl` is a claim inside pi, held and checked by pi itself, which would protect the CLI, Orca and Pi Web at once — and the live journal belongs in pi for the same reason.

Upstream knows about this and has declined it four times, all closed `not_planned`: [#8300](https://github.com/earendil-works/pi/issues/8300), [#8848](https://github.com/earendil-works/pi/issues/8848), [#9596](https://github.com/earendil-works/pi/issues/9596), [#12266](https://github.com/earendil-works/pi/issues/12266). So this package is what is possible *today* with pi's extension API: a userland claim, plus a scan for the runs that predate it.

What a package cannot do is stop a write it can see. pi's extension events cover prompts, compaction, fork and tree navigation, but nothing stands in front of `SessionManager._persist()` (an `appendFileSync`) or `_rewriteFile()` (an `openSync(file, "w")`, reached when a session file needs migrating) — and `session_start` fires only after the file has been loaded and migrated. That is the remaining hole this package cannot close, and the two primitives that would close it are set out in [docs/upstream-session-claims.md](docs/upstream-session-claims.md). If pi ever records "this session is open elsewhere" in a public way, `pi-sync-orca` will read that instead: the scan and the live directory sit behind one interface.

## Why a package rather than a Pi Web change

Pi Web tracks only the sessions it holds in its own process, and upstream keeps Pi Web core deliberately thin. So instead of patching Pi Web, this lives in a package and uses pi's own extension API — events, tools, commands, `ctx.ui.setWidget`, and pi's one documented web-card channel. No core patch, the same behaviour in every pi host, and it can be removed without a trace.

## Development

```bash
npm install
npm run typecheck
npm test                     # 47 tests: the live layer, the scan, the reader, the guard, the panel
node scripts/live-check.mjs  # what this machine shows right now, live claims and argv alike
node scripts/repro-double-writer.mjs   # the harm itself, against pi's own SessionManager
node scripts/e2e-rpc-check.mjs
node scripts/e2e-live-check.mjs
```

`e2e-live-check.mjs` is the honest one for this version. It starts a real `pi --mode rpc` whose command line names no session at all, so nothing about it could be learned from the process table; a second real pi then finds it by its own claim, marks it live, and reads the records it published. Kill the first run and ask again: it is no longer presented as live. No mocks, no model, no network.

`repro-double-writer.mjs` measures why the package exists: it opens one session file
twice through pi's own `SessionManager` and appends from each. The file forks, and
entries end up on a branch the next resume does not show — with no signal to either
run that the other exists.

`e2e-rpc-check.mjs` does the same for the guard: a held session answers a prompt with `{"disposition":"handled"}` — refused — and the same prompt goes through once the holder is gone.

MIT licensed.
