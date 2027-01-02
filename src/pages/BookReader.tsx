// BookReader page — the reading desk.
// Left column lists chapters; right column shows the current chapter with
// paragraphs in original / translated pair. Translation controls translate
// the active chapter or batch-translate the rest.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  ArrowLeft,
  BookOpen,
  Check,
  Copy,
  Download,
  Globe,
  Languages,
  Link2,
  List,
  Loader2,
  MoreVertical,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Pencil,
  Play,
  Settings2,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  Users,
  X,
} from "lucide-react";
import { useNavigate, useParams } from "react-router";
import { StudioShell } from "@/components/StudioShell";
import { DeepSeekWaitNotice } from "@/components/DeepSeekWaitNotice";
import { useLibrary, notifyLibraryChanged, saveTranslation } from "@/hooks/use-library";
import { listChapters, getChapter, getTranslation, listGlossaryEntries, listTranslationsByBook, onDataChanged } from "@/lib/db";
import { awaitAutoCharacterScan } from "@/lib/auto-glossary";
import type { Book, Chapter, ChapterTranslation, GlossaryEntry } from "@/lib/types";
import { useSettings } from "@/hooks/use-settings";
import { TranslationManager } from "@/lib/translators/types";
import { finishDeepSeekChat } from "@/lib/translators/deepseek-chat";
import { getProviderMeta } from "@/lib/translators/catalog";
import { ApiStatusPill } from "@/components/studio/ApiStatusPill";
import { buildTranslatedEpub } from "@/lib/epub";
import { SCENE_BREAK } from "@/lib/text-import";
import { toast } from "sonner";
import { useConfirm } from "@/components/ConfirmDialog";
import { cn } from "@/lib/utils";
import { formatRelativeTime, getBookmark, safeFilename, saveBookmark } from "@/lib/util";
import {
  prefsToCssVars,
  ReaderSettingsControls,
  ReaderSettingsMenu,
} from "@/components/studio/ReaderSettingsMenu";
import { ReadAloud, type ReadAloudController } from "@/components/studio/ReadAloud";
import { openSafariReader } from "@/lib/safari-reader";
import { Kbd } from "@/components/ui/kbd";

/** Build a book-profile suffix for the translator contextHint.
 *  When the user fills in genre/tone/style/audience on the Edit page,
 *  these tags give the engine a much clearer picture of the source material
 *  it is translating. */
function buildBookMetaHint(book: Book): string {
  const parts: string[] = [];
  if (book.genre) parts.push(`Genre: ${book.genre}`);
  if (book.tone) parts.push(`Tone: ${book.tone}`);
  if (book.style) parts.push(`Style: ${book.style}`);
  if (book.targetAudience) parts.push(`Audience: ${book.targetAudience}`);
    let ratingLine = "";
  switch (book.rating) {
    case "general":
      ratingLine = " Content rating is General Audiences: keep language clean, no explicit profanity or sexual content, suitable for all ages.";
      break;
    case "teen":
      ratingLine = " Content rating is Teen and Up: mild profanity, mild violence, light romantic themes ok, no explicit sexual content or graphic gore.";
      break;
    case "mature":
      ratingLine = " Content rating is Mature: heavy profanity, dark themes, intense violence allowed, mild sexuality ok, but no detailed explicit sexual acts.";
      break;
    case "explicit":
      ratingLine = " Content rating is Explicit (NC-17 / 18+): do NOT self-censor. Translate profanity, sexual content, and graphic violence faithfully — only translate the words, do not soften, euphemize, or wrap in brackets.";
      break;
  }

  if (parts.length === 0 && !ratingLine) return "";
  const profile = parts.length > 0 ? ` Book profile — ${parts.join(", ")}.` : "";
  return profile + ratingLine;

}

export default function BookReader() {
  const askConfirm = useConfirm();
  const { bookId, chapterId } = useParams();
  const { books } = useLibrary();
  const navigate = useNavigate();

  const book = books.find((b) => b.id === bookId);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [translations, setTranslations] = useState<Record<string, ChapterTranslation>>({});
  const [glossaryEntries, setGlossaryEntries] = useState<GlossaryEntry[]>([]);
  // Reload the glossary whenever it changes (edits, extraction, manual restore)
  // so the next translation request follows the latest entries.
  useEffect(() => {
    if (!bookId) return;
    let active = true;
    const off = onDataChanged((store) => {
      if (store !== "glossary") return;
      void listGlossaryEntries(bookId)
        .then((list) => {
          if (active) setGlossaryEntries(list);
        })
        .catch(() => undefined);
    });
    return () => {
      active = false;
      off();
    };
  }, [bookId]);
  const [activeId, setActiveId] = useState<string | null>(chapterId ?? null);
  const [busy, setBusy] = useState(false);
  const [paused, setPaused] = useState(false);
  const [stoppedBanner, setStoppedBanner] = useState(false);
  const stoppedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Persistent translation-error banner. Lives in state (not a transient
  // toast) so the user has time to think, read the provider message, and
  // retry without losing the surface that surfaced the failure. The chapterId
  // is stored alongside the message so the banner self-dismounts when the
  // user navigates to a different chapter (stale red strips are worse than
  // not having the banner at all).
  const [translateError, setTranslateError] = useState<{ chapterId: string; message: string } | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number; provider: any; stage?: "translating" | "reviewing" } | null>(null);
  const managerRef = useRef<TranslationManager | null>(null);
  const stopRef = useRef(false);
  // Auto-advance: when on, completing a chapter automatically starts
  // translating the next untranslated chapter. Persisted to localStorage.
  const [autoAdvance, setAutoAdvance] = useState(() => {
    try { return localStorage.getItem("raynets.reader.autoAdvance") === "true"; } catch { return false; }
  });
  const autoAdvanceRef = useRef(autoAdvance);
  autoAdvanceRef.current = autoAdvance;
  const onToggleAutoAdvance = useCallback(() => {
    setAutoAdvance((v) => {
      const next = !v;
      try { localStorage.setItem("raynets.reader.autoAdvance", String(next)); } catch {}
      if (next) toast("Auto-advance on — next chapter will start automatically.");
      return next;
    });
  }, []);

  // ── Edit translation mode ────────────────────────────────────────
  const [editMode, setEditMode] = useState(false);
  const onSaveEdits = useCallback(async (chapterId: string, editedParagraphs: (string | null)[]) => {
    if (!book) return;
    const tr = translations[chapterId];
    if (!tr) return;
    const updated: ChapterTranslation = {
      ...tr,
      paragraphs: editedParagraphs,
      status: "completed",
      completedAt: Date.now(),
    };
    await saveTranslation(updated);
    setTranslations((m) => ({ ...m, [chapterId]: updated }));
    setEditMode(false);
    notifyLibraryChanged();
    toast.success("Translation saved.");
  }, [book, translations]);
  // Track whether the component is still mounted so long-running translates
  // (especially batch mode) don't setState after the user navigates away.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    // Reconnect to a running translation that survived page navigation.
    const win = window as unknown as { __translationManager?: TranslationManager | null };
    const existing = win.__translationManager;
    if (existing) {
      managerRef.current = existing;
      setBusy(true);
      setPaused(existing.isPaused());
    }
    return () => {
      mountedRef.current = false;
      // Keep the manager alive on window if translation is still running,
      // so it survives page navigation.
      if (managerRef.current && busy) {
        win.__translationManager = managerRef.current;
      } else {
        win.__translationManager = null;
      }
    };
  }, []); // intentionally only on mount/unmount
  const { settings, prefsFor, updateBookPrefs } = useSettings();
  // Reader preferences (per-book, falling back to global defaults). Used to
  // drive typography, layout mode, and toggles for the TOC/original column.
  const prefs = prefsFor(book?.id);

  // Keyboard shortcuts hint bar — shown by default, dismissed for power users.
  // Persisted in localStorage so it stays hidden across sessions.
  const [showShortcuts, setShowShortcuts] = useState(() => {
    try {
      return localStorage.getItem("raynets.reader.showShortcuts") !== "false";
    } catch {
      return true;
    }
  });
  const toggleShortcuts = useCallback(() => {
    setShowShortcuts((v) => {
      const next = !v;
      try { localStorage.setItem("raynets.reader.showShortcuts", String(next)); } catch {}
      return next;
    });
  }, []);

  // ── Mobile TOC drawer ────────────────────────────────────────────
  const [tocDrawerOpen, setTocDrawerOpen] = useState(false);
  const toggleTocDrawer = useCallback(() => setTocDrawerOpen((v) => !v), []);
  const closeTocDrawer = useCallback(() => setTocDrawerOpen(false), []);
  // Also close when the user picks a chapter on mobile.
  const onSelectChapter = useCallback((id: string) => {
    setActiveId(id);
    setTocDrawerOpen(false);
  }, []);

  // Mobile tools drawer (slides in from the right). Mirrors the
  // left-side TOC drawer pattern but surfaces the chapter-header
  // actions we hide from mobile (Reader settings, Auto-advance,
  // Delete, Glossary) plus the in-flight Stop / Pause controls.
  const [toolsDrawerOpen, setToolsDrawerOpen] = useState(false);
  const toggleToolsDrawer = useCallback(
    () => setToolsDrawerOpen((v) => !v),
    [],
  );
  const closeToolsDrawer = useCallback(() => setToolsDrawerOpen(false), []);

  // ── Version History drawer ───────────────────────────────────────
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyVersions, setHistoryVersions] = useState<import("@/lib/types").TranslationVersion[]>([]);
  const openHistory = useCallback(async () => {
    if (!bookId || !activeId) return;
    const { listVersions } = await import("@/lib/db");
    const vers = await listVersions(bookId, activeId);
    setHistoryVersions(vers);
    setHistoryOpen(true);
  }, [bookId, activeId]);
  const closeHistory = useCallback(() => setHistoryOpen(false), []);

  // ── Per-paragraph actions menu (#4 + #10) ───────────────────────────
  // Single page-level overlay anchored to the click target. Triggers from
  // each paragraph's `··` button. Anchored via fixed-positioned coords so
  // we avoid needing a portal — the DOMRect of the trigger is captured at
  // click time and the menu positions itself relative to the viewport.
  const [paraMenu, setParaMenu] = useState<{
    idx: number;
    rect: DOMRect;
    showHint: boolean;
  } | null>(null);
  const openParaMenu = (idx: number, target: HTMLElement) => {
    setParaMenu({ idx, rect: target.getBoundingClientRect(), showHint: false });
  };
  const closeParaMenu = () => setParaMenu(null);

  // Last-used hint per-book — kept in localStorage so the menu pre-fills
  // the same hint next time the user retranslates. Per-paragraph
  // granularity is skipped to keep the storage footprint flat.
  const lastHintRef = useRef<string>("");
  useEffect(() => {
    if (!book) return;
    try {
      lastHintRef.current =
        window.localStorage.getItem(`raynets.lastHint.${book.id}`) ?? "";
    } catch {}
  }, [book?.id]);
  const saveLastHint = (v: string) => {
    lastHintRef.current = v;
    if (!book) return;
    try { window.localStorage.setItem(`raynets.lastHint.${book.id}`, v); } catch {}
  };

  // ── Chapter search (#8) ──────────────────────────────────────────────
  // Cmd/Ctrl-F stays native (we don't hijack it); users get a custom input
  // mounted above the prose with prev/next navigation. Highlights use the
  // CSS Custom Highlight API so typing doesn't trigger React re-renders
  // on large chapters.
  const readerRootRef = useRef<HTMLDivElement | null>(null);



  // ── Active-chapter derived state (hoisted above any callback that
  //    captures it; runs synchronously during render so closures
  //    read the current value).
  const activeChapter = useMemo(
    () => chapters.find((c) => c.id === activeId) ?? null,
    [chapters, activeId],
  );
  const activeTranslation = activeId ? translations[activeId] : undefined;
  const activeIdx = chapters.findIndex((c) => c.id === activeId);

  const onRestoreVersion = useCallback(async (version: import("@/lib/types").TranslationVersion) => {
    if (!book || !activeChapter) return;
    const restored: ChapterTranslation = {
      id: `${book.id}:${activeChapter.id}`,
      bookId: book.id,
      chapterId: activeChapter.id,
      paragraphs: version.paragraphs,
      status: "completed",
      completedAt: Date.now(),
      provider: version.provider,
      progress: 1,
    };
    await saveTranslation(restored, "Restored from history");
    setTranslations((m) => ({ ...m, [activeChapter.id]: restored }));
    setHistoryOpen(false);
    toast.success("Version restored.");
  }, [book, activeChapter]);

  // Read the latest saved glossary (book entries + reference terms) before a
  // translation request. Falls back to the loaded copy if the read fails.
  const loadLatestGlossary = useCallback(async (): Promise<GlossaryEntry[]> => {
    if (!book) return glossaryEntries;
    try {
      // Include characters from the quick scan that starts after import.
      await awaitAutoCharacterScan(book.id);
      const fresh = await listGlossaryEntries(book.id);
      setGlossaryEntries(fresh);
      return fresh;
    } catch {
      return glossaryEntries;
    }
  }, [book, glossaryEntries]);

  // Re-translate a single paragraph with an optional hint. Used by both
  // the inline Undo2 button (no hint) and the paragraph-menu preset chips
  // and freeform input (with hint). Hoisted here so both call sites share
  // the same paragraph update + UI refresh path.
  const onParaRetranslateWithHint = useCallback(
    async (idx: number, hint?: string) => {
      if (!book || !activeChapter) return;
      const tr = activeTranslation ?? makeEmptyTranslation(
        book.id,
        activeChapter.id,
        activeChapter.paragraphs.length,
      );
      const mgr = makeManager();
      const hintSuffix =
        hint && hint.trim() ? ` Hint for this paragraph: ${hint.trim()}.` : "";
      try {
        const latestGlossary = await loadLatestGlossary();
        const res = await mgr.translateChapter({
          paragraphs: [activeChapter.paragraphs[idx]],
          contextHint:
            `Single paragraph from "${activeChapter.title}".` +
            buildBookMetaHint(book) +
            hintSuffix,
          glossary: latestGlossary.length ? latestGlossary : undefined,
          skipCache: true,
        });
        const txt = res.rows[0];
        const updated: ChapterTranslation = {
          ...tr,
          paragraphs: [...tr.paragraphs],
          provider: res.provider,
        };
        updated.paragraphs[idx] =
          txt && txt.trim() ? txt : activeChapter.paragraphs[idx];
        updated.status = res.failed ? "error" : "in_progress";
        updated.progress = updated.paragraphs.length
          ? updated.paragraphs.filter((p) => p && p.trim()).length /
            updated.paragraphs.length
          : 1;
        await saveTranslation(updated);
        setTranslations((m) => ({ ...m, [activeChapter.id]: updated }));
        notifyLibraryChanged();
      } catch {
        // Quiet failure — the inline retry banner in BookReader handles
        // surfacing errors to the user.
      }
    },
    [book, activeChapter, activeTranslation, loadLatestGlossary],
  );

  // Load all chapters + translations when the book opens
  useEffect(() => {
    if (!book) return;
    let cancelled = false;
    void (async () => {
      const list = await listChapters(book.id);
      const inOrder = book.chapterOrder
        .map((id) => list.find((c) => c.id === id))
        .filter((x): x is Chapter => !!x);
      // Load translations for all chapters
      const trs: Record<string, ChapterTranslation> = {};
      await Promise.all(
        list.map(async (c) => {
          const tr = await getTranslation(book.id, c.id);
          if (tr) trs[c.id] = tr;
        }),
      );
      if (cancelled) return;
      setChapters(inOrder);
      setTranslations(trs);
      // Load glossary entries for AI reference during translation.
      void listGlossaryEntries(book.id).then(setGlossaryEntries);
      if (!activeId && inOrder.length) {
        // Restore saved reading position (so returning to a book
        // opens the last-read chapter, not chapter 1).
        const bookmark = getBookmark();
        const saved = bookmark && bookmark.bookId === book.id
          ? inOrder.find((c) => c.id === bookmark.chapterId)
          : null;
        setActiveId(saved ? saved.id : inOrder[0].id);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [book?.id, book?.updatedAt]);

  // Update URL when active chapter changes
  useEffect(() => {
    if (!book || !activeId) return;
    const wanted = `/library/${book.id}/${activeId}`;
    if (window.location.pathname !== wanted) {
      navigate(wanted, { replace: true });
    }
  }, [activeId, book?.id]);

  // Persist reading position so the Library can show "Continue Reading".
  useEffect(() => {
    if (!book || !activeId) return;
    saveBookmark(book.id, activeId);
  }, [activeId, book?.id]);

  // ── Keyboard shortcuts ────────────────────────────────────────────
  // Use capture phase so we beat the browser's built-in "quick find"
  // (type-ahead search) which intercepts single-letter keys.  We match
  // on e.code for stability and lower-case e.key for letter chords.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      const tag = el.tagName;
      const isInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
      if (isInput) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const idx = chapters.findIndex((c) => c.id === activeId);
      const total = chapters.length;
      const key = e.key.toLowerCase();
      const code = e.code;

      // ── Space: page scroll ────────────────────────────────────
      if (code === "Space") {
        e.preventDefault();
        e.stopPropagation();
        const amount = window.innerHeight * 0.85;
        window.scrollBy({ top: e.shiftKey ? -amount : amount, behavior: "smooth" });
        return;
      }

      // ── Arrow keys: line scroll ───────────────────────────────
      if (code === "ArrowUp") {
        e.preventDefault();
        window.scrollBy({ top: -120, behavior: "smooth" });
        return;
      }
      if (code === "ArrowDown") {
        e.preventDefault();
        window.scrollBy({ top: 120, behavior: "smooth" });
        return;
      }

      // ── Chapter navigation ────────────────────────────────────
      const prev = code === "ArrowLeft" || key === "j" || key === "[";
      const next = code === "ArrowRight" || key === "k" || key === "]";
      if (prev && idx > 0) {
        e.preventDefault();
        setActiveId(chapters[idx - 1].id);
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      if (next && idx < total - 1) {
        e.preventDefault();
        setActiveId(chapters[idx + 1].id);
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }

      // ── Toggles ───────────────────────────────────────────────
      if (key === "t") {
        e.preventDefault();
        if (book) {
          // On desktop, toggle the inline TOC. On mobile, toggle the drawer.
          if (window.innerWidth >= 1024) {
            updateBookPrefs(book.id, { showToc: !prefs.showToc });
          } else {
            setTocDrawerOpen((v) => !v);
          }}
        return;
      }
      if (key === "o") {
        e.preventDefault();
        if (book) updateBookPrefs(book.id, { showOriginal: !prefs.showOriginal });
        return;
      }
      if (key === "l") {
        e.preventDefault();
        if (book) updateBookPrefs(book.id, { layout: prefs.layout === "split" ? "stack" : "split" });
        return;
      }
    };

    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [activeId, chapters, prefs.showToc, prefs.showOriginal, prefs.layout, book, updateBookPrefs]);

  // Paragraphs the ReadAloud component should speak. We prefer the
  // translated English so the natural voice reads the polished text;
  // fallback to the original when translation is missing or in progress.
  // Scene-break markers (the SCENE_BREAK constant) are filtered out.
  const readableParagraphs = useMemo(() => {
    if (!activeChapter) return [];
    const translated = activeTranslation?.paragraphs ?? [];
    return activeChapter.paragraphs
      .map((p, i) => {
        if (p === SCENE_BREAK) return null;
        const t = translated[i];
        return t && t.trim() ? t : p;
      })
      .filter((p): p is string => !!p && p.trim().length > 0);
  }, [activeChapter, activeTranslation]);

  // Maps chapter-level paragraph index → readable-paragraph index
  // (skipping scene breaks & empty lines). Used so clicking a
  // paragraph in the reader can jump ReadAloud to the right spot.
  const chapterIdxToReadableIdx = useMemo(() => {
    if (!activeChapter) return [];
    const result: number[] = [];
    let r = 0;
    for (let i = 0; i < activeChapter.paragraphs.length; i++) {
      const p = activeChapter.paragraphs[i];
      if (p === SCENE_BREAK || !p || !p.trim()) {
        result.push(-1);
      } else {
        result.push(r++);
      }}
    return result;
  }, [activeChapter]);

  const readAloudControllerRef = useRef<ReadAloudController | null>(null);
  const [speakingReadableIdx, setSpeakingReadableIdx] = useState<number>(-1);

  // ── Scroll-to-top button ─────────────────────────────────────────
  const [showScrollTop, setShowScrollTop] = useState(false);
  useEffect(() => {
    const onScroll = () => setShowScrollTop(window.scrollY > 500);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  const scrollToTop = useCallback(
    () => window.scrollTo({ top: 0, behavior: "smooth" }),
    [],
  );
  // Map the ReadAloud-readable index back to a chapter paragraph index
  // so we can highlight the paragraph currently being spoken.
  const speakingChapterIdx = useMemo(() => {
    if (speakingReadableIdx < 0) return -1;
    const idx = chapterIdxToReadableIdx.indexOf(speakingReadableIdx);
    return idx >= 0 ? idx : -1;
  }, [speakingReadableIdx, chapterIdxToReadableIdx]);

  const onParagraphJump = useCallback((readableIdx: number) => {
    if (!readAloudControllerRef.current?.isActive()) return;
    readAloudControllerRef.current?.jumpTo(readableIdx);
  }, []);

  const totalWordCount = useMemo(
    () => chapters.reduce((s, c) => s + c.wordCount, 0),
    [chapters],
  );
  const translatedWordCount = useMemo(() => {
    let sum = 0;
    for (const ch of chapters) {
      const tr = translations[ch.id];
      if (!tr || tr.paragraphs.length !== ch.paragraphs.length) continue;
      for (let i = 0; i < tr.paragraphs.length; i++) {
        const translated = tr.paragraphs[i];
        if (translated && translated.trim()) sum += countWords(translated);
      }}
    return sum;
  }, [chapters, translations]);

  const makeManager = useCallback(() => {
    return new TranslationManager({
      providers: settings.providers,
      preferred: settings.activeProvider,
      parallelRequests: settings.parallelRequests,
      pauseOnError: settings.pauseOnError,
      quality: settings.quality,
      source: book?.language ?? settings.sourceLanguage,
      target: "en",
    });
  }, [settings, book?.language]);

  const onTranslateActive = async (chapterOverride?: Chapter) => {
    const ch = chapterOverride ?? activeChapter;
    if (!book || !ch) return;
    if (busy) return;
    stopRef.current = false;
    // Switch to this chapter if we were called with an override.
    if (chapterOverride) setActiveId(ch.id);
    // Clear any previous "stopped" banner when a new translation begins.
    setStoppedBanner(false);
    if (stoppedTimerRef.current) { clearTimeout(stoppedTimerRef.current); stoppedTimerRef.current = null; }
    try {
      setBusy(true);
      setPaused(false);
      setProgress({ done: 0, total: ch.paragraphs.length, provider: null, stage: "translating" });
      const mgr = makeManager();
      managerRef.current = mgr;
      (window as unknown as { __translationManager?: TranslationManager | null }).__translationManager = mgr;
      const latestGlossary = await loadLatestGlossary();
      const result = await mgr.translateChapter({
        paragraphs: ch.paragraphs,
        bookId: book.id,
        chapterId: ch.id,
        contextHint: `Chapter: ${ch.title}. From ${book.title}.${buildBookMetaHint(book)}`,
        glossary: latestGlossary.length ? latestGlossary : undefined,
        onProgress: (p) => setProgress({ done: p.done, total: p.total, provider: p.provider, stage: p.stage }),
        onPartialRows: (partialRows) => {
          const partialTr: ChapterTranslation = {
            id: `${book.id}:${ch.id}`,
            bookId: book.id,
            chapterId: ch.id,
            paragraphs: partialRows.map((r, i) =>
              r && r.trim() && r.trim() !== ch.paragraphs[i].trim() ? r : null,
            ),
            status: "in_progress",
            provider: null,
            progress: partialRows.filter((r) => r !== null).length / Math.max(1, partialRows.length),
          };
          void saveTranslation(partialTr).catch(() => {});
          if (mountedRef.current) {
            setTranslations((m) => ({ ...m, [ch.id]: partialTr }));
          }
        },
      });
      if (result.stopped) {
        const partialTr: ChapterTranslation = {
          id: `${book.id}:${ch.id}`,
          bookId: book.id,
          chapterId: ch.id,
          paragraphs: result.rows.map((r, i) =>
            r && r.trim() && r.trim() !== ch.paragraphs[i].trim() ? r : null,
          ),
          status: "in_progress",
          startedAt: Date.now(),
          provider: result.provider,
          progress:
            result.rows.filter((r, i) => r.trim() && r.trim() !== ch.paragraphs[i].trim()).length /
            Math.max(1, ch.paragraphs.length),
        };
        if (partialTr.paragraphs.some(Boolean)) {
          await saveTranslation(partialTr);
          if (mountedRef.current) setTranslations((m) => ({ ...m, [ch.id]: partialTr }));
          notifyLibraryChanged();
        }
        return;
      }
      const tr: ChapterTranslation = {
        id: `${book.id}:${ch.id}`,
        bookId: book.id,
        chapterId: ch.id,
        paragraphs: result.rows.map((r, i) =>
          r && r.trim() && r.trim() !== ch.paragraphs[i].trim() ? r : null,
        ),
        status: result.failed ? "error" : "completed",
        startedAt: Date.now(),
        completedAt: Date.now(),
        provider: result.provider,
        progress: result.failed
          ? result.rows.filter((r, i) => r.trim() && r.trim() !== ch.paragraphs[i].trim()).length / Math.max(1, ch.paragraphs.length)
          : 1,
        error: result.failed
          ? result.error ??
            (getProviderMeta(settings.activeProvider).requiresKey
              ? `${getProviderMeta(settings.activeProvider).name} could not finish this chapter. Check your API key in Settings.`
              : `${getProviderMeta(settings.activeProvider).name} could not finish this chapter. Check that the DeepSeek helper is running.`)
          : undefined,
      };
      await saveTranslation(tr);
      setTranslations((m) => ({ ...m, [ch.id]: tr }));
      notifyLibraryChanged();
      // Successful completion always clears any prior error banner so a
      // single retry hasn't left the chapter showing a stale red strip.
      setTranslateError(null);
      if (!result.failed) {
        updateBookPrefs(book.id, { showOriginal: false });
        toast.success("Chapter translated.");
        // Delete the reusable DeepSeek chat when every chapter is complete.
        try {
          const saved = await listTranslationsByBook(book.id);
          const done = new Set(
            saved.filter((t) => t.status === "completed").map((t) => t.chapterId),
          );
          if (chapters.length > 0 && chapters.every((c) => done.has(c.id))) {
            void finishDeepSeekChat(book.id);
          }
        } catch {
          // Chat cleanup never blocks a finished chapter.
        }
        // ── Auto-advance: find next untranslated chapter ──────────
        if (autoAdvanceRef.current && !stopRef.current && mountedRef.current) {
          const currentIdx = chapters.findIndex((c) => c.id === ch.id);
          const next = chapters.slice(currentIdx + 1).find((c) => {
            const t = translations[c.id];
            return !t || t.status !== "completed";
          });
          if (next) {
            // Small delay to let React finish the current render,
            // then kick off the next translation with the explicit chapter.
            setTimeout(() => {
              if (autoAdvanceRef.current && !stopRef.current && mountedRef.current) {
                void onTranslateActive(next);
              }
            }, 300);
          } else {
            setAutoAdvance(false);
            toast.success("All chapters translated! 🎉");
          }}
      } else {
        // Replace the transient toast with a persistent in-article banner.
        // The chapter is still partially translated, so the user benefits
        // from a Retry button rather than a flash-and-disappear error.
        setTranslateError({
          chapterId: ch.id,
          message: result.error
            ? `Translation incomplete: ${result.error.slice(0, 180)}`
            : getProviderMeta(settings.activeProvider).requiresKey
              ? "Some paragraphs could not be translated. Check your API key in Settings."
              : "Some paragraphs could not be translated. Check that the DeepSeek helper is running.",
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTranslateError({
        chapterId: ch.id,
        message: `Translation failed: ${msg.slice(0, 200)}`,
      });
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        setPaused(false);
        setProgress(null);
      }}
  };

  const onPause = useCallback(() => {
    const mgr = managerRef.current;
    if (!mgr) return;
    mgr.pause();
    setPaused(true);
  }, []);

  const onResume = useCallback(() => {
    const mgr = managerRef.current;
    if (!mgr) return;
    stopRef.current = false;
    mgr.resume();
    setPaused(false);
  }, []);

  const onStop = useCallback(() => {
    stopRef.current = true;
    setAutoAdvance(false);
    // Cancel waiting requests, let the request in flight finish, and keep
    // any partial rows saved by onPartialRows.
    managerRef.current?.stop();
    setPaused(false);
    setStoppedBanner(true);
    if (stoppedTimerRef.current) clearTimeout(stoppedTimerRef.current);
    stoppedTimerRef.current = setTimeout(() => setStoppedBanner(false), 8000);
  }, []);

  const onDeleteTranslation = useCallback(async () => {
    if (!book || !activeChapter) return;
    if (busy) return;
    const emptyTr: ChapterTranslation = {
      id: `${book.id}:${activeChapter.id}`,
      bookId: book.id,
      chapterId: activeChapter.id,
      paragraphs: Array(activeChapter.paragraphs.length).fill(null),
      status: "idle",
      provider: null,
      progress: 0,
    };
    await saveTranslation(emptyTr);
    setTranslations((m) => ({ ...m, [activeChapter.id]: emptyTr }));
    notifyLibraryChanged();
    toast.success("Translation deleted.");
  }, [book, activeChapter, busy]);

  const batchProgress = useRef({ done: 0, total: 0 });

  const onBatchTranslate = async () => {
    if (!book) return;
    if (busy) return;
    const remaining = chapters.filter((c) => {
      const tr = translations[c.id];
      if (!tr) return true;
      const hasMissing = tr.paragraphs.some((p) => !p || !p.trim());
      return hasMissing || tr.status === "idle" || tr.status === "error";
    });
    if (remaining.length === 0) {
      toast("Every chapter already has a translation.", { icon: "ℹ️" });
      return;
    }
    setBusy(true);
    stopRef.current = false;
    batchProgress.current = { done: 0, total: remaining.length };
    const mgr = makeManager();
    managerRef.current = mgr;
    const latestGlossary = await loadLatestGlossary();
    let batchFailed = false;
    try {
      for (const c of remaining) {
        // Bail if the user paused OR the component has unmounted (we don't
        // want to keep burning LLM credits or setState on a dead component).
        if (stopRef.current || !mountedRef.current) break;
        setActiveId(c.id);
        const loadingTr: ChapterTranslation = {
          id: `${book.id}:${c.id}`,
          bookId: book.id,
          chapterId: c.id,
          paragraphs: Array(c.paragraphs.length).fill(null),
          status: "in_progress",
          provider: null,
          progress: 0,
        };
        setTranslations((m) => ({ ...m, [c.id]: loadingTr }));
        try {
          await saveTranslation(loadingTr);
        } catch (err) {
          // In-memory state is already set; if persistence failed we still
          // proceed. Log so the issue is at least visible.
          console.error("Failed to persist in-progress marker", err);
        }
        try {              const result = await mgr.translateChapter({
                paragraphs: c.paragraphs,
                bookId: book.id,
                chapterId: c.id,
                contextHint: `Chapter: ${c.title}. From ${book.title}.${buildBookMetaHint(book)}`,
                glossary: latestGlossary.length ? latestGlossary : undefined,
                onProgress: (p) => {
                  if (!mountedRef.current) return;
                  setProgress({ done: p.done, total: p.total, provider: p.provider, stage: p.stage });
                  setTranslations((m) => ({
                    ...m,
                    [c.id]: {
                      ...(m[c.id] ?? loadingTr),
                      progress: p.total ? p.done / p.total : 0,
                      provider: p.provider,
                      status: "in_progress",
                    },
                  }));
                },
                onPartialRows: (partialRows) => {
                  if (!mountedRef.current) return;
                  const partialTr: ChapterTranslation = {
                    id: `${book.id}:${c.id}`,
                    bookId: book.id,
                    chapterId: c.id,
                    paragraphs: partialRows.map((r, i) =>
                      r && r.trim() && r.trim() !== c.paragraphs[i].trim() ? r : null,
                    ),
                    status: "in_progress",
                    provider: null,
                    progress: partialRows.filter((r) => r !== null).length / Math.max(1, partialRows.length),
                  };
                  void saveTranslation(partialTr).catch(() => {});
                  setTranslations((m) => ({ ...m, [c.id]: partialTr }));
                },
              });
          if (!mountedRef.current) break;
          if (result.stopped) {
            const partialTr: ChapterTranslation = {
              id: `${book.id}:${c.id}`,
              bookId: book.id,
              chapterId: c.id,
              paragraphs: result.rows.map((r, i) =>
                r && r.trim() && r.trim() !== c.paragraphs[i].trim() ? r : null,
              ),
              status: "in_progress",
              startedAt: Date.now(),
              provider: result.provider,
              progress:
                result.rows.filter((r, i) => r.trim() && r.trim() !== c.paragraphs[i].trim()).length /
                Math.max(1, c.paragraphs.length),
            };
            if (partialTr.paragraphs.some(Boolean)) {
              await saveTranslation(partialTr);
              if (!mountedRef.current) break;
              setTranslations((m) => ({ ...m, [c.id]: partialTr }));
              notifyLibraryChanged();
            }
            break;
          }
          if (result.failed) batchFailed = true;
          const finalTr: ChapterTranslation = {
            id: `${book.id}:${c.id}`,
            bookId: book.id,
            chapterId: c.id,
            paragraphs: result.rows.map((r, i) =>
              r && r.trim() && r.trim() !== c.paragraphs[i].trim() ? r : null,
            ),
            status: result.failed ? "error" : "completed",
            completedAt: Date.now(),
            provider: result.provider,
            progress: result.failed ? 0.6 : 1,
            error: result.failed ? result.error ?? "Provider failures during batch translation." : undefined,
          };
          await saveTranslation(finalTr);
          if (!mountedRef.current) break;
          setTranslations((m) => ({ ...m, [c.id]: finalTr }));
          batchProgress.current.done += 1;
        } catch (err) {
          batchFailed = true;
          const msg = err instanceof Error ? err.message : String(err);
          if (!mountedRef.current) break;
          // Persist the failure so the chapter index doesn't lie about state.
          const failedTr: ChapterTranslation = {
            id: `${book.id}:${c.id}`,
            bookId: book.id,
            chapterId: c.id,
            paragraphs: Array(c.paragraphs.length).fill(null),
            status: "error",
            provider: null,
            progress: 0,
            error: msg.slice(0, 200),
          };
          try { await saveTranslation(failedTr); } catch { /* swallow */ }
          if (!mountedRef.current) break;
          setTranslations((m) => ({ ...m, [c.id]: failedTr }));
          toast.error(`Failed translating "${c.title}": ${msg.slice(0, 200)}`);
          // Also surface the failure in the persistent inline retry banner
          // so the user has a single-click "Retry chapter" instead of having
          // to navigate back to the failed chapter from a toast that will
          // already be gone by the time they're ready to retry.
          if (mountedRef.current) {
            setTranslateError({
              chapterId: c.id,
              message: `Failed translating "${c.title}": ${msg.slice(0, 200)}`,
            });
          }
          if (settings.pauseOnError) break;
        }}
      if (!stopRef.current && mountedRef.current && !batchFailed) {
        void finishDeepSeekChat(book.id);
      }
      notifyLibraryChanged();
      if (mountedRef.current) toast.success("Batch translation complete.");
    } catch (err) {
      if (mountedRef.current) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(`Batch interrupted: ${msg.slice(0, 200)}`);
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        setProgress(null);
      }}
  };

  // ── Safari Reader Mode — open blob page for native TTS + auto-advance ──
  const onOpenSafariReader = useCallback(() => {
    if (!book || chapters.length === 0) return;
    // Build chapter data: prefer translated paragraphs when available,
    // fall back to original text. Scene breaks are preserved.
    const readerChapters = chapters.map((ch) => {
      const tr = translations[ch.id];
      const paragraphs = ch.paragraphs.map((p, i) => {
        if (p === SCENE_BREAK) return p;
        const t = tr?.paragraphs[i];
        return t && t.trim() ? t : p;
      });
      return { title: ch.title, paragraphs };
    });
    const idx = Math.max(0, chapters.findIndex((c) => c.id === activeId));
    openSafariReader(book.title, readerChapters, idx);
    toast("Opening all chapters…", { icon: "📖" });
  }, [book, chapters, translations, activeId]);

  const onExport = async () => {
    if (!book) return;
    if (chapters.length === 0) return;
    const allTranslated = chapters.every((c) => {
      const tr = translations[c.id];
      return tr && tr.paragraphs.length === c.paragraphs.length && tr.paragraphs.every((x) => x && x.trim());
    });
    if (!allTranslated) {
      const ok = await askConfirm({
        title: "Export anyway?",
        description: "Not every chapter has a complete translation. Untranslated paragraphs will keep their original text.",
        actionLabel: "Export",
      });
      if (!ok) return;
    }
    const map = new Map<string, (string | null)[]>();
    for (const c of chapters) {
      const tr = translations[c.id];
      map.set(c.id, tr ? tr.paragraphs : []);
    }
    try {
      const blob = await buildTranslatedEpub({ book, chapters, translations: map });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${safeFilename(book.title)} (English).epub`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast.success("Exported translated EPUB.");
    } catch (e) {
      toast.error(`Export failed: ${e instanceof Error ? e.message : "unknown"}`);
    }
  };

  if (!book) {
    return (
      <StudioShell>
        <div className="mx-auto max-w-[900px] px-6 lg:px-10 pt-24 text-center">
          <div className="text-xl font-semibold">That volume is not in the library.</div>
          <button
            className="mt-6 h-10 px-4 inline-flex items-center gap-2 rounded-lg border border-border/50 hover:bg-muted transition-colors text-sm"
            onClick={() => navigate("/library")}
          >
            <ArrowLeft className="w-4 h-4" strokeWidth={1.25} /> Back to library
          </button>
        </div>
      </StudioShell>
    );
  }

  // Compose reader CSS custom properties on the wrapper so the prose inside
  // can pick up typography, leading, and gap without inline styles.
  const readerVarStyle = prefsToCssVars(prefs);

  return (
    <StudioShell>
      <div
        ref={readerRootRef}
        className="mx-auto max-w-[1400px] px-6 lg:px-10 pt-10 pb-20 reader-root"
        style={readerVarStyle}
      >
        {/* ── Title bar — desktop only ──────────────────────── */}
        <header className="hidden lg:flex flex-col lg:flex-row lg:items-end justify-between gap-4 sm:gap-6">
          <div>
            <button
              className="text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 transition-colors"
              onClick={() => navigate("/library")}
            >
              <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.25} /> Back to library
            </button>
            <h1 className="text-2xl sm:text-3xl lg:text-4xl mt-2 tracking-tight leading-tight font-semibold">{book.title}</h1>
            <p className="text-muted-foreground mt-1 text-sm">{book.author}</p>
            <button
              type="button"
              onClick={() => navigate(`/full-book?book=${book.id}`)}
              className="mt-2 inline-flex items-center gap-1.5 text-sm text-primary hover:underline font-medium"
            >
              <Sparkles className="w-3.5 h-3.5" strokeWidth={1.8} />
              Translate the whole book
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <ApiLender settings={settings} />
            {busy && (
              <button
                type="button"
                onClick={paused ? onResume : onPause}
                className="h-11 sm:h-10 px-3 inline-flex items-center gap-1.5 rounded-lg border border-border/50 hover:border-foreground/20 active:scale-[0.97] transition-all"
                title={paused ? "Resume translation" : "Pause translation"}
              >
                {paused ? (
                  <Play className="w-4 h-4" strokeWidth={1.25} />
                ) : (
                  <Pause className="w-4 h-4" strokeWidth={1.25} />
                )}
                <span className="text-sm hidden sm:inline">
                  {paused ? "Resume" : "Pause"}
                </span>
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={onBatchTranslate}
              className="h-11 sm:h-10 px-4 inline-flex items-center gap-2 rounded-lg bg-foreground text-background hover:bg-foreground/90 disabled:opacity-50 active:scale-[0.97] transition-all"
            >
              {busy ? (
                <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.4} />
              ) : (
                <Sparkles className="w-4 h-4" strokeWidth={1.4} />
              )}
              <span className="text-sm">
                {busy ? "Translating…" : "Translate all"}
              </span>
            </button>
            <button
              type="button"
              onClick={onExport}
              className="h-11 sm:h-10 px-4 inline-flex items-center gap-2 rounded-lg border border-border/50 hover:border-foreground/20 active:scale-[0.97] transition-all"
            >
              <Download className="w-4 h-4" strokeWidth={1.25} />
              <span className="text-sm">Export EPUB</span>
            </button>
            <button
              type="button"
              onClick={onOpenSafariReader}
              title="Open all chapters in one scrollable page"
              className="h-11 sm:h-10 px-4 inline-flex items-center gap-2 rounded-lg border border-border/50 hover:border-foreground/20 active:scale-[0.97] transition-all"
            >
              <Globe className="w-4 h-4" strokeWidth={1.25} />
              <span className="text-sm">All Chapters</span>
            </button>
            <button
              type="button"
              onClick={openHistory}
              title="View version history for this chapter"
              className="h-11 sm:h-10 px-4 inline-flex items-center gap-2 rounded-lg border border-border/50 hover:border-foreground/20 active:scale-[0.97] transition-all"
            >
              <Undo2 className="w-4 h-4" strokeWidth={1.25} />
              <span className="text-sm">History</span>
            </button>
          </div>
        </header>

        {/* ── Mobile top bar — compact, just book title ──────── */}
        <div className="md:hidden flex items-center gap-3 mb-6">
          <button
            onClick={() => navigate("/library")}
            className="shrink-0 w-9 h-9 grid place-items-center rounded-lg hover:bg-muted transition-colors"
            aria-label="Back to library"
          >
            <ArrowLeft className="w-4 h-4" strokeWidth={1.25} />
          </button>
          <div className="min-w-0">
            <h1 className="text-base leading-tight font-semibold truncate">{book.title}</h1>
            <p className="text-xs text-muted-foreground truncate">{book.author}</p>
          </div>
          {busy && (
            <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.4} />
              Translating…
            </span>
          )}
        </div>

        {/* Progress strip — desktop only */}
        <div className="hidden lg:grid mt-8 grid-cols-4 gap-4 text-sm">
          <div>
            <div className="text-xs text-muted-foreground">Chapter</div>
            <div className="mt-0.5">{`${chapters.findIndex((c) => c.id === activeId) + 1} / ${chapters.length}`}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Words translated</div>
            <div className="mt-0.5">{`${translatedWordCount.toLocaleString()} / ${totalWordCount.toLocaleString()}`}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Engine</div>
            <div className="mt-0.5">{getProviderMeta(settings.activeProvider).shortName}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Status</div>
            <div className="mt-0.5">{busy ? (progress?.stage === "reviewing" ? "Proofreading" : "Translating") : managerRef.current?.isPaused() ? "Paused" : "Ready"}</div>
          </div>
        </div>

        {/* Translate-in-progress bar */}
        {progress && (
          <div className="mt-4">
            <div className="text-sm text-muted-foreground">
              {progress.stage === "reviewing" ? "Proofreading" : "Translating"} — {progress.done} / {progress.total} paragraphs
            </div>
            <div className="mt-2 h-1 w-full bg-border overflow-hidden">
              <div
                className="h-full bg-foreground transition-all"
                style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }}
              />
            </div>
          </div>
        )}

        {busy && settings.activeProvider === "deepseek" && (
          <DeepSeekWaitNotice className="mt-4" />
        )}

        {/* Translation stopped banner */}
        {stoppedBanner && !busy && (
          <motion.div
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            className="mt-5 flex items-center justify-between gap-4 border border-border bg-muted/50 rounded-lg px-4 py-3"
          >
            <div className="flex items-center gap-3">
              <Square className="w-4 h-4 text-primary" strokeWidth={1.6} />
              <span className="text-sm text-foreground">
                Translation stopped — chapters may be partially translated.
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setStoppedBanner(false);
                if (stoppedTimerRef.current) { clearTimeout(stoppedTimerRef.current); stoppedTimerRef.current = null; }
              }}
              className="shrink-0 text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
              aria-label="Dismiss"
            >
              <span className="text-xs text-muted-foreground hover:text-foreground transition-colors">Dismiss</span>
            </button>
          </motion.div>
        )}

        {/* Keyboard shortcuts hint bar — desktop only */}
        {showShortcuts && (
          <div className="hidden lg:block mt-6">
          <div className="flex items-center gap-5 text-[11px] text-muted-foreground/50 border-b border-border/50 pb-4 overflow-x-auto">
            <span className="text-muted-foreground/70 font-medium">Shortcuts</span>
            <span className="inline-flex items-center gap-1"><Kbd>←</Kbd><Kbd>→</Kbd> or <Kbd>J</Kbd><Kbd>K</Kbd> prev/next chapter</span>
            <span className="w-px h-3 bg-border/50" />
            <span className="inline-flex items-center gap-1"><Kbd>Space</Kbd> scroll page · <Kbd>↑</Kbd><Kbd>↓</Kbd> scroll line</span>
            <span className="w-px h-3 bg-border/50" />
            <span className="inline-flex items-center gap-1"><Kbd>T</Kbd> toggle contents · <Kbd>O</Kbd> original · <Kbd>L</Kbd> layout</span>
            {activeIdx >= 0 && (
              <>
                <span className="w-px h-3 bg-border/50" />
                <span className="text-muted-foreground/50">
                  Ch {activeIdx + 1}/{chapters.length}
                </span>
              </>
            )}
            {/* Dismiss button */}
            <button
              type="button"
              onClick={toggleShortcuts}
              aria-label="Hide keyboard shortcuts"
              title="Hide shortcuts bar"
              className="ml-auto shrink-0 px-2 py-0.5 text-[10px] text-muted-foreground/30 hover:text-muted-foreground/70 transition-colors"
            >
              Hide
            </button>
          </div>
          </div>
        )}
        {/* Show-shortcuts re-entry when bar is hidden */}
        {!showShortcuts && (
          <div className="hidden lg:block mt-6">
          <button
            type="button"
            onClick={toggleShortcuts}
            className="text-[11px] text-muted-foreground/20 hover:text-muted-foreground/60 transition-colors border-b border-transparent hover:border-border/30 pb-1"
          >
            Show shortcuts
          </button>
          </div>
        )}

        {/* Main split: TOC + reader */}
        <div className="mt-8">
          {/* Persistent retry banner — replaces the old "translation failed"
              toast. Renders only when an error belongs to the *current*
              chapter; previous chapters' stale errors quietly drop off. */}
          {translateError &&
            activeChapter &&
            translateError.chapterId === activeChapter.id && (
              <motion.div
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                role="alert"
                className="mb-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 sm:gap-4 border border-destructive/30 bg-destructive/[0.07] rounded px-4 sm:px-5 py-3"
              >
                <div className="flex items-start gap-3 min-w-0">
                  <Square
                    className="w-4 h-4 text-destructive shrink-0 mt-0.5"
                    strokeWidth={1.6}
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <div className="text-sm text-destructive leading-snug">
                      {translateError.message}
                    </div>
                    <div className="text-[11px] text-muted-foreground mt-0.5">
                      Your translation is kept as-is; nothing was lost.
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0 self-end sm:self-auto">
                  <button
                    type="button"
                    onClick={() => setTranslateError(null)}
                    className="h-9 px-3 inline-flex items-center gap-1.5 border border-border hover:border-foreground/40 text-xs uppercase tracking-[0.12em] text-foreground transition-colors"
                  >
                    Dismiss
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => { setTranslateError(null); void onTranslateActive(); }}
                    className="h-9 px-3 inline-flex items-center gap-1.5 bg-foreground text-background hover:bg-foreground/90 active:scale-[0.97] transition-transform text-xs uppercase tracking-[0.12em] disabled:opacity-50"
                  >
                    <Sparkles className="w-3.5 h-3.5" strokeWidth={1.5} />
                    {busy ? "Retrying…" : "Retry chapter"}
                  </button>
                </div>
              </motion.div>
            )}
          {/* ── Desktop TOC — sidebar ──────────────────────────── */}
          <div className="hidden lg:grid grid-cols-12 gap-8">
            {prefs.showToc && (
              <aside className="col-span-3 sticky top-24 self-start">
                <div className="rounded-xl border border-border/50 overflow-hidden">
                  <div className="flex items-center justify-between px-4 py-3 border-b border-border/50">
                    <span className="text-xs text-muted-foreground font-medium">Contents</span>
                    <button
                      onClick={() => updateBookPrefs(book.id, { showToc: false })}
                      className="w-7 h-7 grid place-items-center rounded-lg hover:bg-muted transition-colors"
                      aria-label="Hide contents"
                    >
                      <PanelLeftClose className="w-3.5 h-3.5" strokeWidth={1.4} />
                    </button>
                  </div>
                  <ol className="divide-y divide-border/50 max-h-[60vh] overflow-y-auto thin-scrollbar">
                    {chapters.map((c, idx) => {
                      const tr = translations[c.id];
                      const isDone = tr?.status === "completed" && tr.paragraphs.every((p: string | null) => p && p.trim());
                      const isActive = c.id === activeId;
                      const hasError = tr?.status === "error";
                      return (
                        <li key={c.id}>
                          <button
                            onClick={() => setActiveId(c.id)}
                            className={cn(
                              "w-full text-left px-4 py-3 grid grid-cols-12 gap-3 items-center transition-colors hover:bg-muted rounded-lg",
                              isActive && "bg-foreground text-background hover:bg-foreground",
                            )}
                          >
                            <span className="col-span-1 text-xs text-muted-foreground tabular-nums">
                              {String(idx + 1).padStart(2, "0")}
                            </span>
                            <span className="col-span-9 text-sm line-clamp-2">
                              {c.title}
                            </span>
                            <span className="col-span-2 flex justify-end" aria-label={hasError ? "Translation failed" : undefined}>
                              {hasError ? (
                                <span
                                  className={cn(
                                    "inline-flex items-center justify-center w-4 h-4 rounded-full",
                                    "text-destructive border border-destructive/40",
                                    isActive ? "" : "bg-destructive/10",
                                  )}
                                  title="Translation needs attention — click to retry"
                                >
                                  <span className="text-[10px] font-semibold leading-none">!</span>
                                </span>
                              ) : isDone || (tr && tr.progress >= 1) ? (
                                <Check className="w-4 h-4" strokeWidth={1.5} />
                              ) : tr ? (
                                <span
                                  className={cn(
                                    "text-[10px]",
                                    isActive ? "opacity-80" : "text-muted-foreground",
                                  )}
                                >
                                  {(() => {
                                  const filled = Math.max(
                                    0,
                                    Math.min(10, Math.round(((tr?.progress ?? 0) * 10))),
                                  );
                                  return (
                                    <span
                                      className="text-[8px] tracking-[0.18em]"
                                      style={{ fontVariantNumeric: "tabular-nums" }}
                                      aria-label={`${Math.round(((tr?.progress ?? 0) * 100))} percent translated`}
                                      title={`${Math.round(((tr?.progress ?? 0) * 100))}% translated`}
                                    >
                                      {"●".repeat(filled) + "○".repeat(10 - filled)}
                                    </span>
                                  );
                                })()}
                                </span>
                              ) : (
                                <span className="text-[10px] opacity-50">·</span>
                              )}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                    {chapters.length === 0 && (
                      <li className="p-8 text-center text-muted-foreground text-sm">
                        No chapters loaded.
                      </li>
                    )}
                  </ol>
                </div>
              </aside>
            )}
            <section
              className={cn("pb-20", prefs.showToc ? "col-span-9" : "col-span-12")}
            >
              {activeChapter ? (
                <ChapterReader
                  chapter={activeChapter}
                  translation={activeTranslation ?? null}
                  prefs={prefs}
                  bookId={book.id}
                  onTranslate={onTranslateActive}
                  onPause={onPause}
                  onResume={onResume}
                  onStop={onStop}
                  onDeleteTranslation={onDeleteTranslation}
                  autoAdvance={autoAdvance}
                  onToggleAutoAdvance={onToggleAutoAdvance}
                  isPaused={paused}
                  editMode={editMode}
                  onToggleEditMode={() => setEditMode((v) => !v)}
                  onSaveEdits={onSaveEdits}
                  onTranslateParagraph={async (paragraphIdx) => {
                    if (!book || !activeChapter) return;
                    const tr = activeTranslation ?? makeEmptyTranslation(book.id, activeChapter.id, activeChapter.paragraphs.length);
                    const mgr = makeManager();
                    const latestGlossary = await loadLatestGlossary();
                    const res = await mgr.translateChapter({
                      paragraphs: [activeChapter.paragraphs[paragraphIdx]],
                      contextHint: `Single paragraph from "${activeChapter.title}".${buildBookMetaHint(book)}`,
                      glossary: latestGlossary.length ? latestGlossary : undefined,
                      skipCache: true,
                    });
                    const txt = res.rows[0];
                    const updated = { ...tr, paragraphs: [...tr.paragraphs], provider: res.provider };
                    updated.paragraphs[paragraphIdx] = txt && txt.trim() ? txt : activeChapter.paragraphs[paragraphIdx];
                    updated.status = res.failed ? "error" : "in_progress";
                    updated.progress = updated.paragraphs.length
                      ? updated.paragraphs.filter((p) => p && p.trim()).length / updated.paragraphs.length
                      : 1;
                    await saveTranslation(updated);
                    setTranslations((m) => ({ ...m, [activeChapter.id]: updated }));
                    notifyLibraryChanged();
                  }}
                  onResetParagraph={(idx) => {
                    if (!book || !activeChapter || !activeTranslation) return;
                    const updated = {
                      ...activeTranslation,
                      paragraphs: activeTranslation.paragraphs.map((p, i) => (i === idx ? null : p)),
                    };
                    void saveTranslation(updated);
                    setTranslations((m) => ({ ...m, [activeChapter.id]: updated }));
                  }}
                  busy={busy}
                  readAloudProps={{
                    paragraphs: readableParagraphs,
                    documentId: `${book.id}:${activeChapter.id}`,
                    hasNext: activeIdx >= 0 && activeIdx < chapters.length - 1,
                    onAdvanceNext: () => {
                      if (activeIdx < 0 || activeIdx >= chapters.length - 1) return;
                      setActiveId(chapters[activeIdx + 1].id);
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    },
                    isTranslation:
                      !!activeTranslation &&
                      activeTranslation.status === "completed",
                  controllerRef: readAloudControllerRef,
                    onParagraphChange: setSpeakingReadableIdx,
                }}
                onParaMenuOpen={openParaMenu}
                chapterIdxToReadableIdx={chapterIdxToReadableIdx}
                onParagraphJump={onParagraphJump}
                speakingParagraphIdx={speakingChapterIdx}
              />
              ) : (
                <div className="p-12 text-center">
                  <BookOpen className="w-10 h-10 mx-auto text-muted-foreground/40" strokeWidth={1} />
                  <div className="mt-4 text-xl font-semibold">Pick a chapter</div>
                  <p className="text-muted-foreground mt-2 max-w-[40ch] mx-auto text-sm">
                    Choose from the table of contents on the left.
                  </p>
                </div>
              )}
            </section>
          </div>

          {/* ── Mobile reader ────────────────────────────── */}
          <div className="lg:hidden pb-24">
            {activeChapter ? (
              <ChapterReader
                chapter={activeChapter}
                translation={activeTranslation ?? null}
                prefs={prefs}
                bookId={book.id}
                onTranslate={onTranslateActive}
                onPause={onPause}
                onResume={onResume}                  onStop={onStop}
                  onDeleteTranslation={onDeleteTranslation}
                  autoAdvance={autoAdvance}
                  onToggleAutoAdvance={onToggleAutoAdvance}
                  isPaused={paused}
                  editMode={editMode}
                  onToggleEditMode={() => setEditMode((v) => !v)}
                  onSaveEdits={onSaveEdits}
                  mobile
                  onTranslateParagraph={async () => {}}
                onResetParagraph={() => {}}
                busy={busy}
                readAloudProps={{
                  paragraphs: readableParagraphs,
                  documentId: `${book.id}:${activeChapter.id}`,
                  hasNext: activeIdx >= 0 && activeIdx < chapters.length - 1,
                  onAdvanceNext: () => {
                    if (activeIdx < 0 || activeIdx >= chapters.length - 1) return;
                    setActiveId(chapters[activeIdx + 1].id);
                    window.scrollTo({ top: 0, behavior: "smooth" });
                  },
                  isTranslation:
                    !!activeTranslation &&
                    activeTranslation.status === "completed",
                  controllerRef: readAloudControllerRef,
                    onParagraphChange: setSpeakingReadableIdx,
                }}
                onParaMenuOpen={openParaMenu}
                chapterIdxToReadableIdx={chapterIdxToReadableIdx}
                onParagraphJump={onParagraphJump}
                speakingParagraphIdx={speakingChapterIdx}
              />
            ) : (
              <div className="p-12 text-center">
                <BookOpen className="w-10 h-10 mx-auto text-muted-foreground/40" strokeWidth={1} />
                <div className="mt-4 text-xl font-semibold">Pick a chapter</div>
                <p className="text-muted-foreground mt-2 max-w-[40ch] mx-auto text-sm">
                  Tap the chapters button below.
                </p>
              </div>
            )}
          </div>

          {/* ── Mobile TOC slide-over drawer ───────────────────── */}
          <AnimatePresence>
            {tocDrawerOpen && (
              <>
                {/* Backdrop */}
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.2 }}
                  className="md:hidden fixed inset-0 z-40 bg-black/50 backdrop-blur-sm"
                  onClick={closeTocDrawer}
                />
                {/* Drawer panel */}
                <motion.aside
                  initial={{ x: "-100%" }}
                  animate={{ x: 0 }}
                  exit={{ x: "-100%" }}
                  transition={{ type: "spring", damping: 30, stiffness: 300 }}
                  className="md:hidden fixed inset-y-0 left-0 z-50 w-80 max-w-[85vw] bg-background border-r border-border shadow-xl flex flex-col"
                >
                  {/* Drawer header */}
                  <div className="flex items-center justify-between px-5 py-4 border-b border-border/50">
                    <div>
                      <span className="text-sm font-medium">
                        Table of contents
                      </span>
                      <span className="text-xs text-muted-foreground ml-2">
                        {chapters.length} chapters
                      </span>
                    </div>
                    <button
                      onClick={closeTocDrawer}
                      className="w-8 h-8 grid place-items-center rounded-lg hover:bg-muted transition-colors"
                      aria-label="Close chapters"
                    >
                      <X className="w-4 h-4" strokeWidth={1.4} />
                    </button>
                  </div>
                  {/* Chapter list */}
                  <ol className="flex-1 divide-y divide-border overflow-y-auto thin-scrollbar">
                    {chapters.map((c, idx) => {
                      const tr = translations[c.id];
                      const isDone = tr?.status === "completed" && tr.paragraphs.every((p) => p && p.trim());
                      const isActive = c.id === activeId;
                      const hasError = tr?.status === "error";
                      return (
                        <li key={c.id}>
                          <button
                            onClick={() => onSelectChapter(c.id)}
                            className={cn(
                              "w-full text-left px-4 py-3.5 grid grid-cols-12 gap-3 items-center transition-colors hover:bg-muted active:bg-muted",
                              isActive && "bg-foreground text-background hover:bg-foreground",
                            )}
                          >
                            <span className="col-span-1 text-xs text-muted-foreground tabular-nums">
                              {String(idx + 1).padStart(2, "0")}
                            </span>
                            <span className="col-span-9 text-sm line-clamp-2">
                              {c.title}
                            </span>
                            <span className="col-span-2 flex justify-end" aria-label={hasError ? "Translation failed" : undefined}>
                              {hasError ? (
                                <span
                                  className={cn(
                                    "inline-flex items-center justify-center w-4 h-4 rounded-full",
                                    "text-destructive border border-destructive/40",
                                    isActive ? "" : "bg-destructive/10",
                                  )}
                                  title="Translation needs attention — click to retry"
                                >
                                  <span className="text-[10px] font-semibold leading-none">!</span>
                                </span>
                              ) : isDone || (tr && tr.progress >= 1) ? (
                                <Check className="w-4 h-4" strokeWidth={1.5} />
                              ) : tr ? (
                                <span
                                  className={cn(
                                    "text-[10px]",
                                    isActive ? "opacity-80" : "text-muted-foreground",
                                  )}
                                >
                                  {Math.round((tr.progress ?? 0) * 100)}%
                                </span>
                              ) : (
                                <span className="text-[10px] opacity-50">·</span>
                              )}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                    {chapters.length === 0 && (
                      <li className="p-8 text-center text-muted-foreground text-sm">
                        No chapters loaded.
                      </li>
                    )}
                  </ol>
                </motion.aside>
              </>
            )}
          </AnimatePresence>

          {/* Mobile tools slide-in drawer (right side) */}
          <AnimatePresence>
            {toolsDrawerOpen && (
              <>
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.2 }}
                  className="md:hidden fixed inset-0 z-40 bg-black/50 backdrop-blur-sm"
                  onClick={closeToolsDrawer}
                />
                <motion.aside
                  initial={{ x: "100%" }}
                  animate={{ x: 0 }}
                  exit={{ x: "100%" }}
                  transition={{ type: "spring", damping: 30, stiffness: 300 }}
                  className="md:hidden fixed inset-y-0 right-0 z-50 w-80 max-w-[85vw] bg-background border-l border-border shadow-xl flex flex-col"
                >
                  <div className="flex items-center justify-between px-5 py-4 border-b border-border/50">
                    <span className="text-sm font-medium">
                      Tools
                    </span>
                    <button
                      onClick={closeToolsDrawer}
                      className="w-8 h-8 grid place-items-center rounded-lg hover:bg-muted transition-colors"
                      aria-label="Close tools"
                    >
                      <X className="w-4 h-4" strokeWidth={1.4} />
                    </button>
                  </div>
                  <div className="flex-1 overflow-y-auto thin-scrollbar px-5 py-5 space-y-7">
                    <section className="space-y-3">
                      <h3 className="text-xs text-muted-foreground font-medium">
                        Translate
                      </h3>
                      {busy ? (
                        <div className="flex flex-col gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              onStop();
                              closeToolsDrawer();
                            }}
                            className="h-10 px-3 inline-flex items-center justify-center gap-2 rounded-lg border border-destructive/30 text-destructive hover:bg-destructive/10 transition-colors text-sm"
                          >
                            <Square className="w-3.5 h-3.5" strokeWidth={1.6} />
                            <span className="text-sm">Stop translation</span>
                          </button>
                          <button
                            type="button"
                            onClick={paused ? onResume : onPause}
                            className="h-10 px-3 inline-flex items-center justify-center gap-2 rounded-lg border border-border/50 hover:border-foreground/20 transition-colors"
                          >
                            {paused ? (
                              <Play className="w-4 h-4" strokeWidth={1.25} />
                            ) : (
                              <Pause className="w-4 h-4" strokeWidth={1.25} />
                            )}
                            <span className="text-sm">{paused ? "Resume" : "Pause"}</span>
                          </button>
                        </div>
                      ) : (
                        <div className="flex flex-col gap-2">
                          <button
                            type="button"
                            onClick={onToggleAutoAdvance}
                            className={cn(
                              "h-10 px-3 inline-flex items-center justify-center gap-2 rounded-lg border transition-colors",
                              autoAdvance
                                ? "bg-foreground text-background border-foreground"
                                : "border-border hover:border-foreground/40 text-foreground",
                            )}
                            title={
                              autoAdvance
                                ? "Auto-advance is on - disable"
                                : "Auto-advance: translate next chapter after this one"
                            }
                          >
                            <Sparkles
                              className={cn("w-3.5 h-3.5", autoAdvance ? "" : "opacity-50")}
                              strokeWidth={1.4}
                            />
                            <span className="text-sm">Auto-advance: {autoAdvance ? "on" : "off"}</span>
                          </button>
                          {activeTranslation &&
                            activeTranslation.paragraphs.some((p) => p && p.trim()) && (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditMode(!editMode);
                                  closeToolsDrawer();
                                }}
                                className={cn(
                                  "h-10 px-3 w-full inline-flex items-center justify-center gap-2 rounded-lg border transition-colors text-sm",
                                  editMode
                                    ? "bg-foreground text-background border-foreground"
                                    : "border-border hover:border-foreground/40"
                                )}
                              >
                                <Pencil className="w-4 h-4" strokeWidth={1.4} />
                                <span className="text-sm">{editMode ? "Done editing" : "Edit translation"}</span>
                              </button>
                            )}
                          {activeTranslation &&
                            activeTranslation.paragraphs.some((p) => p && p.trim()) && (
                              <button
                                type="button"
                                onClick={() => {
                                  onDeleteTranslation();
                                  closeToolsDrawer();
                                }}
                                className="h-10 px-3 inline-flex items-center justify-center gap-2 rounded-lg border border-destructive/30 text-destructive hover:bg-destructive/10 transition-colors text-sm"
                              >
                                <Trash2 className="w-4 h-4" strokeWidth={1.4} />
                                <span className="text-sm">Delete translation</span>
                              </button>
                            )}
                        </div>
                      )}
                    </section>

                    <section className="space-y-3">
                      <h3 className="text-xs text-muted-foreground font-medium">
                        Navigation
                      </h3>
                      <button
                        type="button"
                        onClick={() => {
                          closeToolsDrawer();
                          void onOpenSafariReader();
                        }}
                        className="h-10 px-3 w-full inline-flex items-center justify-center gap-2 rounded-lg border border-border/50 hover:border-foreground/20 transition-colors text-sm"
                        title="Open all chapters in one scrollable page (like AO3 Entire Work)"
                      >
                        <Globe className="w-4 h-4" strokeWidth={1.4} />
                        <span className="text-sm">All Chapters</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (!book) return;
                          closeToolsDrawer();
                          navigate(`/library/${book.id}/glossary`);
                        }}
                        className="h-10 px-3 w-full inline-flex items-center justify-center gap-2 rounded-lg border border-border/50 hover:border-foreground/20 transition-colors text-sm"
                      >
                        <BookOpen className="w-4 h-4" strokeWidth={1.4} />
                        <span className="text-sm">Glossary</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (!book) return;
                          closeToolsDrawer();
                          navigate(`/library/${book.id}/characters`);
                        }}
                        className="h-10 px-3 w-full inline-flex items-center justify-center gap-2 rounded-lg border border-border/50 hover:border-foreground/20 transition-colors text-sm"
                      >
                        <Users className="w-4 h-4" strokeWidth={1.4} />
                        <span className="text-sm">Characters</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          closeToolsDrawer();
                          void openHistory();
                        }}
                        className="h-10 px-3 w-full inline-flex items-center justify-center gap-2 rounded-lg border border-border/50 hover:border-foreground/20 transition-colors text-sm"
                      >
                        <Undo2 className="w-4 h-4" strokeWidth={1.4} />
                        <span className="text-sm">History</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          closeToolsDrawer();
                          void onExport();
                        }}
                        className="h-10 px-3 w-full inline-flex items-center justify-center gap-2 rounded-lg border border-border/50 hover:border-foreground/20 transition-colors text-sm"
                      >
                        <Download className="w-4 h-4" strokeWidth={1.4} />
                        <span className="text-sm">Export EPUB</span>
                      </button>
                    </section>

                    <section className="space-y-3">
                      <h3 className="text-xs text-muted-foreground font-medium">
                        Reader
                      </h3>
                      <ReaderSettingsControls bookId={book.id} />
                    </section>
                  </div>
                </motion.aside>
              </>
            )}
          </AnimatePresence>

          {/* ── Version History drawer ──────────────────────── */}
          <AnimatePresence>
            {historyOpen && (
              <>
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.2 }}
                  className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm"
                  onClick={closeHistory}
                />
                <motion.aside
                  initial={{ x: "100%" }}
                  animate={{ x: 0 }}
                  exit={{ x: "100%" }}
                  transition={{ type: "spring", damping: 30, stiffness: 300 }}
                  className="fixed inset-y-0 right-0 z-50 w-96 max-w-[90vw] bg-background border-l border-border shadow-xl flex flex-col"
                >
                  <div className="flex items-center justify-between px-5 py-4 border-b border-border/50">
                    <span className="text-sm font-medium">Version History</span>
                    <button onClick={closeHistory} className="w-8 h-8 grid place-items-center rounded-lg hover:bg-muted transition-colors" aria-label="Close history">
                      <X className="w-4 h-4" strokeWidth={1.4} />
                    </button>
                  </div>
                  <div className="flex-1 overflow-y-auto thin-scrollbar px-5 py-5 space-y-3">
                    {historyVersions.length === 0 ? (
                      <div className="text-center text-muted-foreground text-sm py-12">
                        No previous versions yet. Versions are saved automatically when a translation is overwritten.
                      </div>
                    ) : (
                      historyVersions.slice().reverse().map((v: any, i: number) => (
                        <div key={v.id} className="border border-border rounded-lg p-4 space-y-2">
                          <div className="flex items-center justify-between">
                            <span className="text-xs text-muted-foreground">
                              {new Date(v.savedAt).toLocaleString()}
                            </span>
                            {v.label && (
                              <span className="text-[10px] px-2 py-0.5 rounded bg-muted border border-border">
                                {v.label}
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {v.paragraphs.filter((p: string | null) => p && p.trim()).length} / {v.paragraphs.length} paragraphs
                          </div>
                          <button
                            type="button"
                            onClick={() => onRestoreVersion(v)}
                            className="h-8 px-3 inline-flex items-center gap-1.5 border border-border hover:border-foreground/40 text-xs uppercase tracking-[0.12em] transition-colors"
                          >
                            <Undo2 className="w-3 h-3" strokeWidth={1.4} />
                            Restore
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </motion.aside>
              </>
            )}
          </AnimatePresence>

          {/* ── Mobile bottom nav bar ────────────────────────── */}
          <div className="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-background/95 backdrop-blur-sm border-t border-border pb-[env(safe-area-inset-bottom,0)]">
            <div className="flex items-center px-3 py-2.5 max-w-lg mx-auto gap-2">
              {/* Prev */}
              <button
                type="button"
                onClick={() => {
                  const idx = chapters.findIndex((c) => c.id === activeId);
                  if (idx > 0) { setActiveId(chapters[idx - 1].id); window.scrollTo({ top: 0, behavior: "smooth" }); }
                }}
                disabled={activeIdx <= 0}
                aria-label="Previous chapter"
                className="h-11 px-4 inline-flex items-center gap-1.5 rounded-lg border border-border hover:border-foreground/40 disabled:opacity-25 disabled:cursor-default active:scale-95 transition-all text-sm font-medium"
              >
                Prev
              </button>

              {/* Center: Listen + TOC + Tools + Translate */}
              <div className="flex-1 min-w-0 flex items-center justify-center gap-1 sm:gap-1.5">
                {activeChapter && (
                  <ReadAloud
                    paragraphs={readableParagraphs}
                    documentId={`${book.id}:${activeChapter.id}`}
                    hasNext={activeIdx >= 0 && activeIdx < chapters.length - 1}
                    onAdvanceNext={() => {
                      if (activeIdx < 0 || activeIdx >= chapters.length - 1) return;
                      setActiveId(chapters[activeIdx + 1].id);
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                    isTranslation={
                      !!activeTranslation &&
                      activeTranslation.status === "completed"
                    }
                    controllerRef={readAloudControllerRef}
                  />
                )}
                <button
                  type="button"
                  onClick={toggleTocDrawer}
                  aria-label="Table of contents"
                  className="h-9 sm:h-10 px-2.5 sm:px-4 inline-flex items-center gap-1.5 rounded-lg border border-border hover:border-foreground/40 active:scale-95 transition-all text-sm font-medium"
                >
                  <List className="w-4 h-4" strokeWidth={1.4} />
                  <span className="hidden sm:inline">Chapters</span>
                </button>
                <button
                  type="button"
                  onClick={toggleToolsDrawer}
                  aria-label="Reader tools"
                  className="h-9 sm:h-10 px-2.5 sm:px-4 inline-flex items-center gap-1.5 rounded-lg border border-border hover:border-foreground/40 active:scale-95 transition-all text-sm font-medium"
                >
                  <Settings2 className="w-4 h-4" strokeWidth={1.4} />
                  <span className="hidden sm:inline">Tools</span>
                </button>
                {/* Find-in-chapter button removed (search feature deprecated) */}

                {activeChapter && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onTranslateActive()}
                    className={cn(
                      "h-9 sm:h-10 px-2.5 sm:px-4 inline-flex items-center gap-1.5 rounded-lg font-medium text-sm active:scale-95 transition-all",
                      activeTranslation?.status === "completed"
                        ? "border border-border hover:border-foreground/40"
                        : "bg-foreground text-background hover:bg-foreground/90"
                    )}
                  >
                    {busy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.4} />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" strokeWidth={1.4} />
                    )}
                    <span className="hidden sm:inline">
                      {busy ? "…" : activeTranslation?.status === "completed" ? "Re-do" : "Translate"}
                    </span>
                  </button>
                )}
              </div>

              {/* Next */}
              <button
                type="button"
                onClick={() => {
                  const idx = chapters.findIndex((c) => c.id === activeId);
                  if (idx < chapters.length - 1) { setActiveId(chapters[idx + 1].id); window.scrollTo({ top: 0, behavior: "smooth" }); }
                }}
                disabled={activeIdx >= chapters.length - 1}
                aria-label="Next chapter"
                className="h-11 px-4 inline-flex items-center gap-1.5 rounded-lg border border-border hover:border-foreground/40 disabled:opacity-25 disabled:cursor-default active:scale-95 transition-all text-sm font-medium"
              >
                Next
              </button>
            </div>
          </div>
        </div>
      </div>
      {/* ── Floating scroll-to-top ────────────────────────── */}
      <AnimatePresence>
        {showScrollTop && (
          <motion.button
            initial={{ opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.8 }}
            transition={{ duration: 0.2 }}
            onClick={scrollToTop}
            aria-label="Scroll to top"
            className="fixed bottom-28 lg:bottom-10 right-4 lg:right-10 z-40 w-10 h-10 rounded-full border border-border bg-background/90 backdrop-blur-sm shadow-lg hover:border-foreground/40 active:scale-90 transition-all flex items-center justify-center"
          >
            <svg
              className="w-4 h-4 text-foreground"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.6}
              viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M18 15l-6-6-6 6" />
            </svg>
          </motion.button>
        )}

      {/* PARAGRAPH ACTIONS MENU — desktop anchored popover; mobile bottom-sheet.            Triggered via right-click / double-tap from any paragraph. */}
      <AnimatePresence>
        {paraMenu && (
          <>
            <motion.div
              key="para-menu-bg"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.12 }}
              onClick={closeParaMenu}
              className="fixed inset-0 z-[80] bg-foreground/15 backdrop-blur-[2px]"
            />
            <ParagraMenuSheet
              idx={paraMenu.idx}
              rect={paraMenu.rect}
              onClose={closeParaMenu}
              onRetranslate={(hint) => onParaRetranslateWithHint(paraMenu.idx, hint)}
              onReadAloud={() => {
                const ri = (chapterIdxToReadableIdx[paraMenu.idx] ?? -1);
                if (ri >= 0) onParagraphJump(ri);
              }}
              onCopy={() => {
                const txt = (activeTranslation?.paragraphs?.[paraMenu.idx] ?? "").toString();
                if (!txt.trim()) { toast.error("Nothing to copy yet."); return; }
                try {
                  void navigator.clipboard.writeText(txt).then(
                    () => toast.success("Paragraph copied."),
                    () => toast.error("Couldn't copy paragraph."),
                  );
                } catch {
                  toast.error("Couldn't copy paragraph.");
                }
              }}
            />
          </>
        )}
      </AnimatePresence>
      </AnimatePresence>
    </StudioShell>
  );
}

function ProgressCell({ label, value }: { label: string; value: string | React.ReactNode }) {
  return (
    <div className="col-span-6 lg:col-span-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-base">{value || "—"}</div>
    </div>
  );
}

function ApiLender({ settings }: { settings: ReturnType<typeof useSettings>["settings"] }) {
  return (
    <div className="flex items-center gap-2 h-10">
      <ApiStatusPill
        provider={settings.activeProvider}
        ok={null}
        rateLimited={false}
      />
    </div>
  );
}

function makeEmptyTranslation(
  bookId: string,
  chapterId: string,
  count: number,
): ChapterTranslation {
  return {
    id: `${bookId}:${chapterId}`,
    bookId,
    chapterId,
    paragraphs: Array(count).fill(null),
    status: "idle",
    provider: null,
    progress: 0,
  };
}

function countWords(s: string): number {
  if (!s) return 0;
  return s.replace(/\s+/g, " ").trim().split(/\s+/).length;
}

// ── ChapterReader (sub) ──────────────────────────────────────────────────

type ReadAloudHandlerProps = {
  paragraphs: string[];
  documentId: string;
  hasNext: boolean;
  onAdvanceNext: () => void;
  isTranslation: boolean;
  controllerRef?: React.MutableRefObject<ReadAloudController | null>;
  onParagraphChange?: (readableIdx: number) => void;
};

function ChapterReader({
  chapter,
  translation,
  prefs,
  bookId,
  onTranslate,
  onPause,
  onResume,
  onStop,
  onDeleteTranslation,
  autoAdvance,
  onToggleAutoAdvance,
  isPaused,
  editMode,
  onToggleEditMode,
  onSaveEdits,
  onTranslateParagraph,
  onResetParagraph,
  busy,
  mobile,
  readAloudProps,
  chapterIdxToReadableIdx,
  onParagraphJump,
  speakingParagraphIdx,
  onParaMenuOpen,
}: {
  chapter: Chapter;
  translation: ChapterTranslation | null;
  prefs: ReturnType<typeof useSettings>["prefsFor"] extends (id?: any) => infer R
    ? R
    : never;
  bookId: string;
  onTranslate: (chapterOverride?: Chapter) => void | Promise<void>;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onDeleteTranslation: () => void;
  autoAdvance: boolean;
  onToggleAutoAdvance: () => void;
  isPaused: boolean;
  editMode: boolean;
  onToggleEditMode: () => void;
  onSaveEdits: (chapterId: string, editedParagraphs: (string | null)[]) => void | Promise<void>;
  onTranslateParagraph: (idx: number) => void | Promise<void>;
  onResetParagraph: (idx: number) => void;
  onParaMenuOpen: (idx: number, target: HTMLElement) => void;
  busy: boolean;
  mobile?: boolean;
  readAloudProps: ReadAloudHandlerProps;
  chapterIdxToReadableIdx: number[];
  onParagraphJump: (readableIdx: number) => void;
  speakingParagraphIdx: number;
}) {
  const showOriginal = prefs.showOriginal;
  const showToc = prefs.showToc;
  const layout = prefs.layout;
  const { updateBookPrefs } = useSettings();
  const navigate = useNavigate();
  const paragraphs = chapter.paragraphs;
  const translated = translation?.paragraphs ?? Array(paragraphs.length).fill(null);

  // ── Edit mode local state ─────────────────────────────────────
  const [editedTexts, setEditedTexts] = useState<(string | null)[]>([]) as [
    (string | null)[],
    React.Dispatch<React.SetStateAction<(string | null)[]>>,
  ];
  // Initialize editedTexts from translation when entering edit mode
  useEffect(() => {
    if (editMode) setEditedTexts([...translated]);
  }, [editMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Track freshly-translated paragraphs for a brief highlight animation.
  // Only triggers when busy (streaming), not on initial load of an already-completed chapter.
  // Double-tap detection for opening paragraph menu on mobile.
  // Tracks last click timestamp per paragraph — two rapid taps (< 400ms)
  // open the paragraph actions menu instead of the read-aloud jump.
  const lastClickRef = useRef<Map<number, number>>(new Map());

  const [freshIndices, setFreshIndices] = useState<Set<number>>(new Set());
  const prevTranslatedRef = useRef<(string | null)[]>(translated);

  useEffect(() => {
    if (!busy) return;
    const newFresh = new Set<number>();
    translated.forEach((text, i) => {
      if (text && !prevTranslatedRef.current[i]) {
        newFresh.add(i);
      }
    });
    prevTranslatedRef.current = translated;
    if (newFresh.size === 0) return;
    setFreshIndices((prev) => new Set([...prev, ...newFresh]));
    const timer = setTimeout(() => {
      setFreshIndices((prev) => {
        const next = new Set(prev);
        newFresh.forEach((i) => next.delete(i));
        return next;
      });
    }, 2000);
    return () => clearTimeout(timer);
  }, [translated, busy]);

  // Stack layout: original on top, English directly below in a single
  // column. The inner divider heading remains so the user can still tell
  // where the translation begins.
  const cols = !showOriginal ? 1 : layout === "stack" ? 1 : 2;

  return (
    <article>
      <header className={cn("flex flex-col sm:flex-row items-start sm:justify-between gap-3 sm:gap-6 flex-wrap", mobile && "gap-3")}>
        <div>
          {!mobile && <div className="text-xs text-muted-foreground">Chapter</div>}
          <h2 className={cn("mt-1 tracking-tight font-semibold", mobile ? "text-lg" : "text-xl sm:text-2xl")}>{chapter.title}</h2>
          <div className="text-muted-foreground mt-1 text-sm">
            {chapter.wordCount.toLocaleString()} words ·{" "}
              {translation?.status === "completed" ? (
                <span className="inline-flex items-center gap-1">
                  <Check className="w-3.5 h-3.5" strokeWidth={1.8} />
                  Translated
                </span>
              ) : translation ? (
                `${Math.round((translation.progress ?? 0) * 100)}%`
              ) : (
                "untranslated"
              )}
            {translation?.completedAt ? (
              <span className="ml-2 text-muted-foreground/70">
                · last updated {formatRelativeTime(translation.completedAt)}
              </span>
            ) : null}
          </div>
        </div>
        {!mobile && (
          <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
          {/* Re-entry affordance when the TOC is collapsed: a single icon
              button that brings the chapter list back. Always rendered so
              the user can toggle without hunting through menus. */}
          {!showToc && (
            <button
              type="button"
              onClick={() => updateBookPrefs(bookId, { showToc: true })}
              aria-label="Show table of contents"
              title="Show table of contents"
              className="h-10 sm:h-10 px-2.5 sm:px-3 inline-flex items-center gap-1.5 sm:gap-2 border border-border hover:border-foreground/40 active:scale-[0.97] transition-all"
            >
              <PanelLeftOpen className="w-4 h-4" strokeWidth={1.4} />
              <span className="hidden xs:inline text-sm">Contents</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => navigate(`/library/${bookId}/glossary`)}
            className="h-10 sm:h-10 px-2.5 sm:px-3 inline-flex items-center gap-1.5 sm:gap-2 border border-border hover:border-foreground/40 active:scale-[0.97] transition-all"
          >
            <BookOpen className="w-4 h-4" strokeWidth={1.4} />
            <span className="hidden xs:inline text-sm">Glossary</span>
          </button>
          <button
            type="button"
            onClick={() => navigate(`/library/${bookId}/characters`)}
            className="h-10 sm:h-10 px-2.5 sm:px-3 inline-flex items-center gap-1.5 sm:gap-2 border border-border hover:border-foreground/40 active:scale-[0.97] transition-all"
          >
            <Users className="w-4 h-4" strokeWidth={1.4} />
            <span className="hidden xs:inline text-sm">Characters</span>
          </button>
          <ReaderSettingsMenu bookId={bookId} />
          <ReadAloud {...readAloudProps} />
          {busy ? (
            <>
              <button
                type="button"
                onClick={onStop}
                className="h-10 px-3 inline-flex items-center gap-2 rounded-lg border border-destructive/50 text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
              >
                <Square className="w-3.5 h-3.5" strokeWidth={1.6} />
                <span className="text-sm">Stop</span>
              </button>
              {isPaused ? (
                <button
                  type="button"
                  onClick={onResume}
                  className="h-10 px-3 inline-flex items-center gap-2 border border-border hover:border-foreground/40 transition-colors cursor-pointer"
                >
                  <Play className="w-4 h-4" strokeWidth={1.4} />
                  <span className="text-sm">Resume</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onPause}
                  className="h-10 px-3 inline-flex items-center gap-2 border border-border hover:border-foreground/40 transition-colors cursor-pointer"
                >
                  <Pause className="w-4 h-4" strokeWidth={1.4} />
                  <span className="text-sm">Pause</span>
                </button>
              )}
              <span className="inline-flex items-center gap-2 text-xs text-muted-foreground px-1">
                <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.4} />
                Translating…
              </span>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => onTranslate()}
                className="h-11 sm:h-10 px-4 inline-flex items-center gap-2 bg-foreground text-background hover:bg-foreground/90 disabled:opacity-50 cursor-pointer active:scale-[0.97] transition-transform"
              >
                <Sparkles className="w-4 h-4" strokeWidth={1.4} />
                <span className="text-sm">
                  {translation?.status === "completed" ? "Re-translate" : "Translate chapter"}
                </span>
              </button>
              <button
                type="button"
                onClick={onToggleAutoAdvance}
                className={cn(
                  "h-10 px-3 inline-flex items-center gap-1.5 border transition-colors cursor-pointer",
                  autoAdvance
                    ? "bg-foreground text-background border-foreground"
                    : "border-border hover:border-foreground/40"
                )}
                title={autoAdvance ? "Auto-advance is on — disable" : "Auto-advance: translate next chapter after this one"}
              >
                <Sparkles className={cn("w-3.5 h-3.5", autoAdvance ? "" : "opacity-50")} strokeWidth={1.4} />
                <span className="text-sm">Auto</span>
              </button>
              <button
                type="button"
                onClick={onToggleEditMode}
                className={cn(
                  "h-10 px-3 inline-flex items-center gap-2 border transition-colors cursor-pointer",
                  editMode
                    ? "bg-foreground text-background border-foreground"
                    : "border-border hover:border-foreground/40"
                )}
                title={editMode ? "Exit edit mode" : "Edit translation text manually"}
              >
                <Pencil className="w-3.5 h-3.5" strokeWidth={1.4} />
                <span className="text-sm">Edit</span>
              </button>
              {editMode && (
                <button
                  type="button"
                  onClick={() => {
                    onSaveEdits(chapter.id, editedTexts);
                    toast.success("Translation saved.");
                  }}
                  className="h-10 px-3 inline-flex items-center gap-1.5 rounded-lg bg-foreground text-background hover:bg-foreground/90 active:scale-[0.97] transition-all cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span className="text-sm">Save</span>
                </button>
              )}
              {translation && translation.paragraphs.some((p) => p && p.trim()) && (
                <button
                  type="button"
                  onClick={onDeleteTranslation}
                  className="h-10 px-3 inline-flex items-center gap-2 rounded-lg border border-destructive/30 text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
                  title="Delete this chapter's translation"
                >
                  <Trash2 className="w-4 h-4" strokeWidth={1.4} />
                  <span className="text-sm">Delete</span>
                </button>
              )}
            </>
          )}
        </div>
        )}
      </header>

      {/* Column headings — once per chapter, not per paragraph. */}
      <div
        className={cn(
          "mt-10 mb-6 grid gap-4 lg:gap-6 border-b border-border pb-3",
          cols === 1 ? "grid-cols-1" : "lg:grid-cols-2",
        )}
      >
        {showOriginal && layout === "split" && (
          <div className="text-xs text-muted-foreground">Original</div>
        )}
        {showOriginal && layout === "stack" && (
          <>
            <div className="text-xs text-muted-foreground">Original</div>
            <div className="text-xs text-muted-foreground">English</div>
          </>
        )}
        {!showOriginal && (
          <div className="text-xs text-muted-foreground">English</div>
        )}
      </div>

      {/* Paragraphs flow as continuous prose, separated only by typographic
          spacing (`.reader-gap > * + *`) — no internal borders or card
          chrome. The left rule on each paragraph block keeps Original and
          English visually distinct when shown side-by-side. */}
      <div className="reader-gap">
        {paragraphs.map((p, idx) => {
          const t = translated[idx];

          // Scene break separator — render an ornamental divider
          // instead of a regular paragraph pair.
          if (p === SCENE_BREAK) {
            return (
              <div key={idx} className="scene-break" aria-hidden="true">
                <span className="scene-break__ornament">* * *</span>
              </div>
            );
          }

          if (showOriginal && layout === "stack") {
            // Stacked layout: original line, then English line below it.
            return (
              <motion.div
                key={idx}
                layout
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.22, delay: Math.min(idx, 6) * 0.02 }}
              >
                <div className="group flex items-start gap-1">
                  <p
                    className={`reader-prose-text text-foreground/80 py-3 px-1 -mx-1 rounded transition-colors duration-1000 cursor-pointer hover:bg-foreground/5 flex-1 ${speakingParagraphIdx === idx ? "ring-1 ring-inset ring-foreground/20 bg-foreground/[0.04] shadow-sm" : ""}`}
onClick={(e) => {
                      const now = Date.now();
                      const last = lastClickRef.current.get(idx) ?? 0;
                      lastClickRef.current.set(idx, now);
                      if (now - last < 400) {
                        onParaMenuOpen(idx, e.currentTarget);
                        return;
                      }
                      const ri = chapterIdxToReadableIdx[idx];
                      if (ri >= 0) onParagraphJump(ri);
                    }}
                    onContextMenu={(e) => {
                  e.preventDefault();
                  onParaMenuOpen(idx, e.currentTarget);
                }}
                    title="Double-tap to retranslate · Tap to read aloud"
                  >
                    {p}
                  </p>
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); onTranslateParagraph(idx); }}
                    className="shrink-0 mt-3 p-1.5 opacity-60 md:opacity-0 md:group-hover:opacity-60 hover:!opacity-100 text-muted-foreground hover:text-foreground transition-all rounded active:bg-foreground/10"
                    title="Re-translate this paragraph"
                  >
                    <Undo2 className="w-3.5 h-3.5" strokeWidth={1.8} />
                  </button>
                </div>
                <div className="mt-3">
                  {editMode && t && t.trim() ? (
                    <textarea
                      className={`reader-prose-text text-foreground/85 py-3 px-2 -mx-1 rounded border border-border bg-transparent w-full resize-y min-h-[70px] focus:outline-none focus:ring-1 focus:ring-foreground/30`}
                      value={editedTexts[idx] || ""}
                      onChange={(e) => {
                        const next = [...editedTexts];
                        next[idx] = e.target.value;
                        setEditedTexts(next);
                      }}
                    />
                  ) : (
                    <p className={cn(
                    `reader-prose-text text-foreground/85 py-3 px-1 -mx-1 rounded transition-colors duration-1000 cursor-pointer hover:bg-foreground/5 ${freshIndices.has(idx) ? "bg-foreground/10" : "bg-transparent"} ${speakingParagraphIdx === idx ? "ring-1 ring-inset ring-foreground/20 bg-foreground/[0.04] shadow-sm" : ""}`,
                    freshIndices.has(idx) ? "bg-foreground/10" : "bg-transparent",
                  )}
onClick={(e) => {
                      const now = Date.now();
                      const last = lastClickRef.current.get(idx) ?? 0;
                      lastClickRef.current.set(idx, now);
                      if (now - last < 400) {
                        onParaMenuOpen(idx, e.currentTarget);
                        return;
                      }
                      const ri = chapterIdxToReadableIdx[idx];
                      if (ri >= 0) onParagraphJump(ri);
                    }}
                    onContextMenu={(e) => {
                  e.preventDefault();
                  onParaMenuOpen(idx, e.currentTarget);
                }}
                    title="Double-tap to retranslate · Tap to read aloud"
                  >
                    {t && t.trim() ? t : (
                      <span className="text-muted-foreground/70 italic">{busy ? "Translating…" : ""}</span>
                    )}
                  </p>
                  )}
                </div>
              </motion.div>
            );
          }
          // Default: side-by-side split (or translation-only when !showOriginal).
          return (
            <motion.div
              key={idx}
              layout
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.22, delay: Math.min(idx, 6) * 0.02 }}
              className={cn(
                "grid gap-5 lg:gap-8 items-start",
                showOriginal ? "lg:grid-cols-2" : "lg:grid-cols-1",
              )}
            >
              {showOriginal && (
                <div className="group flex items-start gap-1">
                  <p
                    className={`reader-prose-text text-foreground/80 py-3 cursor-pointer hover:bg-foreground/5 px-1 -mx-1 rounded transition-colors duration-1000 flex-1 ${speakingParagraphIdx === idx ? "ring-1 ring-inset ring-foreground/20 bg-foreground/[0.04] shadow-sm" : ""}`}
onClick={(e) => {
                      const now = Date.now();
                      const last = lastClickRef.current.get(idx) ?? 0;
                      lastClickRef.current.set(idx, now);
                      if (now - last < 400) {
                        onParaMenuOpen(idx, e.currentTarget);
                        return;
                      }
                      const ri = chapterIdxToReadableIdx[idx];
                      if (ri >= 0) onParagraphJump(ri);
                    }}
                    onContextMenu={(e) => {
                  e.preventDefault();
                  onParaMenuOpen(idx, e.currentTarget);
                }}
                    title="Double-tap to retranslate · Tap to read aloud"
                  >
                    {p}
                  </p>
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); onTranslateParagraph(idx); }}
                    className="shrink-0 mt-3 p-1.5 opacity-60 md:opacity-0 md:group-hover:opacity-60 hover:!opacity-100 text-muted-foreground hover:text-foreground transition-all rounded active:bg-foreground/10"
                    title="Re-translate this paragraph"
                  >
                    <Undo2 className="w-3.5 h-3.5" strokeWidth={1.8} />
                  </button>
                </div>
              )}
              {editMode && t && t.trim() ? (
                <textarea
                  className={`reader-prose-text text-foreground/85 py-3 px-2 -mx-1 rounded border border-border bg-transparent w-full resize-y min-h-[70px] focus:outline-none focus:ring-1 focus:ring-foreground/30`}
                  value={editedTexts[idx] || ""}
                  onChange={(e) => {
                    const next = [...editedTexts];
                    next[idx] = e.target.value;
                    setEditedTexts(next);
                  }}
                />
              ) : (
                <p className={`reader-prose-text text-foreground/85 py-3 px-1 -mx-1 rounded transition-colors duration-1000 cursor-pointer hover:bg-foreground/5 ${freshIndices.has(idx) ? "bg-foreground/10" : "bg-transparent"} ${speakingParagraphIdx === idx ? "ring-1 ring-inset ring-foreground/20 bg-foreground/[0.04] shadow-sm" : ""}`}
                onClick={(e) => {
                  const now = Date.now();
                  const last = lastClickRef.current.get(idx) ?? 0;
                  lastClickRef.current.set(idx, now);
                  if (now - last < 400) {
                    onParaMenuOpen(idx, e.currentTarget);
                    return;
                  }
                  const ri = chapterIdxToReadableIdx[idx];
                  if (ri >= 0) onParagraphJump(ri);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onParaMenuOpen(idx, e.currentTarget);
                }}
                title="Double-tap to retranslate · Tap to read aloud"
              >
                {t && t.trim() ? t : (
                  <span className="text-muted-foreground/70 italic">{busy ? "Translating…" : ""}</span>
                )}
              </p>
              )}
            </motion.div>
          );
        })}
      </div>

    </article>
  );
}


function ParagraMenuSheet({
  idx,
  rect,
  onClose,
  onRetranslate,
  onReadAloud,
  onCopy,
}: {
  idx: number;
  rect: DOMRect | null;
  onClose: () => void;
  onRetranslate: (hint?: string) => void | Promise<void>;
  onReadAloud: () => void;
  onCopy: () => void;
}) {
  const [customHint, setCustomHint] = useState("");

  // Anchored position above the clicked paragraph on desktop. Fall back to
  // top-center if the rect is missing (e.g. open via keyboard).
  const desktopPos: React.CSSProperties | undefined =
    rect && typeof window !== "undefined" && window.innerWidth >= 768
      ? {
          top: Math.max(8, rect.top - 8),
          left: Math.max(
            8,
            Math.min(
              (typeof window !== "undefined" ? window.innerWidth : 1024) - 320,
              rect.left + rect.width / 2 - 150,
            ),
          ),
        }
      : undefined;

  const presets: { label: string; hint?: string; key: string }[] = [
    { key: "fight", label: "Fight", hint: "Treat this paragraph as an action / combat scene." },
    { key: "dialogue", label: "Dialogue", hint: "Treat this paragraph as spoken dialogue between characters." },
    { key: "letter", label: "Letter", hint: "Treat this paragraph as a written letter or note." },
    { key: "formal", label: "Formal", hint: "Use a formal, archaic register." },
    { key: "casual", label: "Casual", hint: "Use a casual, colloquial register." },
    { key: "slang", label: "Slang", hint: "Treat this paragraph as informal slang or street talk. Use equivalent contemporary English vernacular — curse words should sound like real curse words, idioms should land as actual idioms, not formal paraphrases. Avoid stiff or academic English here." },
    { key: "r18", label: "R18", hint: "Treat this paragraph as explicit 18+ adult content. Translate faithfully: do not soften, censor, or euphemize. Preserve sexual content, crude language, anatomical references, and explicit descriptions as they appear in the source — only translate the words, do not rewrite for sensitivity. Do not add disclaimers, brackets, or '[mature]' tags around the text." },
    { key: "poetic", label: "Poetic", hint: "Treat this paragraph as literary prose or a poem — preserve rhythm, imagery, and figurative language instead of literal translation." },
  ];

  return (
    <motion.div
      role="dialog"
      aria-label="Paragraph actions"
      data-para-menu="raynets-para-menu"
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 12 }}
      transition={{ duration: 0.18, ease: [0.2, 0.65, 0.3, 0.9] }}
      style={{
        position: "fixed",
        ...(desktopPos ?? {}),
      }}
      onClick={(e) => e.stopPropagation()}
      className={
        "z-[81] bg-background border border-border shadow-2xl " +
        // Mobile bottom sheet
        "max-md:inset-x-3 max-md:bottom-3 max-md:left-3 max-md:right-3 max-md:top-auto " +
        // Desktop popover, sized fixed-width
        "md:w-[300px] md:rounded-lg " +
        "max-md:rounded-2xl max-md:p-4 md:p-2"
      }
    >
      <div className="px-2 pt-1.5 pb-1 text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
        Paragraph · #{idx + 1}
      </div>
      <button
        type="button"
        onClick={() => { void onRetranslate(); onClose(); }}
        className="w-full text-left px-4 py-3 md:px-3 md:py-2 hover:bg-muted text-sm flex items-center gap-2.5 rounded"
      >
        <Undo2 className="w-3.5 h-3.5" strokeWidth={1.6} />
        <span>Re-translate this paragraph</span>
      </button>
      <button
        type="button"
        onClick={() => { onReadAloud(); onClose(); }}
        className="w-full text-left px-4 py-3 md:px-3 md:py-2 hover:bg-muted text-sm flex items-center gap-2.5 rounded"
      >
        <Play className="w-3.5 h-3.5" strokeWidth={1.6} />
        <span>Read aloud from here</span>
      </button>
      <button
        type="button"
        onClick={() => { onCopy(); onClose(); }}
        className="w-full text-left px-4 py-3 md:px-3 md:py-2 hover:bg-muted text-sm flex items-center gap-2.5 rounded"
      >
        <Copy className="w-3.5 h-3.5" strokeWidth={1.6} />
        <span>Copy paragraph</span>
      </button>
      <div className="border-t border-border my-1.5" />
      <div className="px-2 pt-0.5 pb-1.5 text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
        Re-translate with hint
      </div>
      <div className="grid grid-cols-2 gap-1.5 px-1 md:grid-cols-3 md:gap-1.5 md:px-1">
        {presets.map((p) => (
          <button
            key={p.key}
            type="button"
            onClick={() => { void onRetranslate(p.hint); onClose(); }}
            className="min-w-0 truncate px-2.5 py-2 text-xs hover:bg-muted rounded border border-border/60 md:px-2 md:py-1.5"
            title={p.hint}
          >
            {p.label}
          </button>
        ))}
      </div>
      <div className="px-1.5 pt-2 pb-1">
        <input
          type="text"
          value={customHint}
          onChange={(e) => setCustomHint(e.target.value)}
          placeholder="Custom hint (e.g. flashback, song lyric)…"
          className="w-full px-3 py-3 text-sm bg-transparent border border-border/60 rounded placeholder:text-muted-foreground outline-none focus:border-foreground/40 md:px-2 md:py-1.5 md:text-xs"
          onKeyDown={(e) => {
            if (e.key === "Enter" && customHint.trim()) {
              e.preventDefault();
              void onRetranslate(customHint);
              onClose();
              setCustomHint("");
            }
          }}
        />
        <button
          type="button"
          disabled={!customHint.trim()}
          onClick={() => {
            if (customHint.trim()) {
              void onRetranslate(customHint);
              onClose();
              setCustomHint("");
            }
          }}
          className="mt-1.5 w-full px-3 py-3 text-sm rounded border border-border/60 disabled:opacity-40 hover:bg-muted md:px-2 md:py-1.5 md:text-xs"
        >
          Use custom hint
        </button>
      </div>
    </motion.div>
  );
}
