// Automatic character scan after a book is imported.
// One quick AI request reads the opening of the book and saves named
// characters to the book glossary, so names are ready before translation.
// The full-book glossary scan stays manual.

import { toast } from "sonner";
import {
  getBook,
  listChapters,
  listGlossaryEntries,
  loadSettings,
  putGlossaryEntries,
} from "./db";
import type { Book, Chapter, GlossaryEntry } from "./types";
import { normalizeTagList, termKey } from "./glossary";
import {
  parseGlossaryResponse,
  type ExtractedGlossaryItem,
} from "./full-book-glossary";
import { getActiveEngine } from "./translators/types";
import { uid } from "./util";

/** Opening excerpt size for the quick scan, in source characters. */
export const AUTO_CHARACTER_CHAR_LIMIT = 6000;
const MIN_EXCERPT_CHARS = 20;

export const AUTO_CHARACTER_PROMPT = [
  "You are a meticulous literary localization editor.",
  "Identify every named character in the opening excerpt of this book.",
  "Return only a raw JSON array. Do not use markdown fences or commentary.",
  "Each object must contain: term, translation, category, gender, tags, notes.",
  "term must be the name exactly as written in the source text. Preserve the original script.",
  "translation must be the character's English name or romanization for a published English edition.",
  'category must be exactly "character".',
  'gender must be "F", "M", "N", or null when unknown.',
  "tags must be an array of short lowercase English labels such as protagonist, antagonist, supporting, minor, family, sect, title, nickname, or alias. Use [] when none apply. Do not repeat the category as a tag.",
  "notes must be one short English sentence that says who the character is and their role or relationship.",
  "Include only named people or named sentient characters. Do not include places, organizations, or generic titles. List each character once with the most complete name. Return [] when the excerpt has no named characters.",
].join("\n");

const MIN_STORY_CHAPTER_CHARS = 200;

function chapterTextLength(chapter: Chapter): number {
  let total = 0;
  for (const paragraph of chapter.paragraphs) total += paragraph.trim().length;
  return total;
}

/**
 * Collect the opening text of the book up to maxChars. Leading front matter
 * (title and copyright pages) is skipped when a later chapter has real text;
 * the last paragraph is trimmed when it crosses the limit.
 */
export function buildCharacterExcerpt(
  chapters: Chapter[],
  maxChars = AUTO_CHARACTER_CHAR_LIMIT,
): string {
  let start = 0;
  if (chapters.length > 1) {
    const firstStory = chapters.findIndex(
      (chapter) => chapterTextLength(chapter) >= MIN_STORY_CHAPTER_CHARS,
    );
    if (firstStory > 0) start = firstStory;
  }
  const parts: string[] = [];
  let used = 0;
  for (let i = start; i < chapters.length; i++) {
    const chapter = chapters[i];
    for (const paragraph of chapter.paragraphs) {
      const text = paragraph.trim();
      if (!text) continue;
      const gap = parts.length > 0 ? 2 : 0;
      const remaining = maxChars - used - gap;
      if (remaining <= 0) return parts.join("\n\n");
      if (text.length > remaining) {
        const head = text.slice(0, remaining).trim();
        if (head) parts.push(head);
        return parts.join("\n\n");
      }
      parts.push(text);
      used += gap + text.length;
    }
  }
  return parts.join("\n\n");
}

/** Clean AI output into character-only glossary entries, skipping known terms. */
export function buildCharacterEntries(
  bookId: string,
  items: ExtractedGlossaryItem[],
  existingTerms: Iterable<string> = [],
  now = Date.now(),
): GlossaryEntry[] {
  const seen = new Set<string>();
  for (const term of existingTerms) {
    const key = termKey(term);
    if (key) seen.add(key);
  }
  const entries: GlossaryEntry[] = [];
  for (const item of items) {
    const term = typeof item.term === "string" ? item.term.trim() : "";
    const translation = typeof item.translation === "string" ? item.translation.trim() : "";
    if (!term || !translation) continue;
    const key = termKey(term);
    if (seen.has(key)) continue;
    const category =
      typeof item.category === "string" ? item.category.trim().toLowerCase() : "";
    if (category && category !== "character") continue;
    seen.add(key);
    const gender =
      item.gender === "F" || item.gender === "M" || item.gender === "N" ? item.gender : null;
    const tags = normalizeTagList(item.tags).filter((tag) => tag !== "character");
    const notes = typeof item.notes === "string" ? item.notes.trim() : "";
    const stamp = now + entries.length;
    entries.push({
      id: `${bookId}:${uid("char")}`,
      bookId,
      term,
      translation,
      category: "character",
      gender,
      tags,
      notes,
      createdAt: stamp,
      updatedAt: stamp,
    });
  }
  return entries;
}

// ── Background queue ──────────────────────────────────────────────────────

interface QueuedScan {
  book: Book;
  resolve: () => void;
}

const queue: QueuedScan[] = [];
const pending = new Map<string, Promise<void>>();
let processing = false;

/**
 * Wait until the automatic character scan for this book ends. Resolves at
 * once when no scan is active. Translation and manual extraction call this
 * so they include the scanned characters and never save duplicates.
 */
export function awaitAutoCharacterScan(bookId: string): Promise<void> {
  return pending.get(bookId) ?? Promise.resolve();
}

/** Queue one quick character scan after a book is imported. */
export function queueAutoCharacterScan(book: Book): void {
  if (typeof window === "undefined" || pending.has(book.id)) return;
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  pending.set(book.id, promise);
  queue.push({ book, resolve });
  void pump();
}

async function pump(): Promise<void> {
  if (processing) return;
  processing = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift()!;
      try {
        await scanBook(job.book);
      } catch (error) {
        // A failed scan must never stop the queue or break the import.
        console.warn("Automatic character scan failed:", error);
      } finally {
        pending.delete(job.book.id);
        job.resolve();
      }
    }
  } finally {
    processing = false;
    if (queue.length > 0) void pump();
  }
}

function openGlossary(bookId: string): () => void {
  return () => {
    window.location.hash = `#/library/${bookId}/glossary`;
  };
}

async function scanBook(book: Book): Promise<void> {
  const settings = loadSettings();
  if (settings.autoCharacterScan === false) return;

  const engine = getActiveEngine(settings);
  if (!engine.ready) {
    toast.message("Add an API key in Settings to extract glossary characters when you add a book.", {
      id: "auto-character-no-key",
      action: { label: "Settings", onClick: () => { window.location.hash = "#/settings"; } },
    });
    return;
  }

  const toastId = `auto-character-${book.id}`;
  try {
    // Skip books that already have their own entries (for example a restored
    // library or a book imported through two paths).
    const existing = (await listGlossaryEntries(book.id)).filter(
      (entry) => entry.bookId === book.id,
    );
    if (existing.length > 0) return;
    if (!(await getBook(book.id))) return;

    const chapters = await listChapters(book.id);
    const excerpt = buildCharacterExcerpt(chapters);
    if (excerpt.length < MIN_EXCERPT_CHARS) return;

    toast.loading(`Scanning “${book.title}” for characters…`, { id: toastId });
    const raw = await callCharacterScan(engine, excerpt);
    const items = parseGlossaryResponse(
      raw,
      "The AI returned character data that was not valid JSON.",
    );
    if (items.length === 0) {
      toast.message(`No named characters found in the opening of “${book.title}”.`, {
        id: toastId,
        description: "Open the glossary to scan the whole book for more terms.",
        action: { label: "Open glossary", onClick: openGlossary(book.id) },
      });
      return;
    }

    // The book may have been deleted while the request was running.
    if (!(await getBook(book.id))) {
      toast.dismiss(toastId);
      return;
    }
    // Re-read the glossary right before saving so a manual entry, another
    // tab, or a full scan made during the request is never duplicated.
    const freshExisting = (await listGlossaryEntries(book.id)).filter(
      (entry) => entry.bookId === book.id,
    );
    const entries = buildCharacterEntries(
      book.id,
      items,
      freshExisting.map((entry) => entry.term),
    );
    if (entries.length === 0) {
      toast.message(`No new characters to add for “${book.title}”.`, {
        id: toastId,
        description: "The characters from the opening are already in the glossary.",
        action: { label: "Open glossary", onClick: openGlossary(book.id) },
      });
      return;
    }
    await putGlossaryEntries(entries);
    toast.success(
      `Added ${entries.length} character${entries.length === 1 ? "" : "s"} to the glossary for “${book.title}”.`,
      { id: toastId, action: { label: "Open glossary", onClick: openGlossary(book.id) } },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    toast.error(`Character scan did not finish: ${message.slice(0, 240)}`, {
      id: toastId,
      description: "You can run Extract on the glossary page to try again.",
    });
  }
}

type ScanEngine = ReturnType<typeof getActiveEngine>;

async function callCharacterScan(
  engine: Pick<ScanEngine, "cfg" | "client">,
  excerpt: string,
): Promise<string> {
  if (!engine.cfg) throw new Error("No engine configuration found.");
  const request = {
    system: AUTO_CHARACTER_PROMPT,
    user: [
      "Here is the opening excerpt of the book. Identify the named characters in it.",
      "",
      excerpt,
    ].join("\n"),
    temperature: 0.2,
    maxOutputTokens: 4096,
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return await engine.client.callRaw(engine.cfg, request);
    } catch (error) {
      const err = error as Error & { status?: number; retryAfterMs?: number };
      // One short retry when the provider asks us to wait, but not for a
      // daily cap that will not reset soon.
      if (
        attempt === 0 &&
        err.status === 429 &&
        typeof err.retryAfterMs === "number" &&
        !/daily/i.test(err.message ?? "")
      ) {
        await sleep(Math.min(Math.max(err.retryAfterMs, 1000), 15_000));
        continue;
      }
      throw error;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}
