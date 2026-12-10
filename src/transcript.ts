// Read the tail of another process's session file, without ever opening it for
// writing.
//
// A `.jsonl` session is append-only and every line is independent: a message, a
// compaction, a model change. So the last turns can be shown honestly by reading
// the end of the file and parsing what is there — no `SessionManager`, which
// would attach an in-memory leaf to a file another process is still appending to.
// The read is bounded from the end, so a session with a hundred tool results
// costs the same as one with ten.

import fs from "node:fs";
import path from "node:path";
import { extractSessionIdFromFilePath, readSessionHeader } from "./detect.ts";

/** Rows handed to the card: the newest turns, oldest first. */
export interface TranscriptRow {
  /** Session entry id, for a stable key across refreshes. */
  id: string;
  kind: "user" | "assistant" | "thinking" | "tool" | "notice";
  /** What to show: a reply, a tool name and its arguments, a tool result. */
  text: string;
  /** Tool name, when the row is a call or a result. */
  toolName?: string;
  timestamp?: string;
  /** True when `text` was cut to fit the row budget. */
  truncated: boolean;
}

/** A bounded, read-only look at one session file. */
export interface SessionPeek {
  sessionFile: string;
  sessionId: string;
  /** The folder the session was started in, from its header. */
  cwd?: string;
  /** A name the user gave the session, from its newest `session_info` entry. */
  name?: string;
  /** One turn's model, from the newest `model_change` in the window read. */
  model?: string;
  sizeBytes: number;
  mtimeMs: number;
  /** Rows in this peek, oldest first. */
  rows: TranscriptRow[];
  /** True when older entries exist that this peek left out. */
  hasOlder: boolean;
  /** True when a line could not be parsed; the file is being written, most likely. */
  unreadableLines: number;
}

/** How much of the file's end to read: enough for the newest turns, never more. */
const TAIL_MAX_BYTES = 256 * 1024;
/** One row's text, in characters. A whole tool result is not the point here. */
const ROW_TEXT_MAX = 1200;
/** Rows kept for the card. */
export const DEFAULT_ROW_LIMIT = 40;
/**
 * The whole peek's budget, in bytes of JSON. Pi Web hands a card message over in
 * one frame and drops an oversized one, so the newest rows are what gets cut
 * back first, never the header or the counts.
 */
export const PEEK_MAX_BYTES = 40 * 1024;

/** Read the last `maxBytes` of a file, dropping a first line cut in half. */
function readTailLines(file: string, maxBytes: number): { lines: string[]; sizeBytes: number; mtimeMs: number; hasOlder: boolean } {
  const stat = fs.statSync(file);
  const start = Math.max(0, stat.size - maxBytes);
  const buffer = Buffer.alloc(stat.size - start);
  const fd = fs.openSync(file, "r");
  try {
    const read = fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, read).toString("utf8");
    const lines = text.split("\n");
    if (lines.length > 0 && lines.at(-1) === "") lines.pop();
    // The window starts mid-line whenever the file is longer than the window.
    const cutFirstLine = start > 0 && lines.length > 0;
    if (cutFirstLine) lines.shift();
    return { lines, sizeBytes: stat.size, mtimeMs: stat.mtimeMs, hasOlder: start > 0 };
  } finally {
    fs.closeSync(fd);
  }
}

/** Cut a row's text to the budget, saying so rather than pretending otherwise. */
function clampText(value: string, max = ROW_TEXT_MAX): { text: string; truncated: boolean } {
  const flat = value.replace(/\r\n/g, "\n");
  return flat.length > max ? { text: `${flat.slice(0, max)}…`, truncated: true } : { text: flat, truncated: false };
}

/** Arguments of a tool call, on one line: `path="src/x.ts", offset=12`. */
function summarizeArguments(args: unknown): string {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (typeof value === "string") {
      const oneLine = value.replace(/\s+/g, " ").trim();
      parts.push(`${key}="${oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine}"`);
    } else if (typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}=${value}`);
    } else if (Array.isArray(value)) {
      parts.push(`${key}[${value.length}]`);
    }
    if (parts.length >= 4) break;
  }
  return parts.join(", ");
}

/** Content blocks that carry text — user, assistant, and tool results alike. */
function contentText(content: unknown): string {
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

/** One session entry into zero or more rows. Entries pi uses for other things give none. */
function rowsForEntry(entry: Record<string, unknown>): TranscriptRow[] {
  const id = typeof entry.id === "string" ? entry.id : "";
  const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
  const type = entry.type;

  if (type === "message") {
    const message = entry.message as Record<string, unknown> | undefined;
    if (!message || typeof message !== "object") return [];
    const role = message.role;
    if (role === "user") {
      const text = contentText(message.content);
      if (text === "") return [];
      const clamped = clampText(text);
      return [{ id, kind: "user", ...clamped, ...(timestamp ? { timestamp } : {}) }];
    }
    if (role === "assistant") {
      const rows: TranscriptRow[] = [];
      const content = Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") {
          const clamped = clampText(block.text);
          rows.push({ id, kind: "assistant", ...clamped, ...(timestamp ? { timestamp } : {}) });
        } else if (block.type === "thinking") {
          rows.push({ id, kind: "thinking", text: "", truncated: false, ...(timestamp ? { timestamp } : {}) });
        } else if (block.type === "toolCall") {
          const name = typeof block.name === "string" ? block.name : "tool";
          const args = summarizeArguments(block.arguments);
          const clamped = clampText(args.length > 0 ? `${name} ${args}` : name, 400);
          rows.push({ id, kind: "tool", toolName: name, ...clamped, ...(timestamp ? { timestamp } : {}) });
        }
      }
      return rows;
    }
    if (role === "toolResult") {
      const text = contentText(message.content);
      const clamped = clampText(text, 600);
      return [{ id, kind: "tool", ...clamped, ...(timestamp ? { timestamp } : {}) }];
    }
    return [];
  }

  if (type === "compaction") {
    const summary = typeof entry.summary === "string" ? clampText(entry.summary, 400) : { text: "", truncated: false };
    return [{ id, kind: "notice", ...summary, ...(timestamp ? { timestamp } : {}) }];
  }
  return [];
}

/**
 * The newest rows of a session file, read read-only. Every failure is a returned
 * shape rather than a throw: a file that vanished, is unreadable, or is mid-write
 * is an ordinary state while another process owns it.
 */
export function peekSession(
  sessionFile: string,
  options: { rowLimit?: number; tailBytes?: number } = {},
): SessionPeek {
  const rowLimit = options.rowLimit ?? DEFAULT_ROW_LIMIT;
  const tailBytes = Math.min(options.tailBytes ?? TAIL_MAX_BYTES, TAIL_MAX_BYTES);
  const base: SessionPeek = {
    sessionFile,
    sessionId: extractSessionIdFromFilePath(sessionFile, readSessionHeader),
    sizeBytes: 0,
    mtimeMs: 0,
    rows: [],
    hasOlder: false,
    unreadableLines: 0,
  };

  let tail: ReturnType<typeof readTailLines>;
  try {
    tail = readTailLines(sessionFile, tailBytes);
  } catch {
    return base;
  }
  base.sizeBytes = tail.sizeBytes;
  base.mtimeMs = tail.mtimeMs;
  base.hasOlder = tail.hasOlder;

  // The header sits at the head of the file and holds the cwd and the id; read
  // it separately, bounded, rather than growing the tail window.
  const headerLine = readSessionHeader(sessionFile);
  if (headerLine) {
    try {
      const header = JSON.parse(headerLine) as { type?: string; id?: unknown; cwd?: unknown };
      if (header.type === "session") {
        if (typeof header.id === "string" && header.id !== "") base.sessionId = header.id;
        if (typeof header.cwd === "string" && header.cwd !== "") base.cwd = header.cwd;
      }
    } catch {
      // A truncated header only costs the cwd; the path still names the session.
    }
  }

  const rows: TranscriptRow[] = [];
  for (const line of tail.lines) {
    if (line.trim() === "") continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      base.unreadableLines += 1;
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (record.type === "session_info" && typeof record.name === "string") base.name = record.name;
    if (record.type === "model_change") {
      const message = record as { provider?: unknown; modelId?: unknown };
      if (typeof message.modelId === "string") {
        base.model = typeof message.provider === "string" ? `${message.provider}/${message.modelId}` : message.modelId;
      }
    }
    rows.push(...rowsForEntry(record));
  }

  let kept = rows.length > rowLimit ? rows.slice(rows.length - rowLimit) : rows;
  if (rows.length > kept.length) base.hasOlder = true;
  // A tool result of a few thousand characters times forty rows still overflows
  // one card message, so keep dropping the oldest rows until it fits.
  while (kept.length > 1 && Buffer.byteLength(JSON.stringify({ ...base, rows: kept }), "utf8") > PEEK_MAX_BYTES) {
    kept = kept.slice(1);
    base.hasOlder = true;
  }
  base.rows = kept;
  return base;
}

/** The folder a session was started in, from its header only — a 4 KiB read. */
export function readSessionCwd(sessionFile: string): string | undefined {
  const line = readSessionHeader(sessionFile);
  if (!line) return undefined;
  try {
    const header = JSON.parse(line) as { type?: string; cwd?: unknown };
    if (header.type === "session" && typeof header.cwd === "string" && header.cwd !== "") return header.cwd;
  } catch {
    // A header mid-write tells us nothing; the caller falls back to the path.
  }
  return undefined;
}

/** Rough JSON size of a peek, used to keep a web card message under its cap. */
export function peekByteSize(peek: SessionPeek): number {
  return Buffer.byteLength(JSON.stringify(peek), "utf8");
}

/** A sessions directory entry name, for display: `--home-dev-work--` → `dev/work`. */
export function projectLabelFor(sessionFile: string, cwd?: string): string {
  // A launcher's own cwd ("/", or a folder the process changed out of) is not
  // the project; the session's header cwd is.
  if (cwd && cwd !== "" && cwd !== path.sep) {
    const parts = cwd.split(path.sep).filter((part) => part !== "");
    return parts.slice(-2).join("/") || cwd;
  }
  const dir = path.basename(path.dirname(sessionFile));
  return dir.replace(/^-+|-+$/g, "").replace(/-+/g, "/");
}
