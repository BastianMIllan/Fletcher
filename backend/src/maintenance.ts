// Deliberate "we're pushing an update" flag. POST /admin/maintenance opens a window (default 2 min);
// GET /health reports maintenanceUntil; the frontend shows the "Updating FLETCHER" banner ONLY while
// it's active — not on every worker restart. Persisted to DATA_DIR so it survives the worker's OWN
// deploy restart: set the flag BEFORE the push, and the restarted worker reads it back and keeps
// reporting it until the window ends. Singleton — the worker is one process.

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";

const FILE = join(resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state")), "maintenance.json");

function load(): number {
  try {
    return existsSync(FILE) ? Number((JSON.parse(readFileSync(FILE, "utf8")) as { until?: number }).until) || 0 : 0;
  } catch {
    return 0;
  }
}

let until = load();

/** ms-epoch the current window ends, or 0 when not in maintenance (a past window reads as 0). */
export function maintenanceUntil(): number {
  return until > Date.now() ? until : 0;
}

/** Open a maintenance window of `minutes` (1–30; <=0 clears it immediately). Returns the new end time. */
export function setMaintenance(minutes: number): number {
  until = minutes > 0 ? Date.now() + Math.min(30, Math.max(1, minutes)) * 60_000 : 0;
  try {
    const tmp = `${FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify({ until }));
    renameSync(tmp, FILE);
  } catch {
    /* best-effort — the flag is a cosmetic nicety, not correctness-critical */
  }
  return until;
}
