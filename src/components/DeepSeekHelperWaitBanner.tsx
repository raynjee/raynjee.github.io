// Full-width notice shown on every studio page while a DeepSeek request is
// waiting for the local helper to start or for a DeepSeek sign-in. The request
// continues by itself when the helper answers, so the user never has to
// restart the translation.

import { AlertCircle, KeyRound } from "lucide-react";
import { useDeepSeekGateStatus } from "@/hooks/use-deepseek-gate-status";

export function DeepSeekHelperWaitBanner() {
  const reason = useDeepSeekGateStatus().waitReason;

  if (reason !== "helper" && reason !== "sign-in" && reason !== "refresh") return null;
  const waitingForHelper = reason === "helper";

  return (
    <div role="status" aria-live="polite" className="border-b border-primary/30 bg-primary/[0.06]">
      <div className="mx-auto flex max-w-[1200px] items-start gap-2.5 px-5 py-3 text-sm leading-relaxed sm:px-8">
        {waitingForHelper ? (
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-primary" strokeWidth={1.7} />
        ) : (
          <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-primary" strokeWidth={1.7} />
        )}
        <span className="min-w-0">
          {waitingForHelper ? (
            <>
              Waiting for the DeepSeek helper at 127.0.0.1:8000. Start{" "}
              <strong className="font-semibold">RaynETS DeepSeek Helper</strong> from the Start
              menu (Windows) or app list (Linux). If it does not start, run the DeepSeek setup
              file again from Settings → DeepSeek. If the helper opens a browser window, sign in
              to chat.deepseek.com there. RaynETS continues by itself when the helper answers. If
              the helper is already running, allow local network access when your browser asks.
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
        </span>
      </div>
    </div>
  );
}
