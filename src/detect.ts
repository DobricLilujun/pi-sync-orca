// Which `pi` processes on this machine hold a session file, and which file.
//
// A session is only ever written by the process that opened it: pi keeps its
// `SessionManager` in memory and appends to the `.jsonl` as the run goes. So a
// `pi` process started outside Pi Web — by Orca, by `pi --session …` in a
// terminal, or by a script — is the only writer of that file, and anything else
// that touches the same path would append a second, divergent branch to it.
//
// Nothing in pi records "who is writing this file today", so the answer comes
// from the process table: every argv that names a `pi` binary and a `--session`
// path inside a pi sessions directory holds that file. The scan is read-only,
// bounded, and quietly returns nothing where `/proc` is unavailable or unreadable
// (macOS, Windows, a hardened container), which keeps the whole package a no-op
// rather than a failure there.

import fs from "node:fs";
import path from "node:path";

/** One process as read from the OS: its argv and, when readable, its cwd. */
export interface ProcSnapshot {
  pid: number;
  cmdline: string[];
  cwd?: string;
}

/** Where the process table comes from, so the pure parts are testable. */
export type ProcReader = () => ProcSnapshot[];

/** A `pi` process and the session file it holds. */
export interface ExternalSessionHold {
  pid: number;
  /** Absolute path of the `.jsonl` this process writes. */
  sessionFile: string;
  /** Session id, from the `<timestamp>_<uuid>.jsonl` name or the file header. */
  sessionId: string;
  /** The process's own working directory, when `/proc/<pid>/cwd` was readable. */
  processCwd?: string;
  /** `--mode` value, e.g. `rpc` for an orchestrated host like Orca. */
  mode?: string;
  /** argv up to the first `--session`, capped, for display only. */
  argv: string[];
}

/** How long a process-table scan is reused. The panel polls faster than this. */
export const SCAN_TTL_MS = 1500;

/** argv tokens read for display; a long prompt on the command line is not interesting. */
const ARGV_DISPLAY_MAX = 8;

/**
 * `/proc/<pid>/cmdline` is NUL-separated with a trailing NUL. A kernel thread
 * reads as an empty string, and some processes hide their argv entirely.
 */
export function parseProcCmdline(raw: string | Buffer): string[] {
  const text = typeof raw === "string" ? raw : raw.toString("utf8");
  if (text === "") return [];
  const parts = text.split("\0");
  // Drop the trailing empty entry a NUL-terminated list leaves, keep interior
  // empties: an empty argument is still an argument, and dropping it would
  // shift `--session` onto the wrong token.
  if (parts.length > 0 && parts.at(-1) === "") parts.pop();
  return parts;
}

/** What the pi CLI's session flags say about where this process writes. */
export interface SessionFlags {
  session?: string;
  sessionId?: string;
  sessionDir?: string;
  mode?: string;
  noSession: boolean;
}

/**
 * Read pi's session flags out of argv. Only the flags pi itself defines are
 * looked at; an unrelated `--session` belongs to whatever wrapper started pi.
 */
export function readSessionFlags(argv: string[]): SessionFlags {
  const flags: SessionFlags = { noSession: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--no-session") {
      flags.noSession = true;
      continue;
    }
    if (token === "--session" || token === "--session-id" || token === "--session-dir" || token === "--mode") {
      const value = argv[index + 1];
      if (value === undefined) continue;
      index += 1;
      if (token === "--session") flags.session = value;
      else if (token === "--session-id") flags.sessionId = value;
      else if (token === "--session-dir") flags.sessionDir = value;
      else flags.mode = value;
      continue;
    }
    // pi accepts both spellings of the value form; treat them the same.
    for (const name of ["--session", "--session-id", "--session-dir", "--mode"] as const) {
      const prefix = `${name}=`;
      if (!token.startsWith(prefix)) continue;
      const value = token.slice(prefix.length);
      if (name === "--session") flags.session = value;
      else if (name === "--session-id") flags.sessionId = value;
      else if (name === "--session-dir") flags.sessionDir = value;
      else flags.mode = value;
      break;
    }
  }
  return flags;
}

/**
 * True when some argv token is a pi binary. A wrapper (`orca-provider-exec --
 * pi --mode rpc …`, `bun /usr/local/lib/pi/cli.js …`) puts pi past argv[0], so
 * every token is checked. The name is what makes this a pi scan rather than a
 * scan for any program with a `--session` flag.
 */
export function looksLikePiInvocation(argv: string[]): boolean {
  for (const token of argv) {
    if (token === undefined || token === "") continue;
    const base = path.basename(token);
    if (base === "pi" || base === "pi.exe") return true;
    if (/^pi\.(js|mjs|cjs|ts)$/.test(base)) return true;
    // pi started straight out of its package: `node …/pi-coding-agent/dist/cli.js`,
    // `bun …/pi/cli.js`. Only an entry-point looking file counts, so a folder
    // named pi somewhere in an unrelated path stays unrelated.
    if (!/\.(js|mjs|cjs|ts)$/.test(base)) continue;
    const segments = token.split(path.sep);
    if (segments.includes("pi") || segments.includes("pi-coding-agent")) return true;
  }
  return false;
}

/** `<timestamp>_<uuid>.jsonl`, the name pi gives every session file. */
const SESSION_FILE_ID = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A session id for a path: the uuid in pi's own file name, falling back to the
 * header of a file named by hand or by an older layout.
 */
export function extractSessionIdFromFilePath(sessionFile: string, readHeader?: (file: string) => string | undefined): string {
  const fromName = SESSION_FILE_ID.exec(path.basename(sessionFile));
  if (fromName) return fromName[1].toLowerCase();
  const header = readHeader?.(sessionFile);
  if (header) {
    try {
      const parsed = JSON.parse(header) as { type?: string; id?: unknown };
      if (parsed.type === "session" && typeof parsed.id === "string" && SESSION_ID.test(parsed.id)) {
        return parsed.id.toLowerCase();
      }
    } catch {
      // A half-written header is not a session id; the path still identifies it.
    }
  }
  return path.basename(sessionFile, ".jsonl");
}

/** `true` when `file` is inside `dir`, comparing resolved paths. */
function isInside(dir: string, file: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Read the first line of a session file, bounded: only a header is wanted. */
export function readSessionHeader(sessionFile: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(sessionFile, "r");
    const buffer = Buffer.alloc(4096);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, read).toString("utf8");
    const line = text.split("\n")[0];
    return line && line.trim() !== "" ? line : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Already gone: nothing to close.
      }
    }
  }
}

/** Find `<anything>_<id>.jsonl` under a session directory, newest first. */
export function findSessionFileById(sessionDir: string, sessionId: string, statMtimeMs?: (file: string) => number): string | undefined {
  if (!SESSION_ID.test(sessionId)) return undefined;
  return findSessionFileBySuffix(sessionDir, sessionId.toLowerCase(), statMtimeMs);
}

/**
 * Find a session file whose id starts with `suffix`, newest first. The suffix may
 * be a whole id or the few characters a person typed after `--session`: pi
 * accepts a partial id there, so a scan that only understood whole paths would
 * miss exactly the sessions a human opened by hand.
 */
export function findSessionFileBySuffix(sessionDir: string, suffix: string, statMtimeMs?: (file: string) => number): string | undefined {
  const wanted = suffix.toLowerCase();
  if (wanted === "" || wanted.length < 4) return undefined;
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 3 || found.length >= 16) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      // pi's own name is `<timestamp>_<id>.jsonl`; the id is what a partial match
      // looks at, so a stray folder name cannot be mistaken for a session.
      const stem = entry.name.slice(0, -".jsonl".length);
      const id = stem.slice(stem.lastIndexOf("_") + 1).toLowerCase();
      if (id.startsWith(wanted)) found.push(full);
    }
  };
  walk(path.resolve(sessionDir), 0);
  if (found.length === 0) return undefined;
  if (found.length === 1) return found[0];
  const mtime = statMtimeMs ?? ((file: string) => {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return 0;
    }
  });
  return found.slice().sort((a, b) => mtime(b) - mtime(a))[0];
}

/**
 * The session file a process holds, or undefined when it holds none this scan
 * cares about: no `--session`, a path outside every known sessions directory, a
 * relative path whose process cwd is unreadable, or `--no-session`.
 */
export function extractSessionFileFromArgv(
  argv: string[],
  sessionsDirs: string[],
  processCwd?: string,
  sessionDirFromArgv?: string,
): string | undefined {
  const flags = readSessionFlags(argv);
  if (flags.noSession) return undefined;
  const dirs = sessionDirFromArgv !== undefined && sessionDirFromArgv !== ""
    ? [sessionDirFromArgv, ...sessionsDirs]
    : sessionsDirs;

  if (flags.session !== undefined && flags.session !== "") {
    const raw = flags.session;
    // `--session` takes a file path or an id: pi itself accepts a partial id
    // there, which is how people open a session by hand. An id is resolved by
    // name inside the sessions directories, never by guessing a path.
    if (!raw.includes(path.sep) && !raw.endsWith(".jsonl")) {
      for (const dir of dirs) {
        const file = findSessionFileBySuffix(dir, raw);
        if (file) return file;
      }
      return undefined;
    }
    // A relative path is relative to the process's own folder, not to this one;
    // without a readable cwd there is no honest answer, and guessing would claim
    // the wrong file.
    const file = path.isAbsolute(raw) ? path.resolve(raw) : processCwd ? path.resolve(processCwd, raw) : undefined;
    if (!file || !file.endsWith(".jsonl")) return undefined;
    if (!dirs.some((dir) => isInside(dir, file))) return undefined;
    return file;
  }

  if (flags.sessionId !== undefined && flags.sessionId !== "") {
    for (const dir of dirs) {
      const file = findSessionFileById(dir, flags.sessionId);
      if (file) return file;
    }
  }
  return undefined;
}

/** Trim argv for display: the flags, not a 4 kB prompt. */
function displayArgv(argv: string[]): string[] {
  const cut = argv.indexOf("--session");
  const head = cut > 0 ? argv.slice(0, cut) : argv;
  return head.slice(0, ARGV_DISPLAY_MAX);
}

/**
 * Every pi process in `procs` that holds a session file under `sessionsDirs`.
 * `selfPid` is dropped: this package runs inside a pi session, and that session
 * is held by whoever opened it, not found by a flag on its own command line.
 */
export function scanProcsForExternalSessions(
  procs: ProcSnapshot[],
  options: { sessionsDirs: string[]; selfPid?: number },
): ExternalSessionHold[] {
  const sessionsDirs = options.sessionsDirs.map((dir) => path.resolve(dir)).filter((dir) => dir !== "");
  if (sessionsDirs.length === 0) return [];
  const holds: ExternalSessionHold[] = [];
  const seen = new Map<string, ExternalSessionHold>();
  for (const proc of procs) {
    if (!Number.isFinite(proc.pid)) continue;
    if (options.selfPid !== undefined && proc.pid === options.selfPid) continue;
    if (proc.cmdline.length === 0) continue;
    if (!looksLikePiInvocation(proc.cmdline)) continue;
    const flags = readSessionFlags(proc.cmdline);
    const file = extractSessionFileFromArgv(proc.cmdline, sessionsDirs, proc.cwd, flags.sessionDir);
    if (!file) continue;
    const existing = seen.get(file);
    if (existing) {
      // One session, two processes: keep the lowest pid (the parent) and let the
      // panel show both pids, so a launcher and its pi are not read as two runs.
      if (proc.pid < existing.pid) existing.pid = proc.pid;
      continue;
    }
    const hold: ExternalSessionHold = {
      pid: proc.pid,
      sessionFile: file,
      sessionId: extractSessionIdFromFilePath(file, readSessionHeader),
      ...(proc.cwd ? { processCwd: proc.cwd } : {}),
      ...(flags.mode ? { mode: flags.mode } : {}),
      argv: displayArgv(proc.cmdline),
    };
    seen.set(file, hold);
    holds.push(hold);
  }
  return holds;
}

/** pi's own sessions directory: `<agent dir>/sessions`. */
export function defaultSessionsDir(agentDir: string): string {
  return path.join(agentDir, "sessions");
}

/** Read the Linux process table. Empty anywhere there is no readable `/proc`. */
export const readLinuxProcs: ProcReader = () => {
  let names: string[];
  try {
    names = fs.readdirSync("/proc");
  } catch {
    return [];
  }
  const procs: ProcSnapshot[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isFinite(pid)) continue;
    let cmdline: string[];
    try {
      cmdline = parseProcCmdline(fs.readFileSync(`/proc/${pid}/cmdline`));
    } catch {
      continue;
    }
    if (cmdline.length === 0) continue;
    let cwd: string | undefined;
    try {
      cwd = fs.realpathSync(`/proc/${pid}/cwd`);
    } catch {
      cwd = undefined;
    }
    procs.push({ pid, cmdline, ...(cwd ? { cwd } : {}) });
  }
  return procs;
};

interface ScanCache {
  at: number;
  holds: ExternalSessionHold[];
  /** Which sessions directories this answer covers, so a config change is not cached. */
  key: string;
}

let cache: ScanCache | null = null;

/**
 * The live answer, cached for `SCAN_TTL_MS` so a poll (the panel refreshes twice
 * a second, the status line once a turn) reads the process table at most that
 * often. `now` is injected for tests, which keep their own clock.
 */
export function getExternalSessionHolds(
  options: {
    sessionsDirs: string[];
    selfPid?: number;
    readProcs?: ProcReader;
    ttlMs?: number;
    now?: () => number;
    force?: boolean;
  },
): ExternalSessionHold[] {
  const now = options.now?.() ?? Date.now();
  const ttl = options.ttlMs ?? SCAN_TTL_MS;
  const key = options.sessionsDirs.map((dir) => path.resolve(dir)).join("\u0000");
  if (!options.force && cache && cache.at + ttl > now && cache.key === key) return cache.holds;
  const read = options.readProcs ?? readLinuxProcs;
  let procs: ProcSnapshot[] = [];
  try {
    procs = read();
  } catch {
    procs = [];
  }
  const holds = scanProcsForExternalSessions(procs, { sessionsDirs: options.sessionsDirs, selfPid: options.selfPid });
  cache = { at: now, holds, key };
  return holds;
}

/** Drop the cached scan: after a config change, or from a test. */
export function clearScanCache(): void {
  cache = null;
}

/**
 * Is this session file held by another process right now? The one question the
 * write guard asks.
 */export function findHoldForSession(holds: ExternalSessionHold[], sessionFile: string | undefined): ExternalSessionHold | undefined {
  if (!sessionFile) return undefined;
  const wanted = path.resolve(sessionFile);
  return holds.find((hold) => path.resolve(hold.sessionFile) === wanted);
}
