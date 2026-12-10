# pi-sync-orca — development notes

Typecheck `npm run typecheck` · tests `npm test` · live proof `node scripts/e2e-live-check.mjs`.

## Tests are `.mjs`, so no TypeScript syntax in them

`test/*.mjs` and `scripts/*.mjs` are run by Node directly: a parameter or return
annotation (`function f(x: number): string`) is a `SyntaxError`, not a warning.
Only `src/` and `web/` are TypeScript, and `web/` is loaded through `jiti` in
tests, where annotations must be erasable. Import `src/*.ts` from a test with
`createJiti(import.meta.url).import("../src/x.ts")`.

## The live layer is the load-bearing part

`src/live.ts` is both halves of the contract: the running pi writes
`<agent dir>/live/<id>.lock.json` and `<id>.ndjson`, every other pi reads them.
Keep the two sides in step — a field added to `LiveLock` is worth nothing until
`readLock` parses it and a view shows it. `tailJournal` returns a cursor the
caller feeds back, so a watcher appends instead of re-reading; the panel keeps one
cursor per selection. A lock is only a live claim while its heartbeat is recent
and its pid exists, so a crashed run stops blocking writes by itself.

## The web card

`web/sessions.ts` is served to the browser as written: no imports, erasable
TypeScript only, no lookbehind regex, no `replaceChildren`/`structuredClone`,
CSS through Pi Web's variables. It exports a default function taking a `Card`
and returns `{ update, dispose }` — see `test/web-card.test.mjs`, which checks
all of it. `card.send()` only works while the host's request is open, which is
why the card must not call `done()`/`cancel()` if it wants to keep polling.
