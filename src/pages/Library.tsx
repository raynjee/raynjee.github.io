// Library page — the gallery of all imported books.
// Editorial layout with header (eyebrow + headline + index strip + import
// panel), a thin toolbar (search / language / sort), and the book wall. Per-
// book stats come from a cached useAllBookStats hook so each tile shows the
// real word-level progress of the whole book rather than chapter 1 only.

import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  BookOpenCheck,
  Copy,
  Languages,
  Library as LibraryIcon,
  Loader2,
  Merge,
  Plus,
  Save,
  Scissors,
  Search,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { useConfirm } from "@/components/ConfirmDialog";
import { StudioShell } from "@/components/StudioShell";
import { BookGalleryTile } from "@/components/studio/BookGallery";
import {
  deleteBook,
  deleteChapter,
  importEpubFile,
  importTextFile,
  renameChapter,
  reorderChapters,
  updateBook,
  useAllBookStats,
  useLibrary,
} from "@/hooks/use-library";
import { listChapters, listGlossaryEntries, putBook, putChapters } from "@/lib/db";
import { awaitAutoCharacterScan } from "@/lib/auto-glossary";
import {
  buildSampleEpub,
  fetchTestEpubFile,
  TEST_EPUB_FILENAME,
  TEST_EPUB_URL,
} from "@/lib/seed";
import { TranslationManager } from "@/lib/translators/types";
import { useSettings } from "@/hooks/use-settings";
import type { Chapter, ContentRating } from "@/lib/types";
import { cn } from "@/lib/utils";
import { countWords, formatRelativeTime, getBookmark, uid } from "@/lib/util";
import { splitIntoChapters } from "@/lib/text-import";

type SortBy = "recent" | "title" | "progress";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

// Both built-in books (sample volume + long CJK test EPUB) share one lock so
// rapid clicks cannot start two imports at once, and one toast path each.
function useBuiltInImports(onUploaded: () => Promise<void>) {
  const [busy, setBusy] = useState<"sample" | "test" | null>(null);
  const lock = useRef(false);

  const addSample = async () => {
    if (lock.current) return;
    lock.current = true;
    setBusy("sample");
    try {
      const file = await buildSampleEpub();
      await importEpubFile(file);
      await onUploaded();
      toast.success("Sample volume added to the library.");
    } catch (e) {
      toast.error(
        `Could not seed sample: ${
          e instanceof Error ? e.message : "unknown error"
        }`,
      );
    } finally {
      lock.current = false;
      setBusy(null);
    }
  };

  const addTest = async () => {
    if (lock.current) return;
    lock.current = true;
    setBusy("test");
    try {
      const file = await fetchTestEpubFile();
      const book = await importEpubFile(file);
      await onUploaded();
      toast.success(`Added “${book.title}”.`);
    } catch (e) {
      toast.error(
        `Could not load the test EPUB: ${
          e instanceof Error ? e.message : "unknown error"
        }`,
      );
    } finally {
      lock.current = false;
      setBusy(null);
    }
  };

  return { busy, addSample, addTest };
}

type BuiltInImports = ReturnType<typeof useBuiltInImports>;

export default function Library() {
  const askConfirm = useConfirm();
  const { books, refresh, loading } = useLibrary();
  const builtIn = useBuiltInImports(refresh);
  const { statsById, loading: statsLoading, version: statsVersion } = useAllBookStats();
  const navigate = useNavigate();

  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<SortBy>("recent");
  const [selectedBooks, setSelectedBooks] = useState<Set<string>>(new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);

  const toggleSelect = (id: string) => {
    setSelectedBooks((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const clearSelection = () => setSelectedBooks(new Set());

  // Clear selection when filters change
  const prevFilterKey = useRef(`${query}|${sortBy}`);
  useEffect(() => {
    const key = `${query}|${sortBy}`;
    if (key !== prevFilterKey.current) {
      prevFilterKey.current = key;
      setSelectedBooks(new Set());
    }
  }, [query, sortBy]);

  const onBatchDelete = async () => {
    if (selectedBooks.size === 0) return;
    const batchOk = await askConfirm({
      title: `Delete ${selectedBooks.size} book${selectedBooks.size !== 1 ? "s" : ""}?`,
      description: "This will remove all translations too.",
      actionLabel: "Delete all",
      destructive: true,
    });
    if (!batchOk) return;
    setBatchDeleting(true);
    let deleted = 0;
    for (const id of selectedBooks) {
      try {
        await deleteBook(id);
        deleted++;
      } catch (e) {
        toast.error(`Failed to delete a book: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (deleted > 0) await refresh();
    setBatchDeleting(false);
    setSelectedBooks(new Set());
    if (deleted > 0) {
      toast.success(`Deleted ${deleted} book${deleted !== 1 ? "s" : ""}.`);
    }
  };

  const onBatchTranslate = () => {
    if (selectedBooks.size !== 1) {
      toast.message("Full-book translation runs one book at a time. Select a single book.");
      return;
    }
    const only = [...selectedBooks][0];
    navigate(`/full-book?book=${only}`);
  };

  // Filter + sort the catalogue.
  const filteredBooks = useMemo(() => {
    let list = books;
    const q = query.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (b) =>
          b.title.toLowerCase().includes(q) ||
          b.author.toLowerCase().includes(q),
      );
    }
    list = [...list];
    if (sortBy === "title") {
      list.sort((a, b) => a.title.localeCompare(b.title));
    } else if (sortBy === "recent") {
      list.sort((a, b) => b.updatedAt - a.updatedAt);
    } else if (sortBy === "progress") {
      list.sort((a, b) => {
        const pa = statsById.get(a.id)?.progress ?? 0;
        const pb = statsById.get(b.id)?.progress ?? 0;
        return pb - pa;
      });
    }
    return list;
  }, [books, query, sortBy, statsById, statsVersion]);

  const selectAll = () => {
    setSelectedBooks(new Set(filteredBooks.map((b) => b.id)));
  };

  const isAllSelected = filteredBooks.length > 0 && selectedBooks.size === filteredBooks.length;

  // Reading bookmark — persisted by BookReader so we can offer
  // a "Continue Reading" shortcut on the library page.
  const bookmark = useMemo(() => {
    const bm = getBookmark();
    if (!bm) return null;
    const b = books.find((x) => x.id === bm.bookId);
    return b ? { book: b, chapterId: bm.chapterId, savedAt: bm.savedAt } : null;
  }, [books]);

  const totals = useMemo(() => {
    let chapters = 0;
    let words = 0;
    let tWords = 0;
    for (const b of books) {
      chapters += b.chapterOrder.length;
      const s = statsById.get(b.id);
      if (s) {
        words += s.totalWords;
        tWords += s.translatedWords;
      }
    }
    return {
      volumes: books.length,
      chapters,
      words,
      translatedWords: tWords,
      progress: words > 0 ? tWords / words : 0,
    };
  }, [books, statsById, statsVersion]);

  const resetFilters = () => {
    setQuery("");
  };

  return (
    <StudioShell>
      <div className="mx-auto max-w-[1240px] px-5 sm:px-8 pt-8 sm:pt-10 pb-28">
        {/* ── § I · Header ───────────────────────────────────────── */}
        <header className="flex flex-col lg:flex-row gap-8 lg:gap-12 items-start lg:items-end">
          <div className="flex-1 min-w-0">
            <div className="text-xs uppercase tracking-[0.16em] text-accent font-semibold">
              Your library
            </div>
            <h1 className="font-display text-4xl sm:text-5xl tracking-tight mt-1.5">
              Library
            </h1>
            <p className="text-muted-foreground mt-3 max-w-[58ch] text-sm sm:text-[15px] leading-relaxed">
              Click a cover to read and edit, use <strong className="text-foreground font-medium">Translate book</strong> for a full-book run, or drop a new file to add a book.
            </p>

            {/* Index strip — subtle inline stats */}
            <div className="mt-6 flex flex-wrap items-center gap-x-7 gap-y-2 text-sm">
              <span className="text-muted-foreground">
                <span className="studio-num font-display text-foreground text-lg">{totals.volumes}</span>{" "}
                volume{totals.volumes !== 1 ? "s" : ""}
              </span>
              <span className="text-muted-foreground">
                <span className="studio-num font-display text-foreground text-lg">{totals.chapters.toLocaleString()}</span>{" "}
                chapters
              </span>
              <span className="text-muted-foreground">
                <span className="studio-num font-display text-foreground text-lg">{totals.words.toLocaleString()}</span>{" "}
                words
              </span>
              <span className="text-muted-foreground">
                <span className="studio-num font-display text-foreground text-lg">
                  {statsLoading ? "…" : `${Math.round((totals.progress ?? 0) * 100)}%`}
                </span>{" "}
                translated
              </span>
            </div>
          </div>

          <div className="w-full lg:w-[340px] shrink-0">
            <ImportPanel onUploaded={refresh} />
          </div>
        </header>

        {/* ── § II · Toolbar ────────────────────────────────────── */}
        <div className="mt-8 flex flex-col sm:flex-row items-stretch sm:items-center gap-3 pb-6 border-b border-border">
          <div className="relative flex-1 min-w-0 max-w-sm">
            <Search
              className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none"
              strokeWidth={1.7}
            />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search title or author…"
              aria-label="Search books"
              className="w-full h-10 pl-9 pr-3 rounded-lg border border-border bg-card focus:border-primary focus:ring-2 focus:ring-primary/15 outline-none text-sm transition-colors placeholder:text-muted-foreground"
            />
          </div>

          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortBy)}
            aria-label="Sort books"
            className="h-10 rounded-lg border border-border bg-card px-3.5 text-sm text-foreground outline-none cursor-pointer focus:border-primary focus:ring-2 focus:ring-primary/15 transition-colors"
          >
            <option value="recent">Recent first</option>
            <option value="title">Title A–Z</option>
            <option value="progress">Most translated</option>
          </select>

          {books.length > 0 && (
            <button
              type="button"
              onClick={() => void builtIn.addTest()}
              disabled={builtIn.busy !== null}
              aria-label="Add the Chinese, Korean, and Japanese test EPUB to the library"
              title="Add the long CJK test EPUB: three chapters of Chinese, Korean, and Japanese text"
              className="h-11 px-4 inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-card text-sm font-medium text-muted-foreground hover:text-foreground hover:border-primary/40 transition-colors disabled:opacity-50 shrink-0"
            >
              {builtIn.busy === "test" ? (
                <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.7} />
              ) : (
                <Languages className="w-4 h-4 text-primary" strokeWidth={1.7} />
              )}
              {builtIn.busy === "test" ? "Adding…" : "Add test EPUB"}
            </button>
          )}
        </div>

        {/* ── Continue Reading ────────────────────────────────── */}
        {bookmark && (() => {
          // Resolve the chapter index before paint so the card reads as
          // "Ch 23 / 67" without needing a DB lookup. If the bookmark
          // somehow points at a chapter no longer in chapterOrder, we
          // degrade gracefully to "first chapter".
          const idx = Math.max(
            0,
            bookmark.book.chapterOrder.indexOf(bookmark.chapterId),
          );
          const total = bookmark.book.chapterOrder.length;
          return (
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              className="mt-8 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border border-border bg-card rounded-2xl px-5 py-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
            >
              <div className="min-w-0">
                <div className="text-[11px] uppercase tracking-[0.15em] text-accent font-semibold mb-1">
                  Continue reading
                </div>
                <div className="font-display text-base sm:text-lg truncate">
                  {bookmark.book.title}
                </div>
                <div className="text-xs text-muted-foreground mt-0.5">
                  {bookmark.book.author} · Ch {idx + 1} / {total} · Saved{" "}
                  {formatRelativeTime(bookmark.savedAt)}
                </div>
              </div>
              <button
                type="button"
                onClick={() =>
                  navigate(`/library/${bookmark.book.id}/${bookmark.chapterId}`)
                }
                className="shrink-0 h-10 px-5 inline-flex items-center justify-center gap-2 bg-primary text-primary-foreground hover:bg-primary/90 active:scale-[0.98] transition-all rounded-lg"
              >
                <BookOpen className="w-4 h-4" strokeWidth={1.7} />
                <span className="text-sm font-semibold">Resume</span>
              </button>
            </motion.div>
          );
        })()}

        {/* ── § III · Wall ──────────────────────────────────────── */}
        <div className="mt-10">
          {loading ? (
            <LoadingGrid />
          ) : books.length === 0 ? (
            <EmptyWall onUploaded={refresh} builtIn={builtIn} />
          ) : filteredBooks.length === 0 ? (
            <NoMatch
              currentQuery={query}
              onReset={resetFilters}
            />
          ) : (
            <div className="gallery-grid">
              {filteredBooks.map((b) => (
                <BookGalleryTile
                  key={b.id}
                  book={b}
                  stats={statsById.get(b.id)}
                  selected={selectedBooks.has(b.id)}
                  onToggleSelect={() => toggleSelect(b.id)}
                  onOpen={() => navigate(`/library/${b.id}`)}
                  onTranslate={() => navigate(`/full-book?book=${b.id}`)}
                  onEdit={() => navigate(`/library/${b.id}/edit`)}
                  onDelete={async () => {
                    const delOk = await askConfirm({
                      title: `Delete "${b.title}"?`,
                      description: "This will remove all translations too.",
                      actionLabel: "Delete",
                      destructive: true,
                    });
                    if (!delOk) return;
                    await deleteBook(b.id);
                    await refresh();
                    toast.success("Book removed from library.");
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ── Batch actions bar ──────────────────────────────────── */}
      {selectedBooks.size > 0 && (
        <div className="fixed bottom-0 inset-x-0 z-30 bg-background/95 backdrop-blur-sm border-t border-border pb-[env(safe-area-inset-bottom,0)]">
          <div className="mx-auto max-w-[1240px] px-5 sm:px-8 py-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={clearSelection}
                className="w-5 h-5 grid place-items-center border border-border hover:border-foreground/40 transition-colors"
                aria-label="Clear selection"
              >
                <X className="w-3 h-3" strokeWidth={1.4} />
              </button>
              <span className="text-xs text-muted-foreground">
                <span className="studio-num text-foreground">{selectedBooks.size}</span> selected
              </span>
              {!isAllSelected && (
                <button
                  type="button"
                  onClick={selectAll}
                  className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground hover:text-foreground transition-colors"
                >
                  Select all {filteredBooks.length}
                </button>
              )}
              {selectedBooks.size > 1 && (
                <span className="hidden lg:inline text-xs text-muted-foreground">
                  Full-book works on one book at a time
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onBatchTranslate}
                disabled={selectedBooks.size !== 1}
                title={
                  selectedBooks.size === 1
                    ? "Open this book in full-book translation"
                    : "Full-book translation runs one book at a time. Select a single book."
                }
                className="h-9 px-3.5 inline-flex items-center gap-1.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Languages className="w-3.5 h-3.5" strokeWidth={1.7} />
                <span className="hidden sm:inline">Full-book</span>
                <span>({selectedBooks.size})</span>
              </button>
              <button
                type="button"
                disabled={batchDeleting}
                onClick={onBatchDelete}
                className="h-9 px-3.5 inline-flex items-center gap-1.5 rounded-lg border border-destructive/30 text-destructive hover:bg-destructive hover:text-destructive-foreground text-xs font-medium transition-colors disabled:opacity-40"
              >
                {batchDeleting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.7} />
                ) : (
                  <Trash2 className="w-3.5 h-3.5" strokeWidth={1.7} />
                )}
                <span className="hidden sm:inline">Delete</span>
                <span>({selectedBooks.size})</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </StudioShell>
  );
}

// ─── Subcomponents ───────────────────────────────────────────────────────

function ImportPanel({ onUploaded }: { onUploaded: () => Promise<void> }) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragDepth, setDragDepth] = useState(0);
  const dragActive = dragDepth > 0;
  const { settings } = useSettings();

  const isSupported = (f: File) =>
    /\.epub$/i.test(f.name) ||
    f.type === "application/epub+zip" ||
    /\.(txt|docx?)$/i.test(f.name) ||
    f.type === "text/plain" ||
    f.type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    f.type === "application/msword";

  const importFile = async (file: File) => {
    if (/\.epub$/i.test(file.name) || file.type === "application/epub+zip") {
      await importEpubFile(file);
    } else {
      await importTextFile(file);
    }
  };

  const onFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const all = Array.from(files);
    const supported = all.filter(isSupported);
    const skipped = all.length - supported.length;
    if (supported.length === 0) {
      toast.error("No supported files (.epub, .txt, .docx) in that drop.");
      return;
    }
    setBusy(true);
    for (const file of supported) {
      try {
        await importFile(file);
        toast.success(`"${file.name}" imported.`);
      } catch (e) {
        toast.error(
          `Failed to import "${file.name}": ${
            e instanceof Error ? e.message : "unknown error"
          }`,
        );
      }
    }
    setBusy(false);
    if (skipped > 0) {
      toast.message(
        `Skipped ${skipped} unsupported ${skipped === 1 ? "file" : "files"}.`,
      );
    }
    await onUploaded();
  };

  return (
    <div className="rounded-2xl border-2 border-dashed border-border bg-card overflow-hidden transition-colors focus-within:border-primary/50">
      <input
        ref={inputRef}
        type="file"
        accept=".epub,.txt,.docx,.doc,application/epub+zip,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword"
        multiple
        className="hidden"
        onChange={(e) => void onFiles(e.target.files)}
      />

      <div
        role="button"
        tabIndex={0}
        onClick={() => inputRef.current?.click()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragEnter={(e) => {
          e.preventDefault();
          if (e.dataTransfer.types?.includes("Files"))
            setDragDepth((d) => d + 1);
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          setDragDepth((d) => Math.max(0, d - 1));
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragDepth(0);
          void onFiles(e.dataTransfer.files);
        }}
        aria-label="Drag files here to import, or click to browse"
        className={cn(
          "block px-5 py-6 text-center cursor-pointer outline-none select-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40",
          dragActive
            ? "bg-primary/[0.07]"
            : "hover:bg-primary/[0.03]",
        )}
      >
        <div className="grid place-items-center gap-2">
          <span className="w-10 h-10 rounded-xl bg-primary/10 text-primary grid place-items-center">
            <Upload className="w-4 h-4" strokeWidth={1.7} />
          </span>
          <div className="text-sm font-medium mt-1">
            {busy ? "Importing…" : dragActive ? "Release to import" : "Drop or click to add"}
          </div>
          <div className="text-[11px] uppercase tracking-[0.15em] text-muted-foreground">
            EPUB · TXT · DOCX
          </div>
        </div>
      </div>
      {settings.autoCharacterScan !== false && (
        <div className="border-t border-border px-4 py-2.5 flex items-center justify-center gap-1.5 text-[11px] text-muted-foreground leading-snug text-center">
          <Sparkles className="w-3.5 h-3.5 text-accent shrink-0" strokeWidth={1.7} />
          Characters are added after upload, and a background scan looks for more.
        </div>
      )}
    </div>
  );
}

function LoadingGrid() {
  return (
    <div className="gallery-grid">
      {Array.from({ length: 8 }).map((_, i) => (
        <div
          key={i}
          className="flex flex-col h-full rounded-2xl border border-border bg-card p-3"
        >
          <div className="skeleton aspect-[3/4] rounded-xl" />
          <div className="mt-3 px-0.5">
            <span className="skeleton-line w-2/3" />
            <span className="skeleton-line w-4/5 mt-1.5" />
            <span className="skeleton-line w-1/2 mt-1" />
          </div>
        </div>
      ))}
    </div>
  );
}

function EmptyWall({
  onUploaded,
  builtIn,
}: {
  onUploaded: () => Promise<void>;
  builtIn: BuiltInImports;
}) {
  const seeding = builtIn.busy === "sample";
  const loadingTest = builtIn.busy === "test";
  return (
    <div className="max-w-xl mx-auto mt-2 text-center rounded-2xl border border-border bg-card p-6 sm:p-9 shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
      <div className="w-12 h-12 mx-auto mb-5 grid place-items-center rounded-xl bg-primary/10 text-primary">
        <BookOpenCheck className="w-5 h-5" strokeWidth={1.6} />
      </div>
      <h2 className="font-display text-3xl tracking-tight">Your library is empty</h2>
      <p className="text-muted-foreground mt-2.5 text-sm leading-relaxed max-w-[44ch] mx-auto">
        Drop an EPUB, TXT, or DOCX file to add your first volume. Everything stays in this browser.
      </p>
      <div className="mt-6 mx-auto max-w-sm text-left">
        <EmptyDrop onUploaded={onUploaded} />
      </div>

      <div className="mt-6 flex items-center justify-center gap-3">
        <span className="h-px w-10 bg-border" />
        <span className="text-[11px] uppercase tracking-[0.15em] text-muted-foreground">or</span>
        <span className="h-px w-10 bg-border" />
      </div>

      <div className="mt-5">
        <button
          type="button"
          onClick={() => void builtIn.addSample()}
          disabled={builtIn.busy !== null}
          className="h-11 px-5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50 inline-flex items-center justify-center gap-2 text-sm font-semibold"
        >
          {seeding ? (
            <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.7} />
          ) : (
            <BookOpenCheck className="w-4 h-4" strokeWidth={1.7} />
          )}
          {seeding ? "Seeding sample…" : "Try the sample volume"}
        </button>
        <p className="text-xs text-muted-foreground mt-2.5 max-w-[40ch] mx-auto leading-relaxed">
          A short multilingual sample so you can test the whole workflow.
        </p>

        <div className="mt-5 pt-5 border-t border-border/70">
          <button
            type="button"
            onClick={() => void builtIn.addTest()}
            disabled={builtIn.busy !== null}
            className="h-11 px-5 rounded-lg border border-border bg-background hover:border-primary/40 hover:bg-primary/[0.03] transition-colors disabled:opacity-50 inline-flex items-center justify-center gap-2 text-sm font-medium"
          >
            {loadingTest ? (
              <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.7} />
            ) : (
              <Languages className="w-4 h-4 text-primary" strokeWidth={1.7} />
            )}
            {loadingTest ? "Adding test EPUB…" : "Add test EPUB"}
          </button>
          <p className="text-xs text-muted-foreground mt-2.5 max-w-[48ch] mx-auto leading-relaxed">
            Three chapters. Each chapter has long Chinese, Korean, and Japanese text.{" "}
            <a
              href={TEST_EPUB_URL}
              download={TEST_EPUB_FILENAME}
              className="text-primary hover:underline font-medium"
            >
              Download EPUB
            </a>
          </p>
        </div>
      </div>
    </div>
  );
}

function EmptyDrop({ onUploaded }: { onUploaded: () => Promise<void> }) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragDepth, setDragDepth] = useState(0);
  const dragActive = dragDepth > 0;

  const isSupported = (f: File) =>
    /\.epub$/i.test(f.name) ||
    f.type === "application/epub+zip" ||
    /\.(txt|docx?)$/i.test(f.name) ||
    f.type === "text/plain" ||
    f.type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    f.type === "application/msword";

  const importFile = async (file: File) => {
    if (/\.epub$/i.test(file.name) || file.type === "application/epub+zip") {
      await importEpubFile(file);
    } else {
      await importTextFile(file);
    }
  };

  const onFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const all = Array.from(files);
    const supported = all.filter(isSupported);
    const skipped = all.length - supported.length;
    if (supported.length === 0) {
      toast.error("No supported files (.epub, .txt, .docx) in that drop.");
      return;
    }
    setBusy(true);
    for (const file of supported) {
      try {
        await importFile(file);
        toast.success(`"${file.name}" imported.`);
      } catch (e) {
        toast.error(
          `Failed to import "${file.name}": ${
            e instanceof Error ? e.message : "unknown error"
          }`,
        );
      }
    }
    setBusy(false);
    if (skipped > 0) {
      toast.message(
        `Skipped ${skipped} unsupported ${skipped === 1 ? "file" : "files"}.`,
      );
    }
    await onUploaded();
  };

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept=".epub,.txt,.docx,.doc,application/epub+zip,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword"
        multiple
        className="hidden"
        onChange={(e) => void onFiles(e.target.files)}
      />
      <div
        role="button"
        tabIndex={0}
        onClick={() => inputRef.current?.click()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragEnter={(e) => {
          e.preventDefault();
          if (e.dataTransfer.types?.includes("Files"))
            setDragDepth((d) => d + 1);
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          setDragDepth((d) => Math.max(0, d - 1));
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragDepth(0);
          void onFiles(e.dataTransfer.files);
        }}
        aria-label="Drag files here to import, or click to browse"
        className={cn(
          "block px-5 py-8 rounded-xl border-2 border-dashed border-border bg-background text-center cursor-pointer outline-none select-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40",
          dragActive
            ? "border-primary bg-primary/[0.06]"
            : "hover:border-primary/40 hover:bg-primary/[0.03]",
        )}
      >
        <div className="grid place-items-center gap-2">
          <Upload
            className={cn(
              "w-5 h-5",
              dragActive ? "text-primary" : "text-muted-foreground",
            )}
            strokeWidth={1.6}
          />
          <div className="text-sm font-medium">
            {busy ? "Importing…" : dragActive ? "Release to import" : "Drop or click to add"}
          </div>
          <div className="text-[11px] uppercase tracking-[0.15em] text-muted-foreground">
            EPUB · TXT · DOCX
          </div>
        </div>
      </div>
    </>
  );
}

function NoMatch({
  currentQuery,
  onReset,
}: {
  currentQuery: string;
  onReset: () => void;
}) {
  return (
    <div className="py-16 text-center">
      <div className="font-display text-xl tracking-tight text-muted-foreground">
        Nothing matches{" "}
        <span className="text-foreground">
          &ldquo;{currentQuery}&rdquo;
        </span>
      </div>
      <button
        type="button"
        onClick={onReset}
        className="mt-4 text-xs text-muted-foreground hover:text-foreground transition-colors"
      >
        Clear search
      </button>
    </div>
  );
}

// ─── BookEditor (admin only) ───────────────────────────────────────────

export function BookEditor({ bookId }: { bookId: string }) {
  const askConfirm = useConfirm();
  const { books } = useLibrary();
  const book = books.find((b) => b.id === bookId);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [title, setTitle] = useState(book?.title ?? "");
  const [author, setAuthor] = useState(book?.author ?? "");
  const [description, setDescription] = useState(book?.description ?? "");
  const navigate = useNavigate();
  const [cover, setCover] = useState<string | null>(book?.coverDataUrl ?? null);
  const { settings } = useSettings();
  const [translatingMeta, setTranslatingMeta] = useState(false);
  const [translatingTitle, setTranslatingTitle] = useState(false);
  const [translatingAuthor, setTranslatingAuthor] = useState(false);
  const [translatingDesc, setTranslatingDesc] = useState(false);

  // Book metadata — used by translators as style/tone reference
  const [genre, setGenre] = useState(book?.genre ?? "");
  const [tone, setTone] = useState(book?.tone ?? "");
  const [style, setStyle] = useState(book?.style ?? "");
  const [targetAudience, setTargetAudience] = useState(book?.targetAudience ?? "");
  const [rating, setRating] = useState<ContentRating>((book?.rating as ContentRating | undefined) ?? "");

  // Keep original values to enable per-field revert
  const origTitleRef = useRef(book?.title ?? "");
  const origAuthorRef = useRef(book?.author ?? "");
  const origDescRef = useRef(book?.description ?? "");
  const origGenreRef = useRef(book?.genre ?? "");
  const origToneRef = useRef(book?.tone ?? "");
  const origStyleRef = useRef(book?.style ?? "");
  const origAudienceRef = useRef(book?.targetAudience ?? "");
  const origRatingRef = useRef<ContentRating>((book?.rating as ContentRating | undefined) ?? "");

  // Chapter split UI state
  const [splittingChapterId, setSplittingChapterId] = useState<string | null>(null);
  const [splitPoints, setSplitPoints] = useState<Set<number>>(new Set());

  // Track unsaved changes
  const hasChanges =
    title !== (book?.title ?? "") ||
    author !== (book?.author ?? "") ||
    description !== (book?.description ?? "") ||
    genre !== (book?.genre ?? "") ||
    tone !== (book?.tone ?? "") ||
    style !== (book?.style ?? "") ||
    targetAudience !== (book?.targetAudience ?? "") ||
  rating !== (book?.rating ?? "") ||
    cover !== (book?.coverDataUrl ?? null);

  const copyCoverUrl = async () => {
    if (!cover) return;
    const ok = await copyText(cover);
    if (ok) toast.success("Cover image URL copied.");
    else toast.error("Could not copy the cover image URL.");
  };

  const translateField = async (
    text: string,
    kind: string,
    setter: (v: string) => void,
    busySetter: (v: boolean) => void,
  ) => {
    if (!text.trim() || !book) return;
    busySetter(true);
    try {
      const mgr = new TranslationManager({
        providers: settings.providers,
        preferred: settings.activeProvider,
        parallelRequests: 1,
        pauseOnError: false,
        quality: settings.quality,
        source: book.language,
        target: "en",
      });
      await awaitAutoCharacterScan(book.id);
      const glossary = await listGlossaryEntries(book.id);
      const result = await mgr.translateChapter({
        paragraphs: [text.trim()],
        contextHint: `Translate this ${kind} from "${book.title}" to natural English. Return ONLY the translated text, nothing else.`,
        glossary: glossary.length ? glossary : undefined,
      });
      if (result.failed) {
        toast.error(
          `Translation failed: ${(result.error ?? "The engine did not return a clean translation.").slice(0, 200)}`,
        );
        return;
      }
      const translated = result.rows[0]?.trim();
      if (translated && translated !== text.trim()) {
        setter(translated);
        toast.success(`${kind} translated.`);
      } else {
        toast.message(`${kind} is already in English or unchanged.`);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      toast.error(`Translation failed: ${msg.slice(0, 200)}`);
    } finally {
      busySetter(false);
    }
  };

  useEffect(() => {
    if (!book) return;
    void listChapters(book.id).then(setChapters);
  }, [book?.id, book?.updatedAt]);

  useEffect(() => {
    setTitle(book?.title ?? "");
    setAuthor(book?.author ?? "");
    setDescription(book?.description ?? "");
    setCover(book?.coverDataUrl ?? null);
    origTitleRef.current = book?.title ?? "";
    origAuthorRef.current = book?.author ?? "";
    origDescRef.current = book?.description ?? "";
    setGenre(book?.genre ?? "");
    setTone(book?.tone ?? "");
    setStyle(book?.style ?? "");
    setTargetAudience(book?.targetAudience ?? "");
    origGenreRef.current = book?.genre ?? "";
    origToneRef.current = book?.tone ?? "";
    origStyleRef.current = book?.style ?? "";
    origAudienceRef.current = book?.targetAudience ?? "";
    origRatingRef.current = (book?.rating as ContentRating | undefined) ?? "";
  }, [book?.id]);

  if (!book) {
    return (
      <StudioShell>
        <div className="mx-auto max-w-[900px] px-6 lg:px-10 pt-24 text-center">
          <div className="font-display text-2xl">No such book.</div>
          <button
            className="mt-6 h-11 px-5 inline-flex items-center gap-2 border border-border"
            onClick={() => navigate("/library")}
          >
            <LibraryIcon className="w-4 h-4" strokeWidth={1.4} />
            Back to library
          </button>
        </div>
      </StudioShell>
    );
  }

  const onMove = async (idx: number, direction: -1 | 1) => {
    const next = [...chapters];
    const target = idx + direction;
    if (target < 0 || target >= next.length) return;
    [next[idx], next[target]] = [next[target], next[idx]];
    setChapters(next);
    await reorderChapters(book.id, next.map((c) => c.id));
  };

  const onRename = async (id: string, t: string) => {
    setChapters((cs) => cs.map((c) => (c.id === id ? { ...c, title: t } : c)));
    await renameChapter(id, t);
  };

  const onDelete = async (id: string) => {
    const chDelOk = await askConfirm({ title: "Delete chapter?", description: "The chapter and its translation will be removed.", actionLabel: "Delete", destructive: true });
        if (!chDelOk) return;
    await deleteChapter(book.id, id);
    void listChapters(book.id).then(setChapters);
  };

  const onAddBlank = async () => {
    const newChap: Chapter = {
      id: `chap_${Date.now()}`,
      bookId: book.id,
      index: chapters.length,
      title: `Chapter ${chapters.length + 1}`,
      html: "",
      paragraphs: [],
      wordCount: 0,
    };
    const next = [...chapters, newChap];
    setChapters(next);
    await reorderChapters(book.id, next.map((c) => c.id));
  };

  const onSaveMeta = async () => {
    await updateBook(book.id, { title, author, description, coverDataUrl: cover, genre, tone, style, targetAudience });
    toast.success("Book details saved.");
  };

  // ── Chapter split / merge ─────────────────────────────────────────────

  const onToggleSplit = (chapterId: string) => {
    if (splittingChapterId === chapterId) {
      setSplittingChapterId(null);
      setSplitPoints(new Set());
    } else {
      setSplittingChapterId(chapterId);
      setSplitPoints(new Set());
    }
  };

  const onToggleSplitPoint = (paraIdx: number) => {
    const next = new Set(splitPoints);
    if (next.has(paraIdx)) {
      next.delete(paraIdx);
    } else {
      next.add(paraIdx);
    }
    setSplitPoints(next);
  };

  const onApplySplit = async (chapter: Chapter) => {
    if (splitPoints.size === 0) return;

    const sortedPoints = [...splitPoints].sort((a, b) => a - b);
    const groups: string[][] = [];
    let start = 0;
    for (const pt of sortedPoints) {
      groups.push(chapter.paragraphs.slice(start, pt));
      start = pt;
    }
    groups.push(chapter.paragraphs.slice(start));

    const nonEmpty = groups.filter((g) => g.length > 0);
    if (nonEmpty.length <= 1) {
      toast.message("Split would produce only one non-empty chapter.");
      return;
    }

    const newChapters: Chapter[] = nonEmpty.map((paras, i) => ({
      id: uid("chap"),
      bookId: book.id,
      index: 0,
      title: i === 0 ? chapter.title : `${chapter.title} (part ${i + 1})`,
      html: "",
      paragraphs: paras,
      wordCount: paras.reduce((s, p) => s + countWords(p), 0),
    }));

    const idx = chapters.findIndex((c) => c.id === chapter.id);
    const nextChapters = [
      ...chapters.slice(0, idx),
      ...newChapters,
      ...chapters.slice(idx + 1),
    ];

    setChapters(nextChapters);
    setSplittingChapterId(null);
    setSplitPoints(new Set());

    await putChapters(newChapters);
    await reorderChapters(book.id, nextChapters.map((c) => c.id));
    toast.success(`Chapter split into ${newChapters.length} parts.`);
  };

  const onMergeNext = async (idx: number) => {
    if (idx >= chapters.length - 1) return;
    const current = chapters[idx];
    const nextChap = chapters[idx + 1];

    const mergeOk = await askConfirm({
      title: "Merge chapters?",
      description: `"${current.title}" will be merged with "${nextChap.title}".`,
      actionLabel: "Merge",
    });
    if (!mergeOk) return;

    const mergedTitle = current.title;
    const mergedParas = [...current.paragraphs, ...nextChap.paragraphs];
    const merged: Chapter = {
      id: uid("chap"),
      bookId: book.id,
      index: idx,
      title: mergedTitle,
      html: "",
      paragraphs: mergedParas,
      wordCount: mergedParas.reduce((s, p) => s + countWords(p), 0),
    };

    const nextChapters = [
      ...chapters.slice(0, idx),
      merged,
      ...chapters.slice(idx + 2),
    ];

    setChapters(nextChapters);
    await putChapters([merged]);
    await reorderChapters(book.id, nextChapters.map((c) => c.id));
    toast.success("Chapters merged.");
  };

  const activeSplitChapter = splittingChapterId
    ? chapters.find((c) => c.id === splittingChapterId)
    : null;

  const onReSplit = async () => {
    if (chapters.length === 0) return;
    const reSplitOk = await askConfirm({
      title: "Re-detect chapters?",
      description: "This will flatten all chapters into paragraphs and re-split them using chapter markers. Any custom chapter titles will be replaced.",
      actionLabel: "Re-split",
      destructive: true,
    });
    if (!reSplitOk) return;

    const allParagraphs = chapters.flatMap((c) => c.paragraphs);
    const reSplitChapters = splitIntoChapters(allParagraphs, book.title || "Untitled");

    if (reSplitChapters.length === 0) {
      toast.error("Could not detect any chapter boundaries.");
      return;
    }

    const newChapters: Chapter[] = reSplitChapters.map((c, i) => ({
      ...c,
      id: uid("chap"),
      bookId: book.id,
      index: i,
    }));

    setChapters(newChapters);
    await putChapters(newChapters);
    await reorderChapters(book.id, newChapters.map((c) => c.id));
    toast.success(`Re-split into ${newChapters.length} chapters.`);
  };

  const totalWords = chapters.reduce((s, c) => s + c.wordCount, 0);

  return (
    <StudioShell>
      <div className="mx-auto max-w-[1100px] px-4 sm:px-6 lg:px-10 pt-6 sm:pt-10 pb-32">
        {/* ── Header ─────────────────────────────────────────────── */}
        <button
          className="text-xs uppercase tracking-[0.18em] text-muted-foreground hover:text-foreground inline-flex items-center gap-2 mb-4"
          onClick={() => navigate(`/library/${book.id}`)}
        >
          ← Back to book
        </button>
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div>
            <div className="studio-caps text-muted-foreground">Editorial details</div>
            <h1 className="font-display text-2xl sm:text-3xl lg:text-4xl mt-1 tracking-tight">
              {title || "Untitled"}
            </h1>
            <div className="flex items-center gap-3 mt-2 text-xs text-muted-foreground">
              <span className="uppercase tracking-[0.15em] px-2 py-0.5 border border-border">
                {book.language === "zh" ? "中文" : book.language === "ja" ? "日本語" : book.language === "ko" ? "한국어" : book.language}
              </span>
              <span>{chapters.length} chapter{chapters.length !== 1 ? "s" : ""}</span>
              <span>{totalWords.toLocaleString()} words</span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={translatingMeta}
              onClick={async () => {
                if (!book) return;
                setTranslatingMeta(true);
                try {
                  const mgr = new TranslationManager({
                    providers: settings.providers,
                    preferred: settings.activeProvider,
                    parallelRequests: 1,
                    pauseOnError: false,
                    quality: settings.quality,
                    source: book.language,
                    target: "en",
                  });
                  const items: {
                    kind: string;
                    text: string;
                    apply: (translated: string) => Promise<boolean> | boolean;
                  }[] = [];
                  if (title.trim()) {
                    items.push({
                      kind: "Book title",
                      text: title.trim(),
                      apply: (translated) => {
                        if (translated === title.trim()) return false;
                        setTitle(translated);
                        return true;
                      },
                    });
                  }
                  if (author.trim()) {
                    items.push({
                      kind: "Author name",
                      text: author.trim(),
                      apply: (translated) => {
                        if (translated === author.trim()) return false;
                        setAuthor(translated);
                        return true;
                      },
                    });
                  }
                  if (description.trim()) {
                    items.push({
                      kind: "Book description",
                      text: description.trim(),
                      apply: (translated) => {
                        if (translated === description.trim()) return false;
                        setDescription(translated);
                        return true;
                      },
                    });
                  }
                  const chapterItems = chapters.map((c) => ({
                    kind: "Chapter title",
                    text: c.title,
                    apply: async (translated: string) => {
                      if (!translated || translated === c.title) return false;
                      await renameChapter(c.id, translated);
                      setChapters((cs) => cs.map((ch) => (ch.id === c.id ? { ...ch, title: translated } : ch)));
                      return true;
                    },
                  }));
                  items.push(...chapterItems);
                  if (items.length === 0) { setTranslatingMeta(false); return; }
                  await awaitAutoCharacterScan(book.id);
                  const glossary = await listGlossaryEntries(book.id);
                  const result = await mgr.translateChapter({
                    paragraphs: items.map((i) => i.text),
                    contextHint: `Translate these book metadata entries from "${book.title}" to natural English. Preserve the item kind context: book title, author name, description, and chapter titles. Return ONLY the translated entries, one per line, in the same order.`,
                    glossary: glossary.length ? glossary : undefined,
                  });
                  if (result.failed) {
                    toast.error(
                      `Metadata was not changed: ${(result.error ?? "The engine did not return a clean translation.").slice(0, 180)}`,
                    );
                    return;
                  }
                  let changed = 0;
                  for (let idx = 0; idx < items.length; idx++) {
                    const translated = result.rows[idx]?.trim();
                    if (!translated) continue;
                    if (await items[idx].apply(translated)) changed++;
                  }
                  if (changed > 0) {
                    toast.success("Metadata and chapter titles translated. Save to persist.");
                  } else {
                    toast.message("Metadata was already English or unchanged.");
                  }
                } catch (e) {
                  const msg = e instanceof Error ? e.message : String(e);
                  toast.error(`Translation failed: ${msg.slice(0, 200)}`);
                } finally {
                  setTranslatingMeta(false);
                }
              }}
              className="h-9 sm:h-10 px-3 sm:px-4 inline-flex items-center gap-1.5 border border-border hover:border-foreground/40 transition-colors disabled:opacity-50 cursor-pointer text-xs uppercase tracking-[0.18em]"
            >
              {translatingMeta ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.4} />
              ) : (
                <Languages className="w-3.5 h-3.5" strokeWidth={1.4} />
              )}
              <span className="hidden sm:inline">{translatingMeta ? "Translating…" : "Translate all"}</span>
              <span className="sm:hidden">{translatingMeta ? "…" : "Translate"}</span>
            </button>
            {(title !== origTitleRef.current || author !== origAuthorRef.current || description !== origDescRef.current) && (
              <button
                type="button"
                onClick={() => {
                  setTitle(origTitleRef.current);
                  setAuthor(origAuthorRef.current);
                  setDescription(origDescRef.current);
                  toast.message("All metadata reverted to original.");
                }}
                className="h-9 sm:h-10 px-3 sm:px-4 inline-flex items-center gap-1.5 border border-border hover:border-foreground/40 transition-colors cursor-pointer text-xs uppercase tracking-[0.18em]"
              >
                <Undo2 className="w-3.5 h-3.5" strokeWidth={1.4} />
                <span className="hidden sm:inline">Revert all</span>
                <span className="sm:hidden">Revert</span>
              </button>
            )}
          </div>
        </div>

        {/* ── Cover + Metadata ───────────────────────────────────── */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 sm:gap-8 mt-8">
          {/* Cover card */}
          <section className="col-span-1 lg:col-span-4">
            <div className="studio-card p-4 sm:p-5">
              <div className="studio-caps text-muted-foreground mb-3">Cover image</div>
              <label className="block cursor-pointer group">
                <div className="gallery-frame aspect-[3/4] grid place-items-center bg-muted max-w-[240px] mx-auto transition-shadow group-hover:shadow-lg">
                  {cover ? (
                    <img src={cover} alt="Cover" className="w-full h-full object-cover" />
                  ) : (
                    <div className="text-center px-4">
                      <Upload className="w-6 h-6 mx-auto text-muted-foreground mb-2" strokeWidth={1.2} />
                      <span className="text-xs text-muted-foreground uppercase tracking-[0.15em]">
                        Click to upload
                      </span>
                    </div>
                  )}
                </div>
                <input
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (!f) return;
                    const reader = new FileReader();
                    reader.onload = () => setCover(reader.result as string);
                    reader.readAsDataURL(f);
                  }}
                />
              </label>
              {cover && (
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => void copyCoverUrl()}
                    className="h-11 inline-flex items-center justify-center gap-1.5 border border-border text-foreground hover:border-foreground/40 transition-colors cursor-pointer text-[10px] uppercase tracking-[0.15em]"
                  >
                    <Copy className="w-3 h-3" strokeWidth={1.4} />
                    Copy URL
                  </button>
                  <button
                    type="button"
                    onClick={() => setCover(null)}
                    className="h-11 inline-flex items-center justify-center gap-1.5 border border-border text-muted-foreground hover:border-destructive/50 hover:text-destructive transition-colors cursor-pointer text-[10px] uppercase tracking-[0.15em]"
                  >
                    <Trash2 className="w-3 h-3" strokeWidth={1.4} />
                    Remove
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* Metadata cards */}
          <section className="col-span-1 lg:col-span-8">
            <div className="space-y-4">
              {/* Title */}
              <div className="studio-card p-4 sm:p-5">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span className="studio-caps text-muted-foreground">Title</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={translatingTitle || !title.trim()}
                      onClick={() => translateField(title, "book title", setTitle, setTranslatingTitle)}
                      className="h-7 px-2 inline-flex items-center gap-1 border border-border hover:border-foreground/40 transition-colors disabled:opacity-30 cursor-pointer text-[10px] uppercase tracking-[0.15em]"
                    >
                      {translatingTitle ? (
                        <Loader2 className="w-3 h-3 animate-spin" strokeWidth={1.4} />
                      ) : (
                        <Sparkles className="w-3 h-3" strokeWidth={1.4} />
                      )}
                      <span>Translate</span>
                    </button>
                    {title !== origTitleRef.current && (
                      <button
                        type="button"
                        onClick={() => setTitle(origTitleRef.current)}
                        className="h-7 w-7 grid place-items-center border border-border hover:border-foreground/40 transition-colors cursor-pointer"
                        title="Revert"
                      >
                        <Undo2 className="w-3 h-3" strokeWidth={1.4} />
                      </button>
                    )}
                  </div>
                </div>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Book title"
                  className="w-full bg-muted/50 border border-border focus:border-foreground focus:bg-background outline-none px-3 py-2.5 sm:py-3 text-lg font-display rounded transition-colors"
                />
              </div>

              {/* Author */}
              <div className="studio-card p-4 sm:p-5">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span className="studio-caps text-muted-foreground">Author</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={translatingAuthor || !author.trim()}
                      onClick={() => translateField(author, "author name", setAuthor, setTranslatingAuthor)}
                      className="h-7 px-2 inline-flex items-center gap-1 border border-border hover:border-foreground/40 transition-colors disabled:opacity-30 cursor-pointer text-[10px] uppercase tracking-[0.15em]"
                    >
                      {translatingAuthor ? (
                        <Loader2 className="w-3 h-3 animate-spin" strokeWidth={1.4} />
                      ) : (
                        <Sparkles className="w-3 h-3" strokeWidth={1.4} />
                      )}
                      <span>Translate</span>
                    </button>
                    {author !== origAuthorRef.current && (
                      <button
                        type="button"
                        onClick={() => setAuthor(origAuthorRef.current)}
                        className="h-7 w-7 grid place-items-center border border-border hover:border-foreground/40 transition-colors cursor-pointer"
                        title="Revert"
                      >
                        <Undo2 className="w-3 h-3" strokeWidth={1.4} />
                      </button>
                    )}
                  </div>
                </div>
                <input
                  value={author}
                  onChange={(e) => setAuthor(e.target.value)}
                  placeholder="Author name"
                  className="w-full bg-muted/50 border border-border focus:border-foreground focus:bg-background outline-none px-3 py-2.5 sm:py-3 rounded transition-colors"
                />
              </div>

              {/* Description */}
              <div className="studio-card p-4 sm:p-5">
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span className="studio-caps text-muted-foreground">Description</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={translatingDesc || !description.trim()}
                      onClick={() => translateField(description, "book description", setDescription, setTranslatingDesc)}
                      className="h-7 px-2 inline-flex items-center gap-1 border border-border hover:border-foreground/40 transition-colors disabled:opacity-30 cursor-pointer text-[10px] uppercase tracking-[0.15em]"
                    >
                      {translatingDesc ? (
                        <Loader2 className="w-3 h-3 animate-spin" strokeWidth={1.4} />
                      ) : (
                        <Sparkles className="w-3 h-3" strokeWidth={1.4} />
                      )}
                      <span>Translate</span>
                    </button>
                    {description !== origDescRef.current && (
                      <button
                        type="button"
                        onClick={() => setDescription(origDescRef.current)}
                        className="h-7 w-7 grid place-items-center border border-border hover:border-foreground/40 transition-colors cursor-pointer"
                        title="Revert"
                      >
                        <Undo2 className="w-3 h-3" strokeWidth={1.4} />
                      </button>
                    )}
                  </div>
                </div>
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={4}
                  className="w-full bg-muted/50 border border-border focus:border-foreground focus:bg-background outline-none p-3 text-sm leading-relaxed resize-none rounded transition-colors"
                  placeholder="A short note for readers."
                />
              </div>

              {/* Editorial details — who the translator is writing for */}
              <div className="studio-card p-4 sm:p-5">
                <div className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground mb-3">Editorial details</div>
                <p className="text-[11px] text-muted-foreground mb-4 leading-relaxed">
                  Who is this book written for? The translator uses this to calibrate censoring and explicitness defaults across every translation call.
                </p>
{/* AO3-style rating selector (G / T / M / E) — drives censoring intensity across every translation call. */}
                <div className="mb-4">
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <span className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground">Content rating</span>
                    {rating && (
                      <button
                        type="button"
                        onClick={() => setRating("")}
                        className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground hover:text-foreground transition-colors"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                    {[
                      { v: "general", l: "General Audiences", d: "Clean for all ages." },
                      { v: "teen", l: "Teen & Up", d: "Mild profanity + themes." },
                      { v: "mature", l: "Mature", d: "Heavy themes allowed." },
                      { v: "explicit", l: "Explicit", d: "No self-censoring." },
                    ].map((r) => (
                      <button
                        key={r.v}
                        type="button"
                        onClick={() => setRating(r.v === rating ? "" : (r.v as ContentRating))}
                        title={r.d}
                        aria-pressed={rating === r.v}
                        className={
                          "min-w-0 truncate px-2 py-2 text-xs rounded border transition-colors " +
                          (rating === r.v
                            ? "bg-foreground text-background border-foreground"
                            : "border-border text-muted-foreground hover:border-foreground/40")
                        }
                      >
                        {r.l}
                      </button>
                    ))}
                  </div>
                  <p className="text-[10px] text-muted-foreground mt-1.5 leading-relaxed">
                    Sets the censoring / explicitness defaults for the whole book. You can still tap the R18 chip on individual paragraphs to override.
                  </p>
                </div>
              </div>

              {/* Book metadata — genre, tone, style, audience, rating */}
              <div className="studio-card p-4 sm:p-5">
                <div className="studio-caps text-muted-foreground mb-3">Translation hints</div>
                <p className="text-[11px] text-muted-foreground mb-4 leading-relaxed">
                  Tell the translator AI about this book's character. Leave blank for the AI to use its own judgment.
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[10px] uppercase tracking-[0.12em] text-muted-foreground mb-1.5">
                      Genre
                    </label>
                    <input
                      value={genre}
                      onChange={(e) => setGenre(e.target.value)}
                      placeholder="e.g. fantasy, xianxia, romance"
                      className="w-full bg-muted/50 border border-border focus:border-foreground focus:bg-background outline-none px-3 py-2 text-sm rounded transition-colors"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] uppercase tracking-[0.12em] text-muted-foreground mb-1.5">
                      Tone
                    </label>
                    <input
                      value={tone}
                      onChange={(e) => setTone(e.target.value)}
                      placeholder="e.g. dark, comedic, serious"
                      className="w-full bg-muted/50 border border-border focus:border-foreground focus:bg-background outline-none px-3 py-2 text-sm rounded transition-colors"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] uppercase tracking-[0.12em] text-muted-foreground mb-1.5">
                      Style
                    </label>
                    <input
                      value={style}
                      onChange={(e) => setStyle(e.target.value)}
                      placeholder="e.g. web novel, light novel, literary"
                      className="w-full bg-muted/50 border border-border focus:border-foreground focus:bg-background outline-none px-3 py-2 text-sm rounded transition-colors"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] uppercase tracking-[0.12em] text-muted-foreground mb-1.5">
                      Audience
                    </label>
                    <input
                      value={targetAudience}
                      onChange={(e) => setTargetAudience(e.target.value)}
                      placeholder="e.g. young adult, adult, all ages"
                      className="w-full bg-muted/50 border border-border focus:border-foreground focus:bg-background outline-none px-3 py-2 text-sm rounded transition-colors"
                    />
                  </div>
                </div>
              </div>
            </div>
          </section>
        </div>

        {/* ── Chapters TOC ────────────────────────────────────────── */}
        <section className="mt-10 sm:mt-14">
          <div className="flex flex-col sm:flex-row items-start sm:items-end justify-between gap-3 mb-4 sm:mb-6">
            <div>
              <div className="studio-caps text-muted-foreground">Table of contents</div>
              <h2 className="font-display text-xl sm:text-2xl mt-1 tracking-tight">
                Chapters
              </h2>
            </div>
            <div className="flex items-center gap-2">
              <button
                className="h-9 sm:h-10 px-3 sm:px-4 inline-flex items-center gap-1.5 sm:gap-2 border border-border hover:border-foreground/40 cursor-pointer text-xs sm:text-sm uppercase tracking-[0.18em] disabled:opacity-40"
                onClick={() => onReSplit()}
                disabled={chapters.length === 0}
              >
                <Scissors className="w-3.5 h-3.5 sm:w-4 sm:h-4" strokeWidth={1.4} />
                <span className="hidden sm:inline">Re-detect chapters</span>
                <span className="sm:hidden">Re-split</span>
              </button>
              <button
                className="h-9 sm:h-10 px-3 sm:px-4 inline-flex items-center gap-1.5 sm:gap-2 border border-border hover:border-foreground/40 cursor-pointer text-xs sm:text-sm uppercase tracking-[0.18em]"
                onClick={onAddBlank}
              >
                <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4" strokeWidth={1.4} />
                <span className="hidden sm:inline">Add chapter</span>
                <span className="sm:hidden">Add</span>
              </button>
            </div>
          </div>

          {chapters.length === 0 ? (
            <div className="border border-border bg-card p-10 sm:p-14 text-center">
              <BookOpenCheck className="w-8 h-8 mx-auto text-muted-foreground" strokeWidth={1.2} />
              <p className="mt-3 text-muted-foreground text-sm">
                No chapters yet. Click &ldquo;Add chapter&rdquo; to create one.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {chapters.map((c, idx) => (
                <div key={c.id} className="studio-card overflow-hidden">
                  {/* Chapter row */}
                  <div className="flex items-center gap-2 sm:gap-4 p-2.5 sm:p-3">
                    {/* Number */}
                    <span className="studio-num text-muted-foreground text-lg sm:text-xl shrink-0 w-7 sm:w-8 text-center">
                      {String(idx + 1).padStart(2, "0")}
                    </span>

                    {/* Title input + word count */}
                    <div className="flex-1 min-w-0 flex items-center gap-2">
                      <input
                        value={c.title}
                        onChange={(e) => onRename(c.id, e.target.value)}
                        className="flex-1 min-w-0 bg-muted/40 border border-border focus:border-foreground focus:bg-background outline-none px-2.5 py-2 sm:py-2 font-display text-sm rounded transition-colors"
                      />
                      <span className="text-[10px] text-muted-foreground whitespace-nowrap hidden sm:inline">
                        {c.wordCount.toLocaleString()}w
                      </span>
                    </div>

                    {/* Action toolbar */}
                    <div className="flex items-center gap-0.5 sm:gap-1 shrink-0">
                      <button
                        className={cn(
                          "h-8 w-8 sm:w-7 sm:h-7 grid place-items-center border transition-colors cursor-pointer active:scale-[0.95]",
                          splittingChapterId === c.id
                            ? "border-foreground bg-foreground/10"
                            : "border-border hover:border-foreground/40",
                        )}
                        onClick={() => onToggleSplit(c.id)}
                        title="Split chapter"
                      >
                        <Scissors className="w-3 h-3" strokeWidth={1.4} />
                      </button>
                      {idx < chapters.length - 1 && (
                        <button
                          className="hidden sm:grid h-8 w-8 sm:w-7 sm:h-7 place-items-center border border-border hover:border-foreground/40 active:scale-[0.95] transition-all cursor-pointer"
                          onClick={() => onMergeNext(idx)}
                          title="Merge with next"
                        >
                          <Merge className="w-3 h-3" strokeWidth={1.4} />
                        </button>
                      )}
                      <button
                        className="h-8 w-8 sm:w-7 sm:h-7 grid place-items-center border border-border hover:border-foreground/40 active:scale-[0.95] transition-all cursor-pointer"
                        onClick={() => onMove(idx, -1)}
                        disabled={idx === 0}
                        title="Move up"
                      >
                        <ArrowUp className="w-3 h-3" strokeWidth={1.4} />
                      </button>
                      <button
                        className="h-8 w-8 sm:w-7 sm:h-7 grid place-items-center border border-border hover:border-foreground/40 active:scale-[0.95] transition-all cursor-pointer"
                        onClick={() => onMove(idx, 1)}
                        disabled={idx === chapters.length - 1}
                        title="Move down"
                      >
                        <ArrowDown className="w-3 h-3" strokeWidth={1.4} />
                      </button>
                      <button
                        className="h-8 w-8 sm:w-7 sm:h-7 grid place-items-center border border-border hover:border-destructive hover:text-destructive active:scale-[0.95] transition-all cursor-pointer ml-0.5 sm:ml-1"
                        onClick={() => onDelete(c.id)}
                        title="Delete"
                      >
                        <Trash2 className="w-3 h-3" strokeWidth={1.4} />
                      </button>
                    </div>
                  </div>

                  {/* Expandable split UI */}
                  {splittingChapterId === c.id && activeSplitChapter && (
                    <div className="border-t border-border bg-accent/30 px-3 sm:px-4 py-3">
                      <div className="text-xs text-muted-foreground mb-2">
                        Click between paragraphs to mark split points.
                      </div>
                      <div className="max-h-56 sm:max-h-64 overflow-y-auto space-y-0.5 text-sm leading-relaxed thin-scrollbar">
                        {activeSplitChapter.paragraphs.map((p, pi) => (
                          <div key={pi}>
                            {pi > 0 && (
                              <button
                                type="button"
                                onClick={() => onToggleSplitPoint(pi)}
                                className={cn(
                                  "w-full h-6 flex items-center justify-center gap-2 border border-dashed transition-colors cursor-pointer group",
                                  splitPoints.has(pi)
                                    ? "border-primary/50 bg-primary/10"
                                    : "border-border hover:border-foreground/30",
                                )}
                              >
                                <span
                                  className={cn(
                                    "text-[10px] uppercase tracking-wider",
                                    splitPoints.has(pi)
                                      ? "text-primary font-semibold"
                                      : "text-muted-foreground group-hover:text-muted-foreground",
                                  )}
                                >
                                  {splitPoints.has(pi) ? "— Split here —" : "+ split"}
                                </span>
                              </button>
                            )}
                            <p
                              className={cn(
                                "px-2 py-1 rounded transition-colors",
                                splitPoints.has(pi) ? "bg-primary/[0.06]" : "",
                              )}
                            >
                              <span className="text-muted-foreground text-[10px] mr-1.5 font-mono">
                                [{pi + 1}]
                              </span>
                              {p.length > 120 ? `${p.slice(0, 120)}…` : p}
                            </p>
                          </div>
                        ))}
                      </div>
                      <div className="mt-3 flex items-center gap-2">
                        <button
                          type="button"
                          disabled={splitPoints.size === 0}
                          onClick={() => onApplySplit(c)}
                          className="h-8 px-3 inline-flex items-center gap-1.5 bg-foreground text-background hover:bg-foreground/90 transition-colors disabled:opacity-30 cursor-pointer text-[11px] uppercase tracking-[0.15em]"
                        >
                          <Scissors className="w-3 h-3" strokeWidth={1.4} />
                          Apply split
                        </button>
                        <button
                          type="button"
                          onClick={() => { setSplittingChapterId(null); setSplitPoints(new Set()); }}
                          className="h-8 px-3 border border-border hover:border-foreground/40 text-xs uppercase tracking-[0.15em] cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* ── Sticky save bar ─────────────────────────────────────── */}
        {hasChanges && (
          <div className="fixed bottom-0 inset-x-0 z-30 bg-background/95 backdrop-blur-sm border-t border-border pb-[env(safe-area-inset-bottom,0)]">
            <div className="mx-auto max-w-[1100px] px-4 sm:px-6 lg:px-10 py-3 flex items-center justify-between sm:justify-end gap-3">
              <span className="text-xs text-muted-foreground sm:hidden">Unsaved changes</span>
              <div className="flex items-center gap-2">
                <button
                  className="h-9 sm:h-10 px-3 sm:px-4 inline-flex items-center gap-1.5 sm:gap-2 border border-border hover:border-foreground/40 transition-colors text-xs uppercase tracking-[0.18em]"
                  onClick={() => navigate(`/library/${book.id}`)}
                >
                  <X className="w-3.5 h-3.5 sm:w-4 sm:h-4" strokeWidth={1.4} />
                  <span className="hidden sm:inline">Cancel</span>
                </button>
                <button
                  className="h-9 sm:h-10 px-4 sm:px-5 inline-flex items-center gap-1.5 sm:gap-2 bg-foreground text-background hover:bg-foreground/90 transition-colors text-xs uppercase tracking-[0.18em]"
                  onClick={onSaveMeta}
                >
                  <Save className="w-3.5 h-3.5 sm:w-4 sm:h-4" strokeWidth={1.4} />
                  Save changes
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </StudioShell>
  );
}
