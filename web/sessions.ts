// The external-sessions web card for Pi Web (ADR 0008, placement: "panel").
// Self-contained single module: no imports, erasable TypeScript only, and no
// syntax older Safari cannot parse — Pi Web serves this file to the browser as
// it is written.
//
// Why it moves: Pi Web re-reads the extension's `props()` after any message the
// card sends, so the card asks (`sync`) on a timer. Each answer carries only the
// live-journal records written since the last one, appended to the window the
// extension keeps — a run is watched at the pace it publishes, not by re-reading
// its session file.

type GuardMode = "block" | "warn" | "off";
type RecordKind = "start" | "end" | "note" | "turn" | "user" | "assistant" | "delta" | "tool" | "result" | "settled";

type WatchTarget = {
  key: string;
  sessionFile: string;
  sessionId: string;
  pid: number;
  project: string;
  mode?: string;
  model?: string;
  /** Heartbeat age for a live run; 0 for one found only in the process table. */
  mtimeMs: number;
  stale: boolean;
  collision?: boolean;
  live: boolean;
  isCurrent: boolean;
};

type LiveRow = {
  at: string;
  t: RecordKind;
  text: string;
  name?: string;
  ok?: boolean;
};

type LiveView = {
  sessionFile: string;
  rows: LiveRow[];
  truncated: boolean;
  rotated: boolean;
  stale: boolean;
  model?: string;
};

type TranscriptRow = {
  kind: string;
  text: string;
  toolName?: string;
  timestamp?: string;
};

type SessionPeek = {
  sessionFile: string;
  cwd?: string;
  name?: string;
  model?: string;
  mtimeMs: number;
  rows: TranscriptRow[];
  hasOlder: boolean;
};

type State = {
  generatedAt: number;
  guard: GuardMode;
  sessionsDirs: string[];
  liveDir: string;
  liveAvailable: boolean;
  procReadable: boolean;
  configError?: string;
  selfSessionFile?: string;
  selfHeld: boolean;
  selfHolder?: { pid: number; mode?: string };
  targets: WatchTarget[];
  selectedKey?: string;
  live?: LiveView;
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
.es-seg { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
.es-seg button { border: 0; border-right: 1px solid var(--border); background: transparent; color: var(--text-muted); padding: 4px 9px; font: inherit; font-size: 12px; cursor: pointer; }
.es-seg button:last-child { border-right: 0; }
.es-seg button.is-on { background: var(--accent); color: var(--bg); }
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
.es-row.is-stale { opacity: 0.68; }
.es-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--success); flex: none; }
.es-dot.argv { background: var(--text-dim); }
.es-dot.stale { background: var(--warning); }
.es-row.is-current .es-dot { background: var(--danger); }
.es-proj { font-weight: 550; }
.es-meta { color: var(--text-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.es-path { font-family: var(--card-mono); font-size: 11px; color: var(--text-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.es-pill { border: 1px solid var(--border); border-radius: 4px; padding: 1px 6px; font-size: 11px; color: var(--text-muted); white-space: nowrap; }
.es-pill.live { border-color: var(--success); color: var(--success); }
.es-pill.warn { border-color: var(--warning); color: var(--warning); }
.es-empty { padding: 14px 12px; border: 1px dashed var(--border); border-radius: 8px; color: var(--text-muted); }
.es-detail { border: 1px solid var(--border); border-radius: 8px; background: var(--bg-panel); display: flex; flex-direction: column; min-height: 0; flex: 1; }
.es-detail-head { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-bottom: 1px solid var(--border); flex: none; }
.es-rows { padding: 6px 10px 10px; overflow: auto; }
.es-r { display: flex; gap: 8px; padding: 3px 0; align-items: baseline; }
.es-k { flex: none; width: 92px; color: var(--text-dim); font-size: 11px; font-family: var(--card-mono); }
.es-k.turn { color: var(--accent); }
.es-k.tool { color: var(--text); }
.es-k.result.bad { color: var(--danger); }
.es-t { white-space: pre-wrap; word-break: break-word; font-size: 12.5px; }
.es-t.mono { font-family: var(--card-mono); font-size: 11.5px; color: var(--text-muted); }
.es-t.dim { color: var(--text-muted); }
.es-hint { padding: 6px 0 0; color: var(--text-muted); font-size: 12px; line-height: 1.5; }
.es-foot { padding: 6px 12px 10px; color: var(--text-dim); font-size: 11px; flex: none; }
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
const ICON_ASK = "M12 3v12m0 0 4-4m-4 4-4-4M4 21h16";
const ICON_STOP = "M6 6h12v12H6z";

function clockOf(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function relativeTime(ms: number): string {
  if (!ms) return "";
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 5) return "now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export default function externalSessionsCard(initial: Card) {
  let card = initial;

  const style = el("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  const root = el("div", "es");
  const head = el("div", "es-head");
  const title = el("div", "es-title", "External pi sessions");
  const count = el("div", "es-count", "");
  const spacer = el("div", "es-spacer");
  const guardSeg = el("span", "es-seg");
  for (const value of ["block", "warn", "off"]) {
    const btn = el("button", undefined, value);
    btn.type = "button";
    btn.dataset.value = value;
    btn.title =
      value === "block"
        ? "Refuse anything that would write to a session another pi process holds"
        : value === "warn"
          ? "Warn, then send anyway"
          : "No guard: this package only watches";
    btn.onclick = () => card.send({ type: "guard", value });
    guardSeg.appendChild(btn);
  }
  const watchBtn = el("button", "es-btn", "Watching");
  watchBtn.type = "button";
  watchBtn.onclick = () => card.send({ type: "watch", on: !(card.props ? card.props.watching : true) });
  const refreshBtn = el("button", "es-btn");
  refreshBtn.type = "button";
  refreshBtn.append(icon(ICON_REFRESH), el("span", undefined, "Refresh"));
  refreshBtn.onclick = () => card.send({ type: "sync" });
  head.append(title, count, spacer, guardSeg, watchBtn, refreshBtn);

  const body = el("div", "es-body");
  const foot = el("div", "es-foot", "");
  root.append(head, body, foot);
  card.el.appendChild(root);

  /** Whether the live list was scrolled to its bottom, so appending keeps up. */
  let followLive = true;

  function targetRow(state: State, target: WatchTarget): HTMLElement {
    const row = el("div", `es-row${state.selectedKey === target.key ? " is-selected" : ""}${target.isCurrent ? " is-current" : ""}${target.stale ? " is-stale" : ""}`);
    const dot = el("span", `es-dot${target.stale ? " stale" : target.live ? "" : " argv"}`);
    dot.title = target.stale
      ? "This run's heartbeat went quiet: it probably died without saying so"
      : target.live
        ? "Publishes a live journal: this row is exact"
        : "Found in the process table: it publishes nothing, so it is only visible while it runs";
    row.appendChild(dot);
    row.appendChild(el("span", "es-proj", target.project));
    row.appendChild(el("span", "es-meta", `pid ${target.pid}${target.mode ? ` · ${target.mode}` : ""}`));
    if (target.isCurrent) row.appendChild(el("span", "es-pill warn", "THIS SESSION"));
    if (target.collision) row.appendChild(el("span", "es-pill warn", "CLAIMED TWICE"));
    if (target.live) row.appendChild(el("span", "es-pill live", target.stale ? `quiet ${relativeTime(target.mtimeMs)}` : `live ${relativeTime(target.mtimeMs)}`));
    else row.appendChild(el("span", "es-pill", "argv"));
    const path = el("div", "es-path", target.sessionFile);
    row.appendChild(path);
    row.onclick = () => {
      followLive = true;
      card.send({ type: "select", key: target.key });
    };
    return row;
  }

  function liveDetail(state: State, live: LiveView, target: WatchTarget): HTMLElement {
    const detail = el("div", "es-detail");
    const headRow = el("div", "es-detail-head");
    headRow.appendChild(el("span", "es-proj", target.project));
    headRow.appendChild(
      el("span", "es-meta", `pid ${target.pid}${target.mode ? ` · ${target.mode}` : ""}${live.model ? ` · ${live.model}` : ""}${live.stale ? " · quiet" : ""}`),
    );
    headRow.appendChild(el("span", "es-spacer"));
    const askBtn = el("button", "es-btn");
    askBtn.type = "button";
    askBtn.append(icon(ICON_ASK), el("span", undefined, "Ask agent"));
    askBtn.title = "Hand this run and what it is doing to the agent of this session";
    askBtn.onclick = () => card.send({ type: "tell-agent", key: target.key });
    const stopBtn = el("button", "es-btn");
    stopBtn.type = "button";
    stopBtn.append(icon(ICON_STOP), el("span", undefined, "Stop here"));
    stopBtn.title = "Stop watching this run (the run itself is untouched)";
    stopBtn.onclick = () => card.send({ type: "clear" });
    headRow.append(askBtn, stopBtn);
    detail.append(headRow, el("div", "es-path", live.sessionFile));

    const rows = el("div", "es-rows");
    rows.addEventListener("scroll", () => {
      followLive = rows.scrollTop + rows.clientHeight >= rows.scrollHeight - 30;
    });
    for (const row of live.rows) {
      const bad = row.t === "result" && row.ok === false;
      const line = el("div", "es-r");
      const key = el("span", `es-k ${row.t}${bad ? " bad" : ""}`, row.name ? `${row.t} ${row.name}` : row.t);
      key.title = row.at;
      line.appendChild(key);
      const isMono = row.t === "tool" || row.t === "result" || row.t === "note" || row.t === "start" || row.t === "end";
      line.appendChild(el("span", `es-t${isMono ? " mono" : row.t === "delta" || row.t === "assistant" ? " dim" : ""}`, row.text || clockOf(row.at)));
      rows.appendChild(line);
    }
    detail.appendChild(rows);
    if (live.truncated) detail.appendChild(el("div", "es-hint", "Older live records were dropped: this run is older than the journal's window."));
    else detail.appendChild(el("div", "es-hint", "This run publishes its own journal, so the list below is what it did, in order, as it did it."));
    if (followLive) {
      // Wait for the rows to be laid out, then keep up with the run.
      setTimeout(() => {
        rows.scrollTop = rows.scrollHeight;
      }, 0);
    }
    return detail;
  }

  function peekDetail(peek: SessionPeek): HTMLElement {
    const detail = el("div", "es-detail");
    const headRow = el("div", "es-detail-head");
    headRow.appendChild(el("span", "es-proj", peek.name ?? peek.sessionFile.split("/").pop() ?? peek.sessionFile));
    headRow.appendChild(el("span", "es-meta", `${peek.cwd ?? "?"}${peek.model ? ` · ${peek.model}` : ""}`));
    detail.append(headRow, el("div", "es-path", peek.sessionFile));
    const rows = el("div", "es-rows");
    for (const row of peek.rows) {
      const line = el("div", "es-r");
      const key = el("span", "es-k", row.toolName ? `${row.kind} ${row.toolName}` : row.kind);
      if (row.timestamp) key.title = row.timestamp;
      line.appendChild(key);
      line.appendChild(el("span", "es-t", row.text));
      rows.appendChild(line);
    }
    detail.appendChild(rows);
    detail.appendChild(
      el("div", "es-hint", "That pi runs without pi-sync-orca, so it publishes nothing: this is the newest turns on disk, read again on each refresh."),
    );
    return detail;
  }

  function render(state: State): void {
    clearNode(body);
    count.textContent = `${state.targets.length} run${state.targets.length === 1 ? "" : "s"}`;
    for (const btn of Array.prototype.slice.call(guardSeg.children) as HTMLButtonElement[]) {
      btn.className = btn.dataset.value === state.guard ? "is-on" : "";
    }
    watchBtn.textContent = state.watching ? "Watching" : "Paused";
    watchBtn.className = `es-btn${state.watching ? " is-on" : ""}`;

    if (state.notice) body.appendChild(el("div", `es-notice ${state.notice.level}`, state.notice.text));
    if (state.configError) body.appendChild(el("div", "es-notice warning", state.configError));
    if (state.selfHeld && state.selfHolder) {
      body.appendChild(
        el(
          "div",
          "es-selfheld",
          `This session is held by pid ${state.selfHolder.pid}${state.selfHolder.mode ? ` (--mode ${state.selfHolder.mode})` : ""}. Writes from here are ${
            state.guard === "block" ? "refused" : state.guard === "warn" ? "allowed with a warning" : "allowed"
          }.`,
        ),
      );
    }
    if (!state.liveAvailable && !state.procReadable) {
      body.appendChild(
        el("div", "es-notice error", `Nothing is readable here: neither ${state.liveDir} nor a process table. The empty list says nothing about where pi is running.`),
      );
      return;
    }

    const list = el("div", "es-list");
    for (const target of state.targets) list.appendChild(targetRow(state, target));
    if (state.targets.length === 0) {
      list.appendChild(
        el("div", "es-empty", "No pi process outside this one says what it holds. A pi opened with -c, -r or /resume, running without pi-sync-orca, cannot be seen."),
      );
    }
    body.appendChild(list);

    if (state.selectedKey) {
      const target = state.targets.find((item) => item.key === state.selectedKey);
      if (state.live && target && state.live.sessionFile === target.key) body.appendChild(liveDetail(state, state.live, target));
      else if (state.peek) body.appendChild(peekDetail(state.peek));
    }

    const fresh = state.targets.filter((target) => target.live && !target.stale).length;
    const argv = state.targets.length - fresh;
    foot.textContent = `${fresh} live${argv ? ` · ${argv} from the process table` : ""} · guard ${state.guard} · ${state.liveDir}`;
    schedule();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Pi Web re-reads props after a message from the card, so the card asks. */
  function schedule(): void {
    if (timer !== undefined) clearTimeout(timer);
    const every = card.props ? card.props.refreshMs : FALLBACK_REFRESH_MS;
    timer = setTimeout(() => card.send({ type: "sync" }), Math.max(500, every));
  }

  schedule();

  return {
    update(next: Card) {
      card = next;
      const state = card.props;
      if (state) render(state);
      else schedule();
    },
    dispose() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}
