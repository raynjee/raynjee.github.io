// Full-width notice shown on every studio page while a DeepSeek request is
// waiting for the local helper to start or for a DeepSeek sign-in. The request
// continues by itself when the helper answers, so the user never has to
// restart the translation. When the helper is already running, the browser may
// be blocking local network access; the Check connection button asks again
// from a click, which lets the browser show its permission prompt.

import { useState } from "react";
import { AlertCircle, KeyRound, Loader2, RefreshCw } from "lucide-react";
import { useDeepSeekGateStatus } from "@/hooks/use-deepseek-gate-status";
import { probeDeepSeekHelper } from "@/lib/translators/deepseek-helper";

const PROBE_TIMEOUT_MS = 90_000;

export function DeepSeekHelperWaitBanner() {
  const reason = useDeepSeekGateStatus().waitReason;
  if (reason !== "helper" && reason !== "sign-in" && reason !== "refresh") return null;
  // Remount when the reason changes so check results never carry over.
  return <BannerContent key={reason} reason={reason} />;
}

function BannerContent({ reason }: { reason: "helper" | "sign-in" | "refresh" }) {
  const waitingForHelper = reason === "helper";
  const [checking, setChecking] = useState(false);
  const [probeMessage, setProbeMessage] = useState<string | null>(null);

  const checkConnection = async () => {
    setChecking(true);
    setProbeMessage(null);
    const result = await probeDeepSeekHelper(PROBE_TIMEOUT_MS);
    setChecking(false);
    if (result.reachable) {
      setProbeMessage("The helper answered. Translation continues on its own.");
    } else if (result.replyBlocked) {
      setProbeMessage(
        "The helper is running, but this site is not allowed to use it. Open https://raynjee.github.io/ in this browser, or run the DeepSeek setup file again to update the helper.",
      );
    } else {
      setProbeMessage(
        "The helper did not answer. If it is already running, allow local network access for this site in your browser settings (next to the address bar), then check again. Otherwise start RaynETS DeepSeek Helper from the Start menu or app list.",
      );
    }
  };

  return (
    <div role="status" aria-live="polite" className="border-b border-primary/30 bg-primary/[0.06]">
      <div className="mx-auto flex max-w-[1200px] flex-col gap-2 px-5 py-3 text-sm leading-relaxed sm:flex-row sm:items-start sm:px-8">
        <div className="flex items-start gap-2.5 min-w-0">
          {waitingForHelper ? (
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-primary" strokeWidth={1.7} />
          ) : (
            <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-primary" strokeWidth={1.7} />
          )}
          <div className="min-w-0">
            {waitingForHelper ? (
              <>
                Waiting for the DeepSeek helper at 127.0.0.1:8000. If the helper is already
                running, allow local network access for this site in your browser, then press Check
                connection. Otherwise start{" "}
                <strong className="font-semibold">RaynETS DeepSeek Helper</strong> from the Start
                menu (Windows) or app list (Linux). RaynETS continues by itself when the helper
                answers. If the helper opens a browser window, sign in to chat.deepseek.com there.
              </>
            ) : reason === "sign-in" ? (
              <>
                The DeepSeek helper needs a sign-in. Sign in to chat.deepseek.com in the browser
                window that opens. RaynETS continues by itself when you finish.
              </>
            ) : (
              <>
                The DeepSeek helper is refreshing your DeepSeek sign-in. If a browser window opens,
                sign in to chat.deepseek.com there. RaynETS continues by itself when you finish.
              </>
            )}
            {probeMessage && (
              <p className="mt-1.5 text-xs text-muted-foreground">{probeMessage}</p>
            )}
          </div>
        </div>
        {waitingForHelper && (
          <button
            type="button"
            disabled={checking}
            onClick={() => void checkConnection()}
            className="h-11 shrink-0 self-start px-3.5 inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-background hover:bg-muted disabled:opacity-50 transition-colors text-sm font-medium sm:ml-auto"
          >
            {checking ? (
              <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.7} />
            ) : (
              <RefreshCw className="h-4 w-4" strokeWidth={1.7} />
            )}
            {checking ? "Checking…" : "Check connection"}
          </button>
        )}
      </div>
    </div>
  );
}
