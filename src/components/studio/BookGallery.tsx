// Library book tile — one card per volume with cover, progress, and always-
// visible actions (open, translate full book, edit, delete). Actions stay
// visible on every screen so they work without hover.

import { BookOpen, Languages } from "lucide-react";
import type { Book } from "@/lib/types";
import type { BookStats } from "@/hooks/use-library";
import { cn } from "@/lib/utils";
import { formatReadingTime } from "@/lib/util";

interface BookGalleryTileProps {
  book: Book;
  stats?: BookStats;
  onOpen: () => void;
  onTranslate?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  selected?: boolean;
  onToggleSelect?: () => void;
}

export function BookGalleryTile({
  book,
  stats,
  onOpen,
  onTranslate,
  onEdit,
  onDelete,
  selected = false,
  onToggleSelect,
}: BookGalleryTileProps) {
  const progress = stats?.progress ?? 0;
  const pct = Math.round(progress * 100);
  const totalChapters = stats?.totalChapters ?? book.chapterOrder.length;
  const totalWords = stats?.totalWords ?? 0;

  return (
    <article
      className={cn(
        "group relative flex flex-col h-full rounded-2xl border bg-card p-3 transition-all duration-200",
        "hover:border-primary/40 hover:shadow-[0_2px_10px_rgba(0,0,0,0.05)]",
        selected ? "border-primary ring-2 ring-primary/25" : "border-border",
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        className="block w-full text-left outline-none rounded-xl focus-visible:ring-2 focus-visible:ring-primary/40"
        aria-label={`Open ${book.title}`}
      >
        {/* Cover */}
        <div className="relative aspect-[3/4] bg-muted rounded-xl overflow-hidden border border-border/60">
          {book.coverDataUrl ? (
            <img
              src={book.coverDataUrl}
              alt={`${book.title} cover`}
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="grid place-items-center w-full h-full text-muted-foreground">
              <BookOpen className="w-7 h-7" strokeWidth={1.3} />
            </div>
          )}

          {/* Progress bar at bottom of cover */}
          {progress > 0 && (
            <div className="absolute bottom-0 inset-x-0 h-1 bg-background/70">
              <div
                className="h-full bg-accent transition-all"
                style={{ width: `${pct}%` }}
              />
            </div>
          )}
        </div>

        {/* Info */}
        <div className="mt-3 px-0.5">
          <div className="text-[11px] text-muted-foreground truncate">
            {pct}% · {totalChapters} ch · {formatReadingTime(totalWords)}
          </div>
          <h3 className="font-medium text-sm leading-snug line-clamp-2 mt-0.5">
            {book.title}
          </h3>
          <p className="text-xs text-muted-foreground truncate mt-0.5">{book.author}</p>
        </div>
      </button>

      {/* Always-visible selection control for batch actions */}
      {onToggleSelect && (
        <button
          type="button"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onToggleSelect();
          }}
          className={cn(
            "absolute top-5 left-5 w-6 h-6 grid place-items-center rounded-md border shadow-sm transition-colors",
            selected
              ? "bg-primary border-primary text-primary-foreground"
              : "bg-background/90 border-border text-transparent hover:border-primary/50",
          )}
          aria-label={selected ? `Deselect ${book.title}` : `Select ${book.title}`}
          aria-pressed={selected}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            className={cn(selected ? "opacity-100" : "opacity-0")}
          >
            <path d="M2 6l2.5 2.5L10 3" />
          </svg>
        </button>
      )}

      {/* Actions — always visible, no hover needed */}
      <div className="mt-3 pt-2.5 border-t border-border/70">
        {onTranslate && (
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              onTranslate();
            }}
            className="w-full h-9 rounded-lg border border-primary/25 bg-primary/[0.04] text-primary hover:bg-primary/[0.09] inline-flex items-center justify-center gap-1.5 text-xs font-semibold transition-colors"
          >
            <Languages className="w-3.5 h-3.5" strokeWidth={1.8} />
            Translate book
          </button>
        )}
        <div className="mt-1.5 flex items-center justify-between px-0.5">
          {onEdit ? (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                onEdit();
              }}
              className="text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              Edit
            </button>
          ) : (
            <span />
          )}
          {onDelete && (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                onDelete();
              }}
              className="text-xs text-destructive/80 hover:text-destructive transition-colors"
            >
              Delete
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
