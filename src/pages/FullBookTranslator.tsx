// Full-book translator — the complete production desk for turning one EPUB
// into a finished English book with the engine chosen in Settings. Step-by-step, resumable, and
// clear about what is happening at every moment.

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  Gauge,
  Info,
  KeyRound,
  Languages,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  Square,
  Upload,
} from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { StudioShell } from "@/components/StudioShell";
import { DeepSeekWaitNotice } from "@/components/DeepSeekWaitNotice";
import { EngineSpeedComparison } from "@/components/EngineSpeedComparison";
import { useConfirm } from "@/components/ConfirmDialog";
import {
  importEpubFile,
  notifyLibraryChanged,
  saveTranslation,
  updateBook,
  useLibrary,
} from "@/hooks/use-library";
import { useSettings } from "@/hooks/use-settings";
import {
  clearTranslationsForBook,
  listChapters,
  listGlossaryEntries,
  listTranslationsByBook,
  onDataChanged,
} from "@/lib/db";
import { getActiveEngine, TranslationManager } from "@/lib/translators/types";
import { finishDeepSeekChat } from "@/lib/translators/deepseek-chat";
import { fallbackModelLabel } from "@/lib/translators/catalog";
import { buildTranslatedEpub } from "@/lib/epub";
import { extractFullBookGlossary } from "@/lib/full-book-glossary";
import { awaitAutoCharacterScan, stopAutoCharacterScan } from "@/lib/auto-glossary";
import { beginForegroundApiWork, endForegroundApiWork } from "@/lib/api-busy";
import { SCENE_BREAK } from "@/lib/text-import";
import type {
  Book,
  Chapter,
  ChapterTranslation,
  ContentRating,
  GlossaryEntry,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { safeFilename } from "@/lib/util";
import { toast } from "sonner";

interface TranslationProgress {
  chapterNumber: number;
  chapterTotal: number;
  paragraphDone: number;
  paragraphTotal: number;
  /** True while the proofreading pass runs after the chapter translation. */
  reviewing?: boolean;
}

const RATING_OPTIONS: Array<{ value: ContentRating; label: string; description: string }> = [
  { value: "general", label: "General", description: "Clean language for all ages." },
  { value: "teen", label: "Teen", description: "Mild profanity and themes." },
  { value: "mature", label: "Mature", description: "Heavy themes and profanity." },
  { value: "explicit", label: "Explicit", description: "Translate adult content faithfully." },
];

export default function FullBookTranslator() {
  const navigate = useNavigate();
  const askConfirm = useConfirm();
  const [searchParams, setSearchParams] = useSearchParams();
  const { books, refresh } = useLibrary();
  const { settings } = useSettings();

  const engine = getActiveEngine(settings);
  const providerCfg = engine.cfg;
  const keyReady = engine.ready;
  const modelId = engine.model;
  const modelLabel = fallbackModelLabel(engine.id, modelId);

  const [selectedBookId, setSelectedBookId] = useState<string | null>(
    () => searchParams.get("book"),
  );
  const [importedBook, setImportedBook] = useState<Book | null>(null);

  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [translations, setTranslations] = useState<Record<string, ChapterTranslation>>({});
  const [glossaryEntries, setGlossaryEntries] = useState<GlossaryEntry[]>([]);
  const [loadedBookId, setLoadedBookId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [paused, setPaused] = useState(false);
  const [progress, setProgress] = useState<TranslationProgress | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [stoppedNote, setStoppedNote] = useState<string | null>(null);

  const [glossaryBusy, setGlossaryBusy] = useState(false);
  const [glossaryPaused, setGlossaryPaused] = useState(false);
  const [glossaryProgress, setGlossaryProgress] = useState({
    done: 0,
    total: 0,
    saved: 0,
    errors: 0,
  });

  const [dragActive, setDragActive] = useState(false);
  const [importingFile, setImportingFile] = useState(false);

  // Editorial brief
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [description, setDescription] = useState("");
  const [genre, setGenre] = useState("");
  const [tone, setTone] = useState("");
  const [style, setStyle] = useState("");
  const [targetAudience, setTargetAudience] = useState("");
  const [rating, setRating] = useState<ContentRating>("");
  const [translationHint, setTranslationHint] = useState("");
  const [savingDetails, setSavingDetails] = useState(false);

  const managerRef = useRef<TranslationManager | null>(null);
  const stopRef = useRef(false);
  const pausedRef = useRef(false);
  const glossaryPauseRef = useRef(false);
  const glossaryStopRef = useRef(false);
  const glossaryBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const book =
    importedBook ??
    books.find((candidate) => candidate.id === selectedBookId) ??
    null;

  // Keep selection in sync if the URL changes (for example, from a library link).
  const paramBook = searchParams.get("book");
  useEffect(() => {
    if (paramBook && paramBook !== selectedBookId) {
      setSelectedBookId(paramBook);
      setImportedBook(null);
    }
  }, [paramBook, selectedBookId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Leaving the page should not start new work. A chapter already in
      // flight finishes and saves; glossary extraction stops at once and
      // keeps its checkpoint for the next visit.
      stopRef.current = true;
      glossaryStopRef.current = true;
      glossaryPauseRef.current = false;
      managerRef.current?.stop();
    };
  }, []);

  // Fill the editorial form only when a different book is opened, so a
  // background library refresh never overwrites what the user is typing.
  useEffect(() => {
    if (!book) return;
    setTitle(book.title);
    setAuthor(book.author);
    setDescription(book.description ?? "");
    setGenre(book.genre ?? "");
    setTone(book.tone ?? "");
    setStyle(book.style ?? "");
    setTargetAudience(book.targetAudience ?? "");
    setRating(book.rating ?? "");
    try {
      setTranslationHint(localStorage.getItem(`raynets.full-book-hint.${book.id}`) ?? "");
    } catch {
      setTranslationHint("");
    }
    setRunError(null);
    setStoppedNote(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book?.id]);

  // Load chapters, saved translations, and glossary for the open book.
  useEffect(() => {
    const current = book;
    if (!current) {
      setChapters([]);
      setTranslations({});
      setGlossaryEntries([]);
      setLoadedBookId(null);
      return;
    }
    let cancelled = false;
    setLoadedBookId(null);
    setLoadError(null);
    void (async () => {
      try {
        const [loadedChapters, loadedTranslations, loadedGlossary] = await Promise.all([
          listChapters(current.id),
          listTranslationsByBook(current.id),
          listGlossaryEntries(current.id),
        ]);
        if (cancelled) return;
        const byId = new Map(loadedChapters.map((chapter) => [chapter.id, chapter]));
        const ordered = current.chapterOrder
          .map((id) => byId.get(id))
          .filter((chapter): chapter is Chapter => !!chapter);
        // Include any chapter missing from chapterOrder so nothing is hidden.
        for (const chapter of loadedChapters) {
          if (!ordered.some((c) => c.id === chapter.id)) ordered.push(chapter);
        }
        setChapters(ordered);
        setTranslations(
          Object.fromEntries(loadedTranslations.map((entry) => [entry.chapterId, entry])),
        );
        setGlossaryEntries(loadedGlossary);
        setLoadedBookId(current.id);
      } catch (error) {
        if (cancelled) return;
        setChapters([]);
        setLoadError(
          `Could not read this book: ${error instanceof Error ? error.message : "unknown error"}`,
        );
        setLoadedBookId(current.id);
      }
    })();
    return () => {
      cancelled = true;
    };
    // Reloading on updatedAt would flash the workspace after saving details.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book?.id]);

  // Keep the glossary in sync while this page is open so a later translation
  // run follows the latest entries (edits, extraction, or manual restore).
  // Extraction writes many entries, so skip reloads while it runs and
  // debounce bursts; the extraction handler refreshes once at the end.
  useEffect(() => {
    if (!book?.id) return;
    let active = true;
    let timer: number | null = null;
    const off = onDataChanged((store) => {
      if (store !== "glossary" || glossaryBusyRef.current) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void listGlossaryEntries(book.id)
          .then((list) => {
            if (active && mountedRef.current) setGlossaryEntries(list);
          })
          .catch(() => undefined);
      }, 250);
    });
    return () => {
      active = false;
      if (timer !== null) window.clearTimeout(timer);
      off();
    };
  }, [book?.id]);

  // ── Derived progress ─────────────────────────────────────────────────

  const totalWords = useMemo(
    () => chapters.reduce((total, chapter) => total + chapter.wordCount, 0),
    [chapters],
  );
  const bookGlossaryEntries = useMemo(
    () => glossaryEntries.filter((entry) => entry.bookId === book?.id),
    [glossaryEntries, book?.id],
  );

  const chapterStatuses = useMemo(
    () =>
      chapters.map((chapter) => {
        const translation = translations[chapter.id];
        const translatedCount = countTranslated(chapter, translation);
        const complete = isCompleteTranslation(translation, chapter);
        const hasError = !complete && (translation?.status === "error" || !!translation?.error);
        const inProgress = !complete && !hasError && translatedCount > 0;
        return {
          chapter,
          translation,
          translatedCount,
          complete,
          hasError,
          inProgress,
          total: translatableParagraphCount(chapter),
        };
      }),
    [chapters, translations],
  );

  const translatedChapters = chapterStatuses.filter((c) => c.complete).length;
  const translatedParagraphs = chapterStatuses.reduce(
    (total, c) => total + Math.min(c.translatedCount, c.total),
    0,
  );
  const totalParagraphs = useMemo(
    () => chapterStatuses.reduce((total, status) => total + status.total, 0),
    [chapterStatuses],
  );
  const completionPercent =
    totalParagraphs > 0 ? Math.round((translatedParagraphs / totalParagraphs) * 100) : 0;
  const remainingChapters = chapters.length - translatedChapters;
  const allComplete = chapters.length > 0 && remainingChapters === 0;
  const startedAny = translatedParagraphs > 0;
  const activeChapterId = progress
    ? chapters[progress.chapterNumber - 1]?.id ?? null
    : null;

  // ── Book selection / import ──────────────────────────────────────────

  const chooseBook = (id: string | null) => {
    setSelectedBookId(id);
    setImportedBook(null);
    if (id) setSearchParams({ book: id }, { replace: true });
    else setSearchParams({}, { replace: true });
  };

  const handleFile = async (file: File) => {
    if (!/\.epub$/i.test(file.name) && file.type !== "application/epub+zip") {
      toast.error("Full-book mode accepts EPUB files only. Add TXT or DOCX books in the Library.");
      return;
    }
    setImportingFile(true);
    setLoadError(null);
    try {
      const nextBook = await importEpubFile(file);
      setImportedBook(nextBook);
      setSelectedBookId(nextBook.id);
      setSearchParams({ book: nextBook.id }, { replace: true });
      await refresh();
      toast.success(`Added “${nextBook.title}”.`);
    } catch (error) {
      toast.error(
        `Could not open this EPUB: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    } finally {
      setImportingFile(false);
    }
  };

  // ── Editorial brief ──────────────────────────────────────────────────

  const syncBookDetails = async () => {
    if (!book) return;
    setSavingDetails(true);
    try {
      try {
        localStorage.setItem(`raynets.full-book-hint.${book.id}`, translationHint);
      } catch {
        // The hint still applies to this run if storage is unavailable.
      }
      const updated = await updateBook(book.id, {
        title: title.trim() || book.title,
        author: author.trim() || "Unknown",
        description,
        genre,
        tone,
        style,
        targetAudience,
        rating,
      });
      if (updated && importedBook) setImportedBook(updated);
      await refresh();
      toast.success("Book details saved.");
    } catch (error) {
      toast.error(
        `Could not save details: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    } finally {
      setSavingDetails(false);
    }
  };

  const updateHint = (value: string) => {
    setTranslationHint(value);
    if (!book) return;
    try {
      localStorage.setItem(`raynets.full-book-hint.${book.id}`, value);
    } catch {
      // Non-critical.
    }
  };

  // ── Glossary extraction ──────────────────────────────────────────────

  const runGlossaryExtraction = async () => {
    if (!book || chapters.length === 0 || glossaryBusy || busy) return;
    if (!keyReady) {
      toast.error(`Add your ${engine.meta.name} API key in Settings first.`);
      navigate("/settings");
      return;
    }
    glossaryBusyRef.current = true;
    setGlossaryBusy(true);
    setGlossaryPaused(false);
    glossaryPauseRef.current = false;
    glossaryStopRef.current = false;
    setGlossaryProgress({ done: 0, total: 0, saved: 0, errors: 0 });
    try {
      beginForegroundApiWork();
      // The full scan covers the whole book, so stop the background character
      // scan. Then let the quick opening scan finish so the full scan sees
      // those names and does not save them twice.
      stopAutoCharacterScan(book.id, { silent: true });
      await awaitAutoCharacterScan(book.id);
      const result = await extractFullBookGlossary({
        bookId: book.id,
        chapters,
        config: providerCfg!,
        chunkChars: settings.glossaryChunkSize ?? 4000,
        delayMs: settings.glossaryChunkDelayMs ?? 3000,
        shouldPause: () => glossaryPauseRef.current,
        shouldStop: () => glossaryStopRef.current,
        onProgress: (next) => {
          if (mountedRef.current) {
            setGlossaryProgress({
              done: next.done,
              total: next.total,
              saved: next.saved,
              errors: next.chunkErrors,
            });
          }
        },
      });
      if (!mountedRef.current || result.stopped) return;
      const fresh = await listGlossaryEntries(book.id);
      if (!mountedRef.current) return;
      setGlossaryEntries(fresh);
      if (result.saved > 0) {
        toast.success(
          `Glossary ready — ${result.saved} new term${result.saved === 1 ? "" : "s"} saved.`,
        );
      } else {
        toast.message("Glossary scan finished. No new terms were found.");
      }
      if (result.errors > 0) {
        toast.warning(
          `${result.errors} glossary part${result.errors === 1 ? "" : "s"} could not be analyzed. Refresh the glossary to try again.`,
        );
      }
    } catch (error) {
      if (mountedRef.current) {
        toast.error(error instanceof Error ? error.message : "Glossary extraction failed.");
      }
    } finally {
      endForegroundApiWork();
      glossaryBusyRef.current = false;
      if (mountedRef.current) {
        setGlossaryBusy(false);
        setGlossaryPaused(false);
        glossaryPauseRef.current = false;
      }
    }
  };

  const toggleGlossaryPause = () => {
    if (!glossaryBusy) return;
    glossaryPauseRef.current = !glossaryPauseRef.current;
    setGlossaryPaused(glossaryPauseRef.current);
  };

  // ── Full-book translation ────────────────────────────────────────────

  const runTranslation = async (book: Book, pending: Chapter[]) => {
    setBusy(true);
    setPaused(false);
    pausedRef.current = false;
    stopRef.current = false;
    setRunError(null);
    setStoppedNote(null);

    // Wait for the quick character scan that starts after import so the first
    // translated chapter already follows those names.
    await awaitAutoCharacterScan(book.id);

    // Read the latest glossary right before the run so every chapter follows
    // entries the user just added or edited in another tab or page.
    let glossaryForRun = glossaryEntries;
    try {
      glossaryForRun = await listGlossaryEntries(book.id);
      if (mountedRef.current) setGlossaryEntries(glossaryForRun);
    } catch {
      // Fall back to the glossary already loaded in state.
    }

    const manager = new TranslationManager({
      providers: settings.providers,
      preferred: settings.activeProvider,
      parallelRequests: 1,
      pauseOnError: settings.pauseOnError,
      quality: settings.quality,
      source: book.language ?? settings.sourceLanguage,
      target: "en",
    });
    managerRef.current = manager;

    let failedCount = 0;
    let firstError: string | null = null;
    let translatedNow = 0;
    const contextHint = buildTranslationContext({
      book,
      genre,
      tone,
      style,
      targetAudience,
      rating,
      translationHint,
    });

    try {
      for (let index = 0; index < pending.length; index++) {
        if (stopRef.current) break;
        const chapter = pending[index];
        const chapterNumber = chapters.findIndex((c) => c.id === chapter.id) + 1;
        const chapterParagraphs = translatableParagraphCount(chapter);

        setProgress({
          chapterNumber,
          chapterTotal: chapters.length,
          paragraphDone: 0,
          paragraphTotal: chapterParagraphs,
          reviewing: false,
        });

        const result = await manager.translateChapter({
          paragraphs: chapter.paragraphs,
          bookId: book.id,
          chapterId: chapter.id,
          contextHint,
          glossary: glossaryForRun.length ? glossaryForRun : undefined,
          onProgress: (next) => {
            if (!mountedRef.current) return;
            setProgress({
              chapterNumber,
              chapterTotal: chapters.length,
              paragraphDone: Math.min(next.done, chapterParagraphs),
              paragraphTotal: chapterParagraphs,
              reviewing: next.stage === "reviewing",
            });
          },
          onPartialRows: (rows) => {
            if (!mountedRef.current) return;
            const partial = makeTranslation(book.id, chapter, rows, "in_progress", null);
            setTranslations((current) => ({ ...current, [chapter.id]: partial }));
            void saveTranslation(partial).catch(() => undefined);
          },
        });

        if (result.stopped) break;

        const finalTranslation = makeTranslation(
          book.id,
          chapter,
          result.rows,
          result.failed ? "error" : "completed",
          result.failed ? null : result.provider ?? settings.activeProvider,
          result.failed ? result.error : undefined,
        );
        await saveTranslation(finalTranslation);
        if (!mountedRef.current) return;
        setTranslations((current) => ({ ...current, [chapter.id]: finalTranslation }));
        setProgress((current) => ({
          chapterNumber,
          chapterTotal: chapters.length,
          paragraphDone: chapterParagraphs,
          paragraphTotal: current?.paragraphTotal ?? chapterParagraphs,
          reviewing: false,
        }));

        if (result.failed) {
          failedCount++;
          lastErrorLog(result.error);
          if (!firstError)
            firstError = result.error ?? `${engine.meta.name} returned an incomplete result.`;
          if (settings.pauseOnError) break;
        } else {
          translatedNow++;
        }
        if (stopRef.current) break;
      }

      if (!stopRef.current && failedCount === 0) {
        void finishDeepSeekChat(book.id);
      }
      notifyLibraryChanged();

      if (mountedRef.current) {
        if (stopRef.current) {
          setStoppedNote(
            "Stopped after the current request. Your progress is saved — resume whenever you like.",
          );
        } else if (failedCount > 0) {
          setRunError(
            `${failedCount} chapter${failedCount === 1 ? " needs" : "s need"} attention. ${
              firstError ?? ""
            }`.trim(),
          );
          toast.error(
            `${failedCount} chapter${failedCount === 1 ? "" : "s"} could not finish.`,
          );
        } else if (translatedNow > 0) {
          toast.success("Book translated. Your EPUB is ready to export.");
        }
      }
    } catch (error) {
      if (mountedRef.current) {
        setRunError(
          `Translation stopped: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      }
    } finally {
      managerRef.current = null;
      if (mountedRef.current) {
        setBusy(false);
        setPaused(false);
        pausedRef.current = false;
        setProgress(null);
      }
    }
  };

  const startTranslation = async () => {
    if (!book || chapters.length === 0 || busy || glossaryBusy) return;
    if (!keyReady) {
      toast.error(`Add your ${engine.meta.name} API key in Settings first.`);
      navigate("/settings");
      return;
    }
    const pending = chapters.filter(
      (chapter) => !isCompleteTranslation(translations[chapter.id], chapter),
    );
    if (pending.length === 0) {
      toast.message("Every chapter is already translated.");
      return;
    }
    // Hold background scans for the whole run so none starts between chapters.
    beginForegroundApiWork();
    try {
      await runTranslation(book, pending);
    } finally {
      endForegroundApiWork();
    }
  };

  const togglePause = () => {
    const manager = managerRef.current;
    if (!manager) return;
    if (pausedRef.current) {
      manager.resume();
      pausedRef.current = false;
      setPaused(false);
    } else {
      manager.pause();
      pausedRef.current = true;
      setPaused(true);
    }
  };

  const stopTranslation = () => {
    stopRef.current = true;
    managerRef.current?.stop();
    pausedRef.current = false;
    setPaused(false);
  };

  const clearAllTranslations = async () => {
    if (!book || busy || glossaryBusy) return;
    const ok = await askConfirm({
      title: "Clear every translation for this book?",
      description:
        "All translated chapters will be removed so you can translate the book again from scratch. This cannot be undone.",
      actionLabel: "Clear translations",
      destructive: true,
    });
    if (!ok) return;
    try {
      await clearTranslationsForBook(book.id);
      setTranslations({});
      setRunError(null);
      setStoppedNote(null);
      notifyLibraryChanged();
      toast.success("Translations cleared. You can start again.");
    } catch (error) {
      toast.error(
        `Could not clear translations: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  };

  // ── Export ───────────────────────────────────────────────────────────

  const exportBook = async () => {
    if (!book || chapters.length === 0 || busy) return;
    if (!allComplete) {
      toast.error(
        `${remainingChapters} chapter${remainingChapters === 1 ? "" : "s"} still need a complete translation.`,
      );
      return;
    }
    const exportBookDetails: Book = {
      ...book,
      title: title.trim() || book.title,
      author: author.trim() || book.author,
      description,
      genre,
      tone,
      style,
      targetAudience,
      rating,
    };
    try {
      const map = new Map<string, (string | null)[]>();
      for (const chapter of chapters) {
        map.set(chapter.id, translations[chapter.id]?.paragraphs ?? []);
      }
      const blob = await buildTranslatedEpub({
        book: exportBookDetails,
        chapters,
        translations: map,
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${safeFilename(exportBookDetails.title)} (English).epub`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast.success("Translated EPUB downloaded.");
    } catch (error) {
      toast.error(`Export failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  };

  const statusLabel = busy
    ? paused
      ? "Paused"
      : progress?.reviewing
        ? "Proofreading"
        : "Translating"
    : allComplete
      ? "Complete"
      : startedAny
        ? "In progress"
        : "Not started";

  const startLabel = allComplete
    ? "All chapters translated"
    : busy
      ? paused
        ? "Paused — resume to continue"
        : "Translating…"
      : startedAny
        ? `Resume translation · ${remainingChapters} chapter${remainingChapters === 1 ? "" : "s"} left`
        : "Start full-book translation";

  const isLoaded = !!book && loadedBookId === book.id;

  return (
    <StudioShell>
      <div className="mx-auto max-w-[1200px] px-5 sm:px-8 pt-8 pb-24">
        {/* ── Page header ─────────────────────────────────────── */}
        <header className="flex flex-col lg:flex-row lg:items-end justify-between gap-5">
          <div>
            <button
              type="button"
              onClick={() => navigate("/library")}
              className="text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.6} /> Back to library
            </button>
            <div className="text-xs uppercase tracking-[0.16em] text-accent font-semibold mt-5">
              Full-book translation
            </div>
            <h1 className="font-display text-4xl sm:text-5xl tracking-tight mt-1.5">
              Translate a whole book
            </h1>
            <p className="text-muted-foreground mt-3 max-w-[62ch] leading-relaxed">
              Add an EPUB, translate every chapter with {engine.meta.name} in one controlled run,
              and export a finished English book.
            </p>
          </div>
          {book && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => chooseBook(null)}
                disabled={busy || glossaryBusy}
                className="h-10 px-3.5 inline-flex items-center gap-2 rounded-lg border border-border bg-card hover:bg-muted disabled:opacity-50 text-sm font-medium transition-colors"
              >
                <FolderOpen className="w-4 h-4" strokeWidth={1.6} />
                Another book
              </button>
            </div>
          )}
        </header>

        {/* ── No book selected ────────────────────────────────── */}
        {!book ? (
          <BookChooser
            books={books}
            inputRef={fileInputRef}
            dragActive={dragActive}
            setDragActive={setDragActive}
            importing={importingFile}
            onFile={handleFile}
            onUseExisting={(id) => chooseBook(id)}
          />
        ) : !isLoaded ? (
          <div className="mt-16 flex flex-col items-center justify-center text-center py-16">
            <Loader2 className="w-7 h-7 animate-spin text-primary" strokeWidth={1.5} />
            <p className="mt-4 text-sm text-muted-foreground">Opening your book…</p>
          </div>
        ) : (
          <>
            {/* ── Missing key banner ──────────────────────────── */}
            {!keyReady && (
              <div className="mt-7 rounded-2xl border border-primary/30 bg-primary/[0.05] p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-3">
                  <div className="w-9 h-9 rounded-lg bg-primary/10 text-primary grid place-items-center shrink-0">
                    <KeyRound className="w-4.5 h-4.5" strokeWidth={1.7} />
                  </div>
                  <div>
                    <div className="font-semibold text-sm">Add your {engine.meta.name} API key to start</div>
                    <p className="text-sm text-muted-foreground mt-0.5 leading-relaxed">
                      {engine.meta.name} does the translating. The key is saved encrypted in this
                      browser, and in your cloud copy when you sign in.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => navigate("/settings")}
                  className="h-10 px-4 inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors text-sm font-semibold shrink-0"
                >
                  Open Settings
                  <ArrowRight className="w-4 h-4" strokeWidth={1.8} />
                </button>
              </div>
            )}

            {loadError && (
              <div className="mt-6 rounded-xl border border-destructive/30 bg-destructive/[0.05] p-4 text-sm text-destructive">
                {loadError}
              </div>
            )}

            {/* ── Book summary card ───────────────────────────── */}
            <section className="mt-7 rounded-2xl border border-border bg-card p-5 sm:p-7 shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
              <div className="flex flex-col md:flex-row md:items-start justify-between gap-5">
                <div className="flex items-start gap-4 min-w-0">
                  <div className="w-16 sm:w-20 aspect-[3/4] shrink-0 rounded-lg border border-border bg-muted overflow-hidden grid place-items-center shadow-sm">
                    {book.coverDataUrl ? (
                      <img src={book.coverDataUrl} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <BookOpen className="w-6 h-6 text-muted-foreground" strokeWidth={1.3} />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold",
                          busy
                            ? "bg-primary/10 text-primary"
                            : allComplete
                              ? "bg-accent/10 text-accent"
                              : "bg-muted text-muted-foreground",
                        )}
                      >
                        <span
                          className={cn(
                            "w-1.5 h-1.5 rounded-full",
                            busy
                              ? "bg-primary animate-pulse"
                              : allComplete
                                ? "bg-accent"
                                : "bg-muted-foreground/60",
                          )}
                        />
                        {statusLabel}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {book.language && book.language !== "auto"
                          ? `${languageLabel(book.language)} → English`
                          : "Auto-detect → English"}
                      </span>
                    </div>
                    <h2 className="font-display text-2xl sm:text-3xl tracking-tight mt-2 break-words">
                      {book.title}
                    </h2>
                    <p className="text-sm text-muted-foreground mt-1">
                      {book.author} · {chapters.length} chapter{chapters.length === 1 ? "" : "s"} ·{" "}
                      {totalWords.toLocaleString()} words
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={busy || !allComplete}
                  onClick={() => void exportBook()}
                  title={
                    allComplete
                      ? "Download the translated book as an EPUB"
                      : "Finish translating every chapter first"
                  }
                  className={cn(
                    "h-11 px-5 inline-flex items-center justify-center gap-2 rounded-lg text-sm font-semibold transition-all active:scale-[0.98] shrink-0",
                    allComplete
                      ? "bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm"
                      : "border border-border bg-background text-muted-foreground opacity-60",
                  )}
                >
                  <Download className="w-4 h-4" strokeWidth={1.8} />
                  Export EPUB
                </button>
              </div>

              {/* Metrics */}
              <div className="mt-6 grid grid-cols-2 sm:grid-cols-4 gap-3">
                <Metric label="Chapters done" value={`${translatedChapters} / ${chapters.length}`} />
                <Metric label="Translated" value={`${completionPercent}%`} />
                <Metric label="Glossary terms" value={`${bookGlossaryEntries.length}`} />
                <Metric
                  label="Paragraphs"
                  value={`${Math.min(translatedParagraphs, totalParagraphs).toLocaleString()} / ${totalParagraphs.toLocaleString()}`}
                />
              </div>

              {/* Progress */}
              <div className="mt-6">
                <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                  <span>
                    {busy && progress
                      ? `${progress.reviewing ? "Proofreading" : "Translating"} chapter ${progress.chapterNumber} of ${progress.chapterTotal} · ${progress.paragraphDone} of ${progress.paragraphTotal} paragraphs${
                          progress.paragraphTotal > 0
                            ? ` (${Math.round((progress.paragraphDone / progress.paragraphTotal) * 100)}%)`
                            : ""
                        }`
                      : `Book progress · ${translatedChapters} of ${chapters.length} chapters complete`}
                  </span>
                  <span className="font-mono tabular-nums text-foreground font-medium">
                    {completionPercent}%
                  </span>
                </div>
                <div className="mt-2 h-2.5 rounded-full bg-muted overflow-hidden">
                  <div
                    className={cn(
                      "h-full rounded-full transition-all duration-500",
                      allComplete ? "bg-accent" : "bg-primary",
                    )}
                    style={{ width: `${completionPercent}%` }}
                  />
                </div>
              </div>

              {/* Run controls */}
              <div className="mt-6 flex flex-col sm:flex-row sm:items-center flex-wrap gap-2.5">
                <button
                  type="button"
                  disabled={busy || glossaryBusy || !keyReady || allComplete || chapters.length === 0}
                  onClick={() => void startTranslation()}
                  className="h-12 px-6 inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed active:scale-[0.98] transition-all text-sm font-semibold shadow-sm"
                >
                  {busy ? (
                    <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.8} />
                  ) : allComplete ? (
                    <Check className="w-4 h-4" strokeWidth={2} />
                  ) : (
                    <Sparkles className="w-4 h-4" strokeWidth={1.8} />
                  )}
                  {startLabel}
                </button>

                {busy && (
                  <>
                    <button
                      type="button"
                      onClick={togglePause}
                      className="h-12 px-4 inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-card hover:bg-muted transition-colors text-sm font-medium"
                    >
                      {paused ? (
                        <Play className="w-4 h-4" strokeWidth={1.7} />
                      ) : (
                        <Pause className="w-4 h-4" strokeWidth={1.7} />
                      )}
                      {paused ? "Resume" : "Pause"}
                    </button>
                    <button
                      type="button"
                      onClick={stopTranslation}
                      title="Stop after the current request. Progress is saved."
                      className="h-12 px-4 inline-flex items-center justify-center gap-2 rounded-lg border border-border text-muted-foreground hover:text-destructive hover:border-destructive/40 transition-colors text-sm font-medium"
                    >
                      <Square className="w-3.5 h-3.5" strokeWidth={1.7} />
                      Stop
                    </button>
                  </>
                )}

                {!busy && startedAny && (
                  <button
                    type="button"
                    onClick={() => void clearAllTranslations()}
                    className="h-12 px-4 inline-flex items-center justify-center gap-2 rounded-lg text-sm font-medium text-muted-foreground hover:text-destructive transition-colors"
                  >
                    <RotateCcw className="w-4 h-4" strokeWidth={1.7} />
                    Start over
                  </button>
                )}
              </div>

              {paused && busy && (
                <p className="mt-3 text-sm text-muted-foreground">
                  Paused. Waiting requests are cancelled; the request in progress finishes and saves.
                </p>
              )}

              {busy && engine.id === "deepseek" && <DeepSeekWaitNotice />}

              {runError && (
                <div className="mt-4 rounded-xl border border-destructive/30 bg-destructive/[0.05] p-3.5 flex items-start gap-2.5 text-sm leading-relaxed">
                  <Info className="w-4 h-4 mt-0.5 shrink-0 text-destructive" strokeWidth={1.7} />
                  <div className="min-w-0">
                    <span className="text-foreground">{runError}</span>{" "}
                    {!busy && (
                      <button
                        type="button"
                        onClick={() => void startTranslation()}
                        disabled={!keyReady || glossaryBusy}
                        className="ml-2 underline font-medium hover:text-primary disabled:opacity-50"
                      >
                        Try again
                      </button>
                    )}
                  </div>
                </div>
              )}

              {stoppedNote && !busy && (
                <div className="mt-4 rounded-xl border border-border bg-muted/50 p-3.5 flex items-start gap-2.5 text-sm leading-relaxed">
                  <Info className="w-4 h-4 mt-0.5 shrink-0 text-accent" strokeWidth={1.7} />
                  <span>{stoppedNote}</span>
                </div>
              )}

              {allComplete && !busy && (
                <div className="mt-4 rounded-xl border border-accent/30 bg-accent/[0.06] p-3.5 flex items-start gap-2.5 text-sm leading-relaxed">
                  <Check className="w-4 h-4 mt-0.5 shrink-0 text-accent" strokeWidth={2} />
                  <span>
                    Every chapter is translated. Press{" "}
                    <strong className="font-semibold">Export EPUB</strong> to download your
                    finished book, or open any chapter in the Library to review and edit it.
                  </span>
                </div>
              )}
            </section>

            {/* ── Workspace grid ──────────────────────────────── */}
            <div className="mt-6 grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_340px] gap-6 items-start">
              <div className="space-y-6 min-w-0">
                {/* Chapter progress list */}
                <section className="rounded-2xl border border-border bg-card overflow-hidden">
                  <div className="p-5 sm:p-6 pb-4 flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                    <div>
                      <div className="text-[11px] uppercase tracking-[0.15em] text-muted-foreground font-semibold">
                        Step 3 · Progress
                      </div>
                      <h2 className="font-display text-2xl tracking-tight mt-0.5">
                        Chapters
                      </h2>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-accent" /> Done
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-primary" /> Working
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-destructive" /> Needs attention
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-muted-foreground/40" /> Not started
                      </span>
                    </div>
                  </div>

                  {chapters.length === 0 ? (
                    <div className="px-6 pb-8 text-sm text-muted-foreground">
                      This book has no chapters yet. Open it in the Library editor to add chapters.
                    </div>
                  ) : (
                    <div className="border-t border-border max-h-[540px] overflow-y-auto thin-scrollbar divide-y divide-border/70">
                      {chapterStatuses.map((status, index) => {
                        const { chapter, translation, complete, hasError, inProgress } = status;
                        const isActive = activeChapterId === chapter.id && busy;
                        const pct =
                          status.total > 0
                            ? Math.round((status.translatedCount / status.total) * 100)
                            : 0;
                        return (
                          <div
                            key={chapter.id}
                            className={cn(
                              "flex items-start gap-3 sm:gap-4 px-4 sm:px-6 py-3.5 transition-colors",
                              isActive ? "bg-primary/[0.06]" : "hover:bg-muted/40",
                            )}
                          >
                            <span className="font-display text-lg text-muted-foreground/70 tabular-nums w-7 shrink-0 pt-0.5 text-right">
                              {String(index + 1).padStart(2, "0")}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="font-medium text-sm break-words">
                                  {chapter.title || `Chapter ${index + 1}`}
                                </span>
                                {complete && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-accent/10 px-2 py-0.5 text-[10px] font-semibold text-accent uppercase tracking-wide">
                                    <Check className="w-3 h-3" strokeWidth={2.4} /> Done
                                  </span>
                                )}
                                {hasError && (
                                  <span className="inline-flex items-center rounded-full bg-destructive/10 px-2 py-0.5 text-[10px] font-semibold text-destructive uppercase tracking-wide">
                                    Needs attention
                                  </span>
                                )}
                                {inProgress && !isActive && (
                                  <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">
                                    Partial
                                  </span>
                                )}
                                {isActive && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary uppercase tracking-wide">
                                    <Loader2 className="w-3 h-3 animate-spin" strokeWidth={2.2} />
                                    {paused ? "Paused" : "Translating"}
                                  </span>
                                )}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                                <span>{chapter.wordCount.toLocaleString()} words</span>
                                <span>
                                  {status.translatedCount} / {status.total} paragraphs
                                </span>
                                {!complete && (
                                  <span className="font-mono tabular-nums">{pct}%</span>
                                )}
                              </div>
                              {hasError && translation?.error && (
                                <p className="mt-1.5 text-xs text-destructive/90 leading-relaxed break-words">
                                  {translation.error}
                                </p>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => navigate(`/library/${book.id}/${chapter.id}`)}
                              disabled={busy}
                              title="Open this chapter in the reader"
                              aria-label={`Open ${chapter.title || `chapter ${index + 1}`} in the reader`}
                              className="shrink-0 h-9 px-2.5 inline-flex items-center gap-1.5 rounded-lg border border-border bg-background text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-40 transition-colors"
                            >
                              <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.7} />
                              <span className="hidden sm:inline">Read</span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Editorial brief */}
                <details className="group rounded-2xl border border-border bg-card overflow-hidden">
                  <summary className="flex items-center gap-3.5 p-5 sm:p-6 cursor-pointer list-none select-none">
                    <div className="w-10 h-10 rounded-xl bg-accent/10 text-accent grid place-items-center shrink-0">
                      <FileText className="w-5 h-5" strokeWidth={1.7} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-[11px] uppercase tracking-[0.15em] text-muted-foreground font-semibold">
                        Optional
                      </div>
                      <h2 className="font-display text-2xl tracking-tight mt-0.5">
                        Book details & translation brief
                      </h2>
                      <p className="text-sm text-muted-foreground mt-1">
                        Tell the AI engine about the genre, tone, and any naming rules. These notes
                        travel with every chapter.
                      </p>
                    </div>
                    <ChevronDown
                      className="w-5 h-5 text-muted-foreground transition-transform group-open:rotate-180 shrink-0"
                      strokeWidth={1.7}
                    />
                  </summary>

                  <div className="border-t border-border p-5 sm:p-6">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <TextField label="Book title" value={title} onChange={setTitle} />
                      <TextField label="Author" value={author} onChange={setAuthor} />
                      <TextField
                        label="Genre"
                        value={genre}
                        onChange={setGenre}
                        placeholder="xianxia, romance, thriller…"
                      />
                      <TextField
                        label="Tone"
                        value={tone}
                        onChange={setTone}
                        placeholder="lyrical, dark, playful…"
                      />
                      <TextField
                        label="Style"
                        value={style}
                        onChange={setStyle}
                        placeholder="literary, web novel, fast-paced…"
                      />
                      <TextField
                        label="Target audience"
                        value={targetAudience}
                        onChange={setTargetAudience}
                        placeholder="adult fantasy readers…"
                      />
                    </div>

                    <label className="block mt-4">
                      <span className="text-sm font-medium">Description / synopsis</span>
                      <textarea
                        value={description}
                        onChange={(event) => setDescription(event.target.value)}
                        rows={3}
                        className="mt-1.5 w-full resize-y rounded-lg border border-border bg-background px-3.5 py-2.5 text-sm leading-relaxed outline-none focus:border-primary focus:ring-2 focus:ring-primary/15 transition-colors"
                        placeholder="A short note about the story for the translator."
                      />
                    </label>

                    <div className="mt-5">
                      <div className="text-sm font-medium mb-2">Content rating</div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {RATING_OPTIONS.map((option) => (
                          <button
                            key={option.value}
                            type="button"
                            title={option.description}
                            aria-pressed={rating === option.value}
                            onClick={() => setRating(rating === option.value ? "" : option.value)}
                            className={cn(
                              "p-3 text-left rounded-lg border transition-colors",
                              rating === option.value
                                ? "bg-primary text-primary-foreground border-primary"
                                : "border-border hover:border-primary/40 bg-background",
                            )}
                          >
                            <div className="text-sm font-medium">{option.label}</div>
                            <div
                              className={cn(
                                "text-[11px] mt-0.5 leading-snug",
                                rating === option.value
                                  ? "text-primary-foreground/75"
                                  : "text-muted-foreground",
                              )}
                            >
                              {option.description}
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>

                    <label className="block mt-5">
                      <span className="text-sm font-medium">Standing instructions for the translator</span>
                      <textarea
                        value={translationHint}
                        onChange={(event) => updateHint(event.target.value)}
                        rows={4}
                        className="mt-1.5 w-full resize-y rounded-lg border border-border bg-background px-3.5 py-2.5 text-sm leading-relaxed outline-none focus:border-primary focus:ring-2 focus:ring-primary/15 transition-colors"
                        placeholder="Example: Keep cultivation ranks in Title Case. Use American English. Preserve honorifics naturally."
                      />
                    </label>
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      <HintChip
                        label="Character voice"
                        onClick={() =>
                          updateHint(
                            `${translationHint}${translationHint ? "\n" : ""}Preserve character voice and relationship dynamics in dialogue.`,
                          )
                        }
                      />
                      <HintChip
                        label="Natural idioms"
                        onClick={() =>
                          updateHint(
                            `${translationHint}${translationHint ? "\n" : ""}Adapt idioms into natural English rather than translating them word-for-word.`,
                          )
                        }
                      />
                      <HintChip
                        label="Glossary consistency"
                        onClick={() =>
                          updateHint(
                            `${translationHint}${translationHint ? "\n" : ""}Keep recurring names and terms consistent with the glossary.`,
                          )
                        }
                      />
                    </div>

                    <div className="mt-5 flex justify-end">
                      <button
                        type="button"
                        disabled={savingDetails}
                        onClick={() => void syncBookDetails()}
                        className="h-10 px-4 inline-flex items-center gap-2 rounded-lg border border-border bg-background hover:bg-muted disabled:opacity-50 text-sm font-medium transition-colors"
                      >
                        {savingDetails ? (
                          <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.7} />
                        ) : (
                          <Check className="w-4 h-4" strokeWidth={1.8} />
                        )}
                        Save book details
                      </button>
                    </div>
                  </div>
                </details>
              </div>

              {/* Sidebar */}
              <aside className="space-y-5 xl:sticky xl:top-24">
                {/* Engine card */}
                <section className="rounded-2xl border border-border bg-card p-5">
                  <div className="flex items-center gap-2.5">
                    <span className="w-8 h-8 rounded-lg bg-primary/10 text-primary grid place-items-center">
                      <Languages className="w-4 h-4" strokeWidth={1.7} />
                    </span>
                    <div>
                      <div className="text-[10px] uppercase tracking-[0.15em] text-muted-foreground font-semibold">
                        Step 1 · Engine
                      </div>
                      <h2 className="font-display text-lg leading-tight">{engine.meta.name}</h2>
                    </div>
                  </div>
                  <div className="mt-4 rounded-xl bg-background border border-border p-3.5 space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span className="text-muted-foreground">Status</span>
                      <span
                        className={cn(
                          "inline-flex items-center gap-1.5 font-medium",
                          keyReady ? "text-accent" : "text-primary",
                        )}
                      >
                        <span
                          className={cn(
                            "w-1.5 h-1.5 rounded-full",
                            keyReady ? "bg-accent" : "bg-primary",
                          )}
                        />
                        {engine.meta.requiresKey
                          ? keyReady
                            ? "Key ready"
                            : "Key needed"
                          : "Local helper"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span className="text-muted-foreground">Model</span>
                      <span className="font-medium text-right">{modelLabel}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => navigate("/settings")}
                    className="mt-3 w-full h-10 inline-flex items-center justify-center gap-2 rounded-lg border border-border hover:bg-muted text-sm font-medium transition-colors"
                  >
                    <KeyRound className="w-4 h-4" strokeWidth={1.7} />
                    {engine.meta.requiresKey
                      ? keyReady
                        ? "Manage API key"
                        : "Add API key"
                      : "DeepSeek setup"}
                  </button>
                </section>

                {/* Engine speed card */}
                <section className="rounded-2xl border border-border bg-card p-5">
                  <div className="flex items-center gap-2.5">
                    <span className="w-8 h-8 rounded-lg bg-primary/10 text-primary grid place-items-center">
                      <Gauge className="w-4 h-4" strokeWidth={1.7} />
                    </span>
                    <div>
                      <div className="text-[10px] uppercase tracking-[0.15em] text-muted-foreground font-semibold">
                        Engine speed
                      </div>
                      <h2 className="font-display text-lg leading-tight">Time for this book</h2>
                    </div>
                  </div>
                  <div className="mt-4">
                    <EngineSpeedComparison compact bookWords={totalWords} />
                  </div>
                  <p className="mt-3 text-[11px] text-muted-foreground leading-relaxed">
                    Measured from real translations on this device. Labels mark the fastest API
                    and the least busy API.
                  </p>
                  <Link
                    to="/settings"
                    className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                  >
                    Open engine settings
                    <ArrowRight className="w-3 h-3" strokeWidth={1.8} />
                  </Link>
                </section>

                {/* Glossary card */}
                <section className="rounded-2xl border border-border bg-card p-5">
                  <div className="flex items-center gap-2.5">
                    <span className="w-8 h-8 rounded-lg bg-accent/10 text-accent grid place-items-center">
                      <Sparkles className="w-4 h-4" strokeWidth={1.7} />
                    </span>
                    <div>
                      <div className="text-[10px] uppercase tracking-[0.15em] text-muted-foreground font-semibold">
                        Step 2 · Optional
                      </div>
                      <h2 className="font-display text-lg leading-tight">Glossary</h2>
                    </div>
                  </div>
                  <p className="mt-3 text-sm text-muted-foreground leading-relaxed">
                    Let {engine.meta.name} scan the book and save names, places, and special terms
                    with tags before you translate.
                    {settings.autoCharacterScan !== false
                      ? " A quick scan of the opening chapters adds the main characters as soon as you upload a book. A background scan then looks for more characters in the rest of the book."
                      : ""}{" "}
                    Every translation request must follow these terms.
                  </p>
                  <button
                    type="button"
                    disabled={!keyReady || glossaryBusy || busy || chapters.length === 0}
                    onClick={() => void runGlossaryExtraction()}
                    className="mt-4 w-full h-11 inline-flex items-center justify-center gap-2 rounded-lg bg-foreground text-background hover:bg-foreground/90 disabled:opacity-40 transition-colors text-sm font-semibold"
                  >
                    {glossaryBusy ? (
                      <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.7} />
                    ) : (
                      <Sparkles className="w-4 h-4" strokeWidth={1.7} />
                    )}
                    {glossaryBusy
                      ? glossaryPaused
                        ? "Glossary paused"
                        : "Scanning book…"
                      : bookGlossaryEntries.length > 0
                        ? "Refresh glossary"
                        : "Extract glossary"}
                  </button>
                  {glossaryBusy && (
                    <div className="mt-3">
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>
                          {glossaryProgress.done} / {glossaryProgress.total || "…"} sections
                        </span>
                        <span>{glossaryProgress.saved} terms saved</span>
                      </div>
                      <div className="mt-2 h-1.5 rounded-full bg-muted overflow-hidden">
                        <div
                          className="h-full rounded-full bg-accent transition-all duration-500"
                          style={{
                            width: `${
                              glossaryProgress.total > 0
                                ? Math.min(100, (glossaryProgress.done / glossaryProgress.total) * 100)
                                : 0
                            }%`,
                          }}
                        />
                      </div>
                      <button
                        type="button"
                        onClick={toggleGlossaryPause}
                        className="mt-3 h-9 px-3 w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-border text-xs font-medium hover:bg-muted transition-colors"
                      >
                        {glossaryPaused ? (
                          <Play className="w-3.5 h-3.5" strokeWidth={1.8} />
                        ) : (
                          <Pause className="w-3.5 h-3.5" strokeWidth={1.8} />
                        )}
                        {glossaryPaused ? "Resume glossary scan" : "Pause glossary scan"}
                      </button>
                      {engine.id === "deepseek" && <DeepSeekWaitNotice canStop={false} />}
                    </div>
                  )}
                  <div className="mt-4 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      {bookGlossaryEntries.length} book term
                      {bookGlossaryEntries.length === 1 ? "" : "s"} saved
                    </span>
                    <button
                      type="button"
                      onClick={() => navigate(`/library/${book.id}/glossary`)}
                      className="text-primary hover:underline font-medium inline-flex items-center gap-1"
                    >
                      Open glossary
                      <ArrowRight className="w-3 h-3" strokeWidth={1.8} />
                    </button>
                  </div>
                </section>

                {/* Tips card */}
                <section className="rounded-2xl border border-border bg-muted/40 p-5">
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    <Info className="w-4 h-4 text-muted-foreground" strokeWidth={1.7} />
                    Good to know
                  </div>
                  <ul className="mt-3 space-y-2 text-xs text-muted-foreground leading-relaxed list-disc pl-4 marker:text-primary">
                    <li>Keep this tab open while the book translates.</li>
                    <li>Progress saves after every section. You can pause, reload, and resume.</li>
                    <li>
                      Chapters that need attention can be retried with{" "}
                      <strong className="text-foreground font-medium">Resume translation</strong> or
                      fixed one paragraph at a time in the reader.
                    </li>
                    <li>Export unlocks when every chapter is complete.</li>
                  </ul>
                </section>
              </aside>
            </div>
          </>
        )}
      </div>
    </StudioShell>
  );
}

// ── Subcomponents ────────────────────────────────────────────────────────

function BookChooser(props: {
  books: Book[];
  inputRef: React.RefObject<HTMLInputElement | null>;
  dragActive: boolean;
  setDragActive: (active: boolean) => void;
  importing: boolean;
  onFile: (file: File) => void;
  onUseExisting: (id: string) => void;
}) {
  const openPicker = () => props.inputRef.current?.click();
  return (
    <div className="mt-9 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_380px] gap-6">
      <section
        role="button"
        tabIndex={0}
        aria-label="Upload an EPUB for full-book translation"
        onClick={openPicker}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openPicker();
          }
        }}
        onDragEnter={(event) => {
          event.preventDefault();
          props.setDragActive(true);
        }}
        onDragOver={(event) => event.preventDefault()}
        onDragLeave={() => props.setDragActive(false)}
        onDrop={(event) => {
          event.preventDefault();
          props.setDragActive(false);
          const file = event.dataTransfer.files[0];
          if (file) void props.onFile(file);
        }}
        className={cn(
          "min-h-[340px] rounded-2xl border-2 border-dashed p-8 sm:p-12 grid place-items-center text-center cursor-pointer transition-all outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
          props.dragActive
            ? "border-primary bg-primary/[0.06] scale-[1.005]"
            : "border-border bg-card hover:border-primary/50 hover:bg-primary/[0.025]",
        )}
      >
        <input
          ref={props.inputRef}
          type="file"
          accept=".epub,application/epub+zip"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void props.onFile(file);
            event.currentTarget.value = "";
          }}
        />
        <div className="max-w-[46ch]">
          <div className="w-16 h-16 mx-auto rounded-2xl bg-primary/10 text-primary grid place-items-center">
            {props.importing ? (
              <Loader2 className="w-7 h-7 animate-spin" strokeWidth={1.6} />
            ) : (
              <Upload className="w-7 h-7" strokeWidth={1.6} />
            )}
          </div>
          <h2 className="font-display text-3xl tracking-tight mt-5">
            {props.importing ? "Opening your EPUB…" : "Bring the whole book"}
          </h2>
          <p className="text-sm text-muted-foreground mt-2 leading-relaxed">
            Drop an EPUB here or choose it from your device. The studio reads every
            chapter and prepares one clean translation run.
          </p>
          <span className="mt-6 inline-flex items-center gap-2 rounded-lg bg-primary text-primary-foreground px-5 h-11 text-sm font-semibold">
            <FolderOpen className="w-4 h-4" strokeWidth={1.8} />
            Choose an EPUB
          </span>
          <p className="mt-3 text-xs text-muted-foreground">
            EPUB only here. TXT and DOCX books can be added in the Library.
          </p>
        </div>
      </section>

      <aside className="rounded-2xl border border-border bg-card p-5 sm:p-6">
        <div className="text-[11px] uppercase tracking-[0.15em] text-accent font-semibold">
          From your library
        </div>
        <h2 className="font-display text-2xl tracking-tight mt-1">Continue a book</h2>
        <p className="text-sm text-muted-foreground mt-1.5 leading-relaxed">
          Pick a volume you have already added.
        </p>
        <div className="mt-4 space-y-2 max-h-[320px] overflow-y-auto thin-scrollbar pr-1">
          {props.books.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
              No books in your library yet. Upload an EPUB on the left to begin.
            </div>
          ) : (
            props.books.map((item) => (
              <button
                type="button"
                key={item.id}
                onClick={() => props.onUseExisting(item.id)}
                className="w-full text-left p-3 rounded-xl border border-border bg-background hover:border-primary/40 hover:bg-primary/[0.03] transition-colors flex items-center gap-3"
              >
                <span className="w-10 aspect-[3/4] rounded-md bg-muted overflow-hidden grid place-items-center shrink-0">
                  {item.coverDataUrl ? (
                    <img src={item.coverDataUrl} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <BookOpen className="w-4 h-4 text-muted-foreground" strokeWidth={1.4} />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium truncate">{item.title}</span>
                  <span className="block text-xs text-muted-foreground truncate mt-0.5">
                    {item.author} · {item.chapterOrder.length} chapters
                  </span>
                </span>
                <ArrowRight className="w-4 h-4 text-muted-foreground shrink-0" strokeWidth={1.7} />
              </button>
            ))
          )}
        </div>
        <p className="mt-4 text-xs text-muted-foreground leading-relaxed">
          Missing a book? Add EPUB, TXT, or DOCX files in the{" "}
          <Link to="/library" className="text-primary hover:underline font-medium">
            Library
          </Link>
          .
        </p>
      </aside>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-border bg-background px-4 py-3">
      <div className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground font-semibold">
        {label}
      </div>
      <div className="font-mono text-lg mt-1 tabular-nums text-foreground">{value}</div>
    </div>
  );
}

function TextField({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="block">
      <span className="text-sm font-medium">{label}</span>
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className="mt-1.5 w-full h-11 rounded-lg border border-border bg-background px-3.5 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/15 transition-colors"
      />
    </label>
  );
}

function HintChip({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="px-3 py-1.5 rounded-full border border-border bg-background text-xs font-medium text-muted-foreground hover:text-foreground hover:border-primary/40 transition-colors"
    >
      + {label}
    </button>
  );
}

// ── Helpers ──────────────────────────────────────────────────────────────

function isNonTranslatable(source: string): boolean {
  if (!source?.trim()) return true;
  if (source === SCENE_BREAK) return true;
  return !/[\p{L}\p{N}]/u.test(source);
}

function hasCjk(text: string): boolean {
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/.test(text);
}

function translatableParagraphCount(chapter: Chapter): number {
  return chapter.paragraphs.filter((paragraph) => !isNonTranslatable(paragraph)).length;
}

function countTranslated(chapter: Chapter, translation: ChapterTranslation | undefined): number {
  if (!translation) return 0;
  let count = 0;
  const limit = Math.min(chapter.paragraphs.length, translation.paragraphs.length);
  for (let i = 0; i < limit; i++) {
    if (translation.paragraphs[i]?.trim()) count++;
  }
  return count;
}

function makeTranslation(
  bookId: string,
  chapter: Chapter,
  rows: (string | null)[],
  status: ChapterTranslation["status"],
  provider: ChapterTranslation["provider"],
  error?: string,
): ChapterTranslation {
  const paragraphs = chapter.paragraphs.map((source, index) => {
    if (isNonTranslatable(source)) return null;
    const translated = rows[index]?.trim();
    if (!translated) return null;
    if (translated === source.trim() && hasCjk(source)) return null;
    return translated;
  });
  const translatable = chapter.paragraphs.filter((p) => !isNonTranslatable(p)).length;
  const done = paragraphs.filter((paragraph) => !!paragraph?.trim()).length;
  return {
    id: `${bookId}:${chapter.id}`,
    bookId,
    chapterId: chapter.id,
    paragraphs,
    status,
    provider,
    progress: translatable > 0 ? done / translatable : 1,
    completedAt: status === "completed" ? Date.now() : undefined,
    error,
  };
}

function isCompleteTranslation(
  translation: ChapterTranslation | undefined,
  chapter: Chapter,
): boolean {
  if (!translation || translation.status !== "completed") return false;
  if (chapter.paragraphs.length === 0) return true;
  return chapter.paragraphs.every((source, index) => {
    if (isNonTranslatable(source)) return true;
    return !!translation.paragraphs[index]?.trim();
  });
}

function buildTranslationContext(args: {
  book: Book;
  genre: string;
  tone: string;
  style: string;
  targetAudience: string;
  rating: ContentRating;
  translationHint: string;
}): string {
  const ratingNotes: Record<string, string> = {
    general: "Keep language clean for all ages.",
    teen: "Mild profanity and light mature themes are allowed.",
    mature: "Heavy themes and profanity are allowed; keep explicit content mild.",
    explicit: "Translate adult content faithfully without softening or censoring.",
  };
  const lines = [
    `Full-book literary translation of “${args.book.title}” by ${args.book.author || "an unknown author"}.`,
    args.genre && `Genre: ${args.genre}.`,
    args.tone && `Tone: ${args.tone}.`,
    args.style && `Style: ${args.style}.`,
    args.targetAudience && `Target audience: ${args.targetAudience}.`,
    args.rating && `Content rating: ${args.rating}. ${ratingNotes[args.rating] ?? ""}`,
    args.translationHint.trim() && `Standing instructions: ${args.translationHint.trim()}`,
    "Translate this chapter as part of one continuous book. Preserve names, terminology, voice, tense, and narrative continuity across chapters. Return only the translated paragraphs in order.",
  ];
  return lines.filter(Boolean).join("\n");
}

function languageLabel(code: string): string {
  const names: Record<string, string> = {
    zh: "Chinese",
    ja: "Japanese",
    ko: "Korean",
    en: "English",
    es: "Spanish",
    fr: "French",
    de: "German",
    ru: "Russian",
    auto: "Auto-detect",
  };
  return names[code] ?? code.toUpperCase();
}

function lastErrorLog(error?: string) {
  if (error) console.warn("Full-book chapter incomplete:", error);
}
