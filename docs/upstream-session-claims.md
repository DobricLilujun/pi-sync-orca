# Two primitives pi core would have to provide

A proposal, written from what a package can and cannot do about two pi processes
writing one session file. Nothing here asks pi to design a UI or to change what a
single-user run does.

## The situation

Four issues in this repository describe the same thing, and all four are closed
`not_planned`:

- [#8300](https://github.com/earendil-works/pi/issues/8300) — two processes share one session file, no in-use detection
- [#8848](https://github.com/earendil-works/pi/issues/8848) — `SessionManager` has no lock or detection for concurrent writers
- [#9596](https://github.com/earendil-works/pi/issues/9596) — two concurrent `-c` runs append into one session file
- [#12266](https://github.com/earendil-works/pi/issues/12266) — an idle second instance appends with a stale leaf, forking the tree

I'm not filing a fifth report of the same bug. `pi-sync-orca` is a working
userland answer to it — a claim record plus a live journal, written by the run
itself and read by everyone else — and it is published and in use. What follows is
the part userland cannot reach, stated as two small primitives.

## What userland already proved

`pi-sync-orca` (npm, MIT, pi package) demonstrates that the detection half does
not need core changes: each pi that loads the package writes, under
`<agent dir>/live/`,

```
<session id>.lock.json   pid, mode, host, folder, model, heartbeat
<session id>.ndjson      one record per turn, tool call, result, reply chunk
```

and removes them on exit; every other pi reads them, exactly as
[#12266's thread](https://github.com/earendil-works/pi/issues/12266) concluded it
would need to. It works on any platform pi runs on, needs no process table, and
covers sessions opened with `-c`, `-r` or `/resume`. End to end with two real pi
processes: `scripts/e2e-live-check.mjs` in that repo.

## The gap: an extension can see a writer, it cannot stop one

Two things are missing, both small.

### 1. A veto point before a session file is written

In pi 1.8.0's `dist/core/session-manager.js`:

- `_persist()` appends with `appendFileSync` (line 842) — no notion of anyone else
  being present;
- `_rewriteFile()` opens with `openSync(file, "w")` (line 776): truncate, then
  write this process's in-memory entries. It is called from
  `_loadEntries()` when a file needs migration (line 745), from opening an empty
  explicit `--session` path (line 700), and from branching (line 1324). The
  migration path is the one that **loses** another process's entries rather than
  branching them: the other run appended lines this process never read.

An extension's events stop at prompts and compaction. There is no hook in front of
`_persist` / `_rewriteFile`, and `session_start` runs after the session has already
been loaded and migrated, so by the time an extension could object, the rewrite has
happened. A userland guard can therefore refuse a *prompt* in a held session — which
is most of the harm — but not an idle instance's shutdown append, nor a migration
triggered by opening the same file a second time.

Ask: one narrow gate, either a hook that may cancel a write
(`session_before_write { kind: "append" | "rewrite" }` → `cancel`), or extensions
resolved before the session is opened so `session_start` can still say no.

### 2. A public record of which session a pi process holds

Detection today has a hole that no package can close: a pi run that does not load
that package leaves no trace, so a watcher has to read `--session` out of every
argv on the machine, and misses `pi -c`, `pi -r`, and plain `pi` then `/resume`.

Ask: pi writes what it already knows — pid, mode, session file, host, a heartbeat,
removed on exit — as one small file per open session, in a documented location,
read-only for everyone else. That is the same record the package writes; it is only
trustworthy when the program that owns the file is the one that writes it.

## What is not being asked

- No UI, no prompt design, no default hard-fail for ordinary single-user use.
  A stale claim (heartbeat too old, or pid gone) must expire on its own; that is
  what keeps a crashed run from locking a session forever.
- No claim that two concurrent runs should be *supported*. The point is that the
  second one should be visible, and that the file should not be truncated under it.
- No new dependency: `flock` caveats on Windows were raised in #8300; a heartbeat
  file has no such problem, and pi can write one with what it already uses.

## What we would do if it lands

`pi-sync-orca` would read pi's record instead of its own and drop the process-table
scan — the scan and the live directory sit behind one interface for exactly this
reason. If it is useful, the format, the writer/reader and the tests are MIT
licensed and yours to take; the two primitives above are the only parts that
cannot live in a package.
