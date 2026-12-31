import { useEffect, useState } from "react";
import { Clock } from "lucide-react";
import { cn } from "@/lib/utils";
import { getDeepSeekGateStatus } from "@/lib/translators/deepseek-gate";

/**
 * Shows the gate's countdown while this page is translating with DeepSeek.
 * Mount it only while a run is active and DeepSeek is the active engine.
 */
export function DeepSeekWaitNotice({
  className,
  canStop = true,
}: {
  className?: string;
  canStop?: boolean;
}) {
  const [gate, setGate] = useState(() => getDeepSeekGateStatus());

  useEffect(() => {
    const id = window.setInterval(() => setGate(getDeepSeekGateStatus()), 500);
    return () => window.clearInterval(id);
  }, []);

  if (gate.waitReason !== "rate-limit") return null;
  const seconds = Math.max(1, Math.ceil(gate.waitMs / 1000));
  return (
    <div
      role="status"
      className={cn(
        "mt-3 rounded-xl border border-primary/30 bg-primary/[0.06] p-3.5 flex items-start gap-2.5 text-sm leading-relaxed",
        className,
      )}
    >
      <Clock className="w-4 h-4 mt-0.5 shrink-0 text-primary" strokeWidth={1.7} />
      <span>
        Waiting for DeepSeek&apos;s 30-per-minute limit — next request in about{" "}
        <strong className="font-semibold tabular-nums">{seconds}s</strong>.{" "}
        {canStop ? "Pause or Stop cancels this wait." : "Pause cancels this wait."}
      </span>
    </div>
  );
}
