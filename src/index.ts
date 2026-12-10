/**
 * pi-sync-orca — see the pi runs Pi Web did not start, and keep out of their way.
 *
 * Pi Web runs a session by holding it in its own process. A session started
 * somewhere else — by Orca, by `pi --session …` in a terminal, by a script — is
 * held by that process instead, and Pi Web has no way to know: its session list
 * reads the files, so an Orca run looks idle, its transcript stops at whatever
 * was last loaded, and typing into it starts a second writer over the same
 * `.jsonl`. Two writers, two in-memory branches, one file: the appends
 * interleave and the branch forks under both.
 *
 * Two halves fix that from inside pi, with nothing changed in Pi Web:
 *
 *   1. a run publishes what it is doing — a lock that says who holds a session
 *      file, and a small live journal of its turns, tools and reply deltas;
 *   2. any other pi reads them — a live watch of that run, and a refusal, in a
 *      held session, of anything that would write to it.
 *
 * Because the running side says what it holds, detection is exact rather than a
 * guess from argv, works wherever pi runs (no `/proc`), and covers sessions
 * opened by `-c`, `-r` or `/resume`. A run without this package installed is
 * still found the old way, by reading the process table.
 */

import path from "node:path";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { formatSize, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  defaultSessionsDir,
  findHoldForSession,
  getExternalSessionHolds,
  type ExternalSessionHold,
} from "./detect.ts";
import {
  HEARTBEAT_MS,
  LiveJournalWriter,
  liveDirFor,
  lockIsLocal,
  currentHost,
  readLiveLocks,
  readLockForSession,
  tailJournal,
  argsToLine,
  contentToText,
  type JournalCursor,
  type JournalRecord,
  type LiveEntry,
  type LiveLock,
} from "./live.ts";
import { readConfig, writeConfig, type GuardMode } from "./config.ts";
import { peekSession, projectLabelFor, readSessionCwd, DEFAULT_ROW_LIMIT } from "./transcript.ts";
import {
  SessionsPanelController,
  SessionsTuiComponent,
  type PanelMessage,
  type PanelState,
  type WatchTarget,
} from "./panel.ts";

/** The status line and widget's own slot in the extension bar. */
const STATUS_KEY = "pi-sync-orca";
/** How often an idle session re-reads the live directory, so new runs show up by themselves. */
const STATUS_POLL_MS = 4000;
/** How long `/orca-allow` keeps writes open in this session. */
const ALLOW_MINUTES_DEFAULT = 15;
/** Reply deltas are batched: enough to look like streaming, small enough to tail. */
const DELTA_FLUSH_MS = 200;
/** A tool result summary in the journal, in characters. */
const RESULT_TEXT_MAX = 300;

/**
 * Read-only slash commands stay usable while a session is held: they ask for
 * nothing of the file, and a user needs them to find their way out.
 */
const ALWAYS_ALLOWED = ["/orca", "/help", "/status", "/model", "/thinking", "/exit", "/quit", "/debug"];

function isAlwaysAllowed(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return false;
  const command = trimmed.split(/\s/)[0].toLowerCase();
  return ALWAYS_ALLOWED.some((name) => command === name || command.startsWith(`${name}-`));
}

/** `provider/id`, defensively: the model object is pi's, not ours. */
function modelLabel(ctx: ExtensionContext): string | undefined {
  const model = ctx.model as unknown as Record<string, unknown> | undefined;
  if (!model) return undefined;
  const provider = typeof model.provider === "string" ? model.provider : undefined;
  const id = typeof model.id === "string" ? model.id : typeof model.modelId === "string" ? model.modelId : undefined;
  if (!id) return undefined;
  return provider ? `${provider}/${id}` : id;
}

/** One line naming who holds this session, reused by every refusal. */
function holderLine(source: { pid: number; mode?: string; sessionFile: string }): string {
  const mode = source.mode ? `, --mode ${source.mode}` : "";
  return `another pi process already holds this session file (pid ${source.pid}${mode}): ${source.sessionFile}`;
}

/** A tool result's text, for the journal: a summary, not a copy of the file. */
function summarizeResult(result: unknown): string {
  if (result === null || result === undefined) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result)) return contentToText(result);
  if (typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (typeof record.text === "string") return record.text;
    if (record.content !== undefined) return contentToText(record.content);
    try {
      return JSON.stringify(result).slice(0, RESULT_TEXT_MAX);
    } catch {
      return "";
    }
  }
  return String(result);
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const liveDir = liveDirFor(agentDir);
  let settings = readConfig(agentDir);
  /** Set by `/orca-allow`: writes are this session's business again, briefly. */
  let allowWritesUntil = Number.NEGATIVE_INFINITY;
  let panel: SessionsPanelController | null = null;

  // ---- the publisher: this run says what it holds, and what it is doing

  let writer: LiveJournalWriter | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let pendingDelta = "";
  let deltaTimer: ReturnType<typeof setTimeout> | undefined;

  function reloadConfig(): void {
    settings = readConfig(agentDir);
  }

  function stopPublishing(): void {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    writer = null;
  }

  function startPublishing(ctx: ExtensionContext): void {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    writer = null;
    reloadConfig();
    if (!settings.config.journal) return;
    const sessionFile = ctx.sessionManager.getSessionFile();
    // With no session file there is nothing for anyone to watch.
    if (!sessionFile) return;
    const startedAt = new Date().toISOString();
    const lock: LiveLock = {
      version: 1,
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile,
      pid: process.pid,
      host: currentHost(),
      mode: ctx.mode,
      processCwd: process.cwd(),
      sessionCwd: ctx.sessionManager.getCwd(),
      ...(modelLabel(ctx) ? { model: modelLabel(ctx) } : {}),
      startedAt,
      heartbeatAt: startedAt,
    };
    writer = new LiveJournalWriter(liveDir, lock);
    heartbeatTimer = setInterval(() => writer?.heartbeat(), Math.max(1000, settings.config.heartbeatMs || HEARTBEAT_MS));
    heartbeatTimer.unref();
  }

  /** One journal line, when this run publishes. */
  function publish(rec: JournalRecord): void {
    writer?.record(rec);
  }

  function flushDelta(): void {
    if (deltaTimer !== undefined) {
      clearTimeout(deltaTimer);
      deltaTimer = undefined;
    }
    if (pendingDelta === "") return;
    const text = pendingDelta;
    pendingDelta = "";
    publish({ t: "delta", at: new Date().toISOString(), pid: process.pid, text: text.replace(/\s+/g, " ").trim() });
  }

  // ---- what is running: locks first, the process table as the fallback

  /** Live claims on session files by other pi processes, fresh and stale. */
  function liveEntries(force = false): LiveEntry[] {
    if (!force) {
      // Cheap enough to re-read every time (a directory of small files), but the
      // caller may be inside a hot path, so the config's cadence is respected.
      void force;
    }
    return readLiveLocks(liveDir, { maxAgeMs: Math.max(3 * HEARTBEAT_MS, settings.config.heartbeatMs * 4) })
      .filter((entry) => lockIsLocal(entry.lock));
  }

  function lockOnMine(): LiveEntry | undefined {
    const mine = currentCtxSessionFile();
    const entry = readLockForSession(liveDir, mine);
    if (!entry) return undefined;
    // A run's own lock is not a conflict; only another process's is.
    if (entry.lock.pid === process.pid) return undefined;
    // A claim whose heartbeat went quiet, or whose pid is gone, is left over from
    // a run that ended: refusing to write then would be worse than the risk.
    if (entry.stale) return undefined;
    return entry;
  }

  /** This extension instance's own session file, when a context is at hand. */
  let ownSessionFile: string | undefined;
  function currentCtxSessionFile(): string | undefined {
    return ownSessionFile;
  }

  function holds(force = false): ExternalSessionHold[] {
    reloadConfig();
    return getExternalSessionHolds({ sessionsDirs: sessionsDirs(), selfPid: process.pid, ...(force ? { force: true } : {}) });
  }

  function sessionsDirs(): string[] {
    return [defaultSessionsDir(agentDir), ...settings.config.extraSessionDirs];
  }

  /**
   * Everything worth watching: a lock says so directly and brings its journal;
   * a process table hit still counts, for a pi that does not publish.
   */
  function watchTargets(force = false): WatchTarget[] {
    const entries = liveEntries(force).filter((entry) => entry.lock.pid !== process.pid);
    const targets: WatchTarget[] = entries.map((entry) => ({
      key: entry.lock.sessionFile,
      sessionFile: entry.lock.sessionFile,
      sessionId: entry.lock.sessionId,
      pid: entry.lock.pid,
      ...(entry.lock.mode ? { mode: entry.lock.mode } : {}),
      project: projectLabelFor(entry.lock.sessionFile, entry.lock.sessionCwd ?? entry.lock.processCwd),
      mtimeMs: entry.ageMs,
      stale: entry.stale,
      ...(entry.lock.collision ? { collision: true } : {}),
      ...(entry.lock.model ? { model: entry.lock.model } : {}),
      live: true,
      isCurrent: ownSessionFile !== undefined && path.resolve(ownSessionFile) === path.resolve(entry.lock.sessionFile) && entry.lock.pid !== process.pid,
    }));
    const seen = new Set(targets.map((target) => path.resolve(target.sessionFile)));
    for (const hold of holds(force)) {
      const resolved = path.resolve(hold.sessionFile);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      const folder = hold.processCwd && hold.processCwd !== "/" ? hold.processCwd : readSessionCwd(hold.sessionFile) ?? hold.processCwd;
      targets.push({
        key: hold.sessionFile,
        sessionFile: hold.sessionFile,
        sessionId: hold.sessionId,
        pid: hold.pid,
        ...(hold.mode ? { mode: hold.mode } : {}),
        project: projectLabelFor(hold.sessionFile, folder),
        mtimeMs: 0,
        stale: false,
        live: false,
        isCurrent: ownSessionFile !== undefined && resolved === path.resolve(ownSessionFile),
      });
    }
    return targets;
  }

  /** The last journal record of a live run, for the ticker. */
  function lastRecordOf(sessionId: string): JournalRecord | undefined {
    const tail = tailJournal(liveDir, sessionId, { offset: 0 }, { maxBytes: 4 * 1024 });
    let last: JournalRecord | undefined;
    for (const record of tail.records) if (record.t !== "delta" || record.text) last = record;
    return last;
  }

  function recordLine(record: JournalRecord): string {
    if (record.t === "tool") return `tool ${record.name ?? ""} ${record.text ?? ""}`.trim();
    if (record.t === "result") return `${record.ok === false ? "failed" : "done"} ${record.name ?? ""}`.trim();
    if (record.t === "delta" || record.t === "assistant") return (record.text ?? "").slice(0, 160);
    return record.t;
  }

  /** The status line, plus a ticker above the composer when anything is live. */
  function updateStatus(ctx: ExtensionContext): void {
    ownSessionFile = ctx.sessionManager.getSessionFile();
    const targets = watchTargets();
    const holder = holderOfThisSession(ctx);
    const fresh = targets.filter((target) => !target.stale && !target.isCurrent);

    let nextText: string | undefined;
    if (holder) {
      nextText = `⚠ held by pid ${holder.pid}`;
    } else if (fresh.length > 0) {
      const shown = fresh.slice(0, 2).map((target) => target.project).join(", ");
      const more = fresh.length > 2 ? ` +${fresh.length - 2}` : "";
      nextText = `${fresh.length} pi elsewhere: ${shown}${more}`;
    }
    if (nextText !== lastStatusText) {
      lastStatusText = nextText;
      ctx.ui.setStatus(STATUS_KEY, nextText);
    }

    if (typeof ctx.ui.setWidget !== "function") return;
    const lines: string[] = [];
    if (holder) {
      const guard = settings.config.guard;
      lines.push(`⚠ pid ${holder.pid} holds this session — writes here are ${guard === "block" ? "blocked" : guard}. /orca-sessions watches it live.`);
    }
    for (const target of fresh.slice(0, 4)) {
      const record = lastRecordOf(target.sessionId);
      lines.push(`${target.project}${target.mode ? ` (${target.mode})` : ""} · pid ${target.pid}${record ? ` · ${recordLine(record)}` : ""}`);
    }
    const signature = lines.join("\n");
    if (signature !== lastWidgetLines) {
      lastWidgetLines = signature;
      ctx.ui.setWidget(STATUS_KEY, lines.length > 0 ? lines : undefined, { placement: "aboveEditor" });
    }
  }

  let lastStatusText: string | undefined;
  let lastWidgetLines = "";
  let statusTimer: ReturnType<typeof setInterval> | undefined;

  function stopStatusPoll(): void {
    if (statusTimer !== undefined) {
      clearInterval(statusTimer);
      statusTimer = undefined;
    }
  }

  // ---- the guard: a session another process holds is not written to from here

  /** Who else holds this session, from the lock first and the process table second. */
  function holderOfThisSession(ctx: ExtensionContext): { pid: number; mode?: string; sessionFile: string } | undefined {
    const mine = ctx.sessionManager.getSessionFile();
    const lock = lockOnMine();
    if (lock) return { pid: lock.lock.pid, ...(lock.lock.mode ? { mode: lock.lock.mode } : {}), sessionFile: lock.lock.sessionFile };
    const hold = findHoldForSession(holds(), mine);
    if (hold) return { pid: hold.pid, ...(hold.mode ? { mode: hold.mode } : {}), sessionFile: hold.sessionFile };
    return undefined;
  }

  // ---- what is running: the tool, for an agent that wants to know

  pi.on("input", (event, ctx) => {
    // An extension's own message is not the user reaching for another writer,
    // and blocking it would leave no way to inspect the situation.
    if (event.source === "extension") return { action: "continue" };
    if (allowWritesUntil > Date.now()) return { action: "continue" };
    const holder = holderOfThisSession(ctx);
    if (!holder) return { action: "continue" };
    if (isAlwaysAllowed(event.text)) return { action: "continue" };

    const guard = settings.config.guard;
    if (guard === "off") return { action: "continue" };
    const advice =
      guard === "block"
        ? "Nothing was sent. Open that run where it is running, or run /orca-allow to write here anyway."
        : "Sent anyway, because the guard is set to \"warn\". Two writers on one session file will fork its branch.";
    ctx.ui.notify(`${holderLine(holder)}\n${advice}`, guard === "block" ? "warning" : "info");
    return guard === "block" ? { action: "handled" } : { action: "continue" };
  });

  /**
   * The paths that rewrite or move a session's own history. `/compact`, `/fork`
   * and tree navigation each append to the file, which is exactly what a session
   * another process is appending to cannot take.
   */
  function refuseIfHeld(ctx: ExtensionContext, what: string): { cancel: boolean } {
    const holder = holderOfThisSession(ctx);
    if (!holder) return { cancel: false };
    if (allowWritesUntil > Date.now() || settings.config.guard === "off") return { cancel: false };
    ctx.ui.notify(`Not ${what}: ${holderLine(holder)}`, "warning");
    return { cancel: true };
  }
  pi.on("session_before_compact", (_event, ctx) => refuseIfHeld(ctx, "compaction"));
  pi.on("session_before_fork", (_event, ctx) => refuseIfHeld(ctx, "a fork"));
  pi.on("session_before_switch", (_event, ctx) => refuseIfHeld(ctx, "a session switch"));
  pi.on("session_before_tree", (_event, ctx) => refuseIfHeld(ctx, "tree navigation"));

  // ---- what is running: the tool, for an agent that wants to know

  pi.registerTool({
    name: "external_sessions",
    label: "External pi sessions",
    description:
      "List the pi processes running on this machine outside this session and which session file each one holds, and read what one of them is doing — its live journal if it publishes one, otherwise the newest turns of its session file. A session another process holds belongs to that process: read it, never write it.",
    promptSnippet: "List other pi runs on this machine and read what one of them is doing",
    promptGuidelines: [
      "Use external_sessions with action list to see which pi processes are running outside this session, and action peek to read the newest turns of one of their session files.",
      "Use action live to read a run's live journal: its turns, tool calls and results as they happen.",
      "A session listed by external_sessions is being written by another process right now. Read it through this tool; never edit or append to that file with read/write/edit tools or the shell.",
      "If the user asks about a run started elsewhere (Orca, another terminal, a script), external_sessions is how to find it; do not guess a session path.",
    ],
    parameters: Type.Object({
      action: StringEnum(["list", "peek", "live"] as const),
      sessionFile: Type.Optional(Type.String({ description: "peek/live: which session to read; a path or id from action list" })),
      rows: Type.Optional(Type.Number({ description: `peek: how many newest turns to return; default ${DEFAULT_ROW_LIMIT}` })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const targets = watchTargets(true);
      if (params.action === "list") {
        if (targets.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "No pi process outside this one names a session it holds. A pi opened with -c, -r or /resume and running without pi-sync-orca cannot be listed.",
              },
            ],
            details: { holds: [] },
          };
        }
        const lines = targets.map((target) => {
          const mark = target.isCurrent ? "  <-- this session" : "";
          const mode = target.mode ? ` mode=${target.mode}` : "";
          const kind = target.live ? "live" : "argv";
          return `pid ${target.pid}  ${target.sessionFile}  [${target.project}${mode} ${kind}]${target.stale ? " STALE" : ""}${mark}`;
        });
        return {
          content: [{ type: "text", text: `${targets.length} pi run${targets.length === 1 ? "" : "s"} elsewhere:\n${lines.join("\n")}` }],
          details: { holds: targets },
        };
      }

      const wanted = params.sessionFile ?? "";
      const match = targets.find((target) => target.sessionFile === wanted || target.sessionId === wanted || target.sessionFile.endsWith(wanted));
      if (wanted === "") return { content: [{ type: "text", text: "This action needs a sessionFile from action list." }], details: {} };
      if (!match) {
        return { content: [{ type: "text", text: `No pi process here holds ${wanted}. Run action list for the sessions this machine knows.` }], details: {} };
      }

      if (params.action === "live") {
        const tail = tailJournal(liveDir, match.sessionId, { offset: 0 });
        if (tail.records.length === 0) {
          return {
            content: [{ type: "text", text: `${match.sessionFile} publishes no live journal (that pi runs without pi-sync-orca). Use action peek for its newest turns instead.` }],
            details: { hold: match },
          };
        }
        const rows = tail.records.map((record) => `${record.at}  ${record.t}${record.name ? `:${record.name}` : ""}  ${record.text ?? ""}`.trimEnd());
        return {
          content: [{ type: "text", text: [`${match.sessionFile}  (pid ${match.pid}, live${match.stale ? ", stale" : ""})`, rows.join("\n")].join("\n") }],
          details: { hold: match, records: tail.records },
        };
      }

      const peek = peekSession(match.sessionFile, { rowLimit: params.rows ?? DEFAULT_ROW_LIMIT });
      const rows = peek.rows
        .filter((row) => row.text !== "")
        .map((row) => `${row.kind}${row.toolName ? `:${row.toolName}` : ""}: ${row.text.replace(/\s+/g, " ")}`);
      return {
        content: [
          {
            type: "text",
            text: [
              `${match.sessionFile}  (pid ${match.pid}, held now)`,
              peek.cwd ? `folder ${peek.cwd}` : "",
              peek.model ? `model ${peek.model}` : "",
              `${formatSize(peek.sizeBytes)}, last write ${new Date(peek.mtimeMs).toISOString()}`,
              peek.hasOlder ? `older turns left out` : "",
              rows.join("\n"),
            ]
              .filter((line) => line !== "")
              .join("\n"),
          },
        ],
        details: { hold: match, peek },
      };
    },
  });

  // ---- the panel: a live view of the other runs

  async function openPanel(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui") {
      // A host with no component surface (rpc, json, a script) gets the same
      // answer in text rather than a panel that cannot be drawn.
      const targets = watchTargets(true);
      if (targets.length === 0) {
        ctx.ui.notify("No pi process outside this one says what it holds.", "info");
        return;
      }
      const lines: string[] = [];
      for (const target of targets) {
        const claim = target.live ? (target.stale ? "stale" : "live") : "argv";
        lines.push(`pid ${target.pid}  ${target.sessionFile}  [${target.project}${target.mode ? ` ${target.mode}` : ""} ${claim}]`);
        // In a host with no panel, the journal tail is the useful part: what that
        // run last did, read from its own published records.
        const tail = tailJournal(liveDir, target.sessionId, { offset: 0 }, { maxBytes: 8 * 1024 });
        for (const record of tail.records.slice(-4)) lines.push(`      ${recordLine(record)}`);
      }
      ctx.ui.notify(lines.join("\n"), "info");
      return;
    }
    if (panel) {
      ctx.ui.notify("The external-sessions panel is already open.", "info");
      return;
    }
    let currentCtx = ctx;
    let controller: SessionsPanelController | null = null;
    await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
      const next = new SessionsPanelController(pi, () => currentCtx, () => tui.requestRender(), agentDir, {
        watchTargets: () => watchTargets(true),
        liveDir,
      });
      controller = next;
      panel = next;
      // Pi Web (ADR 0008): draw this command as a long-lived right-panel tab.
      pi.events.emit("pi-web/v1/claim-ui", {
        entry: "./web/sessions.ts",
        placement: "panel",
        props: () => next.state(),
        onMessage: (message: PanelMessage) => next.handleMessage(message),
      });
      return new SessionsTuiComponent(next, theme, () => done());
    });
    if (controller) (controller as SessionsPanelController).dispose();
    panel = null;
  }

  pi.registerCommand("orca-sessions", {
    description: "Watch the pi processes running outside this session, live: turns, tool calls and results of the run you pick",
    handler: async (_args, ctx) => {
      await openPanel(ctx);
    },
  });

  pi.registerCommand("orca-allow", {
    description: `Let this session write to its own file for ${ALLOW_MINUTES_DEFAULT} minutes, even while another pi process holds it`,
    handler: async (args, ctx) => {
      const minutes = Number.parseInt((args ?? "").trim(), 10);
      const minutesToUse = Number.isFinite(minutes) && minutes > 0 ? minutes : ALLOW_MINUTES_DEFAULT;
      allowWritesUntil = Date.now() + minutesToUse * 60_000;
      const holder = holderOfThisSession(ctx);
      ctx.ui.notify(
        holder
          ? `Writes allowed here for ${minutesToUse} minutes, while pid ${holder.pid} still holds ${holder.sessionFile}. Two writers on one session file will fork its branch.`
          : `Writes allowed here for ${minutesToUse} minutes. No other process holds this session right now, so nothing changes.`,
        "warning",
      );
    },
  });

  pi.registerCommand("orca-guard", {
    description: "Set the write guard: /orca-guard block | warn | off (saved to <agent dir>/sync-orca.json)",
    handler: async (args, ctx) => {
      const value = (args ?? "").trim().toLowerCase();
      if (value !== "block" && value !== "warn" && value !== "off") {
        ctx.ui.notify(`Usage: /orca-guard block | warn | off (now "${settings.config.guard}").`, "info");
        return;
      }
      const written = writeConfig(agentDir, { guard: value as GuardMode });
      settings = { ...settings, config: written.config };
      ctx.ui.notify(written.error ? `Guard set to "${value}", but saving failed: ${written.error}` : `Write guard is now "${value}".`, written.error ? "warning" : "info");
    },
  });

  // ---- this run's own events, published as they happen

  pi.on("turn_start", (event) => publish({ t: "turn", at: new Date(event.timestamp ?? Date.now()).toISOString(), id: String(event.turnIndex) }));
  pi.on("turn_end", (event) => publish({ t: "settled", at: new Date().toISOString(), id: event.messageEntryId }));
  pi.on("message_end", (event) => {
    const message = event.message as unknown as Record<string, unknown>;
    const role = typeof message.role === "string" ? message.role : "";
    const id = typeof message.id === "string" ? message.id : undefined;
    if (role === "user") {
      const text = contentToText(message.content);
      if (text !== "") publish({ t: "user", at: new Date().toISOString(), ...(id ? { id } : {}), text });
    } else if (role === "assistant") {
      const text = contentToText(message.content);
      if (text !== "") publish({ t: "assistant", at: new Date().toISOString(), ...(id ? { id } : {}), text });
    }
  });
  pi.on("tool_execution_start", (event) => publish({ t: "tool", at: new Date().toISOString(), id: event.toolCallId, name: event.toolName, text: argsToLine(event.args) }));
  pi.on("tool_execution_end", (event) => publish({
    t: "result",
    at: new Date().toISOString(),
    id: event.toolCallId,
    name: event.toolName,
    ok: !event.isError,
    text: summarizeResult(event.result).slice(0, RESULT_TEXT_MAX),
  }));
  pi.on("message_update", (event) => {
    if (!settings.config.deltas) return;
    const streamEvent = (event as unknown as { assistantMessageEvent?: Record<string, unknown> }).assistantMessageEvent;
    if (!streamEvent || streamEvent.type !== "text_delta" || typeof streamEvent.delta !== "string") return;
    pendingDelta += streamEvent.delta;
    if (pendingDelta.length >= 300) {
      flushDelta();
      return;
    }
    if (deltaTimer === undefined) {
      deltaTimer = setTimeout(flushDelta, DELTA_FLUSH_MS);
      deltaTimer.unref();
    }
  });
  pi.on("model_select", (_event, ctx) => writer?.heartbeat(modelLabel(ctx) ? { model: modelLabel(ctx) } : {}));

  // ---- keep the status line and ticker honest as the run goes

  pi.on("session_start", (_event, ctx) => {
    reloadConfig();
    ownSessionFile = ctx.sessionManager.getSessionFile();
    lastStatusText = undefined;
    lastWidgetLines = "";
    startPublishing(ctx);
    updateStatus(ctx);
    stopStatusPoll();
    if (ctx.mode === "tui") {
      statusTimer = setInterval(() => updateStatus(ctx), STATUS_POLL_MS);
      statusTimer.unref();
    }
    const holder = holderOfThisSession(ctx);
    if (!holder) return;
    ctx.ui.notify(
      `${holderLine(holder)}\nThis session is being driven elsewhere. /orca-sessions watches it live; writes here are refused while that holds.`,
      "warning",
    );
  });
  pi.on("turn_start", (_event, ctx) => updateStatus(ctx));
  pi.on("agent_settled", (_event, ctx) => updateStatus(ctx));
  pi.on("session_shutdown", (event) => {
    flushDelta();
    stopStatusPoll();
    writer?.close(event.reason);
    stopPublishing();
    panel?.dispose();
    panel = null;
  });
}

/** The panel's shapes, for its card and tests. */
export type { PanelState, PanelMessage, WatchTarget, JournalCursor };
