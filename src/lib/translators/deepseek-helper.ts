// Live status and update check for the local DeepSeek helper.

export const DEEPSEEK_HELPER_URL = "http://127.0.0.1:8000";

/** Launcher revision in the setup files. Older installs report less or nothing. */
export const DEEPSEEK_HELPER_LAUNCHER_REVISION = 2;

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
export async function fetchDeepSeekHelperStatus(): Promise<DeepSeekHelperStatus> {
  try {
    const res = await fetch(`${DEEPSEEK_HELPER_URL}/raynets/status`, {
      cache: "no-store",
      signal: AbortSignal.timeout(3_000),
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
