// The external-sessions web card for Pi Web (ADR 0008, placement: "panel").
// Self-contained single module: no imports, erasable TypeScript only, and no
// syntax older Safari cannot parse — Pi Web serves this file to the browser as
// it is written.

type GuardMode = "block" | "warn" | "off";

type HoldView = {
  pid: number;
  sessionId: string;
  sessionFile: string;
  project: string;
  cwd?: string;
  mode?: string;
  mtimeMs: number;
  sizeBytes: number;
  isCurrent: boolean;
};

type TranscriptRow = {
  id: string;
  kind: "user" | "assistant" | "thinking" | "tool" | "notice";
  text: string;
  toolName?: string;
  timestamp?: string;
  truncated: boolean;
};

type SessionPeek = {
  sessionFile: string;
  sessionId: string;
  cwd?: string;
  name?: string;
  model?: string;
  sizeBytes: number;
  mtimeMs: number;
  rows: TranscriptRow[];
  hasOlder: boolean;
  unreadableLines: number;
};

type State = {
  generatedAt: number;
  guard: GuardMode;
  sessionsDirs: string[];
  procReadable: boolean;
  configError?: string;
  selfSessionFile?: string;
  selfHeld: boolean;
  selfHolder?: { pid: number; mode?: string };
  holds: HoldView[];
  selectedFile?: string;
  peek?: SessionPeek;
  notice?: { level: "info" | "success" | "warning" | "error"; text: string };
  watching: boolean;
  refreshMs: number;
};

type Card = {
  el: HTMLElement;
  props: State | undefined;
  send(message: unknown): boolean;
  cancel(): boolean;
};

const SVG_NS = "http://www.w3.org/2000/svg";
const FALLBACK_REFRESH_MS = 2000;

const CSS = `
:root {
  --card-ui: var(--font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  --card-mono: ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", var(--font-mono);
}
html, body, #card { height: 100%; margin: 0; padding: 0 !important; overflow: hidden; }
.es { display: flex; flex-direction: column; height: 100%; box-sizing: border-box; background: var(--bg); color: var(--text); font-family: var(--card-ui); font-size: 13px; -webkit-font-smoothing: antialiased; }
.es-head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--bg-panel); flex: none; }
.es-title { font-weight: 600; letter-spacing: 0.01em; }
.es-count { color: var(--text-muted); font-variant-numeric: tabular-nums; }
.es-spacer { flex: 1; }
.es-btn { display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; border: 1px solid var(--border); border-radius: 6px; background: transparent; color: var(--text); font: inherit; font-size: 12px; cursor: pointer; }
.es-btn:hover { background: var(--bg-hover); }
.es-btn.is-on { border-color: var(--accent); color: var(--accent); }
.es-select { padding: 3px 6px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--text); font: inherit; font-size: 12px; }
.es-body { display: flex; flex-direction: column; gap: 10px; padding: 10px 12px; overflow: auto; flex: 1; min-height: 0; }
.es-notice { padding: 7px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg-panel); }
.es-notice.warning { border-color: var(--warning); color: var(--warning); }
.es-notice.error { border-color: var(--danger); color: var(--danger); }
.es-notice.success { border-color: var(--success); color: var(--success); }
.es-selfheld { display: flex; gap: 8px; align-items: center; padding: 8px 10px; border: 1px solid var(--danger); border-radius: 6px; color: var(--danger); background: var(--bg-panel); }
.es-list { display: flex; flex-direction: column; gap: 4px; }
.es-row { display: flex; align-items: center; gap: 8px; padding: 7px 9px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; background: var(--bg-panel); }
.es-row:hover { background: var(--bg-hover); }
.es-row.is-selected { border-color: var(--accent); background: var(--bg-selected); }
.es-row.is-current { border-color: var(--danger); }
.es-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--success); flex: none; }
.es-row.is-current .es-dot { background: var(--danger); }
.es-proj { font-weight: 550; }
.es-meta { color: var(--text-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.es-path { font-family: var(--card-mono); font-size: 11px; color: var(--text-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.es-empty { padding: 14px 12px; border: 1px dashed var(--border); border-radius: 8px; color: var(--text-muted); }
.es-peek { border: 1px solid var(--border); border-radius: 8px; background: var(--bg-panel); display: flex; flex-direction: column; min-height: 0; }
.es-peek-head { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-bottom: 1px solid var(--border); }
.es-rows { padding: 6px 10px 10px; }
.es-r { display: flex; gap: 8px; padding: 3px 0; align-items: baseline; }
.es-k { flex: none; width: 84px; color: var(--text-dim); font-size: 11px; text-transform: lowercase; }
.es-t { white-space: pre-wrap; word-break: break-word; font-size: 12.5px; }
.es-t.mono { font-family: var(--card-mono); font-size: 11.5px; color: var(--text-muted); }
.es-hint { padding: 14px 12px; color: var(--text-muted); line-height: 1.5; }
.es-foot { padding: 6px 12px 10px; color: var(--text-dim); font-size: 11px; }
`;

/** Clear a node the way every browser in scope can do it. */
function clearNode(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function el(tag: string, className?: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(path: string): SVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  const node = document.createElementNS(SVG_NS, "path");
  node.setAttribute("d", path);
  svg.appendChild(node);
  return svg;
}

const ICON_REFRESH = "M20 12a8 8 0 1 1-2.6-5.9M20 4v4h-4";
const ICON_COPY = "M9 9h10v10H9zM5 15V5h10";
const ICON_ASK = "M12 3v12m0 0 4-4m-4 4-4-4M4 21h16";

function relativeTime(ms: number): string {
  if (!ms) return "";
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function formatSize(bytes: number): string {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export default function externalSessionsCard(initial: Card) {
  let card = initial;
  const style = el("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  const root = el("div", "es");
  const body = el("div", "es-body");
  const head = el("div", "es-head");
  const title = el("div", "es-title", "External pi sessions");
  const count = el("div", "es-count", "");
  const spacer = el("div", "es-spacer");
  const guardSelect = document.createElement("select");
  guardSelect.className = "es-select";
  for (const value of ["block", "warn", "off"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = `guard: ${value}`;
    guardSelect.appendChild(option);
  }
  guardSelect.onchange = () => card.send({ type: "guard", value: guardSelect.value });
  const watchBtn = el("button", "es-btn", "Watching");
  watchBtn.onclick = () => card.send({ type: "watch", on: !(card.props?.watching ?? true) });
  const refreshBtn = el("button", "es-btn");
  refreshBtn.append(icon(ICON_REFRESH), el("span", undefined, "Refresh"));
  refreshBtn.onclick = () => {
    stopped = false;
    card.send({ type: "sync" });
  };
  head.append(title, count, spacer, guardSelect, watchBtn, refreshBtn);
  root.append(head, body);
  card.el.appendChild(root);

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Pi Web re-reads props after a message from the card, so the card asks. */
  function schedule(): void {
    if (timer !== undefined) clearTimeout(timer);
    const every = card.props?.refreshMs ?? FALLBACK_REFRESH_MS;
    timer = setTimeout(() => {
      if (stopped) return;
      if (card.props?.watching !== false) card.send({ type: "sync" });
      schedule();
    }, Math.max(500, every));
  }

  function noticeBar(state: State): HTMLElement | null {
    if (!state.procReadable) {
      const box = el("div", "es-notice warning");
      box.textContent = "This host has no readable process table, so an empty list here means \"cannot see\", not \"nothing is running\".";
      return box;
    }
    if (state.selfHeld && state.selfHolder) {
      const box = el("div", "es-selfheld");
      box.append(
        el(
          "span",
          undefined,
          `This session file is held by another pi process (pid ${state.selfHolder.pid}${state.selfHolder.mode ? `, --mode ${state.selfHolder.mode}` : ""}). Writing here would fork its branch.` +
            (state.guard === "block" ? " Writes are refused." : state.guard === "warn" ? " Writes warn only." : " The guard is off."),
        ),
      );
      return box;
    }
    if (state.configError) return el("div", "es-notice warning", state.configError);
    if (state.notice) return el("div", `es-notice ${state.notice.level}`, state.notice.text);
    return null;
  }

  function holdRow(state: State, hold: HoldView): HTMLElement {
    const row = el("div", `es-row${hold.isCurrent ? " is-current" : ""}${state.selectedFile === hold.sessionFile ? " is-selected" : ""}`);
    row.append(el("span", "es-dot"));
    const main = el("div");
    main.style.minWidth = "0";
    main.style.flex = "1";
    main.append(
      el(
        "div",
        "es-proj",
        `${hold.project}${hold.mode ? ` · ${hold.mode}` : ""} · pid ${hold.pid}`,
      ),
    );
    main.append(el("div", "es-meta", `${relativeTime(hold.mtimeMs)} · ${formatSize(hold.sizeBytes)}${hold.isCurrent ? " · this session" : ""}`));
    main.append(el("div", "es-path", hold.sessionFile));
    row.append(main);
    row.onclick = () => card.send({ type: "select", sessionFile: hold.sessionFile });
    return row;
  }

  function peekBlock(state: State): HTMLElement | null {
    const peek = state.peek;
    if (!peek || state.selectedFile !== peek.sessionFile) return null;
    const box = el("div", "es-peek");
    const bar = el("div", "es-peek-head");
    bar.append(el("div", "es-title", peek.name ?? peek.sessionId.slice(0, 8)));
    const meta: string[] = [];
    if (peek.cwd) meta.push(peek.cwd);
    if (peek.model) meta.push(peek.model);
    meta.push(`${formatSize(peek.sizeBytes)} · last write ${relativeTime(peek.mtimeMs)}`);
    bar.append(el("div", "es-meta", meta.join("  ·  ")));
    bar.append(el("div", "es-spacer"));

    const copyBtn = el("button", "es-btn");
    copyBtn.append(icon(ICON_COPY), el("span", undefined, "Copy path"));
    copyBtn.onclick = () => {
      const path = peek.sessionFile;
      const area = document.createElement("textarea");
      area.value = path;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
      } catch {
        // A denied clipboard leaves the path in the row's title, which is enough.
      }
      area.remove();
      copyBtn.textContent = "Copied";
      setTimeout(() => {
        clearNode(copyBtn);
      copyBtn.append(icon(ICON_COPY), el("span", undefined, "Copy path"));
      }, 1200);
    };

    const askBtn = el("button", "es-btn");
    askBtn.append(icon(ICON_ASK), el("span", undefined, "Ask agent"));
    askBtn.onclick = () => card.send({ type: "tell-agent", sessionFile: peek.sessionFile });
    const closeBtn = el("button", "es-btn", "Close");
    closeBtn.onclick = () => card.send({ type: "clear" });
    bar.append(askBtn, copyBtn, closeBtn);

    const rows = el("div", "es-rows");
    if (peek.hasOlder) rows.append(el("div", "es-meta", `… older turns left out · showing the last ${peek.rows.length}`));
    for (const row of peek.rows) {
      const line = el("div", "es-r");
      line.append(el("div", "es-k", row.toolName ? `${row.kind}:${row.toolName}` : row.kind));
      const text = el("div", `es-t${row.kind === "tool" || row.kind === "thinking" ? " mono" : ""}`, row.text === "" && row.kind === "thinking" ? "(thinking)" : row.text);
      line.append(text);
      rows.append(line);
    }
    if (peek.unreadableLines > 0) rows.append(el("div", "es-meta", `${peek.unreadableLines} line(s) could not be read — the file is being written right now.`));
    box.append(bar, rows);
    return box;
  }

  function render(): void {
    const state = card.props;
    clearNode(body);
    if (!state) {
      body.append(el("div", "es-hint", "Loading…"));
      count.textContent = "";
      return;
    }
    count.textContent = state.holds.length === 0 ? "" : String(state.holds.length);
    guardSelect.value = state.guard;
    watchBtn.textContent = state.watching ? "Watching" : "Paused";
    watchBtn.classList.toggle("is-on", state.watching);

    const bar = noticeBar(state);
    if (bar) body.append(bar);

    if (state.holds.length === 0) {
      const empty = el("div", "es-empty");
      empty.textContent = "No pi process outside this session names a session file it holds.";
      body.append(empty);
      const hint = el("div", "es-hint");
      hint.textContent =
        "pi-sync-orca watches every pi started with --session or --session-id under " +
        state.sessionsDirs.join(" and ") +
        " — Orca runs, another terminal, a script. A pi opened with -c, -r or /resume never says which file it holds, so it cannot appear here. The newest turns of whichever run you pick appear below, read from disk, without touching it.";
      body.append(hint);
    } else {
      const list = el("div", "es-list");
      for (const hold of state.holds) list.append(holdRow(state, hold));
      body.append(list);
      const peek = peekBlock(state);
      if (peek) body.append(peek);
      else body.append(el("div", "es-hint", "Pick a run above to read its newest turns."));
    }

    body.append(el("div", "es-foot", `guard: ${state.guard} · /orca-sessions · /orca-allow 15 · /orca-guard block|warn|off`));
  }

  render();
  schedule();

  return {
    update(next: Card) {
      card = next;
      render();
    },
    dispose() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      root.remove();
    },
  };
}
