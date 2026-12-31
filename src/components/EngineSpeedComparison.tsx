// API speed comparison across every translation engine.
// Speeds come from real book translations. Each engine row gets a
// "Fastest API" or "Least busy API" label when it earns one.

import { useEffect, useState } from "react";
import { Bot, Cpu, Gauge, Globe, Sparkles, Zap } from "lucide-react";
import { useSettings } from "@/hooks/use-settings";
import { useEngineHighlights } from "@/hooks/use-engine-highlights";
import { PROVIDERS } from "@/lib/translators/types";
import {
  PROVIDER_ORDER,
  getProviderConfig,
  getProviderMeta,
} from "@/lib/translators/catalog";
import {
  SPEED_UPDATED_EVENT,
  averageMs,
  charsPerSecond,
  estimateMsForWords,
  formatDurationMs,
  formatLatency,
  getEngineSpeedStats,
  type EngineSpeedMap,
} from "@/lib/translators/speed";
import type { ProviderId } from "@/lib/types";
import { cn } from "@/lib/utils";

const ENGINE_ICONS: Record<ProviderId, typeof Sparkles> = {
  gemini: Sparkles,
  groq: Zap,
  nvidia: Cpu,
  openrouter: Globe,
  deepseek: Bot,
};

/** Small label shown under an engine that is the fastest or least busy. */
export function EngineHighlightBadge({
  kind,
  className,
}: {
  kind: "fastest" | "least-busy";
  className?: string;
}) {
  const fastest = kind === "fastest";
  const Icon = fastest ? Zap : Gauge;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide whitespace-nowrap",
        fastest ? "bg-accent/10 text-accent" : "bg-primary/10 text-primary",
        className,
      )}
    >
      <Icon className="w-3 h-3 shrink-0" strokeWidth={2} />
      {fastest ? "Fastest API" : "Least busy API"}
    </span>
  );
}

export function EngineSpeedComparison({
  bookWords,
  compact = false,
}: {
  /** When set, each engine also shows the estimated time for this book. */
  bookWords?: number;
  /** Tight layout for sidebars. */
  compact?: boolean;
}) {
  const { settings } = useSettings();
  const [stats, setStats] = useState<EngineSpeedMap>(() => getEngineSpeedStats());
  const highlights = useEngineHighlights(settings.providers);

  useEffect(() => {
    const refresh = () => setStats(getEngineSpeedStats());
    refresh();
    window.addEventListener(SPEED_UPDATED_EVENT, refresh);
    return () => window.removeEventListener(SPEED_UPDATED_EVENT, refresh);
  }, []);

  const maxCps = Math.max(
    0,
    ...PROVIDER_ORDER.map((id) => charsPerSecond(stats[id])),
  );
  const measuredCount = PROVIDER_ORDER.filter((id) => (stats[id]?.samples ?? 0) > 0).length;

  return (
    <div>
      {!compact && (
        <p className="text-xs text-muted-foreground leading-relaxed">
          {measuredCount > 0
            ? `${measuredCount} of ${PROVIDER_ORDER.length} engines measured on this device.`
            : "No speed data yet. Translate a chapter with any engine to compare speeds."}
        </p>
      )}

      <div className={cn("space-y-2.5", !compact && "mt-4")}>
        {PROVIDER_ORDER.map((id) => {
          const meta = getProviderMeta(id);
          const client = PROVIDERS[id];
          const cfg = getProviderConfig(settings.providers, id);
          const ready = client.hasKey(cfg);
          const s = stats[id];
          const cps = charsPerSecond(s);
          const avg = averageMs(s);
          const estimate = bookWords ? estimateMsForWords(s, bookWords) : null;
          const isActive = settings.activeProvider === id;
          const isFastest = highlights.fastest === id;
          const isLeastBusy = highlights.leastBusy === id;
          const Icon = ENGINE_ICONS[id];
          const width = maxCps > 0 ? Math.max(4, Math.min(100, (cps / maxCps) * 100)) : 0;
          return (
            <div
              key={id}
              className={cn(
                "rounded-xl border border-border bg-background p-3.5",
                isActive && "border-primary/40 bg-primary/[0.03]",
              )}
            >
              <div className="flex items-start gap-2.5">
                <span
                  className={cn(
                    "w-7 h-7 rounded-lg grid place-items-center shrink-0",
                    isActive
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted text-muted-foreground",
                  )}
                >
                  <Icon className="w-3.5 h-3.5" strokeWidth={1.8} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-sm font-semibold truncate">{meta.shortName}</span>
                      {isActive && (
                        <span className="rounded-full bg-primary/10 text-primary px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide shrink-0">
                          Active
                        </span>
                      )}
                    </div>
                    {compact ? (
                      <span className="font-mono text-xs tabular-nums text-foreground shrink-0">
                        {estimate != null
                          ? `≈ ${formatDurationMs(estimate)}`
                          : cps > 0
                            ? `${Math.round(cps)} c/s`
                            : "—"}
                      </span>
                    ) : cps > 0 ? (
                      <span className="font-mono text-sm font-semibold tabular-nums text-foreground shrink-0">
                        {Math.round(cps).toLocaleString()} chars/s
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground shrink-0">Not measured</span>
                    )}
                  </div>
                  <div className="text-[11px] text-muted-foreground mt-0.5 truncate">
                    {compact
                      ? cps > 0
                        ? `${Math.round(cps)} chars/s${s?.model ? ` · ${s.model}` : ""}`
                        : "Not measured yet"
                      : s
                        ? `${s.model} · avg ${formatLatency(avg)} · ${s.samples} sample${s.samples === 1 ? "" : "s"}`
                        : ready
                          ? "Ready to translate."
                          : meta.requiresKey
                            ? "Add an API key."
                            : "Start the local helper to translate."}
                  </div>
                </div>
              </div>
              <div className="mt-2 h-1.5 rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full rounded-full bg-primary transition-all duration-500"
                  style={{ width: `${width}%` }}
                />
              </div>
              {(isFastest || isLeastBusy) && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {isFastest && <EngineHighlightBadge kind="fastest" />}
                  {isLeastBusy && <EngineHighlightBadge kind="least-busy" />}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {!compact && (
        <p className="mt-3 text-[11px] text-muted-foreground leading-relaxed">
          Speed is source characters translated per second, measured from real translations on this
          device. Fastest API has the highest measured speed. Least busy API sent the fewest requests
          in the last minute for its rate limit.
        </p>
      )}
    </div>
  );
}
