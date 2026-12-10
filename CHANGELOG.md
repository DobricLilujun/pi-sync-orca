# Changelog

## 0.2.0

The run says what it is doing, so nothing has to guess.

- **Live claims**: a pi run writes `<agent dir>/live/<session id>.lock.json`
  (pid, mode, host, folder, model, heartbeat) and removes it on exit. Anything
  else can now tell who holds a session file exactly, on any platform, for
  sessions opened with `-c`, `-r` or `/resume` included.
- **Live journal**: `<agent dir>/live/<session id>.ndjson`, one short record per
  turn, tool call, result and reply chunk. Bounded and rotating; a clean exit
  deletes it.
- **The panel follows a run instead of polling its file**: selecting a run tails
  its journal from a cursor, so the view appends what just happened at the pace
  that run publishes. The session file is still re-read occasionally for size and
  history, and a run that publishes nothing still falls back to its newest turns.
- **Ticker above the composer** (`ctx.ui.setWidget`): the last thing each live run
  did, in one line, while it does it.
- **`external_sessions action: "live"`** hands an agent the same journal.
- **Stale claims are named**: a lock whose heartbeat went quiet, or whose pid no
  longer exists, is stale — shown as stale in the panel, and no longer blocking
  writes. Two claims on one file are reported as a collision.
- **Config**: `journal`, `deltas`, `heartbeatMs` beside `guard`, `refreshMs` and
  `extraSessionDirs`.
- **End-to-end proof**: `scripts/e2e-live-check.mjs` starts a real `pi --mode rpc`
  that names no session in its argv, and shows a second real pi finding it,
  reading its records, and dropping it once it is killed.

## 0.1.0

First release.

- **Scan**: which pi processes on this machine hold which session file, read from
  the process table (`--session`, `--session-id`, wrapper launchers such as Orca's
  `orca-provider-exec -- pi …`), bounded, cached 1.5 s, a no-op where `/proc`
  cannot be read.
- **Read-only viewer**: the newest turns of any held session, read from the end
  of its `.jsonl`. pi's `SessionManager` is never attached to a file another
  process owns.
- **Write guard**: while another process holds the session you are in, prompts
  are refused and `/compact`, fork, `/new`, resume and tree navigation are
  cancelled, each with the holding pid named. `/orca-guard block | warn | off`,
  `/orca-allow <minutes>`.
- **`/orca-sessions`**: a live right-panel tab in Pi Web (ADR 0008 web card) and
  the same view in the pi CLI's TUI, refreshing on its own.
- **`external_sessions` tool**: `list` and `peek`, so an agent can report on a
  run it did not start.
- **Status line**: what is running elsewhere, cleared when nothing is.
- **`<agent dir>/sync-orca.json`**: `extraSessionDirs`, `guard`, `refreshMs`.
