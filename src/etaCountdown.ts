import { createHash } from "node:crypto";

// The "Estimated remaining" line for captain_job_status, as a countdown that never goes up.
//
// The API gives an honest reading on every call (eta.remaining_seconds, the typical estimate),
// which can rise between calls. People read an ETA as a promise, so this keeps the finish time it
// last showed for each job and only ever moves it earlier: a later, higher reading holds the
// countdown. The memory is per server process, bounded (MAX_JOBS, oldest dropped first) and
// forgets a job after TTL_MS or once it finishes. Keyed by a hash of the caller's API key and the
// job id, so one caller never sees another's state.

const MAX_JOBS = 1000;
const TTL_MS = 6 * 60 * 60 * 1000;
const RUNNING = new Set(["pending", "running"]);
const shown = new Map<string, { until: number; seen: number }>();

function keyFor(apiKey: string, jobId: string): string {
  return `${createHash("sha256").update(apiKey).digest("hex").slice(0, 16)}:${jobId}`;
}

function remember(key: string, until: number, now: number): void {
  shown.delete(key); // re-insert so Map order stays least recently seen first
  shown.set(key, { until, seen: now });
  while (shown.size > MAX_JOBS) shown.delete(shown.keys().next().value as string);
}

/** The typical seconds left, from either API shape: a number (current) or { typical } (older). */
export function etaSeconds(eta: unknown): number | undefined {
  if (!eta || typeof eta !== "object") return undefined;
  const r = (eta as { remaining_seconds?: unknown }).remaining_seconds;
  const s = typeof r === "number" ? r : r && typeof r === "object" ? (r as { typical?: unknown }).typical : undefined;
  return typeof s === "number" && Number.isFinite(s) ? Math.max(0, s) : undefined;
}

export function etaLine(apiKey: string, jobId: string, data: any, now: number = Date.now()): string | null {
  const key = keyFor(apiKey, jobId);
  for (const [k, v] of shown) if (now - v.seen > TTL_MS) shown.delete(k); else break;
  if (!RUNNING.has(String(data?.status))) {
    shown.delete(key);
    return data?.estimated_time_remaining_seconds != null ? `Estimated remaining: ${data.estimated_time_remaining_seconds}s` : null;
  }
  if (data?.eta && typeof data.eta === "object" && data.eta.overdue === true) {
    return "Estimated remaining: taking longer than usual";
  }
  const s = etaSeconds(data?.eta);
  if (s === undefined) return "Estimated remaining: estimating (the job is still listing its files)";
  const target = now + s * 1000;
  const prev = shown.get(key);
  const until = prev && now - prev.seen <= TTL_MS ? Math.min(prev.until, target) : target;
  remember(key, until, now);
  return `Estimated remaining: about ${Math.max(0, Math.round((until - now) / 1000))}s`;
}

/** Test hook: forget every job. */
export function resetEtaCountdowns(): void {
  shown.clear();
}

export const ETA_COUNTDOWN_LIMITS = { MAX_JOBS, TTL_MS };
