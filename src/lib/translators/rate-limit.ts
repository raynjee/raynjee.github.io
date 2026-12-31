// Shared sliding-window requests-per-minute limiter for the active engine.
// Requests beyond the cap wait instead of failing, so free-tier limits are
// respected no matter which provider is selected.

const WINDOW_MS = 60_000;
let _rpmLimit = 10;
const _callTimes: number[] = [];

/** Set the RPM limit (e.g. from user settings). Must be >= 1. */
export function setRpmLimit(rpm: number) {
  _rpmLimit = Math.min(120, Math.max(1, Math.round(rpm) || 10));
}

export function getRpmLimit(): number {
  return _rpmLimit;
}

/** Number of calls made in the current 60-second sliding window. */
export function rpmUsage(): { used: number; limit: number; nextSlotMs: number } {
  const now = Date.now();
  const cutoff = now - WINDOW_MS;
  while (_callTimes.length > 0 && _callTimes[0] < cutoff) {
    _callTimes.shift();
  }
  const nextSlotMs =
    _callTimes.length >= _rpmLimit ? Math.max(0, _callTimes[0] + WINDOW_MS - now) : 0;
  return { used: _callTimes.length, limit: _rpmLimit, nextSlotMs };
}

export async function waitForRpmSlot(): Promise<void> {
  for (;;) {
    const now = Date.now();
    const cutoff = now - WINDOW_MS;
    while (_callTimes.length > 0 && _callTimes[0] < cutoff) {
      _callTimes.shift();
    }
    if (_callTimes.length < _rpmLimit) {
      _callTimes.push(now);
      return;
    }
    const oldest = _callTimes[0];
    const waitMs = Math.max(50, oldest + WINDOW_MS - now + 50);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}
