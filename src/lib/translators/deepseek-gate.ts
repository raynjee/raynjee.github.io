// Serial queue and rate gate for the local DeepSeek helper.
// The Deepseek-API server handles one request at a time and allows 30 /v1
// requests per minute per client IP, including /v1/models. This gate sends one
// request at a time, spaces their starts over a 60-second window, retries a 429
// after the advised delay, and lets callers cancel a request that is still
// waiting for its turn.

export const DEEPSEEK_RPM = 30;
export const DEEPSEEK_WINDOW_MS = 60_000;
const MAX_429_RETRIES = 3;
const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 65_000;

export interface DeepSeekGateStatus {
  used: number;
  limit: number;
  /** True while one request is in flight. */
  active: boolean;
  waitReason: "rate-limit" | "busy" | null;
  waitMs: number;
}

interface Job {
  url: string;
  init: RequestInit;
  timeoutMs: number;
  signal?: AbortSignal;
  /** True while queued or waiting for a rate slot; false during fetch. */
  waiting: boolean;
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
}

const callTimes: number[] = [];
const jobs: Job[] = [];
let active = false;
let pumping = false;
let retryUntil = 0;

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

async function runJob(job: Job): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    // Wait for a slot in the 30-per-minute window.
    job.waiting = true;
    for (;;) {
      if (job.signal?.aborted) throw waitAbortError();
      const waitMs = nextSlotWait(Date.now());
      if (waitMs <= 0) break;
      if (await wait(waitMs, job.signal)) throw waitAbortError();
    }
    if (job.signal?.aborted) throw waitAbortError();

    job.waiting = false;
    callTimes.push(Date.now());
    active = true;
    let res: Response;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), job.timeoutMs);
    try {
      res = await fetch(job.url, { ...job.init, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
      active = false;
    }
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
 * still waiting in the queue or for a rate slot.
 */
export function deepseekQueuedFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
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
  if (retryUntil > now) {
    waitReason = "rate-limit";
    waitMs = retryUntil - now;
  } else if (!active && jobs.length > 0) {
    const slotWait = nextSlotWait(now);
    if (slotWait > 0) {
      waitReason = "rate-limit";
      waitMs = slotWait;
    }
  } else if (active && jobs.length > 1) {
    waitReason = "busy";
  }
  return { used: callTimes.length, limit: DEEPSEEK_RPM, active, waitReason, waitMs };
}
