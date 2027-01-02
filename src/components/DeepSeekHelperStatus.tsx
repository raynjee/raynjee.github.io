// Live status for the local DeepSeek helper, plus a starter reminder and an
// update check against the helper's GitHub repository.

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2, RefreshCw, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  DEEPSEEK_HELPER_LAUNCHER_REVISION,
  fetchDeepSeekHelperStatus,
  fetchLatestDeepSeekVersion,
  probeDeepSeekHelper,
  type DeepSeekHelperStatus,
} from "@/lib/translators/deepseek-helper";
import { toast } from "sonner";

type UpdateState =
  | { kind: "current" | "available" | "unknown" | "error"; message: string }
  | null;

export function DeepSeekHelperStatusPanel() {
  const [status, setStatus] = useState<DeepSeekHelperStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [update, setUpdate] = useState<UpdateState>(null);
  const mountedRef = useRef(true);

  const refresh = useCallback(async (announce: boolean) => {
    if (announce) setChecking(true);
    // A click gives the browser a user gesture, and the long timeout leaves
    // time to answer a local network access or CORS permission prompt.
    const probe = await probeDeepSeekHelper(announce ? 90_000 : 3_000);
    const next = probe.status;
    if (!mountedRef.current) return;
    setStatus(next);
    if (announce) {
      setChecking(false);
      if (next.running) {
        if (next.signedIn) toast.success("Helper is running and signed in.");
        else toast.message("Helper is running. Sign-in is not finished yet.");
      } else if (probe.replyBlocked) {
        toast.error(
          "The helper is running, but this site is not allowed to use it. Open https://raynjee.github.io/ in your browser, or run the DeepSeek setup file again.",
        );
      } else {
        toast.error(
          "The helper did not answer. If it is running, allow local network access for this site in your browser, then check again.",
        );
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const check = async () => {
      const next = await fetchDeepSeekHelperStatus();
      if (mountedRef.current) setStatus(next);
    };
    (async () => {
      await check();
    })();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void check();
    }, 8000);
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  const checkUpdate = async () => {
    setCheckingUpdate(true);
    setUpdate(null);
    try {
      const current = await fetchDeepSeekHelperStatus();
      if (!mountedRef.current) return;
      setStatus(current);
      if (!current.running) {
        const probe = await probeDeepSeekHelper(90_000);
        if (!mountedRef.current) return;
        setUpdate({
          kind: "error",
          message: probe.replyBlocked
            ? "The helper is running, but this site is not allowed to use it. Open https://raynjee.github.io/ in your browser, or run the DeepSeek setup file again."
            : "Start the helper first so the studio can read its version. If it is already running, allow local network access for this site in your browser, then check again.",
        });
        return;
      }
      const latest = await fetchLatestDeepSeekVersion();
      if (!mountedRef.current) return;
      if (!current.version) {
        setUpdate({
          kind: "unknown",
          message:
            "This helper install does not report a version. Download and run the setup file again to update it.",
        });
      } else if (current.version === latest) {
        if (current.launcherRevision < DEEPSEEK_HELPER_LAUNCHER_REVISION) {
          setUpdate({
            kind: "available",
            message:
              "A newer RaynETS helper update is available. Download and run the setup file again to update it. Your DeepSeek sign-in is kept.",
          });
        } else {
          setUpdate({ kind: "current", message: "The helper is up to date." });
        }
      } else {
        setUpdate({
          kind: "available",
          message:
            "A newer helper version is available. Download and run the setup file again to update it. Your DeepSeek sign-in is kept.",
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setUpdate({
        kind: "error",
        message: `Could not check for updates: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      });
    } finally {
      if (mountedRef.current) setCheckingUpdate(false);
    }
  };

  const running = status?.running ?? false;
  const signedIn = status?.signedIn ?? false;
  const launcherOutdated =
    running && status !== null && status.launcherRevision < DEEPSEEK_HELPER_LAUNCHER_REVISION;
  const stateLabel =
    status === null
      ? "Checking the helper…"
      : !running
        ? "Helper not running"
        : signedIn
          ? "Helper running · Signed in"
          : "Helper running · Sign-in not finished";

  return (
    <div className="mt-4 rounded-xl border border-border bg-background p-4">
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <span
            className={cn(
              "mt-1.5 w-2 h-2 rounded-full shrink-0",
              status === null
                ? "bg-muted-foreground/40"
                : running && signedIn
                  ? "bg-accent"
                  : running
                    ? "bg-primary"
                    : "bg-muted-foreground/50",
            )}
          />
          <div className="min-w-0">
            <div className="text-sm font-semibold">{stateLabel}</div>
            <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
              {status === null
                ? "Looking for the local server at 127.0.0.1:8000."
                : running && signedIn
                  ? status.sessionFresh === false
                    ? "The saved sign-in is over 6 hours old. The helper refreshes it from your saved browser sign-in in the background. If a browser window opens, sign in to chat.deepseek.com there."
                    : launcherOutdated
                      ? "The helper runs in the background. It also starts when you sign in to your computer."
                      : "The helper runs in the background and keeps your DeepSeek sign-in fresh. It also starts when you sign in to your computer."
                  : running
                    ? "The helper opens a browser window to sign in to chat.deepseek.com when you start translating. Sign in there once, then translation continues."
                    : "Could not reach the helper at 127.0.0.1:8000. If the helper is already running, allow local network access for this site in your browser (site settings next to the address bar), then press Check again. Otherwise run the setup file again, or open RaynETS DeepSeek Helper from the Start menu (Windows) or app list (Linux)."}
            </p>
            {launcherOutdated && (
              <p
                role="status"
                className="mt-2 flex items-start gap-1.5 text-xs leading-relaxed text-primary"
              >
                <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" strokeWidth={1.8} />
                This helper was installed by an older RaynETS setup. Download and run the setup
                file again to update it. Your DeepSeek sign-in is kept.
              </p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          <button
            type="button"
            disabled={checking}
            onClick={() => void refresh(true)}
            className="h-11 px-3.5 inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-background hover:bg-muted disabled:opacity-50 transition-colors text-sm font-medium"
          >
            <RefreshCw className={cn("w-4 h-4", checking && "animate-spin")} strokeWidth={1.7} />
            {checking ? "Checking…" : "Check again"}
          </button>
          <button
            type="button"
            disabled={checkingUpdate}
            onClick={() => void checkUpdate()}
            className="h-11 px-3.5 inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-background hover:bg-muted disabled:opacity-50 transition-colors text-sm font-medium"
          >
            {checkingUpdate ? (
              <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.7} />
            ) : (
              <RotateCcw className="w-4 h-4" strokeWidth={1.7} />
            )}
            {checkingUpdate ? "Checking…" : "Check for updates"}
          </button>
        </div>
      </div>

      {update && (
        <p
          role="status"
          className={cn(
            "mt-3 flex items-start gap-1.5 text-xs leading-relaxed",
            update.kind === "error"
              ? "text-destructive"
              : update.kind === "available"
                ? "text-primary"
                : update.kind === "current"
                  ? "text-accent"
                  : "text-muted-foreground",
          )}
        >
          {update.kind === "error" ? (
            <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" strokeWidth={1.8} />
          ) : update.kind === "current" ? (
            <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" strokeWidth={1.8} />
          ) : null}
          {update.message}
        </p>
      )}

      <div className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground leading-relaxed">
        <span className="font-medium text-foreground">Start the helper:</span> on Windows, open
        RaynETS DeepSeek Helper from the Start menu or run{" "}
        <code className="font-mono text-foreground break-all">
          %LOCALAPPDATA%\RaynETS\DeepSeek Helper.bat
        </code>
        . On Linux, open RaynETS DeepSeek Helper from the app list or run{" "}
        <code className="font-mono text-foreground break-all">
          ~/.local/share/raynets/start-helper.sh
        </code>
        . It runs in the background and starts again when you sign in to your computer.
      </div>
    </div>
  );
}
