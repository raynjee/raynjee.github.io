// Live status and update check for the local DeepSeek helper.

export const DEEPSEEK_HELPER_URL = "http://127.0.0.1:8000";

/** Launcher revision in the setup files. Older installs report less or nothing. */
export const DEEPSEEK_HELPER_LAUNCHER_REVISION = 5;

export interface DeepSeekHelperStatus {
  running: boolean;
  signedIn: boolean;
  /** False when the saved sign-in is over 6 hours old and will refresh. */
  sessionFresh: boolean;
  /** Launcher revision, or 0 when the helper does not report one. */
  launcherRevision: number;
  /** Commit id of the installed helper, or "" when unknown. */
  version: string;
}

/** Ask the launcher's status endpoint whether the helper is up and signed in. */
export async function fetchDeepSeekHelperStatus(
  timeoutMs = 3_000,
): Promise<DeepSeekHelperStatus> {
  try {
    const res = await fetch(`${DEEPSEEK_HELPER_URL}/raynets/status`, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { running: false, signedIn: false, sessionFresh: false, launcherRevision: 0, version: "" };
    }
    const data = (await res.json()) as {
      signed_in?: unknown;
      session_fresh?: unknown;
      launcher?: unknown;
      version?: unknown;
    };
    return {
      running: true,
      signedIn: data.signed_in === true,
      // Older helpers do not report session freshness; assume fresh.
      sessionFresh: data.session_fresh !== false,
      launcherRevision: typeof data.launcher === "number" ? data.launcher : 0,
      version: typeof data.version === "string" ? data.version : "",
    };
  } catch {
    return { running: false, signedIn: false, sessionFresh: false, launcherRevision: 0, version: "" };
  }
}

export interface DeepSeekProbeResult {
  /** True when the helper answered the studio with readable status data. */
  reachable: boolean;
  /** True when the helper answered, but the browser hid the reply. */
  replyBlocked: boolean;
  status: DeepSeekHelperStatus;
}

/**
 * Check whether the helper can be used from this page. A normal request asks
 * for the status. When that fails, a no-CORS request checks whether the helper
 * answered anyway: a running helper that the browser hides from this page
 * (blocked local network access, or an origin the helper does not allow)
 * still answers an opaque no-CORS request. Use a long timeout when a click
 * calls this, so the user has time to answer a browser permission prompt.
 */
export async function probeDeepSeekHelper(timeoutMs = 3_000): Promise<DeepSeekProbeResult> {
  const status = await fetchDeepSeekHelperStatus(timeoutMs);
  if (status.running) return { reachable: true, replyBlocked: false, status };
  try {
    await fetch(`${DEEPSEEK_HELPER_URL}/raynets/status`, {
      mode: "no-cors",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { reachable: false, replyBlocked: true, status };
  } catch {
    return { reachable: false, replyBlocked: false, status };
  }
}

/** Latest commit id on the helper repository's main branch. */
export async function fetchLatestDeepSeekVersion(): Promise<string> {
  const res = await fetch(
    "https://api.github.com/repos/sums001/Deepseek-API/commits/main",
    { signal: AbortSignal.timeout(10_000) },
  );
  if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}.`);
  const data = (await res.json()) as { sha?: unknown };
  if (typeof data.sha !== "string" || !data.sha) {
    throw new Error("GitHub did not return a version.");
  }
  return data.sha;
}
