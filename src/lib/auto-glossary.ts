// Automatic character scan after a book is imported.
// One quick AI request reads the opening of the book and saves the main
// characters to the glossary. A background scan then reads the rest of the
// book in large parts for more characters, with progress, pause, and stop
// controls. It waits while translations run and pauses when the tab is
// hidden to save API quota.
//
// Scans run one at a time across books. A paused scan yields the worker so
// another book can scan; it keeps its progress, checkpoint, and Web Lock and
// can be resumed from the scan bar. The Web Lock stops a second tab from
// restoring and resuming the same book at the same time.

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
import { isForegroundApiWorkActive } from "./api-busy";

/** Text size of one background scan request, in source characters. */
export const BACKGROUND_SCAN_CHUNK_CHARS = 16000;
/** Hard cap on background scan requests for one book. */
export const BACKGROUND_SCAN_MAX_CHUNKS = 20;
/** Stop early after this many parts in a row add no new characters. */
export const BACKGROUND_SCAN_EMPTY_STREAK_LIMIT = 3;

/** Opening excerpt size for the quick scan, in source characters. */
const AUTO_CHARACTER_CHAR_LIMIT = 6000;
const MIN_EXCERPT_CHARS = 20;
const MIN_BACKGROUND_CHARS = 200;
const MIN_STORY_CHAPTER_CHARS = 200;
const CHECKPOINT_PREFIX = "raynets.auto-character-scan.";
const KNOWN_NAMES_BUDGET = 1500;
const SCAN_LOCK_PREFIX = "raynets-auto-character-scan:";

const CHARACTER_RULES = [
  "Return only a raw JSON array. Do not use markdown fences or commentary.",
  "Each object must contain: term, translation, category, gender, tags, notes.",
  "term must be the name exactly as written in the source text. Preserve the original script.",
  "translation must be the character's English name or romanization for a published English edition.",
  'category must be exactly "character".',
  'gender must be "F", "M", "N", or null when unknown.',
  "tags must be an array of short lowercase English labels such as protagonist, antagonist, supporting, minor, family, sect, title, nickname, or alias. Use [] when none apply. Do not repeat the category as a tag.",
  "notes must be one short English sentence that says who the character is and their role or relationship.",
  "Include only named people or named sentient characters. Do not include places, organizations, or generic titles. List each character once with the most complete name.",
];

const OPENING_CHARACTER_PROMPT = [
  "You are a meticulous literary localization editor.",
  "Identify every named character in the opening excerpt of this book.",
  ...CHARACTER_RULES,
  "Return [] when the excerpt has no named characters.",
].join("\n");

const BACKGROUND_CHARACTER_PROMPT = [
  "You are a meticulous literary localization editor.",
  "Identify named characters in this later excerpt of a book. Include characters that are new, and characters that now appear with a more complete name.",
  ...CHARACTER_RULES,
  "Skip every name in the already-known character list. Return [] when the excerpt adds no new named characters.",
].join("\n");

function chapterTextLength(chapter: Chapter): number {
  let total = 0;
  for (const paragraph of chapter.paragraphs) total += paragraph.trim().length;
  return total;
}

/**
 * Every non-empty paragraph of the story. Leading front matter (title and
 * copyright pages) is skipped when a later chapter has real text.
 */
function storyParagraphs(chapters: Chapter[]): string[] {
  let start = 0;
  if (chapters.length > 1) {
    const firstStory = chapters.findIndex(
      (chapter) => chapterTextLength(chapter) >= MIN_STORY_CHAPTER_CHARS,
    );
    if (firstStory > 0) start = firstStory;
  }
  const paragraphs: string[] = [];
  for (let i = start; i < chapters.length; i++) {
    for (const paragraph of chapters[i].paragraphs) {
      const text = paragraph.trim();
      if (text) paragraphs.push(text);
    }
  }
  return paragraphs;
}

interface OpeningTake {
  text: string;
  /** Index of the first paragraph the opening excerpt did not fully cover. */
  nextIndex: number;
}

/**
 * Take the opening text up to maxChars. The last paragraph is trimmed when it
 * crosses the limit, and nextIndex points at that paragraph so the background
 * scan can read its missing tail with context.
 */
function takeOpening(paragraphs: string[], maxChars: number): OpeningTake {
  const parts: string[] = [];
  let used = 0;
  let i = 0;
  for (; i < paragraphs.length; i++) {
    const text = paragraphs[i];
    const gap = parts.length > 0 ? 2 : 0;
    const remaining = maxChars - used - gap;
    if (remaining <= 0) break;
    if (text.length > remaining) {
      const head = text.slice(0, remaining).trim();
      if (head) parts.push(head);
      break;
    }
    parts.push(text);
    used += gap + text.length;
    if (used >= maxChars) {
      i++;
      break;
    }
  }
  return { text: parts.join("\n\n"), nextIndex: i };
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
  return takeOpening(storyParagraphs(chapters), maxChars).text;
}

export interface BackgroundScanPlan {
  chunks: string[];
  /** True when more text remains after the last planned part. */
  capped: boolean;
}

/**
 * Split the text after the opening excerpt into large parts for the
 * background scan. At most maxChunks parts are returned so one book never
 * spends more than a fixed number of requests.
 */
export function buildBackgroundPlan(
  chapters: Chapter[],
  maxChars = BACKGROUND_SCAN_CHUNK_CHARS,
  maxChunks = BACKGROUND_SCAN_MAX_CHUNKS,
): BackgroundScanPlan {
  const paragraphs = storyParagraphs(chapters);
  const { nextIndex } = takeOpening(paragraphs, AUTO_CHARACTER_CHAR_LIMIT);
  const rest = paragraphs.slice(nextIndex);
  const restChars = rest.reduce((total, text) => total + text.length, 0);
  if (restChars < MIN_BACKGROUND_CHARS) return { chunks: [], capped: false };

  const chunks: string[] = [];
  let buffer = "";
  let capped = false;

  const pushChunk = (text: string): boolean => {
    if (chunks.length >= maxChunks) {
      capped = true;
      return false;
    }
    const trimmed = text.trim();
    if (trimmed) chunks.push(trimmed);
    return true;
  };
  const flush = (): void => {
    if (!buffer) return;
    pushChunk(buffer);
    buffer = "";
  };

  outer: for (let i = 0; i < rest.length; i++) {
    if (capped) break;
    const text = rest[i];
    if (text.length > maxChars) {
      flush();
      if (capped) break;
      for (let pos = 0; pos < text.length; pos += maxChars) {
        if (!pushChunk(text.slice(pos, pos + maxChars))) break outer;
      }
      continue;
    }
    const candidate = buffer ? `${buffer}\n\n${text}` : text;
    if (buffer && candidate.length > maxChars) {
      flush();
      if (capped) break;
      buffer = text;
    } else {
      buffer = candidate;
    }
  }
  if (!capped) flush();
  return { chunks, capped };
}

function collectKnownNames(knownNames: string[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  let budget = KNOWN_NAMES_BUDGET;
  for (const raw of knownNames) {
    const name = raw.trim();
    if (!name || seen.has(name)) continue;
    if (name.length > budget) break;
    seen.add(name);
    names.push(name);
    budget -= name.length + 2;
  }
  return names;
}

// DeepSeek runs through the user's web account, so its character scan reads
// like a note from a translator instead of a scripted prompt.
const DEEPSEEK_CHARACTER_RULES = [
  "Please answer with a plain JSON array only — no markdown fences and nothing before or after it. Give [] if there are no named characters.",
  "Each item should be an object with these fields:",
  "- term: the name exactly as written in the original text, in its original script",
  "- translation: the character's English name or romanization for a published English edition",
  '- category: always "character"',
  '- gender: "F", "M", "N" or null when unknown',
  '- tags: short lowercase English labels like "protagonist", "antagonist", "supporting", "minor", "family", "sect", "title", "nickname" or "alias"; use [] if none apply, and don\'t repeat the category as a tag',
  "- notes: one short English sentence about who the character is and their role or relationship",
  "- Only named people or named sentient characters — no places, organizations or generic titles. List each character once, with the most complete name.",
].join("\n");

/** A natural single-message prompt for DeepSeek character scans. */
export function buildDeepSeekCharacterPrompt(
  kind: "opening" | "background",
  title: string,
  part: number,
  total: number,
  knownNames: string[],
  excerpt: string,
): string {
  const book = title.trim() ? `“${title.trim()}”` : "this book";
  const lines: string[] = [];
  if (kind === "opening") {
    lines.push(
      `Hi! I just started translating ${book} and I'm putting together a list of its characters. Could you read this opening excerpt and tell me the names of every character in it?`,
      "",
      "Here is the excerpt:",
      excerpt,
      "",
      DEEPSEEK_CHARACTER_RULES,
    );
  } else {
    const names = collectKnownNames(knownNames);
    lines.push(
      `Hi again! I'm still building the character list for ${book}. Here is part ${part} of ${total} of the book — please name any characters that are new, or that now appear with a fuller name. Skip anyone already on the list, and give [] if nobody new shows up.`,
      "",
      names.length > 0
        ? `Already on the list: ${names.join(", ")}.`
        : "There is no one on the list yet.",
      "",
      "Here is the excerpt:",
      excerpt,
      "",
      DEEPSEEK_CHARACTER_RULES,
    );
  }
  return `${lines.join("\n")}\n\nThanks!`;
}

/** Build the user message for one background scan part. */
export function buildBackgroundUserPrompt(
  title: string,
  part: number,
  total: number,
  knownNames: string[],
  excerpt: string,
): string {
  const names = collectKnownNames(knownNames);
  const lines = [
    `This is part ${part} of ${total} of the rest of the book “${title}”. Find named characters in this excerpt that are not in the already-known list.`,
  ];
  lines.push(
    names.length > 0
      ? `Already-known characters: ${names.join(", ")}.`
      : "The already-known character list is empty.",
  );
  lines.push("", excerpt);
  return lines.join("\n");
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

// ── Scan progress store (for the scan bar) ────────────────────────────────

export type AutoScanPhase = "opening" | "queued" | "scanning" | "waiting" | "paused";

export interface AutoScanState {
  bookId: string;
  title: string;
  phase: AutoScanPhase;
  /** Parts finished in the rest-of-book scan. */
  done: number;
  /** Parts planned for the rest-of-book scan. */
  total: number;
  /** New characters saved by the background scan so far. */
  found: number;
  /** True while a request is still running after Pause was pressed. */
  finishing: boolean;
  /** Why the scan is paused, or null. */
  pauseReason: "user" | "hidden" | null;
  /** Short status line for waits and pauses. */
  note: string | null;
}

let scanStates: AutoScanState[] = [];
const scanStateByBook = new Map<string, AutoScanState>();
const scanListeners = new Set<() => void>();

const PHASE_ORDER: Record<AutoScanPhase, number> = {
  opening: 0,
  scanning: 1,
  waiting: 2,
  queued: 3,
  paused: 4,
};

function publishStates(): void {
  scanStates = [...scanStateByBook.values()].sort(
    (a, b) => PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase],
  );
  for (const listener of scanListeners) {
    try {
      listener();
    } catch {
      // A listener must never stop the scan.
    }
  }
}

function updateScanState(
  bookId: string,
  patch: Partial<Omit<AutoScanState, "bookId" | "title">>,
): void {
  const current = scanStateByBook.get(bookId);
  if (!current) return;
  const next = { ...current, ...patch };
  let changed = false;
  for (const key of Object.keys(patch) as Array<keyof AutoScanState>) {
    if (current[key] !== next[key]) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  scanStateByBook.set(bookId, next);
  publishStates();
}

function setScanState(state: AutoScanState): void {
  scanStateByBook.set(state.bookId, state);
  publishStates();
}

function removeScanState(bookId: string): void {
  if (scanStateByBook.delete(bookId)) publishStates();
}

/** Snapshot of every active or paused automatic scan, for the scan bar. */
export function getAutoCharacterScans(): AutoScanState[] {
  return scanStates;
}

export function subscribeAutoCharacterScans(listener: () => void): () => void {
  scanListeners.add(listener);
  return () => {
    scanListeners.delete(listener);
  };
}

// ── Background job state ──────────────────────────────────────────────────

interface BackgroundJob {
  book: Book;
  chunks: string[];
  capped: boolean;
  /** Next part to scan. */
  index: number;
  found: number;
  emptyStreak: number;
  /** False until the first request is sent (skips the rest delay). */
  hasCalled: boolean;
  paused: "user" | "hidden" | null;
  stopped: boolean;
  inFlight: boolean;
  /** True while the worker is running this job. */
  started: boolean;
  lockRelease: (() => void) | null;
}

type BackgroundOutcome = "done" | "paused" | "stopped";
type ReadyResult = "ready" | "paused" | "stopped";

interface ScanCheckpoint {
  bookId: string;
  nextIndex: number;
  total: number;
  found: number;
  emptyStreak: number;
  updatedAt: number;
}

interface ScanLock {
  release: () => void;
}

/** Sentinel thrown when a pause or stop interrupts a rate-limit wait. */
const SCAN_YIELD = Symbol("background-scan-yield");

const backgroundQueue: BackgroundJob[] = [];
const backgroundByBook = new Map<string, BackgroundJob>();
const suppressedBooks = new Set<string>();
let backgroundProcessing = false;
let visibilityWatcherAttached = false;
let restorePromise: Promise<void> | null = null;

function bgToastId(bookId: string): string {
  return `auto-character-bg-${bookId}`;
}

function jobScanState(
  job: BackgroundJob,
  phase: AutoScanPhase,
  extra: Partial<AutoScanState> = {},
): AutoScanState {
  return {
    bookId: job.book.id,
    title: job.book.title,
    phase,
    done: job.index,
    total: job.chunks.length,
    found: job.found,
    finishing: false,
    pauseReason: null,
    note: null,
    ...extra,
  };
}

function checkpointKey(bookId: string): string {
  return `${CHECKPOINT_PREFIX}${bookId}`;
}

function saveCheckpoint(job: BackgroundJob): void {
  if (typeof localStorage === "undefined") return;
  if (job.index <= 0 || job.index >= job.chunks.length) return;
  try {
    const checkpoint: ScanCheckpoint = {
      bookId: job.book.id,
      nextIndex: job.index,
      total: job.chunks.length,
      found: job.found,
      emptyStreak: job.emptyStreak,
      updatedAt: Date.now(),
    };
    localStorage.setItem(checkpointKey(job.book.id), JSON.stringify(checkpoint));
  } catch {
    // Checkpoints are optional. The scan continues when storage is full.
  }
}

function clearCheckpoint(bookId: string): void {
  try {
    localStorage.removeItem(checkpointKey(bookId));
  } catch {
    // Ignore storage cleanup failures.
  }
}

// ── Web Lock: one tab at a time per book ──────────────────────────────────

function tryAcquireScanLock(bookId: string): Promise<ScanLock | null> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return Promise.resolve({ release: () => undefined });
  return new Promise((resolve) => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((done) => {
      releaseGate = done;
    });
    let settled = false;
    const finish = (value: ScanLock | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      void locks
        .request(
          `${SCAN_LOCK_PREFIX}${bookId}`,
          { ifAvailable: true },
          async (lock) => {
            if (!lock) {
              finish(null);
              return;
            }
            finish({ release: () => releaseGate() });
            await gate;
          },
        )
        .catch(() => finish({ release: () => undefined }));
    } catch {
      // Private modes or old browsers without Web Locks: continue without it.
      finish({ release: () => undefined });
    }
  });
}

function releaseJobLock(job: BackgroundJob): void {
  const release = job.lockRelease;
  job.lockRelease = null;
  if (release) {
    try {
      release();
    } catch {
      // Ignore lock release failures.
    }
  }
}

function cleanupJob(job: BackgroundJob): void {
  releaseJobLock(job);
  if (backgroundByBook.get(job.book.id) === job) {
    backgroundByBook.delete(job.book.id);
    removeScanState(job.book.id);
    clearCheckpoint(job.book.id);
  }
}

// ── Quick opening scan queue ──────────────────────────────────────────────

interface QueuedScan {
  book: Book;
  resolve: () => void;
}

const queue: QueuedScan[] = [];
const pending = new Map<string, Promise<void>>();
let processing = false;

/**
 * Wait until the quick opening scan for this book ends. Resolves at once when
 * no quick scan is active. The background scan of the rest of the book is not
 * awaited: translation and manual extraction can start as soon as the opening
 * scan is done. They stop the background scan for that book.
 */
export function awaitAutoCharacterScan(bookId: string): Promise<void> {
  return pending.get(bookId) ?? Promise.resolve();
}

/** Queue the automatic character scan after a book is imported. */
export function queueAutoCharacterScan(book: Book): void {
  if (
    typeof window === "undefined" ||
    pending.has(book.id) ||
    backgroundByBook.has(book.id) ||
    suppressedBooks.has(book.id)
  ) {
    return;
  }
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
    const plan = buildBackgroundPlan(chapters);

    setScanState({
      bookId: book.id,
      title: book.title,
      phase: "opening",
      done: 0,
      total: 0,
      found: 0,
      finishing: false,
      pauseReason: null,
      note: "Reading the opening chapters for characters.",
    });

    let quickDone = false;
    try {
      toast.loading(`Scanning “${book.title}” for characters…`, { id: toastId });
      const raw = await callCharacterScan(engine, excerpt);
      const items = parseGlossaryResponse(
        raw,
        "The AI returned character data that was not valid JSON.",
      );
      if (items.length === 0) {
        toast.message(`No named characters found in the opening of “${book.title}”.`, {
          id: toastId,
          description:
            plan.chunks.length > 0
              ? "The background scan will look for characters in the rest of the book."
              : "Open the glossary to scan the whole book for more terms.",
          action: { label: "Open glossary", onClick: openGlossary(book.id) },
        });
      } else {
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
        } else {
          await putGlossaryEntries(entries);
          toast.success(
            `Added ${entries.length} character${entries.length === 1 ? "" : "s"} to the glossary for “${book.title}”.`,
            { id: toastId, action: { label: "Open glossary", onClick: openGlossary(book.id) } },
          );
        }
      }
      quickDone = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(`Character scan did not finish: ${message.slice(0, 240)}`, {
        id: toastId,
        description: "You can run Extract on the glossary page to try again.",
      });
    }
    if (!quickDone) return;

    // Continue with the rest of the book in the background.
    const latest = loadSettings();
    if (latest.autoCharacterScan === false || suppressedBooks.has(book.id)) return;
    if (!getActiveEngine(latest).ready) return;
    if (!(await getBook(book.id))) return;
    if (plan.chunks.length === 0) return;
    queueBackgroundJob(book, plan.chunks, plan.capped);
  } finally {
    // If no background scan took over the progress bar, remove it.
    if (!backgroundByBook.has(book.id)) removeScanState(book.id);
  }
}

// ── Background scan ───────────────────────────────────────────────────────

function queueBackgroundJob(book: Book, chunks: string[], capped: boolean): void {
  if (suppressedBooks.has(book.id) || backgroundByBook.has(book.id)) return;
  const job: BackgroundJob = {
    book,
    chunks,
    capped,
    index: 0,
    found: 0,
    emptyStreak: 0,
    hasCalled: false,
    paused: null,
    stopped: false,
    inFlight: false,
    started: false,
    lockRelease: null,
  };
  backgroundByBook.set(book.id, job);
  backgroundQueue.push(job);
  const queued = backgroundProcessing;
  const note = queued ? "Waiting for another scan to finish." : null;
  if (scanStateByBook.has(book.id)) {
    updateScanState(book.id, {
      phase: queued ? "queued" : "scanning",
      done: 0,
      total: chunks.length,
      found: 0,
      finishing: false,
      pauseReason: null,
      note,
    });
  } else {
    setScanState(
      jobScanState(job, queued ? "queued" : "scanning", { note }),
    );
  }
  ensureVisibilityWatcher();
  void pumpBackground();
}

async function pumpBackground(): Promise<void> {
  if (backgroundProcessing) return;
  backgroundProcessing = true;
  try {
    while (backgroundQueue.length > 0) {
      const job = backgroundQueue.shift()!;
      if (job.stopped || job.paused) continue;
      job.started = true;
      let outcome: BackgroundOutcome = "done";
      try {
        if (!job.lockRelease) {
          const lock = await tryAcquireScanLock(job.book.id);
          job.lockRelease = lock?.release ?? null;
          if (job.stopped) {
            cleanupJob(job);
            continue;
          }
          if (!lock) {
            // Another tab already scans this book. Drop this tab's copy
            // without clearing the shared checkpoint.
            if (backgroundByBook.get(job.book.id) === job) {
              backgroundByBook.delete(job.book.id);
              removeScanState(job.book.id);
            }
            continue;
          }
        }
        outcome = await runBackgroundJob(job);
      } catch (error) {
        console.warn("Background character scan failed:", error);
        outcome = "done";
      } finally {
        job.started = false;
        job.inFlight = false;
      }
      if (outcome !== "paused") cleanupJob(job);
    }
  } finally {
    backgroundProcessing = false;
    if (backgroundQueue.length > 0) void pumpBackground();
  }
}

function ensureVisibilityWatcher(): void {
  if (visibilityWatcherAttached || typeof document === "undefined") return;
  visibilityWatcherAttached = true;
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) return;
    for (const job of backgroundByBook.values()) {
      if (job.started && !job.stopped && !job.paused) {
        pauseBackgroundJob(job, "hidden");
      }
    }
  });
}

function pauseBackgroundJob(job: BackgroundJob, reason: "user" | "hidden"): void {
  if (job.stopped || job.paused) return;
  job.paused = reason;
  updateScanState(job.book.id, {
    phase: "paused",
    pauseReason: reason,
    finishing: job.inFlight,
    note: reason === "hidden" ? "The tab was hidden. Press Resume to continue." : null,
  });
  saveCheckpoint(job);
  if (reason === "hidden") {
    toast.message("Character scan paused because the tab was hidden.", {
      id: `auto-character-hidden-${job.book.id}`,
      description: "Press Resume on the scan bar to continue.",
      action: { label: "Resume", onClick: () => resumeAutoCharacterScan(job.book.id) },
      duration: 6000,
    });
  }
}

/** Pause the background scan for one book. */
export function pauseAutoCharacterScan(bookId: string): void {
  const job = backgroundByBook.get(bookId);
  if (!job) return;
  pauseBackgroundJob(job, "user");
}

/** Resume a paused background scan. */
export function resumeAutoCharacterScan(bookId: string): void {
  const job = backgroundByBook.get(bookId);
  if (!job || !job.paused || job.stopped) return;
  job.paused = null;
  toast.dismiss(`auto-character-hidden-${bookId}`);
  const busy = isForegroundApiWorkActive();
  const running = job.started;
  const blockedByWorker = !running && backgroundProcessing;
  updateScanState(bookId, {
    phase: busy ? "waiting" : blockedByWorker ? "queued" : "scanning",
    pauseReason: null,
    finishing: false,
    note: busy
      ? "Waiting for the translation to finish. The scan continues on its own."
      : blockedByWorker
        ? "Waiting for another scan to finish."
        : null,
    done: job.index,
    total: job.chunks.length,
    found: job.found,
  });
  if (!running) {
    if (!backgroundQueue.includes(job)) backgroundQueue.push(job);
    void pumpBackground();
  }
}

/**
 * Stop the background scan for one book and remove its scan bar. Manual
 * glossary extraction calls this with silent: true because the full scan
 * replaces the background scan.
 */
export function stopAutoCharacterScan(
  bookId: string,
  options: { silent?: boolean } = {},
): void {
  suppressedBooks.add(bookId);
  clearCheckpoint(bookId);
  const job = backgroundByBook.get(bookId);
  if (!job) return;
  job.stopped = true;
  job.paused = null;
  const queuedAt = backgroundQueue.indexOf(job);
  if (queuedAt >= 0) backgroundQueue.splice(queuedAt, 1);
  backgroundByBook.delete(bookId);
  removeScanState(bookId);
  releaseJobLock(job);
  toast.dismiss(`auto-character-hidden-${bookId}`);
  if (!options.silent) {
    toast.message(`Character scan stopped for “${job.book.title}”.`, {
      id: bgToastId(bookId),
      description: "Characters found so far are saved in the glossary.",
      action: { label: "Open glossary", onClick: openGlossary(bookId) },
    });
  }
}

/** Stop every background scan (used when the user turns the setting off). */
export function stopAllAutoCharacterScans(): void {
  for (const bookId of [...backgroundByBook.keys()]) {
    stopAutoCharacterScan(bookId, { silent: true });
  }
}

async function waitDelay(job: BackgroundJob, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until && !job.stopped && !job.paused) {
    await sleep(Math.min(500, Math.max(0, until - Date.now())));
  }
}

/**
 * Wait until the scan may send its next request. Returns "paused" or
 * "stopped" when the job must yield to the worker. Shows a waiting state
 * while a translation is running so no API quota is spent at the same time.
 */
async function waitUntilReady(job: BackgroundJob): Promise<ReadyResult> {
  for (;;) {
    if (job.stopped) return "stopped";
    if (job.paused) return "paused";
    if (typeof document !== "undefined" && document.hidden) {
      pauseBackgroundJob(job, "hidden");
      return "paused";
    }
    if (isForegroundApiWorkActive()) {
      updateScanState(job.book.id, {
        phase: "waiting",
        pauseReason: null,
        note: "Waiting for the translation to finish. The scan continues on its own.",
        done: job.index,
        total: job.chunks.length,
        found: job.found,
        finishing: false,
      });
      await sleep(800);
      continue;
    }
    updateScanState(job.book.id, {
      phase: "scanning",
      pauseReason: null,
      note: null,
      done: job.index,
      total: job.chunks.length,
      found: job.found,
      finishing: false,
    });
    return "ready";
  }
}

function stopBackgroundWithError(job: BackgroundJob, message: string): void {
  toast.error(`Character scan stopped: ${message.slice(0, 200)}`, {
    id: bgToastId(job.book.id),
    description:
      "Characters found so far are saved in the glossary. Run Extract on the glossary page to scan the rest.",
    action: { label: "Open glossary", onClick: openGlossary(job.book.id) },
  });
}

async function runBackgroundJob(job: BackgroundJob): Promise<BackgroundOutcome> {
  const bookId = job.book.id;
  updateScanState(bookId, {
    phase: "scanning",
    done: job.index,
    total: job.chunks.length,
    found: job.found,
    finishing: false,
    pauseReason: null,
    note: null,
  });

  let earlyStop = false;

  while (job.index < job.chunks.length) {
    const ready = await waitUntilReady(job);
    if (ready !== "ready") return ready;

    if (job.hasCalled) {
      const delayMs = Math.max(0, loadSettings().glossaryChunkDelayMs ?? 3000);
      if (delayMs > 0) {
        await waitDelay(job, delayMs);
        if (job.stopped) return "stopped";
        if (job.paused) return "paused";
        const afterDelay = await waitUntilReady(job);
        if (afterDelay !== "ready") return afterDelay;
      }
    }

    const settings = loadSettings();
    if (settings.autoCharacterScan === false) return "done";
    const engine = getActiveEngine(settings);
    if (!engine.ready) {
      toast.message("Character scan stopped because the API key is missing.", {
        id: bgToastId(bookId),
        description: "Add a key in Settings, then run Extract on the glossary page.",
      });
      return "done";
    }
    if (!(await getBook(bookId))) {
      toast.dismiss(bgToastId(bookId));
      return "done";
    }

    let knownNames: string[] = [];
    try {
      const existing = (await listGlossaryEntries(bookId)).filter(
        (entry) => entry.bookId === bookId,
      );
      knownNames = existing
        .filter((entry) => entry.category === "character")
        .map((entry) => entry.term);
    } catch {
      knownNames = [];
    }

    // Check once more right before spending a request. A translation may have
    // started, or the user may have paused or stopped the scan.
    const readyBeforeCall = await waitUntilReady(job);
    if (readyBeforeCall !== "ready") return readyBeforeCall;

    job.inFlight = true;
    let raw: string;
    try {
      raw = await callCharacterChunk(job, engine, knownNames);
    } catch (error) {
      job.inFlight = false;
      if (error === SCAN_YIELD) return job.stopped ? "stopped" : "paused";
      if (job.stopped) return "stopped";
      if (job.paused) return "paused";
      const message = error instanceof Error ? error.message : String(error);
      stopBackgroundWithError(job, message);
      return "done";
    }
    job.inFlight = false;

    let entries: GlossaryEntry[] = [];
    try {
      const items = parseGlossaryResponse(
        raw,
        "The AI returned character data that was not valid JSON.",
      );
      // If the user stopped the scan while the request ran, keep the already
      // paid result out of the glossary and end without a message.
      if (job.stopped) return "stopped";
      if (!(await getBook(bookId))) return "done";
      // Re-read the glossary right before saving so entries added by the user,
      // another tab, or a manual scan are never duplicated.
      const freshExisting = (await listGlossaryEntries(bookId)).filter(
        (entry) => entry.bookId === bookId,
      );
      entries = buildCharacterEntries(
        bookId,
        items,
        freshExisting.map((entry) => entry.term),
      );
      if (entries.length > 0) await putGlossaryEntries(entries);
    } catch (error) {
      if (job.stopped) return "stopped";
      const message = error instanceof Error ? error.message : String(error);
      stopBackgroundWithError(job, message);
      return "done";
    }

    job.index++;
    job.hasCalled = true;
    job.found += entries.length;
    job.emptyStreak = entries.length === 0 ? job.emptyStreak + 1 : 0;
    if (job.stopped) return "stopped";
    updateScanState(bookId, {
      done: job.index,
      found: job.found,
      finishing: false,
    });
    saveCheckpoint(job);
    if (job.paused) return "paused";

    if (
      job.emptyStreak >= BACKGROUND_SCAN_EMPTY_STREAK_LIMIT &&
      job.index < job.chunks.length
    ) {
      earlyStop = true;
      break;
    }
  }

  if (job.stopped) return "stopped";
  finishBackgroundScan(job, earlyStop);
  return "done";
}

function finishBackgroundScan(job: BackgroundJob, earlyStop: boolean): void {
  const count = job.found;
  const title = job.book.title;
  const toastId = bgToastId(job.book.id);
  const description = earlyStop
    ? `Stopped early after ${BACKGROUND_SCAN_EMPTY_STREAK_LIMIT} parts in a row had no new characters. Run Extract on the glossary page for a full scan.`
    : job.capped
      ? `Scanned the first ${job.chunks.length} parts to limit API use. Run Extract on the glossary page to scan the full book.`
      : undefined;
  const options = {
    id: toastId,
    action: { label: "Open glossary", onClick: openGlossary(job.book.id) },
    ...(description ? { description } : {}),
  };
  if (count > 0) {
    toast.success(
      `Character scan finished for “${title}”. Added ${count} new character${count === 1 ? "" : "s"}.`,
      options,
    );
  } else {
    toast.message(`Character scan finished for “${title}”. No new characters were found.`, options);
  }
}

type ScanEngine = ReturnType<typeof getActiveEngine>;

async function callCharacterChunk(
  job: BackgroundJob,
  engine: Pick<ScanEngine, "cfg" | "client">,
  knownNames: string[],
): Promise<string> {
  if (!engine.cfg) throw new Error("No engine configuration found.");
  const useNaturalPrompt = engine.cfg.id === "deepseek";
  const request = {
    system: useNaturalPrompt ? "" : BACKGROUND_CHARACTER_PROMPT,
    user: useNaturalPrompt
      ? buildDeepSeekCharacterPrompt(
          "background",
          job.book.title,
          job.index + 1,
          job.chunks.length,
          knownNames,
          job.chunks[job.index],
        )
      : buildBackgroundUserPrompt(
          job.book.title,
          job.index + 1,
          job.chunks.length,
          knownNames,
          job.chunks[job.index],
        ),
    temperature: 0.2,
    maxOutputTokens: 4096,
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return await engine.client.callRaw(engine.cfg, request);
    } catch (error) {
      const err = error as Error & { status?: number; retryAfterMs?: number };
      const message = err.message ?? "";
      // One short retry when the provider asks us to wait, but not for a
      // daily cap that will not reset soon and never more than once per part.
      if (
        attempt === 0 &&
        err.status === 429 &&
        !/daily/i.test(message) &&
        !job.stopped &&
        !job.paused
      ) {
        const wait = Math.min(Math.max(err.retryAfterMs ?? 5_000, 1_000), 20_000);
        updateScanState(job.book.id, {
          note: `Rate limit reached. Trying this part again in ${Math.max(1, Math.round(wait / 1000))}s.`,
        });
        job.inFlight = false;
        await waitDelay(job, wait);
        if (job.stopped || job.paused) throw SCAN_YIELD;
        if ((await waitUntilReady(job)) !== "ready") throw SCAN_YIELD;
        job.inFlight = true;
        continue;
      }
      throw error;
    }
  }
}

// ── Saved progress across page reloads ────────────────────────────────────

function readLocalStorageKeys(): string[] {
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key) keys.push(key);
    }
  } catch {
    // Storage can be blocked by browser privacy settings.
  }
  return keys;
}

function clearAllCheckpoints(): void {
  for (const key of readLocalStorageKeys()) {
    if (!key.startsWith(CHECKPOINT_PREFIX)) continue;
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage cleanup failures.
    }
  }
}

/**
 * Restore saved, unfinished background scans as paused after a page reload.
 * Nothing is sent to the AI until the user presses Resume. A Web Lock keeps a
 * second tab from restoring a book that a live tab already owns.
 */
export function restoreAutoCharacterScanCheckpoints(): Promise<void> {
  if (typeof window === "undefined" || typeof localStorage === "undefined") {
    return Promise.resolve();
  }
  if (restorePromise) return restorePromise;
  restorePromise = (async () => {
    const keys = readLocalStorageKeys().filter((key) => key.startsWith(CHECKPOINT_PREFIX));
    if (keys.length === 0) return;
    if (loadSettings().autoCharacterScan === false) {
      clearAllCheckpoints();
      return;
    }
    for (const key of keys) {
      const bookId = key.slice(CHECKPOINT_PREFIX.length);
      if (!bookId) continue;
      if (pending.has(bookId) || backgroundByBook.has(bookId)) continue;
      if (suppressedBooks.has(bookId)) {
        clearCheckpoint(bookId);
        continue;
      }
      let parsed: ScanCheckpoint | null = null;
      try {
        parsed = JSON.parse(localStorage.getItem(key) ?? "null") as ScanCheckpoint | null;
      } catch {
        parsed = null;
      }
      if (
        !parsed ||
        parsed.bookId !== bookId ||
        !Number.isInteger(parsed.nextIndex) ||
        parsed.nextIndex <= 0
      ) {
        clearCheckpoint(bookId);
        continue;
      }
      let book: Book | undefined;
      let plan: BackgroundScanPlan | null = null;
      try {
        book = await getBook(bookId);
        if (book) plan = buildBackgroundPlan(await listChapters(bookId));
      } catch {
        book = undefined;
      }
      if (
        !book ||
        !plan ||
        plan.chunks.length !== parsed.total ||
        parsed.nextIndex >= plan.chunks.length
      ) {
        clearCheckpoint(bookId);
        continue;
      }
      if (pending.has(bookId) || backgroundByBook.has(bookId)) continue;
      const lock = await tryAcquireScanLock(bookId);
      if (!lock) {
        // A live tab still owns this scan. Leave its checkpoint alone.
        continue;
      }
      if (
        pending.has(bookId) ||
        backgroundByBook.has(bookId) ||
        suppressedBooks.has(bookId)
      ) {
        lock.release();
        if (suppressedBooks.has(bookId)) clearCheckpoint(bookId);
        continue;
      }
      const job: BackgroundJob = {
        book,
        chunks: plan.chunks,
        capped: plan.capped,
        index: parsed.nextIndex,
        found: Math.max(0, Math.round(parsed.found) || 0),
        emptyStreak: Math.max(0, Math.round(parsed.emptyStreak) || 0),
        hasCalled: true,
        paused: "user",
        stopped: false,
        inFlight: false,
        started: false,
        lockRelease: lock.release,
      };
      backgroundByBook.set(bookId, job);
      setScanState(
        jobScanState(job, "paused", {
          pauseReason: "user",
          note: "Paused. Press Resume to continue.",
        }),
      );
      ensureVisibilityWatcher();
    }
  })();
  return restorePromise;
}

// ── Quick opening request ─────────────────────────────────────────────────

async function callCharacterScan(
  engine: Pick<ScanEngine, "cfg" | "client">,
  excerpt: string,
): Promise<string> {
  if (!engine.cfg) throw new Error("No engine configuration found.");
  const useNaturalPrompt = engine.cfg.id === "deepseek";
  const request = {
    system: useNaturalPrompt ? "" : OPENING_CHARACTER_PROMPT,
    user: useNaturalPrompt
      ? buildDeepSeekCharacterPrompt("opening", "", 1, 1, [], excerpt)
      : [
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
