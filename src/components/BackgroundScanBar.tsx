// Sticky bar for the automatic character scan. It shows the quick opening
// scan and the background scan of the rest of the book on every studio page,
// with a progress bar, Pause, Resume, and Stop controls. When more than one
// book has an active or paused scan, book chips let the user pick which one
// the bar controls.

import { useEffect, useState, useSyncExternalStore } from "react";
import { Link } from "react-router";
import { motion } from "framer-motion";
import { BookOpen, Clock, Loader2, Pause, Play, Square } from "lucide-react";
import {
  getAutoCharacterScans,
  pauseAutoCharacterScan,
  restoreAutoCharacterScanCheckpoints,
  resumeAutoCharacterScan,
  stopAutoCharacterScan,
  subscribeAutoCharacterScans,
} from "@/lib/auto-glossary";
import { cn } from "@/lib/utils";

export function BackgroundScanBar() {
  const scans = useSyncExternalStore(
    subscribeAutoCharacterScans,
    getAutoCharacterScans,
    getAutoCharacterScans,
  );
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null);

  useEffect(() => {
    void restoreAutoCharacterScanCheckpoints();
  }, []);

  useEffect(() => {
    if (selectedBookId && !scans.some((item) => item.bookId === selectedBookId)) {
      setSelectedBookId(null);
    }
  }, [scans, selectedBookId]);

  const scan = scans.find((item) => item.bookId === selectedBookId) ?? scans[0];
  if (!scan) return null;

  const isOpening = scan.phase === "opening";
  const isQueued = scan.phase === "queued";
  const isPaused = scan.phase === "paused";
  const currentPart = scan.total > 0 ? Math.min(scan.done + 1, scan.total) : 0;
  const percent =
    scan.total > 0 ? Math.min(100, Math.round((scan.done / scan.total) * 100)) : 0;
  const foundLabel = `${scan.found} new character${scan.found === 1 ? "" : "s"}`;
  const heading = isOpening
    ? `Reading the opening of “${scan.title}” for characters`
    : isPaused
      ? `Character scan paused — “${scan.title}”`
      : isQueued
        ? `Waiting to scan “${scan.title}” for characters`
        : `Scanning “${scan.title}” for characters`;
  const detail = isOpening
    ? "The rest of the book will be scanned next."
    : `Part ${currentPart} of ${scan.total} · ${foundLabel}`;
  const note = scan.note ?? (isPaused && scan.finishing ? "Finishing the current part…" : null);

  return (
    <div className="sticky top-16 z-30 shrink-0 px-3 pt-2 sm:px-5">
      <motion.div
        role="region"
        aria-label="Character scan"
        initial={{ opacity: 0, y: -12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2 }}
        className="mx-auto w-full max-w-2xl rounded-2xl border border-border bg-card p-3 text-foreground shadow-[0_18px_50px_-24px_rgba(0,0,0,0.45)] sm:p-4"
      >
        {scans.length > 1 && (
          <div
            className="mb-3 flex flex-wrap gap-1.5 border-b border-border pb-3"
            role="group"
            aria-label="Character scans"
          >
            {scans.map((item) => {
              const selected = item.bookId === scan.bookId;
              const paused = item.phase === "paused";
              const queued = item.phase === "queued";
              return (
                <button
                  key={item.bookId}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setSelectedBookId(item.bookId)}
                  className={cn(
                    "inline-flex h-11 max-w-full items-center gap-1.5 rounded-lg border px-3 text-[11px] font-medium transition-colors",
                    selected
                      ? "border-foreground bg-foreground text-background"
                      : "border-border text-muted-foreground hover:border-foreground/40 hover:text-foreground",
                  )}
                >
                  {paused ? (
                    <Pause className="h-3 w-3 shrink-0" strokeWidth={1.8} />
                  ) : queued ? (
                    <Clock className="h-3 w-3 shrink-0" strokeWidth={1.8} />
                  ) : (
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin" strokeWidth={1.8} />
                  )}
                  <span className="max-w-[10rem] truncate">{item.title}</span>
                  <span
                    className={cn(
                      "text-[10px] tabular-nums",
                      selected ? "text-background/70" : "text-muted-foreground/70",
                    )}
                  >
                    {paused
                      ? "paused"
                      : queued
                        ? "waiting"
                        : `part ${Math.min(item.done + 1, Math.max(item.total, 1))}`}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex items-start gap-2.5" aria-live="polite">
              <span
                className={cn(
                  "mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full",
                  isPaused ? "bg-muted text-muted-foreground" : "bg-primary/10 text-primary",
                )}
              >
                {isPaused ? (
                  <Pause className="h-3.5 w-3.5" strokeWidth={1.8} />
                ) : isQueued ? (
                  <Clock className="h-3.5 w-3.5" strokeWidth={1.8} />
                ) : (
                  <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.8} />
                )}
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium" title={scan.title}>
                  {heading}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">{detail}</p>
              </div>
            </div>
            <div
              className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-label="Character scan progress"
              aria-valuemin={0}
              aria-valuemax={Math.max(1, scan.total)}
              aria-valuenow={scan.total > 0 ? scan.done : 0}
            >
              {isOpening || scan.total === 0 ? (
                <div className="h-full w-full animate-pulse rounded-full bg-primary/40" />
              ) : (
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-500"
                  style={{ width: `${percent}%` }}
                />
              )}
            </div>
            {note && (
              <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">{note}</p>
            )}
          </div>

          {!isOpening && (
            <div className="flex shrink-0 items-center gap-2">
              <Link
                to={`/library/${scan.bookId}/glossary`}
                aria-label={`Open glossary for ${scan.title}`}
                title="Open glossary"
                className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg border border-border px-3 text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground"
              >
                <BookOpen className="h-4 w-4" strokeWidth={1.6} />
                <span className="hidden sm:inline">Glossary</span>
              </Link>
              {isPaused ? (
                <button
                  type="button"
                  onClick={() => resumeAutoCharacterScan(scan.bookId)}
                  className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  <Play className="h-4 w-4" strokeWidth={1.7} />
                  Resume
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => pauseAutoCharacterScan(scan.bookId)}
                  className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg border border-border px-4 text-xs font-semibold text-foreground transition-colors hover:bg-muted"
                >
                  <Pause className="h-4 w-4" strokeWidth={1.7} />
                  Pause
                </button>
              )}
              <button
                type="button"
                onClick={() => stopAutoCharacterScan(scan.bookId)}
                aria-label={`Stop character scan for ${scan.title}`}
                title="Stop scan"
                className="inline-flex h-11 w-11 items-center justify-center rounded-lg border border-border text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive"
              >
                <Square className="h-4 w-4" strokeWidth={1.7} />
              </button>
            </div>
          )}
        </div>
      </motion.div>
    </div>
  );
}
