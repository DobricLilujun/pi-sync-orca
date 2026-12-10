// The session panel: what pi processes are running on this machine right now,
// which session each one holds, and the newest turns of the one you pick.
//
// Pi Web draws it as a right-panel tab (ADR 0008 `placement: "panel"`); the pi
// CLI draws the same state as a text component. Both read one controller, so the
// answer cannot drift between them. The web card asks for fresh state on a timer
// — Pi Web re-reads `props()` after each message the card sends — which is also
// what makes a live view of another process's session possible without Pi Web
// knowing anything about this package.

import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Key, matchesKey } from "@earendil-works/pi-tui";
import {
  defaultSessionsDir,
  findHoldForSession,
  getExternalSessionHolds,
  type ExternalSessionHold,
} from "./detect.ts";
import { readConfig, writeConfig, type GuardMode, type SyncOrcaConfig } from "./config.ts";
import { peekSession, projectLabelFor, readSessionCwd, type SessionPeek } from "./transcript.ts";

/** A held session as the card shows it. */
export interface HoldView {
  pid: number;
  sessionId: string;
  sessionFile: string;
  /** `<project>/<dir>` label, from the session's own cwd. */
  project: string;
  cwd?: string;
  /** `rpc` for an orchestrated host such as Orca. */
  mode?: string;
  mtimeMs: number;
  sizeBytes: number;
  /** True when this is the session the panel is running inside. */
  isCurrent: boolean;
}

export interface PanelNotice {
  level: "info" | "success" | "warning" | "error";
  text: string;
}

export interface PanelState {
  generatedAt: number;
  guard: GuardMode;
  sessionsDirs: string[];
  /** A process table was readable: without one, an empty list means nothing. */
  procReadable: boolean;
  configError?: string;
  /** The session this pi is in. */
  selfSessionFile?: string;
  selfHeld: boolean;
  selfHolder?: { pid: number; mode?: string };
  holds: HoldView[];
  selectedFile?: string;
  peek?: SessionPeek;
  notice?: PanelNotice;
  /** True while the card keeps asking for fresh state. */
  watching: boolean;
  refreshMs: number;
}

export type PanelMessage =
  | { type: "sync" }
  | { type: "select"; sessionFile: string }
  | { type: "clear" }
  | { type: "watch"; on: boolean }
  | { type: "guard"; value: GuardMode }
  | { type: "tell-agent"; sessionFile: string };

/** Rows the TUI shows at once; the terminal is not tall. */
const TUI_ROW_LIMIT = 14;

function holdView(hold: ExternalSessionHold, selfSessionFile: string | undefined): HoldView {
  let sizeBytes = 0;
  let mtimeMs = 0;
  try {
    const stat = fs.statSync(hold.sessionFile);
    sizeBytes = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    // Gone between the scan and the stat: the row still shows, as stale.
  }
  // A launcher often sits at "/" — then the session's own header names the folder.
  const folder = hold.processCwd && hold.processCwd !== "/" ? hold.processCwd : readSessionCwd(hold.sessionFile) ?? hold.processCwd;
  return {
    pid: hold.pid,
    sessionId: hold.sessionId,
    sessionFile: hold.sessionFile,
    project: projectLabelFor(hold.sessionFile, folder),
    ...(hold.processCwd ? { cwd: hold.processCwd } : {}),
    ...(hold.mode ? { mode: hold.mode } : {}),
    mtimeMs,
    sizeBytes,
    isCurrent: selfSessionFile !== undefined && path.resolve(hold.sessionFile) === path.resolve(selfSessionFile),
  };
}

export class SessionsPanelController {
  private notice: PanelNotice | undefined;
  private selectedFile: string | undefined;
  private peek: SessionPeek | undefined;
  private config: SyncOrcaConfig;
  private configError: string | undefined;
  private watching = true;
  private disposed = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly getCtx: () => ExtensionContext,
    private readonly redraw: () => void,
    private readonly agentDir: string,
    /** Where the holds come from. The default is the machine's own process table. */
    private readonly scan: (force?: boolean) => ExternalSessionHold[] = (force) =>
      getExternalSessionHolds({
        sessionsDirs: [defaultSessionsDir(agentDir), ...readConfig(agentDir).config.extraSessionDirs],
        selfPid: process.pid,
        ...(force ? { force: true } : {}),
      }),
  ) {
    const read = readConfig(agentDir);
    this.config = read.config;
    this.configError = read.error;
    this.refresh();
    this.startTimer();
  }

  /** The card re-asks on its own; the TUI needs a timer to stay alive. */
  private startTimer(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => this.refresh(), this.config.refreshMs);
    this.timer.unref();
  }

  sessionsDirs(): string[] {
    return [defaultSessionsDir(this.agentDir), ...this.config.extraSessionDirs];
  }

  /** Fresh process table, fresh rows. */
  refresh(): void {
    if (this.disposed) return;
    const changed = this.peek === undefined || this.peek.sessionFile === this.selectedFile;
    if (changed && this.selectedFile) this.peek = peekSession(this.selectedFile);
    this.redraw();
  }

  state(): PanelState {
    const ctx = this.getCtx();
    const selfSessionFile = ctx.sessionManager.getSessionFile();
    const read = readConfig(this.agentDir);
    this.config = read.config;
    this.configError = read.error;
    const holds = this.scan(true);
    const selfHold = findHoldForSession(holds, selfSessionFile);
    return {
      generatedAt: Date.now(),
      guard: this.config.guard,
      sessionsDirs: this.sessionsDirs(),
      // An empty `/proc` reads as "no sessions", which would be a lie: say so.
      procReadable: hasReadableProc(),
      ...(this.configError ? { configError: this.configError } : {}),
      ...(selfSessionFile ? { selfSessionFile } : {}),
      selfHeld: selfHold !== undefined,
      ...(selfHold ? { selfHolder: { pid: selfHold.pid, ...(selfHold.mode ? { mode: selfHold.mode } : {}) } } : {}),
      holds: holds.map((hold) => holdView(hold, selfSessionFile)),
      ...(this.selectedFile ? { selectedFile: this.selectedFile } : {}),
      ...(this.peek && this.peek.sessionFile === this.selectedFile ? { peek: this.peek } : {}),
      ...(this.notice ? { notice: this.notice } : {}),
      watching: this.watching,
      refreshMs: this.config.refreshMs,
    };
  }

  select(sessionFile: string): void {
    this.selectedFile = sessionFile;
    this.peek = peekSession(sessionFile);
    this.redraw();
  }

  clearSelection(): void {
    this.selectedFile = undefined;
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

  /** Ask this session's agent about another run: the path plus its last turns. */
  tellAgent(sessionFile: string, triggerTurn: boolean): void {
    const peek = peekSession(sessionFile, { rowLimit: 8 });
    const last = peek.rows
      .slice(-4)
      .map((row) => `${row.kind}${row.toolName ? `:${row.toolName}` : ""}: ${row.text.replace(/\s+/g, " ").slice(0, 200)}`)
      .join("\n");
    const text = [
      `Another pi process is running this session: ${peek.sessionFile}`,
      peek.cwd ? `Its folder: ${peek.cwd}` : "",
      peek.model ? `Its model: ${peek.model}` : "",
      last === "" ? "" : `Its newest turns:\n${last}`,
      "Read that file if you need more. Do not write to it: the other process owns it.",
    ]
      .filter((line) => line !== "")
      .join("\n");
    try {
      void this.pi.sendUserMessage(text, { expandPromptTemplates: false });
      this.notice = { level: "success", text: "Sent to this session's agent." };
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
        if (this.watching) this.refresh();
        return;
      case "select":
        this.select(message.sessionFile);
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
        this.tellAgent(message.sessionFile, true);
        return;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** Whether `/proc` gave us anything at all this run. */
function hasReadableProc(): boolean {
  try {
    return fs.readdirSync("/proc").some((name) => /^\d+$/.test(name));
  } catch {
    return false;
  }
}

/** The same panel for the pi CLI: rows, then the newest turns of the selection. */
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
      this.controller.refresh();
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
    if (state.holds.length === 0) return;
    const index = state.holds.findIndex((hold) => hold.sessionFile === state.selectedFile);
    const nextIndex = Math.min(Math.max(index < 0 ? 0 : index + delta, 0), state.holds.length - 1);
    this.controller.select(state.holds[nextIndex].sessionFile);
  }

  render(): string[] {
    const state = this.controller.state();
    const { theme } = this;
    const lines: string[] = [
      // The first line's words name Pi Web's right-panel tab.
      theme.bold("External pi sessions"),
      theme.fg("dim", state.sessionsDirs.join("  ·  ")),
    ];
    if (state.configError) lines.push(theme.fg("warning", state.configError));
    if (!state.procReadable) {
      lines.push(theme.fg("warning", "No readable process table here, so this list is empty wherever pi is running."));
      return lines;
    }
    lines.push("");
    if (state.holds.length === 0) {
      lines.push(theme.fg("muted", "No pi process outside this one names a session it holds."));
      lines.push(theme.fg("dim", "A pi opened with -c, -r or /resume says nothing about its file on the command line, so it cannot appear here."));
    }
    for (const hold of state.holds.slice(0, TUI_ROW_LIMIT)) {
      const mark = hold.isCurrent ? theme.fg("error", "!") : theme.fg("success", "•");
      const mode = hold.mode ? theme.fg("muted", ` (${hold.mode})`) : "";
      lines.push(`${mark} pid ${String(hold.pid).padEnd(7)} ${hold.project}${mode}`);
    }
    if (state.holds.length > TUI_ROW_LIMIT) lines.push(theme.fg("dim", `… +${state.holds.length - TUI_ROW_LIMIT} more`));

    if (state.peek) {
      lines.push("");
      lines.push(theme.bold(`${state.peek.name ?? state.peek.sessionId}`));
      if (state.peek.hasOlder) lines.push(theme.fg("dim", `… older turns left out (showing the last ${state.peek.rows.length})`));
      for (const row of state.peek.rows.slice(-12)) {
        const label = row.toolName ? `${row.kind}:${row.toolName}` : row.kind;
        const text = row.text.replace(/\s+/g, " ").slice(0, 160);
        lines.push(`${theme.fg("muted", label.padEnd(12))} ${text}`);
      }
    }

    lines.push("");
    if (state.notice) lines.push(theme.fg(state.notice.level === "error" ? "error" : state.notice.level === "success" ? "success" : "warning", state.notice.text));
    lines.push(theme.fg("dim", `↑↓ select · r refresh · g guard (${state.guard}) · esc close · /orca-allow lets this session write again`));
    return lines;
  }

  invalidate(): void {}
}
