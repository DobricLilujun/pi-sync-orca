// The session panel: which pi runs are alive on this machine, and what the one
// you picked is doing right now.
//
// Pi Web draws it as a right-panel tab (ADR 0008 `placement: "panel"`); the pi
// CLI draws the same state as a text component. Both read one controller, so the
// answer cannot drift between them. The web card asks for fresh state on a timer
// — Pi Web re-reads `props()` after each message the card sends — which is what
// makes the view move: each answer carries only the journal records that arrived
// since the last one, appended rather than re-read.

import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Key, matchesKey } from "@earendil-works/pi-tui";
import { defaultSessionsDir, getExternalSessionHolds, type ExternalSessionHold } from "./detect.ts";
import { readConfig, writeConfig, type GuardMode, type SyncOrcaConfig } from "./config.ts";
import { lockIsLocal, readLiveLocks, tailJournal, type JournalCursor, type JournalRecord } from "./live.ts";
import { peekSession, projectLabelFor, readSessionCwd, type SessionPeek } from "./transcript.ts";

/** A pi run worth watching, from its lock, from the process table, or both. */
export interface WatchTarget {
  /** Stable row key: the session file. */
  key: string;
  sessionFile: string;
  sessionId: string;
  pid: number;
  mode?: string;
  project: string;
  /** Heartbeat age in ms for a live run; 0 for one found in the process table. */
  mtimeMs: number;
  /** A live claim whose heartbeat went quiet: the run probably died. */
  stale: boolean;
  /** Another process claims the same session file: the race, made visible. */
  collision?: boolean;
  model?: string;
  /** True when the run publishes a lock and a live journal. */
  live: boolean;
  isCurrent: boolean;
}

/** One journal row, as the panel shows it. */
export interface LiveRow {
  at: string;
  t: JournalRecord["t"];
  name?: string;
  text: string;
  ok?: boolean;
}

export interface LiveView {
  sessionFile: string;
  sessionId: string;
  rows: LiveRow[];
  /** Records existed before this window. */
  truncated: boolean;
  /** The journal rotated while we watched it. */
  rotated: boolean;
  stale: boolean;
  model?: string;
}

export interface PanelNotice {
  level: "info" | "success" | "warning" | "error";
  text: string;
}

export interface PanelState {
  generatedAt: number;
  guard: GuardMode;
  sessionsDirs: string[];
  liveDir: string;
  /** The live directory could be read at all: without it, an empty list means nothing. */
  liveAvailable: boolean;
  /** A process table was readable, which is where runs without a lock are found. */
  procReadable: boolean;
  configError?: string;
  selfSessionFile?: string;
  selfHeld: boolean;
  selfHolder?: { pid: number; mode?: string };
  /** A run without this package is watching us: no lock, so only a guess. */
  selfHeldSuspected?: boolean;
  targets: WatchTarget[];
  selectedKey?: string;
  live?: LiveView;
  peek?: SessionPeek;
  notice?: PanelNotice;
  watching: boolean;
  refreshMs: number;
}

export type PanelMessage =
  | { type: "sync" }
  | { type: "select"; key: string }
  | { type: "clear" }
  | { type: "watch"; on: boolean }
  | { type: "guard"; value: GuardMode }
  | { type: "tell-agent"; key: string };

/** Rows the panel keeps for one run, so a long run cannot outgrow the card. */
const LIVE_ROWS_KEPT = 200;
/** Rows the TUI lists at once; the terminal is not tall. */
const TUI_TARGET_ROWS = 10;
/** How often the file behind a live run is re-read, in syncs, for size and history. */
const PEEK_EVERY_SYNCS = 4;
/** Rows one card answer carries: the window a watcher sees, not the whole run. */
const LIVE_ROWS_SHOWN = 60;

export interface PanelOptions {
  /** Where the runs come from. The default reads this machine's locks and process table. */
  watchTargets?: () => WatchTarget[];
  /** The live directory, for journal tails. */
  liveDir?: string;
}

function hasReadableProc(): boolean {
  try {
    return fs.readdirSync("/proc").some((name) => /^\d+$/.test(name));
  } catch {
    return false;
  }
}

function liveDirUsable(liveDir: string): boolean {
  try {
    return fs.statSync(liveDir).isDirectory();
  } catch {
    return false;
  }
}

/** A journal record as one display row. */
function rowOf(record: JournalRecord): LiveRow {
  return {
    at: record.at,
    t: record.t,
    ...(record.name ? { name: record.name } : {}),
    ...(record.ok !== undefined ? { ok: record.ok } : {}),
    text: record.text ?? "",
  };
}

export class SessionsPanelController {
  private notice: PanelNotice | undefined;
  private selectedKey: string | undefined;
  private live: LiveView | undefined;
  private cursor: JournalCursor = { offset: 0 };
  private peek: SessionPeek | undefined;
  private syncCount = 0;
  private config: SyncOrcaConfig;
  private configError: string | undefined;
  private watching = true;
  private disposed = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly liveDir: string;
  private readonly watch: () => WatchTarget[];

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly getCtx: () => ExtensionContext,
    private readonly redraw: () => void,
    private readonly agentDir: string,
    options: PanelOptions = {},
  ) {
    const read = readConfig(agentDir);
    this.config = read.config;
    this.configError = read.error;
    this.liveDir = options.liveDir ?? path.join(agentDir, "live");
    this.watch =
      options.watchTargets ??
      (() => {
        // The default path: locks published by other pi processes, plus pi
        // processes found in the process table that publish nothing.
        const targets: WatchTarget[] = readLiveLocks(this.liveDir)
          .filter((entry) => lockIsLocal(entry.lock))
          .map((entry) => ({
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
            isCurrent: false,
          }));
        const seen = new Set(targets.map((target) => path.resolve(target.sessionFile)));
        const holds: ExternalSessionHold[] = getExternalSessionHolds({
          sessionsDirs: [defaultSessionsDir(agentDir), ...readConfig(agentDir).config.extraSessionDirs],
          selfPid: process.pid,
          force: true,
        });
        for (const hold of holds) {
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
            isCurrent: false,
          });
        }
        return targets;
      });
    this.startTimer();
  }

  /** The card re-asks on its own; the TUI needs a timer to stay alive. */
  private startTimer(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => this.sync(), this.config.refreshMs);
    this.timer.unref();
  }

  sessionsDirs(): string[] {
    return [defaultSessionsDir(this.agentDir), ...this.config.extraSessionDirs];
  }

  /** Pull what is new for the selected run. */
  sync(): void {
    if (this.disposed) return;
    this.syncCount += 1;
    if (this.selectedKey) this.followSelected();
    this.redraw();
  }

  private followSelected(): void {
    const target = this.watch().find((item) => item.key === this.selectedKey);
    if (!target) return;
    if (target.live) {
      const tail = tailJournal(this.liveDir, target.sessionId, this.cursor);
      this.cursor = tail.cursor;
      const rows = [...(this.live?.rows ?? []), ...tail.records.map(rowOf)].slice(-LIVE_ROWS_KEPT);
      this.live = {
        sessionFile: target.sessionFile,
        sessionId: target.sessionId,
        rows,
        truncated: tail.truncated || (this.live?.truncated ?? false),
        rotated: tail.rotated,
        stale: target.stale,
        ...(target.model ? { model: target.model } : {}),
      };
    } else {
      this.live = undefined;
    }
    // The file behind a live run still carries what happened before it started
    // publishing, and its size and last write. Re-read it occasionally, not always.
    if (this.live === undefined || this.syncCount % PEEK_EVERY_SYNCS === 0) {
      this.peek = peekSession(target.sessionFile);
    }
  }

  state(): PanelState {
    const ctx = this.getCtx();
    const selfSessionFile = ctx.sessionManager.getSessionFile();
    const read = readConfig(this.agentDir);
    this.config = read.config;
    this.configError = read.error;
    const targets = this.watch().map((target) => ({
      ...target,
      isCurrent: selfSessionFile !== undefined && path.resolve(target.sessionFile) === path.resolve(selfSessionFile) && target.pid !== process.pid,
    }));
    const mine = targets.find((target) => target.isCurrent && !target.stale);
    return {
      generatedAt: Date.now(),
      guard: this.config.guard,
      sessionsDirs: this.sessionsDirs(),
      liveDir: this.liveDir,
      liveAvailable: liveDirUsable(this.liveDir),
      // An empty `/proc` reads as "no sessions", which would be a lie: say so.
      procReadable: hasReadableProc(),
      ...(this.configError ? { configError: this.configError } : {}),
      ...(selfSessionFile ? { selfSessionFile } : {}),
      selfHeld: mine !== undefined,
      ...(mine ? { selfHolder: { pid: mine.pid, ...(mine.mode ? { mode: mine.mode } : {}) } } : {}),
      targets,
      ...(this.selectedKey ? { selectedKey: this.selectedKey } : {}),
      ...(this.live && this.live.sessionFile === this.selectedKey ? { live: { ...this.live, rows: this.live.rows.slice(-LIVE_ROWS_SHOWN) } } : {}),
      ...(this.peek ? { peek: this.peek } : {}),
      ...(this.notice ? { notice: this.notice } : {}),
      watching: this.watching,
      refreshMs: this.config.refreshMs,
    };
  }

  select(key: string): void {
    this.selectedKey = key;
    this.cursor = { offset: 0 };
    this.live = undefined;
    this.peek = peekSession(key);
    // Pull what the run published before the panel opened, so the first answer
    // is already the run's recent history rather than an empty list.
    this.followSelected();
    this.redraw();
  }

  clearSelection(): void {
    this.selectedKey = undefined;
    this.live = undefined;
    this.peek = undefined;
    this.redraw();
  }

  setGuard(value: GuardMode): void {
    const written = writeConfig(this.agentDir, { guard: value });
    this.config = written.config;
    this.notice = written.error
      ? { level: "error", text: `Could not save the guard setting: ${written.error}` }
      : { level: "info", text: `Write guard is now "${value}".` };
    this.redraw();
  }

  setWatching(on: boolean): void {
    this.watching = on;
    this.redraw();
  }

  /** Ask this session's agent about another run: the path plus what it is doing. */
  tellAgent(key: string, triggerTurn: boolean): void {
    const target = this.watch().find((item) => item.key === key);
    const peek = peekSession(key, { rowLimit: 8 });
    const liveRows = this.live && this.live.sessionFile === key ? this.live.rows.slice(-6) : [];
    const activity = liveRows.length > 0
      ? `What it is doing now:\n${liveRows.map((row) => `${row.t}${row.name ? `:${row.name}` : ""}: ${row.text.replace(/\s+/g, " ").slice(0, 200)}`).join("\n")}`
      : peek.rows.length > 0
        ? `Its newest turns:\n${peek.rows.slice(-4).map((row) => `${row.kind}${row.toolName ? `:${row.toolName}` : ""}: ${row.text.replace(/\s+/g, " ").slice(0, 200)}`).join("\n")}`
        : "";
    const text = [
      `Another pi process is running this session: ${key}`,
      `It runs as pid ${target?.pid ?? "?"}${target?.mode ? ` (--mode ${target.mode})` : ""}${target?.live ? ", publishing a live journal" : ""}.`,
      peek.cwd || target?.project ? `Its folder: ${peek.cwd ?? target?.project}` : "",
      peek.model || target?.model ? `Its model: ${peek.model ?? target?.model}` : "",
      activity,
      "Read that file if you need more. Do not write to it: the other process owns it.",
    ]
      .filter((line) => line !== "")
      .join("\n");
    try {
      void this.pi.sendUserMessage(text, { expandPromptTemplates: false });
      this.notice = { level: "success", text: triggerTurn ? "Sent to this session's agent." : "Queued for this session's agent." };
    } catch (error) {
      this.notice = {
        level: "error",
        text: `Could not hand this to the agent: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    this.redraw();
  }

  setNotice(notice: PanelNotice | undefined): void {
    this.notice = notice;
    this.redraw();
  }

  handleMessage(message: PanelMessage): void {
    switch (message.type) {
      case "sync":
        if (this.watching) this.sync();
        return;
      case "select":
        this.select(message.key);
        return;
      case "clear":
        this.clearSelection();
        return;
      case "watch":
        this.setWatching(message.on);
        return;
      case "guard":
        this.setGuard(message.value);
        return;
      case "tell-agent":
        this.tellAgent(message.key, true);
        return;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** The same panel for the pi CLI: the runs, then the live rows of the selection. */
export class SessionsTuiComponent implements Component {
  constructor(
    private readonly controller: SessionsPanelController,
    private readonly theme: Theme,
    private readonly onClose: () => void,
  ) {}

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || data === "q") {
      this.onClose();
      return;
    }
    const state = this.controller.state();
    if (data === "r") {
      this.controller.sync();
      return;
    }
    if (data === "g") {
      const next: GuardMode = state.guard === "block" ? "warn" : state.guard === "warn" ? "off" : "block";
      this.controller.setGuard(next);
      return;
    }
    if (data === "ArrowDown" || data === "j") {
      this.move(state, 1);
      return;
    }
    if (data === "ArrowUp" || data === "k") {
      this.move(state, -1);
      return;
    }
  }

  private move(state: PanelState, delta: number): void {
    if (state.targets.length === 0) return;
    const index = state.targets.findIndex((target) => target.key === state.selectedKey);
    const nextIndex = Math.min(Math.max(index < 0 ? 0 : index + delta, 0), state.targets.length - 1);
    this.controller.select(state.targets[nextIndex].key);
  }

  render(): string[] {
    const state = this.controller.state();
    const { theme } = this;
    const lines: string[] = [
      // The first line's words name Pi Web's right-panel tab.
      theme.bold("External pi sessions"),
      theme.fg("dim", state.liveDir),
    ];
    if (state.configError) lines.push(theme.fg("warning", state.configError));
    if (!state.liveAvailable && !state.procReadable) {
      lines.push(theme.fg("warning", "Neither the live directory nor a process table is readable here, so this list is empty wherever pi is running."));
      return lines;
    }
    lines.push("");
    if (state.targets.length === 0) {
      lines.push(theme.fg("muted", "No pi process outside this one names a session it holds."));
    }
    for (const target of state.targets.slice(0, TUI_TARGET_ROWS)) {
      const mark = target.isCurrent ? theme.fg("error", "!") : target.stale ? theme.fg("warning", "?") : theme.fg("success", "•");
      const kind = target.live ? (target.stale ? "stale" : "live") : "argv";
      lines.push(`${mark} pid ${String(target.pid).padEnd(7)} ${target.project}${target.mode ? ` (${target.mode})` : ""} ${kind}`);
    }
    if (state.targets.length > TUI_TARGET_ROWS) lines.push(theme.fg("dim", `… +${state.targets.length - TUI_TARGET_ROWS} more`));

    if (state.live && state.live.rows.length > 0) {
      lines.push("");
      lines.push(theme.bold("live"));
      for (const row of state.live.rows.slice(-14)) {
        const label = row.name ? `${row.t}:${row.name}` : row.t;
        lines.push(`${theme.fg("muted", label.padEnd(16))} ${row.text.replace(/\s+/g, " ").slice(0, 160)}`);
      }
    } else if (state.peek && state.peek.rows.length > 0) {
      lines.push("");
      lines.push(theme.bold(state.peek.name ?? state.peek.sessionId.slice(0, 8)));
      for (const row of state.peek.rows.slice(-10)) {
        const label = row.toolName ? `${row.kind}:${row.toolName}` : row.kind;
        lines.push(`${theme.fg("muted", label.padEnd(16))} ${row.text.replace(/\s+/g, " ").slice(0, 160)}`);
      }
    }

    lines.push("");
    if (state.notice) lines.push(theme.fg(state.notice.level === "error" ? "error" : state.notice.level === "success" ? "success" : "warning", state.notice.text));
    lines.push(theme.fg("dim", `↑↓ select · r refresh · g guard (${state.guard}) · esc close · /orca-allow lets this session write again`));
    return lines;
  }

  invalidate(): void {}
}
