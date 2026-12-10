/**
 * pi-sync-orca — see the pi runs that Pi Web did not start, and keep out of
 * their way.
 *
 * Pi Web runs a session by holding it in its own process. A session started
 * somewhere else — by Orca, by `pi --session …` in a terminal, by a script — is
 * held by that process instead, and Pi Web has no way to know: its session list
 * reads the files, so an Orca run looks idle, its transcript stops at whatever
 * was last loaded, and typing into it starts a second writer over the same
 * `.jsonl`. Two writers, two in-memory branches, one file: the appends
 * interleave and the branch forks under both.
 *
 * This package answers the same questions from inside the session, where pi's
 * own event bus is reachable, so nothing in Pi Web has to change:
 *
 *   - who holds which session file right now (a read-only process-table scan),
 *   - what that run is doing (a bounded read of the end of its `.jsonl`),
 *   - and a refusal, in the held session itself, when something tries to write
 *     to it from elsewhere.
 *
 * It is a pi package: install it next to any pi, and it works the same in the
 * CLI, in Pi Web, and in a host like Orca.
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
import { readConfig, writeConfig, type GuardMode } from "./config.ts";
import { peekSession, projectLabelFor, readSessionCwd, DEFAULT_ROW_LIMIT } from "./transcript.ts";
import {
  SessionsPanelController,
  SessionsTuiComponent,
  type PanelMessage,
  type PanelState,
} from "./panel.ts";

/** The status line's own slot in the extension bar. */
const STATUS_KEY = "pi-sync-orca";
/** How often an idle session refreshes the status bar so new Orca runs appear on their own. */
const STATUS_POLL_MS = 5000;
/** How long `/orca-allow` keeps writes open in this session. */
const ALLOW_MINUTES_DEFAULT = 15;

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

/** One line naming who holds this session, reused by every refusal. */
function holderLine(hold: ExternalSessionHold): string {
  const mode = hold.mode ? `, --mode ${hold.mode}` : "";
  return `another pi process already holds this session file (pid ${hold.pid}${mode}): ${hold.sessionFile}`;
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  let settings = readConfig(agentDir);
  /** Set by `/orca-allow`: writes are this session's business again, briefly. */
  let allowWritesUntil = Number.NEGATIVE_INFINITY;
  let panel: SessionsPanelController | null = null;
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  let lastStatusText: string | undefined;
  let lastWidgetHeld = false;

  function stopStatusPoll(): void {
    if (statusTimer !== undefined) {
      clearInterval(statusTimer);
      statusTimer = undefined;
    }
  }

  function startStatusPoll(ctx: ExtensionContext): void {
    stopStatusPoll();
    if (ctx.mode !== "tui") return;
    statusTimer = setInterval(() => updateStatus(ctx), STATUS_POLL_MS);
    statusTimer.unref();
  }

  function reloadConfig(): void {
    settings = readConfig(agentDir);
  }

  function sessionsDirs(): string[] {
    return [defaultSessionsDir(agentDir), ...settings.config.extraSessionDirs];
  }

  function holds(force = false): ExternalSessionHold[] {
    reloadConfig();
    return getExternalSessionHolds({ sessionsDirs: sessionsDirs(), selfPid: process.pid, ...(force ? { force: true } : {}) });
  }

  function selfHold(ctx: ExtensionContext): ExternalSessionHold | undefined {
    return findHoldForSession(holds(), ctx.sessionManager.getSessionFile());
  }

  /** The live count, in the extension status bar (plus a banner widget when THIS session is held). */
  function updateStatus(ctx: ExtensionContext): void {
    const list = holds();
    const held = findHoldForSession(list, ctx.sessionManager.getSessionFile());
    let nextText: string | undefined;
    if (list.length > 0) {
      const projects = list.map((hold) => {
        const folder = hold.processCwd && hold.processCwd !== "/" ? hold.processCwd : readSessionCwd(hold.sessionFile) ?? hold.processCwd;
        return projectLabelFor(hold.sessionFile, folder);
      });
      const shown = projects.slice(0, 2).join(", ");
      const more = projects.length > 2 ? ` +${projects.length - 2}` : "";
      nextText = held ? `⚠ held by pid ${held.pid}` : `${list.length} pi elsewhere: ${shown}${more}`;
    }
    if (nextText !== lastStatusText) {
      lastStatusText = nextText;
      ctx.ui.setStatus(STATUS_KEY, nextText);
    }
    const isHeld = held !== undefined;
    if (isHeld !== lastWidgetHeld || isHeld) {
      lastWidgetHeld = isHeld;
      if (typeof ctx.ui.setWidget === "function") {
        ctx.ui.setWidget(
          STATUS_KEY,
          held
            ? [
                `⚠ External pi (pid ${held.pid}${held.mode ? `, --mode ${held.mode}` : ""}) holds this session file — writes here are ${settings.config.guard === "block" ? "blocked" : settings.config.guard}. Run /orca-sessions to watch live.`,
              ]
            : undefined,
        );
      }
    }
  }

  // ---- the guard: a session another process holds is not written to from here

  pi.on("input", (event, ctx) => {
    // An extension's own message is not the user reaching for another writer,
    // and blocking it would leave no way to inspect the situation.
    if (event.source === "extension") return { action: "continue" };
    if (allowWritesUntil > Date.now()) return { action: "continue" };
    const hold = selfHold(ctx);
    if (!hold) return { action: "continue" };
    if (isAlwaysAllowed(event.text)) return { action: "continue" };

    const guard = settings.config.guard;
    if (guard === "off") return { action: "continue" };
    const advice =
      guard === "block"
        ? `Nothing was sent. Open that run where it is running, or run /orca-allow to write here anyway.`
        : `Sent anyway, because the guard is set to "warn". Two writers on one session file will fork its branch.`;
    ctx.ui.notify(`${holderLine(hold)}\n${advice}`, guard === "block" ? "warning" : "info");
    return guard === "block" ? { action: "handled" } : { action: "continue" };
  });

  /**
   * The paths that rewrite or move a session's own history. `/compact`, `/fork`
   * and tree navigation each append to the file, which is exactly what a session
   * another process is appending to cannot take.
   */
  function refuseIfHeld(ctx: ExtensionContext, what: string): { cancel: boolean } {
    const hold = selfHold(ctx);
    if (!hold) return { cancel: false };
    if (allowWritesUntil > Date.now() || settings.config.guard === "off") return { cancel: false };
    ctx.ui.notify(`Not ${what}: ${holderLine(hold)}`, "warning");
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
      "List the pi processes running on this machine outside this session and which session file each one holds, and read the newest turns of one of them. A session another process holds belongs to that process: read it, never write it.",
    promptSnippet: "List other pi runs on this machine and read one session's newest turns",
    promptGuidelines: [
      "Use external_sessions with action list to see which pi processes are running outside this session, and action peek to read the newest turns of one of their session files.",
      "A session listed by external_sessions is being written by another process right now. Read it through this tool; never edit or append to that file with read/write/edit tools or the shell.",
      "If the user asks about a run started elsewhere (Orca, another terminal, a script), external_sessions is how to find it; do not guess a session path.",
    ],
    parameters: Type.Object({
      action: StringEnum(["list", "peek"] as const),
      sessionFile: Type.Optional(Type.String({ description: "peek: which session file to read; a path from action list, or a session id" })),
      rows: Type.Optional(Type.Number({ description: `peek: how many newest turns to return; default ${DEFAULT_ROW_LIMIT}` })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const list = holds(true);
      if (params.action === "list") {
        if (list.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "No pi process outside this one names a session file on its command line. A pi opened with -c, -r or /resume holds a file without saying which, so it cannot be listed here.",
              },
            ],
            details: { holds: [] },
          };
        }
        const self = ctx.sessionManager.getSessionFile();
        const lines = list.map((hold) => {
          const mark = self && path.resolve(hold.sessionFile) === path.resolve(self) ? "  <-- this session" : "";
          const mode = hold.mode ? ` mode=${hold.mode}` : "";
          const folder = hold.processCwd && hold.processCwd !== "/" ? hold.processCwd : readSessionCwd(hold.sessionFile) ?? hold.processCwd;
          return `pid ${hold.pid}  ${hold.sessionFile}  [${projectLabelFor(hold.sessionFile, folder)}${mode}]${mark}`;
        });
        return {
          content: [{ type: "text", text: `${list.length} pi process${list.length === 1 ? "" : "es"} elsewhere:\n${lines.join("\n")}` }],
          details: { holds: list },
        };
      }

      const wanted = params.sessionFile ?? "";
      const match = list.find((hold) => hold.sessionFile === wanted || hold.sessionId === wanted || hold.sessionFile.endsWith(wanted));
      if (wanted === "") {
        return { content: [{ type: "text", text: "peek needs a sessionFile from action list." }], details: {} };
      }
      if (!match) {
        return {
          content: [{ type: "text", text: `No pi process here holds ${wanted}. Run action list for the paths this machine knows.` }],
          details: {},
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

  // ---- the panel: a live list, and the newest turns of the one you pick

  async function openPanel(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui") {
      // A host with no component surface (rpc, json, a script) gets the same
      // answer in text rather than a panel that cannot be drawn.
      const list = holds(true);
      if (list.length === 0) {
        ctx.ui.notify("No pi process outside this one names a session file on its command line.", "info");
        return;
      }
      ctx.ui.notify(
        list.map((hold) => `pid ${hold.pid}  ${hold.sessionFile}${hold.mode ? `  (--mode ${hold.mode})` : ""}`).join("\n"),
        "info",
      );
      return;
    }
    if (panel) {
      ctx.ui.notify("The external-sessions panel is already open.", "info");
      return;
    }
    let currentCtx = ctx;
    let controller: SessionsPanelController | null = null;
    await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
      const next = new SessionsPanelController(pi, () => currentCtx, () => tui.requestRender(), agentDir);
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
    description: "List the pi processes running outside this session, with a live read-only view of the session each one holds",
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
      const hold = selfHold(ctx);
      ctx.ui.notify(
        hold
          ? `Writes allowed here for ${minutesToUse} minutes, while pid ${hold.pid} still holds ${hold.sessionFile}. Two writers on one session file will fork its branch.`
          : `Writes allowed here for ${minutesToUse} minutes. No other process holds this session right now, so nothing changes.`,
        "warning",
      );
    },
  });

  pi.registerCommand("orca-guard", {
    description: 'Set the write guard: /orca-guard block | warn | off (saved to <agent dir>/sync-orca.json)',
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

  // ---- keep the status line honest as the run goes

  pi.on("session_start", (_event, ctx) => {
    reloadConfig();
    lastStatusText = undefined;
    lastWidgetHeld = false;
    updateStatus(ctx);
    startStatusPoll(ctx);
    const hold = selfHold(ctx);
    if (!hold) return;
    ctx.ui.notify(
      `${holderLine(hold)}\nThis session is being driven elsewhere. /orca-sessions shows its newest turns; writes here are refused while that holds.`,
      "warning",
    );
  });
  pi.on("turn_start", (_event, ctx) => updateStatus(ctx));
  pi.on("agent_settled", (_event, ctx) => updateStatus(ctx));
  pi.on("session_shutdown", () => {
    stopStatusPoll();
    panel?.dispose();
    panel = null;
  });
}

/** The panel state shape, for the card's own type copy and for tests. */
export type { PanelState, PanelMessage };
