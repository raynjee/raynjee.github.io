// Per-engine translation speed and request activity tracking.
// Speed samples come from real book translations. Recent request counts feed
// the "Least busy API" label in the engine comparison.

import type { ProviderConfig, ProviderId } from "../types";
import {
  PROVIDER_ORDER,
  getApiKeys,
  getProviderConfig,
  getProviderMeta,
  recommendedRpmFor,
} from "./catalog";

export const SPEED_UPDATED_EVENT = "raynets:engine-speed";
const SPEED_KEY = "raynets.engine-speed.v1";
const BUSY_WINDOW_MS = 60_000;

export interface EngineSpeedStats {
  provider: ProviderId;
  model: string;
  samples: number;
  totalMs: number;
  totalChars: number;
  totalWords: number;
  lastMs: number;
  lastChars: number;
  lastAt: number;
}

export type EngineSpeedMap = Partial<Record<ProviderId, EngineSpeedStats>>;

export interface EngineHighlights {
  fastest: ProviderId | null;
  leastBusy: ProviderId | null;
}

function isBrowser(): boolean {
  return typeof window !== "undefined";
}

export function getEngineSpeedStats(): EngineSpeedMap {
  if (!isBrowser()) return {};
  try {
    const raw = window.localStorage.getItem(SPEED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as EngineSpeedMap;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveSpeedStats(map: EngineSpeedMap) {
  if (!isBrowser()) return;
  window.localStorage.setItem(SPEED_KEY, JSON.stringify(map));
  window.dispatchEvent(new Event(SPEED_UPDATED_EVENT));
}

/** Add one successful translation call to the saved stats. */
export function recordEngineSpeed(sample: {
  provider: ProviderId;
  model: string;
  durationMs: number;
  chars: number;
  words?: number;
}) {
  const durationMs = Math.max(1, Math.round(sample.durationMs));
  const chars = Math.max(0, Math.round(sample.chars));
  if (chars === 0) return;
  const words = Math.max(0, Math.round(sample.words ?? 0));
  const map = getEngineSpeedStats();
  const prev = map[sample.provider];
  map[sample.provider] = {
    provider: sample.provider,
    model: sample.model,
    samples: (prev?.samples ?? 0) + 1,
    totalMs: (prev?.totalMs ?? 0) + durationMs,
    totalChars: (prev?.totalChars ?? 0) + chars,
    totalWords: (prev?.totalWords ?? 0) + words,
    lastMs: durationMs,
    lastChars: chars,
    lastAt: Date.now(),
  };
  try {
    saveSpeedStats(map);
  } catch {
    // Speed history is optional; translation must keep working without it.
  }
}

// ── Recent request activity ──────────────────────────────────────────────

const recentCalls: Partial<Record<ProviderId, number[]>> = {};

/** Count one API request for the busyness comparison. */
export function recordProviderCall(provider: ProviderId) {
  const now = Date.now();
  const list = (recentCalls[provider] ?? []).filter((at) => now - at < BUSY_WINDOW_MS);
  list.push(now);
  recentCalls[provider] = list;
  if (isBrowser()) window.dispatchEvent(new Event(SPEED_UPDATED_EVENT));
}

/** Number of API requests sent in the last 60 seconds. */
export function recentCallCount(provider: ProviderId): number {
  const now = Date.now();
  const list = (recentCalls[provider] ?? []).filter((at) => now - at < BUSY_WINDOW_MS);
  recentCalls[provider] = list;
  return list.length;
}

// ── Derived values ───────────────────────────────────────────────────────

/** Source characters translated per second. */
export function charsPerSecond(stats: EngineSpeedStats | undefined): number {
  if (!stats || stats.totalMs <= 0 || stats.totalChars <= 0) return 0;
  return stats.totalChars / (stats.totalMs / 1000);
}

/** Average response time for one translation request. */
export function averageMs(stats: EngineSpeedStats | undefined): number {
  if (!stats || stats.samples <= 0) return 0;
  return stats.totalMs / stats.samples;
}

/** Estimated time to translate a book with the given word count. */
export function estimateMsForWords(
  stats: EngineSpeedStats | undefined,
  words: number,
): number | null {
  if (!stats || stats.totalWords <= 0 || stats.totalMs <= 0 || words <= 0) return null;
  return (stats.totalMs / stats.totalWords) * words;
}

/** Format a latency in milliseconds, for example "820ms" or "4.2s". */
export function formatLatency(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Format a duration estimate, for example "45s", "12m 30s", or "1h 20m". */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${Math.max(1, seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const restSeconds = seconds % 60;
  if (minutes < 60) return restSeconds >= 6 ? `${minutes}m ${restSeconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes > 0 ? `${hours}h ${restMinutes}m` : `${hours}h`;
}

/**
 * Pick the fastest API and the least busy API from saved data.
 * Fastest: highest measured characters per second.
 * Least busy: ready engine with the lowest share of its per-minute rate limit
 * used in the last 60 seconds, with faster average answers as a tie-break.
 */
export function getEngineHighlights(providers: ProviderConfig[]): EngineHighlights {
  const stats = getEngineSpeedStats();

  // An engine counts as usable when it has a saved key, or when the keyless
  // local helper has already answered a translation on this device.
  const usable = PROVIDER_ORDER.filter((id) => {
    const meta = getProviderMeta(id);
    if (meta.requiresKey) {
      return getApiKeys(getProviderConfig(providers, id)).length > 0;
    }
    return (stats[id]?.samples ?? 0) > 0;
  });

  let fastest: ProviderId | null = null;
  let bestCps = 0;
  let bestFastestAvg = Infinity;
  for (const id of usable) {
    const cps = charsPerSecond(stats[id]);
    if (cps <= 0) continue;
    const avg = averageMs(stats[id]);
    if (cps > bestCps + 0.0001 || (Math.abs(cps - bestCps) <= 0.0001 && avg < bestFastestAvg)) {
      fastest = id;
      bestCps = cps;
      bestFastestAvg = avg;
    }
  }

  let leastBusy: ProviderId | null = null;
  let bestLoad = Infinity;
  let bestBusyAvg = Infinity;
  for (const id of usable) {
    const cfg = getProviderConfig(providers, id);
    const rpm = recommendedRpmFor(id, cfg?.model);
    const load = recentCallCount(id) / Math.max(1, rpm);
    const avg = averageMs(stats[id]);
    const avgScore = avg > 0 ? avg : Infinity;
    if (
      load < bestLoad - 0.0001 ||
      (Math.abs(load - bestLoad) <= 0.0001 && avgScore < bestBusyAvg - 0.0001)
    ) {
      leastBusy = id;
      bestLoad = load;
      bestBusyAvg = avgScore;
    }
  }

  return { fastest, leastBusy };
}
