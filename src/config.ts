// One small settings file, so a machine with more than one pi home (a root
// install and a user install on the same host) can be watched as well.
//
// `<agent dir>/sync-orca.json`:
//   { "extraSessionDirs": ["/root/.pi/agent/sessions"], "guard": "block" }
//
// Nothing here decides which session is held; it only says where to look and how
// firm the write guard is. A missing or broken file is the default, not an error.

import fs from "node:fs";
import path from "node:path";

/** `block` refuses a write; `warn` says it is risky and lets it through; `off` says nothing. */
export type GuardMode = "block" | "warn" | "off";

export interface SyncOrcaConfig {
  extraSessionDirs: string[];
  guard: GuardMode;
  /** How often the open panel asks for what is new, in milliseconds. */
  refreshMs: number;
  /** Publish this run's own lock and live journal, so others can watch it. */
  journal: boolean;
  /** Include throttled reply deltas in the live journal, for a streaming watch. */
  deltas: boolean;
  /** How often a running pi refreshes its own lock (its heartbeat). */
  heartbeatMs: number;
}

export const DEFAULT_CONFIG: SyncOrcaConfig = {
  extraSessionDirs: [],
  guard: "block",
  refreshMs: 2000,
  journal: true,
  deltas: true,
  heartbeatMs: 5000,
};

export const CONFIG_FILE_NAME = "sync-orca.json";

/** What was wrong with the file, if anything, so the panel can say it once. */
export function readConfig(agentDir: string): { config: SyncOrcaConfig; error?: string; path: string } {
  const file = path.join(agentDir, CONFIG_FILE_NAME);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { config: DEFAULT_CONFIG, path: file };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      config: DEFAULT_CONFIG,
      error: `${file} is not valid JSON (${error instanceof Error ? error.message : "unknown reason"}); using defaults.`,
      path: file,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { config: DEFAULT_CONFIG, error: `${file} is not an object; using defaults.`, path: file };
  }
  const record = parsed as Record<string, unknown>;
  const config: SyncOrcaConfig = { ...DEFAULT_CONFIG };
  const notes: string[] = [];

  if (record.extraSessionDirs !== undefined) {
    if (Array.isArray(record.extraSessionDirs) && record.extraSessionDirs.every((item) => typeof item === "string")) {
      config.extraSessionDirs = (record.extraSessionDirs as string[]).filter((item) => item.trim() !== "");
    } else {
      notes.push("extraSessionDirs must be an array of paths; ignored");
    }
  }
  if (record.guard !== undefined) {
    if (record.guard === "block" || record.guard === "warn" || record.guard === "off") config.guard = record.guard;
    else notes.push(`guard must be "block", "warn" or "off"; using ${DEFAULT_CONFIG.guard}`);
  }
  if (record.refreshMs !== undefined) {
    if (typeof record.refreshMs === "number" && record.refreshMs >= 500 && record.refreshMs <= 60_000) config.refreshMs = record.refreshMs;
    else notes.push("refreshMs must be between 500 and 60000; ignored");
  }
  if (record.journal !== undefined) {
    if (typeof record.journal === "boolean") config.journal = record.journal;
    else notes.push("journal must be true or false; ignored");
  }
  if (record.deltas !== undefined) {
    if (typeof record.deltas === "boolean") config.deltas = record.deltas;
    else notes.push("deltas must be true or false; ignored");
  }
  if (record.heartbeatMs !== undefined) {
    if (typeof record.heartbeatMs === "number" && record.heartbeatMs >= 1000 && record.heartbeatMs <= 60_000) config.heartbeatMs = record.heartbeatMs;
    else notes.push("heartbeatMs must be between 1000 and 60000; ignored");
  }

  return { config, ...(notes.length > 0 ? { error: notes.join("; ") } : {}), path: file };
}

/** Write the two settings the panel changes, keeping any key it does not know. */
export function writeConfig(agentDir: string, patch: Partial<SyncOrcaConfig>): { config: SyncOrcaConfig; error?: string } {
  const current = readConfig(agentDir);
  const next: SyncOrcaConfig = { ...current.config, ...patch };
  try {
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, CONFIG_FILE_NAME), `${JSON.stringify(next, null, 2)}\n`, "utf8");
  } catch (error) {
    return { config: current.config, error: error instanceof Error ? error.message : String(error) };
  }
  return { config: next };
}
