// Serial queue and rate gate for the local DeepSeek helper.
// The Deepseek-API server handles one request at a time and allows 30 /v1
// requests per minute per client IP, including /v1/models. This gate sends one
// request at a time, keeps a slower human-like pace with a short random pause
// between requests and a 12-per-minute window, retries a 429 after the advised
// delay, and lets callers cancel a request that is still waiting for its turn.
// Translation requests can also wait for the helper when it is closed or not
// started yet, then continue on their own.

import { DEEPSEEK_HELPER_URL } from "./deepseek-helper";

export const DEEPSEEK_RPM = 12;
export const DEEPSEEK_WINDOW_MS = 60_000;
// A short random pause between requests, like a person typing the next one.
const HUMAN_GAP_MIN_MS = 3_000;
const HUMAN_GAP_RANGE_MS = 5_000;
const MAX_429_RETRIES = 3;
const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 65_000;
/** How often to check whether the local helper answers again. */
const HELPER_POLL_MS = 2_000;
const HELPER_PROBE_TIMEOUT_MS = 2_500;

export interface DeepSeekGateStatus {
  used: number;
  limit: number;
  /** True while one request is in flight. */
  active: boolean;
  waitReason: "rate-limit" | "busy" | "helper" | "sign-in" | "refresh" | null;
  waitMs: number;
}

interface Job {
  url: string;
  init: RequestInit;
  timeoutMs: number;
  signal?: AbortSignal;
  /** True while queued or waiting for a rate slot or the helper. */
  waiting: boolean;
  waitForHelper: boolean;
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
}

interface HelperProbe {
  reachable: boolean;
  /** From the launcher's status endpoint; null when unknown. */
  signedIn: boolean | null;
  /** True when the saved sign-in is under 6 hours old; null when unknown. */
  sessionFresh: boolean | null;
}

const callTimes: number[] = [];
/** Earliest time the next request may start, for the random pause. */
let nextEarliestSendAt = 0;
const jobs: Job[] = [];
let active = false;
let pumping = false;
let retryUntil = 0;
let helperOffline = false;
let helperSignedIn: boolean | null = null;
let helperSessionFresh: boolean | null = null;

function waitAbortError(): Error {
  const error = new Error("DeepSeek request cancelled while waiting.");
  error.name = "DeepSeekWaitAbort";
  return error;
}

/** True for a request cancelled by Pause or Stop while it was waiting. */
export function isDeepSeekWaitAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "DeepSeekWaitAbort";
}

function prune(now: number) {
  const cutoff = now - DEEPSEEK_WINDOW_MS;
  while (callTimes.length > 0 && callTimes[0] < cutoff) callTimes.shift();
}

function nextSlotWait(now: number): number {
  prune(now);
  if (callTimes.length < DEEPSEEK_RPM) return 0;
  return Math.max(50, callTimes[0] + DEEPSEEK_WINDOW_MS - now + 50);
}

function removeCallTime(at: number) {
  const index = callTimes.indexOf(at);
  if (index >= 0) callTimes.splice(index, 1);
}

/** Wait for `ms`. Resolves true when the signal aborts the wait. */
function wait(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true);
  if (ms <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.ceil(Number(raw) * 1000);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
}

/** Ask the local launcher whether the helper answers and is signed in. */
async function probeHelper(): Promise<HelperProbe> {
  try {
    const res = await fetch(`${DEEPSEEK_HELPER_URL}/raynets/status`, {
      cache: "no-store",
      signal: AbortSignal.timeout(HELPER_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return { reachable: true, signedIn: null, sessionFresh: null };
    const data = (await res.json().catch(() => null)) as {
      signed_in?: unknown;
      session_fresh?: unknown;
    } | null;
    return {
      reachable: true,
      signedIn: typeof data?.signed_in === "boolean" ? data.signed_in : null,
      sessionFresh: typeof data?.session_fresh === "boolean" ? data.session_fresh : null,
    };
  } catch {
    // Connection refused, blocked, or timed out: the helper did not answer.
    return { reachable: false, signedIn: null, sessionFresh: null };
  }
}

/** Poll the helper until it answers again. Cancelled by the request signal. */
async function waitForHelper(job: Job): Promise<HelperProbe> {
  helperOffline = true;
  try {
    for (;;) {
      // Wait first: the caller just probed and found the helper offline.
      if (await wait(HELPER_POLL_MS, job.signal)) throw waitAbortError();
      const probe = await probeHelper();
      if (probe.reachable) return probe;
    }
  } finally {
    helperOffline = false;
  }
}

async function runJob(job: Job): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    // Wait for a slot in the minute window and for the short human-like pause.
    job.waiting = true;
    for (;;) {
      if (job.signal?.aborted) throw waitAbortError();
      const now = Date.now();
      const waitMs = Math.max(nextSlotWait(now), nextEarliestSendAt - now);
      if (waitMs <= 0) break;
      if (await wait(waitMs, job.signal)) throw waitAbortError();
    }
    if (job.signal?.aborted) throw waitAbortError();
    job.waiting = false;

    // Translation requests wait for a closed helper instead of failing.
    if (job.waitForHelper) {
      helperSignedIn = null;
      helperSessionFresh = null;
      let probe: HelperProbe;
      try {
        probe = await probeHelper();
        if (!probe.reachable) {
          job.waiting = true;
          probe = await waitForHelper(job);
        }
      } catch (error) {
        helperSignedIn = null;
        helperSessionFresh = null;
        throw error;
      }
      if (job.signal?.aborted) throw waitAbortError();
      job.waiting = false;
      helperSignedIn = probe.signedIn;
      helperSessionFresh = probe.sessionFresh;
    }

    const slotAt = Date.now();
    callTimes.push(slotAt);
    nextEarliestSendAt =
      slotAt + HUMAN_GAP_MIN_MS + Math.floor(Math.random() * HUMAN_GAP_RANGE_MS);
    active = true;
    let res: Response | null = null;
    let fetchError: unknown = null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), job.timeoutMs);
    try {
      res = await fetch(job.url, { ...job.init, signal: ctrl.signal });
    } catch (error) {
      fetchError = error;
    } finally {
      clearTimeout(timer);
      active = false;
    }
    if (res === null) {
      const name = (fetchError as Error | undefined)?.name ?? "";
      if (name !== "AbortError") {
        // A connection failure means the helper never saw this call, so free
        // the rate slot. Timeouts keep their slot.
        removeCallTime(slotAt);
        helperSignedIn = null;
        helperSessionFresh = null;
        if (job.waitForHelper) {
          // The helper stopped between the check and the request. Wait for it
          // to answer again, then retry.
          if (await wait(HELPER_POLL_MS, job.signal)) throw waitAbortError();
          attempt--;
          continue;
        }
      }
      throw fetchError;
    }
    helperSignedIn = null;
    helperSessionFresh = null;
    if (res.status !== 429 || attempt >= MAX_429_RETRIES) return res;

    // The helper is rate limited. Wait for its advised delay, then retry.
    await res.text().catch(() => "");
    const waitMs = Math.min(
      Math.max(parseRetryAfterMs(res) ?? 15_000, MIN_RETRY_MS),
      MAX_RETRY_MS,
    );
    job.waiting = true;
    retryUntil = Date.now() + waitMs;
    try {
      if (job.signal?.aborted) throw waitAbortError();
      if (await wait(waitMs, job.signal)) throw waitAbortError();
    } finally {
      retryUntil = 0;
    }
  }
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (jobs.length > 0) {
      const job = jobs[0];
      try {
        job.resolve(await runJob(job));
      } catch (error) {
        job.reject(error);
      } finally {
        jobs.shift();
      }
    }
  } finally {
    pumping = false;
  }
}

/**
 * Run one DeepSeek HTTP call. All calls share one serial queue, so the local
 * server never gets two requests at the same time. `timeoutMs` starts only
 * when the request is sent. An abort signal cancels the call only while it is
 * still waiting in the queue, for a rate slot, or for the helper.
 */
export function deepseekQueuedFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
  waitForHelper = false,
): Promise<Response> {
  if (signal?.aborted) return Promise.reject(waitAbortError());
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const job: Job = {
      url,
      init,
      timeoutMs,
      signal,
      waiting: true,
      waitForHelper,
      resolve: (res) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(res);
      },
      reject: (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    };
    const onAbort = () => {
      if (job.waiting) job.reject(waitAbortError());
    };
    jobs.push(job);
    signal?.addEventListener("abort", onAbort, { once: true });
    void pump();
  });
}

/** Current usage and wait state, for Settings and progress messages. */
export function getDeepSeekGateStatus(): DeepSeekGateStatus {
  const now = Date.now();
  prune(now);
  let waitReason: DeepSeekGateStatus["waitReason"] = null;
  let waitMs = 0;
  if (helperOffline) {
    waitReason = "helper";
  } else if (active && helperSignedIn === false) {
    waitReason = "sign-in";
  } else if (active && helperSessionFresh === false) {
    waitReason = "refresh";
  } else if (retryUntil > now) {
    waitReason = "rate-limit";
    waitMs = retryUntil - now;
  } else if (!active && jobs.length > 0) {
    const slotWait = Math.max(nextSlotWait(now), nextEarliestSendAt - now);
    if (slotWait > 0) {
      waitReason = "rate-limit";
      waitMs = slotWait;
    }
  } else if (active && jobs.length > 1) {
    waitReason = "busy";
  }
  return { used: callTimes.length, limit: DEEPSEEK_RPM, active, waitReason, waitMs };
}
