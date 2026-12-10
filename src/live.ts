// A session says what it is doing, and anyone can watch.
//
// A `pi` run already knows everything Pi Web would need — which turn it is on,
// which tool it called, what the model is answering — but that knowledge lives
// in one process's memory, and the only thing another process can see is the
// session file growing. Watching that file gives a stale, page-sized view: the
// reason a run started elsewhere looks frozen in a browser.
//
// So the running side publishes instead. Each pi that loads this package writes:
//
//   <agent dir>/live/<session id>.lock.json    who holds this session, refreshed as a heartbeat
//   <agent dir>/live/<session id>.ndjson       what it is doing, one small record per event
//
// and removes both when it exits. Any other pi — in Pi Web, in another terminal,
// a supervising agent — reads them. That is exact (no reading argv to guess),
// cross-platform (no `/proc`), covers every way of opening a session (`-c`, `-r`,
// `/resume`, an orchestrated host), and turns the watcher from "re-read the file
// every two seconds" into "append what just happened".
//
// Both files are transient: they describe a run in progress. The journal rotates
// to a bounded size, and a clean exit deletes it; a crash leaves a lock that goes
// stale on its own, which is exactly what a stale heartbeat is for.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Folder under the agent dir that holds the locks and journals. */
export const LIVE_DIR_NAME = "live";
/** A lock is believed while its heartbeat is younger than this. */
export const LOCK_FRESH_MS = 20_000;
/** How often the running side refreshes its lock. */
export const HEARTBEAT_MS = 5_000;
/** The journal's working ceiling; past it the oldest records are dropped. */
export const JOURNAL_MAX_BYTES = 256 * 1024;
/** One record's text budget: enough to follow a run, not a copy of it. */
const RECORD_TEXT_MAX = 400;

/** `<agent dir>/live`. */
export function liveDirFor(agentDir: string): string {
  return path.join(agentDir, LIVE_DIR_NAME);
}

export function lockPath(liveDir: string, sessionId: string): string {
  return path.join(liveDir, `${sessionId}.lock.json`);
}

export function journalPath(liveDir: string, sessionId: string): string {
  return path.join(liveDir, `${sessionId}.ndjson`);
}

/** Who holds a session, and how alive that claim is. */
export interface LiveLock {
  version: 1;
  sessionId: string;
  /** The `.jsonl` this process writes. */
  sessionFile: string;
  pid: number;
  host?: string;
  /** pi's mode: `rpc` for an orchestrated host such as Orca, `text`, or the TUI. */
  mode?: string;
  /** The folder that pi runs in, which is not necessarily the project folder. */
  processCwd?: string;
  /** The session's own folder, from the session header. */
  sessionCwd?: string;
  model?: string;
  startedAt: string;
  heartbeatAt: string;
  /** True when this process found another one already claiming the same file. */
  collision?: boolean;
}

/** A lock on disk, with the judgement of whether it still means anything. */
export interface LiveEntry {
  lock: LiveLock;
  stale: boolean;
  ageMs: number;
}

/** What a running pi just did. Small on purpose: a watcher appends, not re-reads. */
export interface JournalRecord {
  /** start, end, note, turn, user, assistant, delta, tool, result, settled. */
  t: "start" | "end" | "note" | "turn" | "user" | "assistant" | "delta" | "tool" | "result" | "settled";
  at: string;
  /** The pi that wrote it. */
  pid?: number;
  /** Entry or message id, so a watcher can merge with the session file. */
  id?: string;
  /** Tool name, for `tool` and `result`. */
  name?: string;
  /** True for a `result` that came back an error. */
  ok?: boolean;
  text?: string;
}

/** Truncate for one record, without pretending nothing was cut. */
function clamp(value: string, max = RECORD_TEXT_MAX): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Text content of a message-like content array or string. */
export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") chunks.push(record.text);
    else if (record.type === "image") chunks.push(`[image ${typeof record.mimeType === "string" ? record.mimeType : ""}]`.trim());
  }
  return chunks.join("\n");
}

/** Tool arguments on one line: `path="src/x.ts", offset=12`. */
export function argsToLine(args: unknown, max = 200): string {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (typeof value === "string") parts.push(`${key}="${value.replace(/\s+/g, " ").trim().slice(0, 120)}"`);
    else if (typeof value === "number" || typeof value === "boolean") parts.push(`${key}=${value}`);
    else if (Array.isArray(value)) parts.push(`${key}[${value.length}]`);
    if (parts.length >= 4) break;
  }
  return clamp(parts.join(", "), max);
}

/**
 * Is a process still here? A lock whose pid is gone is a claim from a run that
 * died without saying so — which is what a crash, a killed terminal, or a
 * `kill -9` leaves behind, and it must not look alive for the heartbeat's grace.
 */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists and is not ours to signal.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Write JSON atomically, so a reader never sees a half-written lock. */
function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

/**
 * The running side's publisher. One per pi process that has a session file.
 * Every method swallows write failures: a read-only or full `<agent dir>` must
 * not break the run it is annotating.
 */
export class LiveJournalWriter {
  private closed = false;
  private journalBytes = 0;

  constructor(
    private readonly liveDir: string,
    private lock: LiveLock,
    private readonly options: { maxJournalBytes?: number } = {},
  ) {
    try {
      fs.mkdirSync(liveDir, { recursive: true });
      const existing = readLock(liveDir, lock.sessionId);
      // Another process already claims this session file: say so in the journal,
      // because that is the exact race the lock exists to reveal.
      if (existing && existing.lock.pid !== lock.pid && existing.lock.sessionFile === lock.sessionFile) {
        lock.collision = true;
        this.record({ t: "note", at: new Date().toISOString(), pid: existing.lock.pid, text: `another pi (pid ${existing.lock.pid}) already claims this session file` });
      }
      this.journalBytes = this.sizeOfJournal();
      this.flushLock();
      this.record({
        t: "start",
        at: lock.startedAt,
        pid: lock.pid,
        text: clamp([lock.sessionFile, lock.sessionCwd ? `folder ${lock.sessionCwd}` : "", lock.model ? `model ${lock.model}` : ""].filter(Boolean).join("  ·  ")),
      });
    } catch {
      // No room to publish: the run continues unwatched.
    }
  }

  private get maxJournalBytes(): number {
    return this.options.maxJournalBytes ?? JOURNAL_MAX_BYTES;
  }

  private sizeOfJournal(): number {
    try {
      return fs.statSync(journalPath(this.liveDir, this.lock.sessionId)).size;
    } catch {
      return 0;
    }
  }

  private flushLock(): void {
    this.lock.heartbeatAt = new Date().toISOString();
    writeAtomic(lockPath(this.liveDir, this.lock.sessionId), `${JSON.stringify(this.lock, null, 2)}\n`);
  }

  /** One line of "what just happened", its text bounded like any other record. */
  record(rec: JournalRecord): void {
    if (this.closed) return;
    const text = typeof rec.text === "string" && rec.text !== "" ? clamp(rec.text) : rec.text;
    const bounded: JournalRecord = { ...rec, ...(text === undefined ? {} : { text }) };
    try {
      const line = `${JSON.stringify(bounded)}\n`;
      fs.appendFileSync(journalPath(this.liveDir, this.lock.sessionId), line, "utf8");
      this.journalBytes += Buffer.byteLength(line, "utf8");
      if (this.journalBytes > this.maxJournalBytes) this.rotate();
    } catch {
      // A journal that cannot be written only costs the watcher.
    }
  }

  /** Keep the newest half: a watcher reads the tail, the past is in the session file. */
  private rotate(): void {
    const file = journalPath(this.liveDir, this.lock.sessionId);
    try {
      const keep = Math.floor(this.maxJournalBytes / 2);
      const stat = fs.statSync(file);
      const start = Math.max(0, stat.size - keep);
      const buffer = Buffer.alloc(stat.size - start);
      const fd = fs.openSync(file, "r");
      try {
        const read = fs.readSync(fd, buffer, 0, buffer.length, start);
        const text = buffer.subarray(0, read).toString("utf8");
        const firstNewline = text.indexOf("\n");
        const body = start > 0 && firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
        const trimmed = `${JSON.stringify({ t: "note", at: new Date().toISOString(), pid: this.lock.pid, text: "older live records dropped" })}\n${body}`;
        writeAtomic(file, trimmed.endsWith("\n") ? trimmed : `${trimmed}\n`);
        this.journalBytes = Buffer.byteLength(trimmed, "utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Leave the journal as it is; the next append tries again.
    }
  }

  /** Refresh the claim, and carry anything new (model, collision). */
  heartbeat(patch: Partial<LiveLock> = {}): void {
    if (this.closed) return;
    this.lock = { ...this.lock, ...patch };
    try {
      this.flushLock();
    } catch {
      // A lock that cannot be refreshed goes stale on its own.
    }
  }

  /** Say goodbye and delete the transient files. */
  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.record({ t: "end", at: new Date().toISOString(), pid: this.lock.pid, text: reason });
    } catch {
      // Nothing to do.
    }
    this.removeFiles();
  }

  private removeFiles(): void {
    for (const file of [lockPath(this.liveDir, this.lock.sessionId), journalPath(this.liveDir, this.lock.sessionId)]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Already gone, or not ours to remove.
      }
    }
  }

  sessionId(): string {
    return this.lock.sessionId;
  }
}

/** One lock, or undefined when it is missing or unreadable. */
export function readLock(liveDir: string, sessionId: string, nowMs = Date.now(), maxAgeMs = LOCK_FRESH_MS): LiveEntry | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath(liveDir, sessionId), "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (typeof record.sessionId !== "string" || typeof record.sessionFile !== "string" || typeof record.pid !== "number") return undefined;
  const lock: LiveLock = {
    version: 1,
    sessionId: record.sessionId,
    sessionFile: record.sessionFile,
    pid: record.pid,
    startedAt: typeof record.startedAt === "string" ? record.startedAt : "",
    heartbeatAt: typeof record.heartbeatAt === "string" ? record.heartbeatAt : "",
    ...(typeof record.host === "string" ? { host: record.host } : {}),
    ...(typeof record.mode === "string" ? { mode: record.mode } : {}),
    ...(typeof record.processCwd === "string" ? { processCwd: record.processCwd } : {}),
    ...(typeof record.sessionCwd === "string" ? { sessionCwd: record.sessionCwd } : {}),
    ...(typeof record.model === "string" ? { model: record.model } : {}),
    ...(record.collision === true ? { collision: true } : {}),
  };
  const heartbeat = Date.parse(lock.heartbeatAt);
  const ageMs = Number.isFinite(heartbeat) ? Math.max(0, nowMs - heartbeat) : Number.POSITIVE_INFINITY;
  // A quiet heartbeat is suspicious; a pid that is not running is certain.
  return { lock, ageMs, stale: ageMs > maxAgeMs || !processAlive(lock.pid) };
}

/** Every live claim in a directory, fresh and stale, with the judgement attached. */
export function readLiveLocks(liveDir: string, options: { nowMs?: number; maxAgeMs?: number } = {}): LiveEntry[] {
  let names: string[];
  try {
    names = fs.readdirSync(liveDir);
  } catch {
    return [];
  }
  const entries: LiveEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".lock.json")) continue;
    const entry = readLock(liveDir, name.slice(0, -".lock.json".length), options.nowMs, options.maxAgeMs);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** The live claim on a given session file, if any. */
export function readLockForSession(liveDir: string, sessionFile: string | undefined, options: { nowMs?: number; maxAgeMs?: number } = {}): LiveEntry | undefined {
  if (!sessionFile) return undefined;
  const wanted = path.resolve(sessionFile);
  return readLiveLocks(liveDir, options).find((entry) => path.resolve(entry.lock.sessionFile) === wanted);
}

/** Where a reader got to in one journal. */
export interface JournalCursor {
  offset: number;
}

export interface JournalTail {
  records: JournalRecord[];
  /** Feed this back in to get only what comes next. */
  cursor: JournalCursor;
  /** The journal shrank under the reader: it rotated, or was deleted and rewritten. */
  rotated: boolean;
  /** True when records existed before the returned window and were not read. */
  truncated: boolean;
}

/**
 * Read what a run published since the cursor. Whole lines only, so a record
 * being written is never shown half.
 */
export function tailJournal(liveDir: string, sessionId: string, cursor: JournalCursor, options: { maxBytes?: number } = {}): JournalTail {
  const maxBytes = options.maxBytes ?? 64 * 1024;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(journalPath(liveDir, sessionId));
  } catch {
    return { records: [], cursor: { offset: 0 }, rotated: false, truncated: false };
  }
  let start = Math.max(0, cursor.offset);
  let rotated = false;
  let truncated = false;
  if (stat.size < start) {
    // Rotated, or deleted and started again: start over from a bounded tail.
    start = Math.max(0, stat.size - maxBytes);
    rotated = true;
    truncated = start > 0;
  } else if (stat.size - start > maxBytes) {
    start = stat.size - maxBytes;
    truncated = true;
  }
  const buffer = Buffer.alloc(stat.size - start);
  const fd = fs.openSync(journalPath(liveDir, sessionId), "r");
  try {
    const read = fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, read).toString("utf8");
    // The last piece is either empty (the read ended on a newline) or a record
    // still being written. Either way it is not complete, so it is left behind.
    const pieces = text.split("\n");
    pieces.pop();
    const records: JournalRecord[] = [];
    for (const line of pieces) {
      if (line.trim() === "") continue;
      try {
        const parsed = JSON.parse(line) as JournalRecord;
        if (typeof parsed.t === "string") records.push(parsed);
      } catch {
        // A record that will not parse is dropped, not shown as garbage.
      }
    }
    const consumed = pieces.length > 0 ? Buffer.byteLength(`${pieces.join("\n")}\n`, "utf8") : 0;
    return { records, cursor: { offset: start + consumed }, rotated, truncated };
  } finally {
    fs.closeSync(fd);
  }
}

/** A label for a lock: what a watcher shows in a row. */
export function describeLock(lock: LiveLock): string {
  const folder = lock.sessionCwd ?? lock.processCwd;
  const parts = folder
    ? folder.split(path.sep).filter((part) => part !== "").slice(-2).join("/")
    : path.basename(path.dirname(lock.sessionFile)).replace(/^-+|-+$/g, "");
  return parts || lock.sessionId.slice(0, 8);
}

/** The host a lock came from, for a same-machine check. */
export function currentHost(): string {
  try {
    return os.hostname();
  } catch {
    return "";
  }
}

/** True when a lock was written on this machine (a shared home is not a live run). */
export function lockIsLocal(lock: LiveLock): boolean {
  if (!lock.host) return true;
  const here = currentHost();
  return here === "" || lock.host === here;
}
