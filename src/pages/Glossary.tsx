// Glossary — per-book reference of characters, locations, slang, and deep
// words extracted by the AI (editable by the user). This glossary feeds
// back into future translations so the LLM remembers names and terms.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  ArrowLeft,
  Plus,
  Sparkles,
  Loader2,
  Trash2,
  Check,
  X,
  BookOpen,
  Pencil,
  Search,
  CopyMinus,
  Globe,
  Pause,
  Play,
  Tag,
} from "lucide-react";
import { useNavigate, useParams } from "react-router";
import { StudioShell } from "@/components/StudioShell";
import { DeepSeekWaitNotice } from "@/components/DeepSeekWaitNotice";
import { useLibrary } from "@/hooks/use-library";
import { useSettings } from "@/hooks/use-settings";
import { listChapters, listGlossaryEntries, putGlossaryEntry, deleteGlossaryEntry, onDataChanged } from "@/lib/db";
import { awaitAutoCharacterScan, stopAutoCharacterScan } from "@/lib/auto-glossary";
import { beginForegroundApiWork, endForegroundApiWork } from "@/lib/api-busy";
import type { GlossaryEntry } from "@/lib/types";
import {
  GLOSSARY_CATEGORIES as CATEGORIES,
  GLOSSARY_CATEGORY_LABELS as CATEGORY_LABELS,
  entryTags,
  formatTags,
  glossaryTagLabel,
  normalizeTagList,
  parseTagInput,
  termKey,
} from "@/lib/glossary";
import { getActiveEngine } from "@/lib/translators/types";
import { isDeepSeekWaitAbort } from "@/lib/translators/deepseek-gate";
import { toast } from "sonner";
import { uid } from "@/lib/util";
import { cn } from "@/lib/utils";

// ── Extraction prompt ───────────────────────────────────────────────────
// Sent to the LLM alongside the full novel text. The LLM must return a raw
// JSON array — no fences, no commentary. Any deviation fails parsing.
const EXTRACTION_PROMPT = [
  "You are a Chinese literary analyst. Extract an exhaustive glossary from the provided novel text. Go paragraph by paragraph, extracting EVERY character name, family title, location, difficult word, and slang term. Do not skip any.",
  "",
  "Output STRICTLY a raw JSON array of objects, with NO markdown code fences, NO commentary, and NO markdown wrapping.",
  "",
  "Each object must have these exact fields:",
  '- "term": original Chinese text',
  '- "translation": English meaning',
  '- "category": strictly "character", "location", "word", or "slang"',
  '- "gender": strictly "F" (female), "M" (male), "N" (neutral/ambiguous), or null (for non-character entries). Base character gender on name patterns (芳→F, 强→M), titles (奶奶→F, 叔叔→M), honorifics, and contextual clues.',
  '- "tags": array of short lowercase English labels such as "sect", "technique", "title", "item", "creature", "organization", "family", or "nickname". Use [] when none apply. Do not repeat the category as a tag.',
  '- "notes": brief context in English (one sentence)',
  "",
  'Example: [{"term":"周娇娇","translation":"Zhou Jiaojiao","category":"character","gender":"F","tags":["protagonist"],"notes":"Protagonist"},{"term":"青云宗","translation":"Azure Cloud Sect","category":"location","gender":null,"tags":["sect","organization"],"notes":"The sect where the story begins"}]',
].join("\n");

// DeepSeek runs through the user's web account, so its glossary request reads
// like a note from a translator instead of a scripted prompt.
const DEEPSEEK_EXTRACTION_PROMPT = [
  "Hi! I'm translating a Chinese novel into English and putting together a glossary first.",
  "Could you read the passage below and list every character name, family title, place name, difficult word and slang term it uses? Please go through it paragraph by paragraph and don't skip anything.",
  "",
  "Please answer with a plain JSON array only — no markdown code fences and nothing before or after it. Each item should be an object with these fields:",
  "- term: the original Chinese text",
  "- translation: the English meaning",
  '- category: "character", "location", "word" or "slang"',
  '- gender: "F", "M", "N" or null for things that are not people. For characters, judge from name patterns (芳 is usually female, 强 usually male), titles (奶奶, 叔叔) and the context.',
  '- tags: short lowercase English labels such as "sect", "technique", "title", "item", "creature", "organization", "family" or "nickname"; use [] when none apply, and don\'t repeat the category as a tag',
  "- notes: one short English sentence about who or what it is",
  "",
  'For example: [{"term":"周娇娇","translation":"Zhou Jiaojiao","category":"character","gender":"F","tags":["protagonist"],"notes":"Protagonist"},{"term":"青云宗","translation":"Azure Cloud Sect","category":"location","gender":null,"tags":["sect","organization"],"notes":"The sect where the story begins"}]',
].join("\n");

// ── Helpers ───────────────────────────────────────────────────────────

function formatEta(remaining: number, avgChunkMs: number): string {
  if (remaining <= 0) return "done";
  const totalSec = Math.ceil((remaining * avgChunkMs) / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function isRefEntry(entry: GlossaryEntry): boolean {
  return entry.bookId === "ref:global";
}

const GENDERS: Array<NonNullable<GlossaryEntry["gender"]>> = ["F", "M", "N"];
const GENDER_LABEL: Record<string, string> = {
  F: "Female",
  M: "Male",
  N: "Neutral",
};

type GlossaryDraft = {
  term: string;
  translation: string;
  category: GlossaryEntry["category"];
  gender: GlossaryEntry["gender"];
  notes: string;
  tags: string;
};

const EMPTY_DRAFT: GlossaryDraft = {
  term: "",
  translation: "",
  category: "character",
  gender: null,
  notes: "",
  tags: "",
};

function TagBadge({ tag, primary }: { tag: string; primary?: boolean }) {
  return (
    <span
      className={cn(
        "inline-block text-[10px] uppercase tracking-[0.16em] px-2 py-0.5 border",
        primary
          ? "border-foreground/25 text-foreground/80 bg-foreground/[0.04]"
          : "border-border text-muted-foreground",
      )}
    >
      {glossaryTagLabel(tag)}
    </span>
  );
}

export default function Glossary() {
  const { bookId } = useParams<{ bookId: string }>();
  const { books } = useLibrary();
  const { settings } = useSettings();
  const navigate = useNavigate();
  const engine = getActiveEngine(settings);
  const engineModel = engine.client.normalizeModel(engine.cfg?.model);

  const book = useMemo(
    () => books.find((b) => b.id === bookId),
    [books, bookId],
  );

  const [entries, setEntries] = useState<GlossaryEntry[]>([]);
  const [extracting, setExtracting] = useState(false);
  const [extractPaused, setExtractPaused] = useState(false);
  const pauseRef = useRef(false);
  const [extractProgress, setExtractProgress] = useState<{ done: number; total: number; avgChunkMs: number } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [scope, setScope] = useState<"all" | "book">("all");

  // Draft state for new & edited rows.
  const [draft, setDraft] = useState<GlossaryDraft>(EMPTY_DRAFT);

  // ── Load entries ─────────────────────────────────────────────────────

  const reloadEntries = useCallback(async () => {
    if (!bookId) return;
    const list = await listGlossaryEntries(bookId);
    setEntries(list);
  }, [bookId]);

  useEffect(() => {
    reloadEntries();
    // Reconnect to a running extraction that survived page navigation.
    const win = window as unknown as { __glossaryExtraction?: boolean };
    if (win.__glossaryExtraction) {
      setExtracting(true);
    }
  }, [reloadEntries]);

  // Show entries from other writers (the automatic character scan after
  // import, another tab, or cloud sync) without a manual reload.
  useEffect(() => {
    if (!bookId) return;
    let active = true;
    let timer: number | null = null;
    const off = onDataChanged((store) => {
      if (store !== "glossary") return;
      if ((window as unknown as { __glossaryExtraction?: boolean }).__glossaryExtraction) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void listGlossaryEntries(bookId)
          .then((list) => {
            if (active) setEntries(list);
          })
          .catch(() => undefined);
      }, 200);
    });
    return () => {
      active = false;
      if (timer !== null) window.clearTimeout(timer);
      off();
    };
  }, [bookId]);

  // ── Start editing a row ──────────────────────────────────────────────

  const startEdit = (e: GlossaryEntry) => {
    setEditingId(e.id);
    setDraft({
      term: e.term,
      translation: e.translation,
      category: e.category,
      gender: e.gender,
      notes: e.notes,
      tags: formatTags(e.tags),
    });
  };

  const cancelEdit = () => {
    setEditingId(null);
    resetDraft();
  };

  const resetDraft = () => {
    setDraft(EMPTY_DRAFT);
  };

  // ── Save edited row ──────────────────────────────────────────────────

  const saveEdit = async (id: string) => {
    const entry = entries.find((e) => e.id === id);
    if (!entry) return;
    if (!draft.term.trim() || !draft.translation.trim()) {
      toast.error("Term and translation are required.");
      return;
    }
    const updated: GlossaryEntry = {
      ...entry,
      term: draft.term.trim(),
      translation: draft.translation.trim(),
      category: draft.category,
      gender: draft.gender,
      tags: parseTagInput(draft.tags).filter((tag) => tag !== draft.category),
      notes: draft.notes.trim(),
      updatedAt: Date.now(),
    };
    await putGlossaryEntry(updated);
    setEntries((prev) => prev.map((e) => (e.id === id ? updated : e)));
    setEditingId(null);
    resetDraft();
  };

  // ── Delete a row ─────────────────────────────────────────────────────

  const deleteEntry = async (id: string) => {
    await deleteGlossaryEntry(id);
    setEntries((prev) => prev.filter((e) => e.id !== id));
    toast("Entry deleted.");
  };

  // ── Remove duplicates ──────────────────────────────────────────────

  const removeDuplicates = async () => {
    if (!bookId) return;
    // Group by term (case-insensitive, trimmed). For each group with >1
    // entries, keep the best one and delete the rest.
    const groups = new Map<string, GlossaryEntry[]>();
    for (const e of entries) {
      const key = e.term.trim().toLowerCase();
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(e);
    }

    const toDelete: string[] = [];
    const tagUpdates: GlossaryEntry[] = [];

    for (const [, group] of groups) {
      if (group.length <= 1) continue;
      // Score each entry: prefer ones with notes, tags, gender, longer translation, newer.
      const score = (e: GlossaryEntry) =>
        (e.notes.trim() ? 3 : 0) +
        (e.tags?.length ? 1 : 0) +
        (e.gender ? 2 : 0) +
        Math.min(e.translation.length, 30) +
        (e.updatedAt / 1e12);
      group.sort((a, b) => score(b) - score(a));
      // Keep the first (best), merge every extra tag into it, delete the rest.
      const keep = group[0];
      const mergedTags = new Set<string>();
      for (const e of group) for (const tag of e.tags ?? []) mergedTags.add(tag);
      mergedTags.delete(keep.category);
      const merged = [...mergedTags];
      if (merged.join("|") !== (keep.tags ?? []).join("|")) {
        tagUpdates.push({ ...keep, tags: merged, updatedAt: Date.now() });
      }
      for (let i = 1; i < group.length; i++) {
        toDelete.push(group[i].id);
      }
    }

    if (toDelete.length === 0 && tagUpdates.length === 0) {
      toast.message("No duplicates found.");
      return;
    }

    // Persist deletions and merged tags, then update state.
    await Promise.all([
      ...toDelete.map((id) => deleteGlossaryEntry(id)),
      ...tagUpdates.map((entry) => putGlossaryEntry(entry)),
    ]);
    const deleted = new Set(toDelete);
    const updatedById = new Map(tagUpdates.map((entry) => [entry.id, entry]));
    setEntries((prev) =>
      prev.filter((e) => !deleted.has(e.id)).map((e) => updatedById.get(e.id) ?? e),
    );
    if (toDelete.length > 0) {
      toast.success(`Removed ${toDelete.length} duplicate${toDelete.length > 1 ? "s" : ""}.`);
    } else {
      toast.success("Merged duplicate tags.");
    }
  };

  // ── Add a new row ────────────────────────────────────────────────────

  const addEntry = async () => {
    if (!bookId) return;
    if (!draft.term.trim() || !draft.translation.trim()) {
      toast.error("Term and translation are required.");
      return;
    }
    const entry: GlossaryEntry = {
      id: `${bookId}:${uid()}`,
      bookId,
      term: draft.term.trim(),
      translation: draft.translation.trim(),
      category: draft.category,
      gender: draft.gender,
      tags: parseTagInput(draft.tags).filter((tag) => tag !== draft.category),
      notes: draft.notes.trim(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await putGlossaryEntry(entry);
    setEntries((prev) => [entry, ...prev]);
    setShowAddForm(false);
    resetDraft();
  };

  // ── Extract from EPUB (chunked + resumable) ─────────────────────────

  const CHUNK_CHARS = settings.glossaryChunkSize ?? 4000;
  const CHUNK_DELAY_MS = settings.glossaryChunkDelayMs ?? 3000;
  const EXTRACT_STATE_KEY = `raynets.glossary-extract.${bookId}`;

  interface ExtractCheckpoint {
    bookId: string;
    providerId: string;
    model: string;
    totalChunks: number;
    completedChunks: number[]; // indices of successfully processed chunks
    seenTerms: string[];
    totalSaved: number;
    chunkErrors: number;
    startedAt: number;
  }

  const loadCheckpoint = (): ExtractCheckpoint | null => {
    try {
      const raw = localStorage.getItem(EXTRACT_STATE_KEY);
      if (!raw) return null;
      const cp = JSON.parse(raw) as ExtractCheckpoint;
      if (cp.bookId !== bookId) return null;
      // Do not resume chunks that another engine or model produced.
      if (cp.providerId !== engine.id || cp.model !== engineModel) return null;
      return cp;
    } catch {
      return null;
    }
  };

  const saveCheckpoint = (cp: ExtractCheckpoint) => {
    try {
      localStorage.setItem(EXTRACT_STATE_KEY, JSON.stringify(cp));
    } catch {
      // localStorage full — non-critical, extraction continues
    }
  };

  const clearCheckpoint = () => {
    try {
      localStorage.removeItem(EXTRACT_STATE_KEY);
    } catch {
      // ignore
    }
  };

  // Check for a saved checkpoint on mount so we can offer resume.
  const savedCheckpoint = useMemo(
    () => loadCheckpoint(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bookId, engine.id, engineModel],
  );
  const [resuming, setResuming] = useState(false);

  const onExtract = async (resumeFrom?: ExtractCheckpoint) => {
    if (!bookId || !book) return;
    setExtracting(true);
    setExtractProgress(null);
    setResuming(false);
    // Persist on window so extraction survives page navigation.
    (window as unknown as { __glossaryExtraction?: boolean }).__glossaryExtraction = true;
    pauseRef.current = false;
    setExtractPaused(false);

    // ── Auto-pause when tab becomes hidden (saves API quota) ──
    const onVisibility = () => {
      if (document.hidden && !pauseRef.current) {
        pauseRef.current = true;
        setExtractPaused(true);
        toast.message('Tab hidden — extraction auto-paused to save quota. Switch back and click Resume.', { duration: 4000 });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    beginForegroundApiWork();
    try {
      // 1. Gather every paragraph from every chapter.
      const chaps = await listChapters(bookId);
      const allParagraphs = chaps
        .flatMap((c) => c.paragraphs)
        .filter((p) => p?.trim());

      if (allParagraphs.length === 0) {
        toast.error("This book has no readable paragraph content.");
        return;
      }

      // 2. Use the active engine from Settings.
      const cfg = engine.cfg;
      if (!cfg || !engine.ready) {
        toast.error(`Add your ${engine.meta.name} API key in Settings to extract a glossary.`);
        return;
      }

      // The full scan covers the whole book, so the background character
      // scan is no longer needed for this book. Then wait for the quick
      // opening scan so the full scan sees those names and does not add them
      // twice. Load the saved entries so the table shows them while it runs.
      stopAutoCharacterScan(bookId, { silent: true });
      await awaitAutoCharacterScan(bookId);
      await reloadEntries();

      // 3. Split paragraphs into chunks of ~CHUNK_CHARS, never cutting mid-paragraph.
      const chunks: string[] = [];
      let buf = "";
      for (const p of allParagraphs) {
        const candidate = buf ? `${buf}\n\n${p}` : p;
        if (candidate.length > CHUNK_CHARS && buf.length > 0) {
          chunks.push(buf);
          buf = p;
        } else {
          buf = candidate;
        }
      }
      if (buf.trim()) chunks.push(buf);

      const totalChunks = chunks.length;

      // 4. Resume only when the saved checkpoint fits this engine, model, and chunking.
      const resume =
        resumeFrom &&
        resumeFrom.totalChunks === totalChunks &&
        resumeFrom.providerId === engine.id &&
        resumeFrom.model === engineModel
          ? resumeFrom
          : undefined;
      const completedSet = new Set(resume?.completedChunks ?? []);
      const seen = new Set<string>((resume?.seenTerms ?? []).map(termKey));
      let totalSaved = resume?.totalSaved ?? 0;
      let chunkErrors = resume?.chunkErrors ?? 0;
      const now = Date.now();
      let delayMs = CHUNK_DELAY_MS; // adaptive — grows on 429, resets on success
      const extractionStartedAt = Date.now();

      // Skip terms that are already in this book's glossary (manual entries,
      // the automatic character scan, or an earlier extraction).
      const existingEntries = await listGlossaryEntries(bookId);
      for (const entry of existingEntries) {
        if (entry.bookId === bookId) seen.add(termKey(entry.term));
      }

      // If resuming, seed the table with already-persisted entries.
      if (resume) {
        await reloadEntries();
      }

      // Initial guess: use configured delay (refined after first chunk completes).
      let currentAvgMs = CHUNK_DELAY_MS;
      setExtractProgress({ done: completedSet.size, total: totalChunks, avgChunkMs: currentAvgMs });

      // Helper to bump progress without touching the measured average.
      const tickProgress = (done: number) => {
        setExtractProgress({ done, total: totalChunks, avgChunkMs: currentAvgMs });
      };

      // 5. Process each not-yet-completed chunk.
      for (let ci = 0; ci < totalChunks; ci++) {
        // Skip already-completed chunks.
        if (completedSet.has(ci)) continue;

        // ── Pause gate: wait here until user resumes ──
        while (pauseRef.current) {
          await new Promise((r) => setTimeout(r, 300));
        }

        // Rate-limit delay (skip first chunk if not resuming).
        const chunksSoFar = ci > 0 || resume ? ci : 0;
        if (chunksSoFar > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }

        tickProgress(completedSet.size);

        // Time this chunk to build a real average.
        const chunkStart = Date.now();

        const isDeepSeek = engine.id === "deepseek";
        const chunkPrompt = isDeepSeek
          ? [
              `Here is part ${ci + 1} of ${totalChunks} of the book. Please list the terms from this text only.`,
              ci < totalChunks - 1
                ? "If a term already came up in an earlier part, skip it unless you find something new about it, like a better translation or a clearer gender."
                : "This is the last part, so include any terms that haven't been covered yet.",
              "",
              chunks[ci],
            ].join("\n")
          : [
              `This is portion ${ci + 1} of ${totalChunks} of a novel. Extract glossary entries from ONLY the text below.`,
              ci < totalChunks - 1
                ? "Do NOT repeat terms you found in earlier portions unless you discover NEW information about them (e.g., a more accurate translation or clearer gender)."
                : "This is the final portion. Include any remaining terms you find, but skip terms already covered in earlier portions if you have nothing new to add.",
              "",
              chunks[ci],
            ].join("\n");

        let rateLimitAttempts = 0;
        const controller = new AbortController();
        const watch = window.setInterval(() => {
          if (pauseRef.current) controller.abort();
        }, 300);
        try {
          let raw: string;
          try {
            raw = await engine.client.callRaw(cfg, {
              system: isDeepSeek ? "" : EXTRACTION_PROMPT,
              user: isDeepSeek ? `${DEEPSEEK_EXTRACTION_PROMPT}\n\n${chunkPrompt}` : chunkPrompt,
              temperature: 0.35,
              maxOutputTokens: 8192,
              signal: controller.signal,
              waitForHelper: true,
            });
          } finally {
            window.clearInterval(watch);
          }
          const extracted = parseGlossaryJson(raw);
          // Success — reset adaptive delay back to baseline.
          delayMs = CHUNK_DELAY_MS;

          if (extracted && extracted.length > 0) {
            const fresh: GlossaryEntry[] = [];
            for (const item of extracted) {
              const term = (item.term ?? "").trim();
              const translation = (item.translation ?? "").trim();
              if (!term || !translation) continue;
              const key = termKey(term);
              if (seen.has(key)) continue;
              seen.add(key);
              const category =
                item.category != null && (CATEGORIES as string[]).includes(item.category)
                  ? item.category
                  : "word";
              const gender =
                item.gender === "F" || item.gender === "M" || item.gender === "N"
                  ? item.gender
                  : null;
              const tags = normalizeTagList(item.tags).filter((tag) => tag !== category);
              const entry: GlossaryEntry = {
                id: `${bookId}:${uid()}`,
                bookId,
                term,
                translation,
                category: category as GlossaryEntry["category"],
                gender: gender as GlossaryEntry["gender"],
                tags,
                notes: (item.notes ?? "").trim(),
                createdAt: now + totalSaved,
                updatedAt: now + totalSaved,
              };
              await putGlossaryEntry(entry);
              fresh.push(entry);
              totalSaved++;
            }
            if (fresh.length > 0) {
              setEntries((prev) => [...prev, ...fresh]);
            }
          }

          // Mark chunk complete and save checkpoint immediately.
          completedSet.add(ci);

          // Recompute actual average time per chunk from wall clock.
          const elapsed = Date.now() - extractionStartedAt;
          const chunksDone = completedSet.size;
          currentAvgMs = elapsed / chunksDone;

          setExtractProgress({ done: chunksDone, total: totalChunks, avgChunkMs: currentAvgMs });

          saveCheckpoint({
            bookId,
            providerId: cfg.id,
            model: engineModel,
            totalChunks,
            completedChunks: [...completedSet],
            seenTerms: [...seen],
            totalSaved,
            chunkErrors,
            startedAt: resume?.startedAt ?? now,
          });
        } catch (err) {
          if (isDeepSeekWaitAbort(err)) {
            // Pause cancelled a waiting request. Wait for Resume, then retry this chunk.
            ci--;
            continue;
          }
          const apiErr = err as Error & { fatal?: boolean; status?: number; retryAfterMs?: number };
          const msg = err instanceof Error ? err.message : String(err);
          // A bad key or wrong model fails every chunk — stop at once.
          if (apiErr.fatal) throw err;
          const isRateLimit =
            apiErr.status === 429 || msg.includes("429") || msg.includes("quota") || msg.includes("rate");

          if (isRateLimit && rateLimitAttempts < 2) {
            rateLimitAttempts++;
            // Adaptive backoff — double the delay (capped at 60s).
            delayMs = Math.min(Math.max(delayMs * 2, 5_000), 60_000);
            toast.message(`${engine.meta.name} is rate limiting — waiting ${(delayMs / 1000).toFixed(0)}s before retrying.`, {
              duration: 3000,
            });
            await new Promise((r) =>
              setTimeout(r, Math.min(apiErr.retryAfterMs ?? delayMs, 60_000)),
            );
            ci--; // re-process this chunk
            continue;
          }

          chunkErrors++;
          console.warn(`Glossary chunk ${ci + 1}/${totalChunks} failed:`, msg.slice(0, 120));
          // Still mark as complete so we don't get stuck on a broken chunk.
          completedSet.add(ci);
          saveCheckpoint({
            bookId,
            providerId: cfg.id,
            model: engineModel,
            totalChunks,
            completedChunks: [...completedSet],
            seenTerms: [...seen],
            totalSaved,
            chunkErrors,
            startedAt: resume?.startedAt ?? now,
          });
        }
      }

      // 6. All done — clear checkpoint and refresh the full list.
      clearCheckpoint();
      await reloadEntries();
      setExtractProgress({ done: totalChunks, total: totalChunks, avgChunkMs: 0 });

      if (totalSaved === 0) {
        const bookCount = (await listGlossaryEntries(bookId)).filter(
          (entry) => entry.bookId === bookId,
        ).length;
        if (bookCount > 0) {
          toast.message("Glossary scan finished. No new entries were found.");
        } else {
          toast.error("The AI returned no glossary entries across any chunk.");
        }
        return;
      }

      const warning = chunkErrors > 0
        ? ` (${chunkErrors} chunk${chunkErrors > 1 ? "s" : ""} failed)`
        : "";
      toast.success(`Extracted ${totalSaved} glossary entries from ${totalChunks} chunk${totalChunks > 1 ? "s" : ""}${warning}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(`Extraction failed: ${msg.slice(0, 200)}`);
    } finally {
      document.removeEventListener('visibilitychange', onVisibility);
      endForegroundApiWork();
      setExtracting(false);
      setExtractPaused(false);
      setExtractProgress(null);
      (window as unknown as { __glossaryExtraction?: boolean }).__glossaryExtraction = false;
    }
  };

  // ── Tag counts + filtered entries ──────────────────────────────────

  const bookEntryCount = useMemo(
    () => entries.filter((entry) => !isRefEntry(entry)).length,
    [entries],
  );

  const scopedEntries = useMemo(
    () => (scope === "book" ? entries.filter((entry) => !isRefEntry(entry)) : entries),
    [entries, scope],
  );

  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of scopedEntries) {
      for (const tag of entryTags(entry)) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return counts;
  }, [scopedEntries]);

  const allTags = useMemo(() => {
    const fixed = CATEGORIES.filter((category) => tagCounts.has(category));
    const custom = [...tagCounts.keys()]
      .filter((tag) => !(CATEGORIES as string[]).includes(tag))
      .sort((a, b) => a.localeCompare(b));
    return [...fixed, ...custom];
  }, [tagCounts]);

  useEffect(() => {
    if (activeTag && !tagCounts.has(activeTag)) setActiveTag(null);
  }, [activeTag, tagCounts]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return scopedEntries.filter((entry) => {
      const tags = entryTags(entry);
      if (activeTag && !tags.includes(activeTag)) return false;
      if (!q) return true;
      return (
        entry.term.toLowerCase().includes(q) ||
        entry.translation.toLowerCase().includes(q) ||
        entry.notes.toLowerCase().includes(q) ||
        tags.some((tag) => tag.includes(q))
      );
    });
  }, [scopedEntries, searchQuery, activeTag]);

  if (!book || !bookId) {
    return (
      <StudioShell>
        <div className="mx-auto max-w-[900px] px-6 lg:px-10 pt-24 text-center">
          <div className="font-display text-2xl">That volume is not in the library.</div>
          <button
            className="mt-6 h-11 px-5 inline-flex items-center gap-2 border border-border"
            onClick={() => navigate("/library")}
          >
            <ArrowLeft className="w-4 h-4" strokeWidth={1.4} /> Back to library
          </button>
        </div>
      </StudioShell>
    );
  }

  return (
    <StudioShell>
      <div className="mx-auto max-w-[1100px] px-6 lg:px-10 pt-10 pb-20">
        {/* ── Header ─────────────────────────────────────────────── */}
        <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-6">
          <div>
            <button
              className="text-xs uppercase tracking-[0.18em] text-muted-foreground hover:text-foreground inline-flex items-center gap-2 mb-3"
              onClick={() => navigate(`/library/${bookId}`)}
            >
              ← Back to reader
            </button>
            <div className="studio-caps text-muted-foreground">Reference</div>
          <h1 className="font-display text-3xl sm:text-4xl lg:text-5xl mt-2 tracking-tight">
            Glossary
          </h1>
            <p className="text-muted-foreground mt-1">{book.title}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {/* Resume button — shown when a previous extraction was interrupted */}
            {savedCheckpoint && !extracting && (
              <button
                type="button"
                onClick={() => {
                  setResuming(true);
                  onExtract(savedCheckpoint);
                }}
                className="h-10 px-4 inline-flex items-center gap-2 border border-foreground/30 hover:border-foreground/60 bg-foreground/5"
                title={`Resume from chunk ${savedCheckpoint.completedChunks.length + 1} of ${savedCheckpoint.totalChunks} (${savedCheckpoint.totalSaved} entries saved)`}
              >
                <Sparkles className="w-4 h-4" strokeWidth={1.4} />
                <span className="text-xs uppercase tracking-[0.18em]">
                  Resume ({savedCheckpoint.completedChunks.length}/{savedCheckpoint.totalChunks})
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (savedCheckpoint && !resuming) {
                  clearCheckpoint();
                }
                onExtract();
              }}
              disabled={extracting}
              className="h-10 px-4 inline-flex items-center gap-2 bg-foreground text-background hover:bg-foreground/90 disabled:opacity-50"
            >
              {extracting ? (
                <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.4} />
              ) : (
                <Sparkles className="w-4 h-4" strokeWidth={1.4} />
              )}
              <span className="text-xs uppercase tracking-[0.18em]">
                {extracting && extractProgress
                  ? `Chunk ${extractProgress.done + 1}/${extractProgress.total}…`
                  : extracting
                    ? "Extracting…"
                    : savedCheckpoint
                      ? "Start fresh"
                      : "Extract"}
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                setShowAddForm(true);
                resetDraft();
              }}
              className="h-10 px-3 sm:px-4 inline-flex items-center gap-1.5 sm:gap-2 border border-border hover:border-foreground/40"
            >
              <Plus className="w-4 h-4" strokeWidth={1.4} />
            </button>
            {entries.length > 0 && (
              <button
                type="button"
                onClick={removeDuplicates}
                className="h-10 px-3 inline-flex items-center gap-1.5 border border-border hover:border-destructive/40 text-muted-foreground hover:text-destructive transition-colors"
                title="Remove duplicate entries (keeps the best copy of each term)"
              >
                <CopyMinus className="w-4 h-4" strokeWidth={1.4} />
                <span className="text-xs uppercase tracking-[0.18em] hidden sm:inline">Dedup</span>
              </button>
            )}
          </div>
        </div>

        {/* ── How extraction works ─────────────────────────────────── */}
        <div className="mt-8 border border-border bg-card rounded-xl p-5 space-y-2">
          <p className="text-sm leading-relaxed">
            <strong>{getActiveEngine(settings).meta.name}</strong> reads the book in safe chunks and saves character names,
            locations, slang, and difficult terms, each with tags. Every translation request must follow these entries.
          </p>
          <p className="text-sm text-muted-foreground leading-relaxed">
            Filter the list by tag (Character, Location, Word, Slang, or your own tags) to keep it organized.
            After you change an entry, retranslate the chapter to apply it. The automatic character scan runs in
            the background — use the scan bar to pause or stop it. Progress is saved after each chunk, so you can
            pause, leave the page, and resume later.
          </p>
        </div>

        {extracting && extractProgress && (
          <div className="mt-6 space-y-2">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span className="uppercase tracking-[0.18em]">
                {extractPaused ? 'Paused' : 'Extracting glossary'} · {extractProgress.done}/{extractProgress.total} chunks
              </span>
              <div className="flex items-center gap-3">
                <span className="tabular-nums">
                  ~{formatEta(extractProgress.total - extractProgress.done, extractProgress.avgChunkMs)} remaining
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const next = !pauseRef.current;
                    pauseRef.current = next;
                    setExtractPaused(next);
                    if (next) {
                      toast.message('Extraction paused. Progress is saved — you can resume even after closing the tab.');
                    }
                  }}
                  className="h-8 px-3 inline-flex items-center gap-1.5 border border-border hover:border-foreground/40 rounded transition-colors"
                  title={extractPaused ? 'Resume extraction' : 'Pause extraction' }
                >
                  {extractPaused ? (
                    <>
                      <Play className="w-3.5 h-3.5" strokeWidth={1.4} />
                      <span className="text-[10px] uppercase tracking-[0.18em]">Resume</span>
                    </>
                  ) : (
                    <>
                      <Pause className="w-3.5 h-3.5" strokeWidth={1.4} />
                      <span className="text-[10px] uppercase tracking-[0.18em]">Pause</span>
                    </>
                  )}
                </button>
              </div>
            </div>
            <div className="h-1 bg-muted rounded-full overflow-hidden">
              <div
                className="h-full bg-foreground/60 rounded-full transition-all duration-500"
                style={{
                  width: `${extractProgress.total > 0 ? (extractProgress.done / extractProgress.total) * 100 : 0}%`,
                }}
              />
            </div>
            {engine.id === "deepseek" && <DeepSeekWaitNotice canStop={false} />}
          </div>
        )}

        {/* ── Add-form ─────────────────────────────────────────────── */}
        {showAddForm && (
          <motion.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            className="mt-8 border border-border bg-card p-5"
          >
            <div className="text-xs uppercase tracking-[0.18em] text-muted-foreground mb-4">
              New glossary entry
            </div>
            <GlossaryEditForm
              draft={draft}
              setDraft={setDraft}
              onSave={addEntry}
              onCancel={() => {
                setShowAddForm(false);
                resetDraft();
              }}
              saveLabel="Add entry"
            />
          </motion.div>
        )}

        {/* ── Table ─────────────────────────────────────────────────── */}
        {entries.length === 0 && !extracting ? (
          <div className="mt-8 sm:mt-12 border border-border bg-card p-8 sm:p-12 text-center">
            <BookOpen
              className="w-8 h-8 sm:w-10 sm:h-10 mx-auto text-muted-foreground"
              strokeWidth={1.2}
            />
            <div className="mt-4 font-display text-xl sm:text-2xl">
              No glossary yet
            </div>
            <p className="text-muted-foreground mt-2 max-w-[52ch] mx-auto text-sm leading-relaxed">
              A quick scan adds the main characters right after you upload a
              book. A background scan then looks for more characters in the
              rest of the book. Click <strong>Extract</strong> to have the AI
              scan the entire novel for characters, locations, slang, and
              difficult words — or add entries by hand. Use tags to organize
              them.
            </p>
          </div>
        ) : (
          <>
            {/* Search bar */}
            <div className="mt-8 relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" strokeWidth={1.4} />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={`Search ${entries.length} entries by term, translation, notes, or tag…`}
                className="w-full h-11 pl-10 pr-10 bg-transparent border border-border focus:border-foreground outline-none text-sm"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-muted-foreground hover:text-foreground"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" strokeWidth={1.4} />
                </button>
              )}
            </div>

            {/* Tag filter */}
            {entries.length > 0 && (
              <div
                className="mt-4 flex flex-wrap items-center gap-2"
                role="group"
                aria-label="Filter glossary by tag"
              >
                <button
                  type="button"
                  onClick={() => setActiveTag(null)}
                  aria-pressed={activeTag === null}
                  className={cn(
                    "h-11 sm:h-10 px-3 inline-flex items-center gap-1.5 border text-[10px] uppercase tracking-[0.16em] transition-colors",
                    activeTag === null
                      ? "bg-foreground text-background border-foreground"
                      : "border-border text-muted-foreground hover:text-foreground hover:border-foreground/40",
                  )}
                >
                  <Tag className="w-3.5 h-3.5" strokeWidth={1.4} />
                  All tags
                  <span className="tabular-nums opacity-70">{scopedEntries.length}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setScope(scope === "book" ? "all" : "book")}
                  aria-pressed={scope === "book"}
                  title="Show only glossary entries for this book"
                  className={cn(
                    "h-11 sm:h-10 px-3 inline-flex items-center gap-1.5 border text-[10px] uppercase tracking-[0.16em] transition-colors",
                    scope === "book"
                      ? "bg-foreground text-background border-foreground"
                      : "border-border text-muted-foreground hover:text-foreground hover:border-foreground/40",
                  )}
                >
                  <BookOpen className="w-3.5 h-3.5" strokeWidth={1.4} />
                  Book only
                  <span className="tabular-nums opacity-70">{bookEntryCount}</span>
                </button>
                {allTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => setActiveTag(tag)}
                    aria-pressed={activeTag === tag}
                    className={cn(
                      "h-11 sm:h-10 px-3 inline-flex items-center gap-1.5 border text-[10px] uppercase tracking-[0.16em] transition-colors",
                      activeTag === tag
                        ? "bg-foreground text-background border-foreground"
                        : "border-border text-muted-foreground hover:text-foreground hover:border-foreground/40",
                    )}
                  >
                    {glossaryTagLabel(tag)}
                    <span className="tabular-nums opacity-70">{tagCounts.get(tag) ?? 0}</span>
                  </button>
                ))}
              </div>
            )}

            {(searchQuery || activeTag || scope === "book") && filteredEntries.length === 0 && (
              <p className="mt-6 text-center text-sm text-muted-foreground">
                No entries match the current search, tag, or book filter.
              </p>
            )}

            {/* Reference glossary count */}
            {filteredEntries.some(isRefEntry) && (
              <div className="mt-6 flex items-center gap-2 text-xs text-muted-foreground">
                <Globe className="w-3.5 h-3.5" strokeWidth={1.4} />
                <span>
                  {filteredEntries.filter(isRefEntry).length} built-in reference terms
                  (Immortal Mountain & WuxiaWorld glossaries)
                </span>
              </div>
            )}

            {/* Desktop table (md+) */}
            <div className="hidden md:block mt-4 border border-border">
              {/* Table header */}
              <div className="grid grid-cols-12 gap-3 px-4 py-3 border-b border-border bg-card text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
                <span className="col-span-3">Term</span>
                <span className="col-span-3">Translation</span>
                <span className="col-span-2">Tags</span>
                <span className="col-span-1">Gender</span>
                <span className="col-span-2">Notes</span>
                <span className="col-span-1 text-right">Actions</span>
              </div>

              {/* Table body */}
              <div className="divide-y divide-border max-h-[calc(100vh-16rem)] overflow-y-auto thin-scrollbar">
                {filteredEntries.map((entry) =>
                  editingId === entry.id ? (
                    <GlossaryEditRow
                      key={entry.id}
                      draft={draft}
                      setDraft={setDraft}
                      onSave={() => saveEdit(entry.id)}
                      onCancel={cancelEdit}
                    />
                  ) : (
                    <GlossaryViewRow
                      key={entry.id}
                      entry={entry}
                      onEdit={() => startEdit(entry)}
                      onDelete={() => deleteEntry(entry.id)}
                    />
                  ),
                )}
              </div>
            </div>

            {/* Mobile card list (< md) */}
            <div className="md:hidden mt-6 space-y-3">
              {filteredEntries.map((entry) =>
                editingId === entry.id ? (
                  <div key={entry.id} className="border border-border bg-card p-4">
                    <GlossaryEditForm
                      draft={draft}
                      setDraft={setDraft}
                      onSave={() => saveEdit(entry.id)}
                      onCancel={cancelEdit}
                      saveLabel="Save"
                      mobile
                    />
                  </div>
                ) : (
                  <GlossaryMobileCard
                    key={entry.id}
                    entry={entry}
                    onEdit={() => startEdit(entry)}
                    onDelete={() => deleteEntry(entry.id)}
                  />
                ),
              )}
            </div>
          </>
        )}
      </div>
    </StudioShell>
  );
}

// ── Mobile card ───────────────────────────────────────────────────────

function GlossaryMobileCard({
  entry,
  onEdit,
  onDelete,
}: {
  entry: GlossaryEntry;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const isRef = isRefEntry(entry);
  return (
    <div className={cn("border bg-card p-4 space-y-2", isRef ? "border-accent/20 bg-muted/20" : "border-border")}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-base font-medium leading-tight">
            {entry.term}
            {isRef && (
              <span className="ml-1.5 inline-block text-[9px] uppercase tracking-[0.14em] px-1.5 py-0.5 rounded bg-accent/10 text-accent border border-accent/20 align-middle">
                ref
              </span>
            )}
          </p>
          <p className="text-sm text-foreground/80 mt-0.5">{entry.translation}</p>
        </div>
        {!isRef && (
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onEdit}
              className="p-2 text-muted-foreground hover:text-foreground active:scale-95 transition-all"
              aria-label="Edit entry"
            >
              <Pencil className="w-4 h-4" strokeWidth={1.4} />
            </button>
            <button
              type="button"
              onClick={onDelete}
              className="p-2 text-muted-foreground hover:text-destructive active:scale-95 transition-all"
              aria-label="Delete entry"
            >
              <Trash2 className="w-4 h-4" strokeWidth={1.4} />
            </button>
          </div>
        )}
      </div>
      <div className="flex items-center gap-1.5 flex-wrap">
        {entryTags(entry).map((tag, index) => (
          <TagBadge key={tag} tag={tag} primary={index === 0} />
        ))}
        {entry.gender && (
          <span className="inline-block text-[10px] uppercase tracking-[0.16em] px-2 py-0.5 border border-border text-muted-foreground">
            {GENDER_LABEL[entry.gender] ?? entry.gender}
          </span>
        )}
      </div>
      {entry.notes && (
        <p className="text-xs text-muted-foreground leading-relaxed">{entry.notes}</p>
      )}
    </div>
  );
}

// ── View row (desktop) ───────────────────────────────────────────────────

function GlossaryViewRow({
  entry,
  onEdit,
  onDelete,
}: {
  entry: GlossaryEntry;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const genderBadge = entry.gender
    ? GENDER_LABEL[entry.gender] ?? entry.gender
    : null;
  const isRef = isRefEntry(entry);

  return (
    <div className={cn(
      "grid grid-cols-12 gap-3 px-4 py-3 items-center transition-colors",
      isRef ? "bg-muted/20 hover:bg-muted/30" : "hover:bg-muted/40",
    )}>
      <span className="col-span-3 text-sm font-medium">
        {entry.term}
        {isRef && (
          <span className="ml-1.5 inline-block text-[9px] uppercase tracking-[0.14em] px-1.5 py-0.5 rounded bg-accent/10 text-accent border border-accent/20">
            ref
          </span>
        )}
      </span>
      <span className="col-span-3 text-sm text-foreground/85">
        {entry.translation}
      </span>
      <span className="col-span-2 flex flex-wrap items-center gap-1">
        {entryTags(entry).map((tag, index) => (
          <TagBadge key={tag} tag={tag} primary={index === 0} />
        ))}
      </span>
      <span className="col-span-1">
        {genderBadge && (
          <span
            className={cn(
              "inline-block text-[10px] uppercase tracking-[0.16em] px-2 py-0.5 border",
              entry.gender === "F"
                ? "border-border text-muted-foreground"
                : entry.gender === "M"
                  ? "border-border text-muted-foreground"
                  : "border-border text-muted-foreground",
            )}
          >
            {genderBadge}
          </span>
        )}
      </span>
      <span className="col-span-2 text-xs text-muted-foreground truncate" title={entry.notes || undefined}>
        {entry.notes || "—"}
      </span>
      <span className="col-span-1 flex items-center justify-end gap-1.5">
        {!isRef && (
          <>
            <button
              type="button"
              onClick={onEdit}
              className="p-1.5 text-muted-foreground hover:text-foreground transition-colors"
              aria-label="Edit entry"
            >
              <Pencil className="w-3.5 h-3.5" strokeWidth={1.4} />
            </button>
            <button
              type="button"
              onClick={onDelete}
              className="p-1.5 text-muted-foreground hover:text-destructive transition-colors"
              aria-label="Delete entry"
            >
              <Trash2 className="w-3.5 h-3.5" strokeWidth={1.4} />
            </button>
          </>
        )}
      </span>
    </div>
  );
}

// ── Edit row ───────────────────────────────────────────────────────────

function GlossaryEditRow({
  draft,
  setDraft,
  onSave,
  onCancel,
}: {
  draft: GlossaryDraft;
  setDraft: React.Dispatch<React.SetStateAction<GlossaryDraft>>;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="px-4 py-3 bg-card">
      <GlossaryEditForm
        draft={draft}
        setDraft={setDraft}
        onSave={onSave}
        onCancel={onCancel}
        saveLabel="Save"
      />
    </div>
  );
}

// ── Reusable edit form ─────────────────────────────────────────────────

function GlossaryEditForm({
  draft,
  setDraft,
  onSave,
  onCancel,
  saveLabel,
  mobile,
}: {
  draft: GlossaryDraft;
  setDraft: React.Dispatch<React.SetStateAction<GlossaryDraft>>;
  onSave: () => void;
  onCancel: () => void;
  saveLabel: string;
  mobile?: boolean;
}) {
  const handleKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      onSave();
    }
  };

  // Mobile: stacked layout
  if (mobile) {
    return (
      <div onKeyDown={handleKey} className="space-y-3">
        <input
          type="text"
          value={draft.term}
          onChange={(e) => setDraft((d) => ({ ...d, term: e.target.value }))}
          placeholder="Chinese term"
          className="w-full bg-muted/50 border border-border rounded focus:border-foreground outline-none px-3 py-2.5 text-base"
          autoFocus
        />
        <input
          type="text"
          value={draft.translation}
          onChange={(e) =>
            setDraft((d) => ({ ...d, translation: e.target.value }))
          }
          placeholder="English translation"
          className="w-full bg-muted/50 border border-border rounded focus:border-foreground outline-none px-3 py-2.5 text-base"
        />
        <div className="flex items-center gap-2">
          <select
            value={draft.category}
            onChange={(e) =>
              setDraft((d) => ({
                ...d,
                category: e.target.value as GlossaryEntry["category"],
              }))
            }
            className="flex-1 bg-muted/50 border border-border rounded focus:border-foreground outline-none px-3 py-2.5 text-base"
          >
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABELS[c]}
              </option>
            ))}
          </select>
          <div className="flex items-center gap-1">
            {GENDERS.map((g) => (
              <button
                key={g}
                type="button"
                onClick={() =>
                  setDraft((d) => ({ ...d, gender: d.gender === g ? null : g }))
                }
                className={cn(
                  "h-10 px-3 text-xs uppercase tracking-[0.16em] border rounded transition-colors",
                  draft.gender === g
                    ? "bg-foreground text-background border-foreground"
                    : "border-border text-muted-foreground hover:border-foreground/40",
                )}
              >
                {g}
              </button>
            ))}
          </div>
        </div>
        <input
          type="text"
          value={draft.notes}
          onChange={(e) => setDraft((d) => ({ ...d, notes: e.target.value }))}
          placeholder="Context note (optional)"
          className="w-full bg-muted/50 border border-border rounded focus:border-foreground outline-none px-3 py-2.5 text-base"
        />
        <input
          type="text"
          value={draft.tags}
          onChange={(e) => setDraft((d) => ({ ...d, tags: e.target.value }))}
          placeholder="Extra tags (comma separated): sect, technique, title…"
          className="w-full bg-muted/50 border border-border rounded focus:border-foreground outline-none px-3 py-2.5 text-base"
        />
        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={onSave}
            className="flex-1 h-10 inline-flex items-center justify-center gap-1.5 bg-foreground text-background hover:bg-foreground/90 rounded"
          >
            <Check className="w-4 h-4" strokeWidth={1.4} />
            <span className="text-xs uppercase tracking-[0.18em]">
              {saveLabel}
            </span>
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="flex-1 h-10 inline-flex items-center justify-center gap-1.5 border border-border hover:border-foreground/40 rounded"
          >
            <X className="w-4 h-4" strokeWidth={1.4} />
            <span className="text-xs uppercase tracking-[0.18em]">
              Cancel
            </span>
          </button>
        </div>
      </div>
    );
  }

  // Desktop: two-row grid layout
  return (
    <div onKeyDown={handleKey} className="space-y-3">
      <div className="grid grid-cols-12 gap-3 items-end">
        <input
          type="text"
          value={draft.term}
          onChange={(e) => setDraft((d) => ({ ...d, term: e.target.value }))}
          placeholder="Chinese term"
          className="col-span-3 bg-transparent border-b border-border focus:border-foreground outline-none py-1.5 text-sm"
          autoFocus
        />
        <input
          type="text"
          value={draft.translation}
          onChange={(e) =>
            setDraft((d) => ({ ...d, translation: e.target.value }))
          }
          placeholder="English translation"
          className="col-span-3 bg-transparent border-b border-border focus:border-foreground outline-none py-1.5 text-sm"
        />
        <select
          value={draft.category}
          onChange={(e) =>
            setDraft((d) => ({
              ...d,
              category: e.target.value as GlossaryEntry["category"],
            }))
          }
          className="col-span-2 bg-transparent border-b border-border focus:border-foreground outline-none py-1.5 text-xs"
          title="Main tag (category)"
        >
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {CATEGORY_LABELS[c]}
            </option>
          ))}
        </select>
        <div className="col-span-2 flex items-center gap-1">
          {GENDERS.map((g) => (
            <button
              key={g}
              type="button"
              onClick={() =>
                setDraft((d) => ({ ...d, gender: d.gender === g ? null : g }))
              }
              className={cn(
                "h-7 px-2 text-[10px] uppercase tracking-[0.16em] border transition-colors",
                draft.gender === g
                  ? "bg-foreground text-background border-foreground"
                  : "border-border text-muted-foreground hover:border-foreground/40",
              )}
            >
              {g}
            </button>
          ))}
        </div>
        <input
          type="text"
          value={draft.notes}
          onChange={(e) => setDraft((d) => ({ ...d, notes: e.target.value }))}
          placeholder="Context note"
          className="col-span-2 bg-transparent border-b border-border focus:border-foreground outline-none py-1.5 text-xs"
        />
      </div>
      <div className="grid grid-cols-12 gap-3 items-center">
        <input
          type="text"
          value={draft.tags}
          onChange={(e) => setDraft((d) => ({ ...d, tags: e.target.value }))}
          placeholder="Extra tags (comma separated): sect, technique, title…"
          className="col-span-9 bg-transparent border-b border-border focus:border-foreground outline-none py-1.5 text-xs"
        />
        <div className="col-span-3 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onSave}
            className="h-8 px-3 inline-flex items-center gap-1.5 bg-foreground text-background hover:bg-foreground/90"
          >
            <Check className="w-3.5 h-3.5" strokeWidth={1.4} />
            <span className="text-[10px] uppercase tracking-[0.18em]">
              {saveLabel}
            </span>
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="h-8 px-3 inline-flex items-center gap-1.5 border border-border hover:border-foreground/40"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.4} />
            <span className="text-[10px] uppercase tracking-[0.18em]">
              Cancel
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}

// ── JSON parsing with robust markdown-fence stripping ──────────────────

type ExtractedGlossaryItem = {
  term?: string;
  translation?: string;
  category?: string;
  gender?: string | null;
  tags?: unknown;
  notes?: string;
};

function parseGlossaryJson(raw: string): ExtractedGlossaryItem[] {
  let text = raw.trim();
  // Strip ```json fences if present.
  const fence = /^```(?:json)?\s*\n([\s\S]*)\n```$/;
  const m = fence.exec(text);
  if (m) text = m[1].trim();
  // Strip leading/trailing code fences that are bare.
  if (text.startsWith("```")) {
    text = text.replace(/^```[\s\S]*?```$/, "").trim();
  }
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start >= 0 && end > start) text = text.slice(start, end + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("The AI returned glossary data that was not valid JSON.");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("The AI did not return a JSON array.");
  }
  return parsed as ExtractedGlossaryItem[];
}
