import type { Chapter, GlossaryEntry, ProviderConfig, ProviderId } from "./types";
import { listGlossaryEntries, putGlossaryEntry } from "./db";
import { normalizeTagList, termKey } from "./glossary";
import { uid } from "./util";
import { PROVIDERS } from "./translators/types";
import { getProviderMeta } from "./translators/catalog";
import { isDeepSeekWaitAbort } from "./translators/deepseek-gate";

export const FULL_BOOK_GLOSSARY_PROMPT = [
  "You are a meticulous literary localization editor.",
  "Extract an exhaustive terminology glossary from the supplied novel excerpt.",
  "Prioritize every character name, title, alias, location, organization, cultivation or magic term, difficult word, idiom, and slang expression.",
  "Return only a raw JSON array. Do not use markdown fences or commentary.",
  "Each object must contain: term, translation, category, gender, tags, notes.",
  "category must be exactly one of: character, location, word, slang.",
  "gender must be F, M, N, or null. Use null for non-character entries.",
  "tags must be an array of short lowercase English labels such as sect, technique, title, item, creature, organization, family, or nickname. Use [] when none apply. Do not repeat the category as a tag.",
  "Keep translations consistent and natural for a published English edition.",
].join("\n");

// DeepSeek runs through the user's web account, so its glossary request reads
// like a note from a translator instead of a scripted prompt.
export const FULL_BOOK_GLOSSARY_PROMPT_DEEPSEEK = [
  "Hi! I'm preparing a glossary for a novel I'm translating into English.",
  "Please read the excerpt below and list the important terms in it: every character name, title, alias, place, organization, cultivation or magic term, difficult word, idiom and slang expression. New or notable terms from this excerpt only, with natural, consistent English translations for a published edition.",
  "",
  "Please answer with a plain JSON array only — no markdown fences and nothing before or after it. Each item should be an object with these fields: term, translation, category, gender, tags, notes.",
  '- category is exactly one of: "character", "location", "word", "slang".',
  '- gender is "F", "M", "N" or null, and null for things that are not people.',
  '- tags is an array of short lowercase English labels like "sect", "technique", "title", "item", "creature", "organization", "family" or "nickname"; use [] when none apply, and don\'t repeat the category as a tag.',
  "- notes is one short English sentence about the term.",
].join("\n");

export type ExtractedGlossaryItem = {
  term?: string;
  translation?: string;
  category?: string;
  gender?: string | null;
  tags?: unknown;
  notes?: string;
};

export interface FullBookGlossaryProgress {
  done: number;
  total: number;
  saved: number;
  chunkErrors: number;
}

interface GlossaryCheckpoint {
  bookId: string;
  provider: ProviderId;
  model: string;
  totalChunks: number;
  completedChunks: number[];
  saved: number;
  chunkErrors: number;
}

export async function extractFullBookGlossary(options: {
  bookId: string;
  chapters: Chapter[];
  config: ProviderConfig;
  chunkChars: number;
  delayMs: number;
  onProgress?: (progress: FullBookGlossaryProgress) => void;
  shouldPause?: () => boolean;
  shouldStop?: () => boolean;
}): Promise<{ saved: number; errors: number; lastError?: string; stopped?: boolean }> {
  const { bookId, chapters, config, chunkChars, delayMs, onProgress, shouldPause, shouldStop } =
    options;
  const client = PROVIDERS[config.id];
  const meta = getProviderMeta(config.id);
  if (!client.hasKey(config)) {
    throw new Error(`Add your ${meta.name} API key in Settings to extract a glossary.`);
  }
  const model = client.normalizeModel(config.model);

  const paragraphs = chapters.flatMap((chapter) =>
    chapter.paragraphs
      .filter((paragraph) => /[\p{L}\p{N}]/u.test(paragraph))
      .map((paragraph) => `Chapter: ${chapter.title}\n${paragraph}`),
  );
  if (paragraphs.length === 0) throw new Error("This book has no readable text to analyze.");

  const chunks: string[] = [];
  let buffer = "";
  for (const paragraph of paragraphs) {
    if (buffer && buffer.length + paragraph.length + 2 > chunkChars) {
      chunks.push(buffer);
      buffer = "";
    }
    buffer += `${buffer ? "\n\n" : ""}${paragraph}`;
  }
  if (buffer) chunks.push(buffer);

  const checkpointKey = `raynets.full-book-glossary.${bookId}`;
  const checkpoint = loadCheckpoint(checkpointKey, bookId, chunks.length, config.id, model);
  const completed = new Set(checkpoint?.completedChunks ?? []);
  const existing = await listGlossaryEntries(bookId);
  const seen = new Set(existing.map((entry) => termKey(entry.term)));
  let saved = checkpoint?.saved ?? 0;
  let errors = checkpoint?.chunkErrors ?? 0;
  let lastError: string | undefined;
  let delay = Math.max(0, delayMs);

  const report = () =>
    onProgress?.({
      done: completed.size,
      total: chunks.length,
      saved,
      chunkErrors: errors,
    });
  report();

  for (let index = 0; index < chunks.length; index++) {
    if (completed.has(index)) continue;
    while (shouldPause?.() && !shouldStop?.()) await sleep(500);
    if (shouldStop?.()) return { saved, errors, lastError, stopped: true };

    let completedThisChunk = false;
    let rateLimitAttempts = 0;
    while (!completedThisChunk) {
      while (shouldPause?.() && !shouldStop?.()) await sleep(500);
      if (shouldStop?.()) return { saved, errors, lastError, stopped: true };
      const controller = new AbortController();
      const watch = window.setInterval(() => {
        if (shouldPause?.() || shouldStop?.()) controller.abort();
      }, 300);
      try {
        let response: string;
        try {
          const isDeepSeek = config.id === "deepseek";
          response = await client.callRaw(config, {
            system: isDeepSeek ? "" : FULL_BOOK_GLOSSARY_PROMPT,
            user: isDeepSeek
              ? `${FULL_BOOK_GLOSSARY_PROMPT_DEEPSEEK}\n\nHere is excerpt ${index + 1} of ${chunks.length}:\n\n${chunks[index]}`
              : [
                  `This is excerpt ${index + 1} of ${chunks.length} of the book. List new or important terms from this excerpt only.`,
                  "",
                  chunks[index],
                ].join("\n"),
            temperature: 0.25,
            maxOutputTokens: 8192,
            signal: controller.signal,
            waitForHelper: true,
          });
        } finally {
          window.clearInterval(watch);
        }
        const extracted = parseGlossaryResponse(response);
        const timestamp = Date.now();
        for (const item of extracted) {
          const term = item.term?.trim() ?? "";
          const translation = item.translation?.trim() ?? "";
          const key = termKey(term);
          if (!term || !translation || seen.has(key)) continue;
          seen.add(key);
          const category = ["character", "location", "word", "slang"].includes(item.category ?? "")
            ? (item.category as GlossaryEntry["category"])
            : "word";
          const gender =
            item.gender === "F" || item.gender === "M" || item.gender === "N" ? item.gender : null;
          const tags = normalizeTagList(item.tags).filter((tag) => tag !== category);
          await putGlossaryEntry({
            id: `${bookId}:${uid("term")}`,
            bookId,
            term,
            translation,
            category,
            gender,
            tags,
            notes: item.notes?.trim() ?? "",
            createdAt: timestamp,
            updatedAt: timestamp,
          });
          saved++;
        }
        delay = Math.max(0, delayMs);
        completedThisChunk = true;
      } catch (error) {
        if (isDeepSeekWaitAbort(error)) {
          if (shouldStop?.()) return { saved, errors, lastError, stopped: true };
          // Pause cancelled the wait. The next loop waits for Resume, then
          // retries this excerpt without counting an error.
          continue;
        }
        const err = error as Error & { status?: number; fatal?: boolean; retryAfterMs?: number };
        const message = err instanceof Error ? err.message : String(error);
        lastError = message;
        // A bad key or wrong model will fail on every chunk — stop at once.
        if (err.fatal) {
          throw new Error(`Glossary extraction stopped: ${message}`);
        }
        const rateLimited =
          err.status === 429 ||
          /429|quota|rate limit/i.test(message);
        if (rateLimited && rateLimitAttempts < 2) {
          rateLimitAttempts++;
          delay = Math.min(Math.max(delay * 2, 3_000), 60_000);
          if (shouldStop?.()) return { saved, errors, lastError, stopped: true };
          await sleep(Math.min(err.retryAfterMs ?? delay, 60_000));
          if (shouldStop?.()) return { saved, errors, lastError, stopped: true };
          continue;
        }
        errors++;
        completedThisChunk = true;
      }
    }

    completed.add(index);
    saveCheckpoint(checkpointKey, {
      bookId,
      provider: config.id,
      model,
      totalChunks: chunks.length,
      completedChunks: [...completed],
      saved,
      chunkErrors: errors,
    });
    report();
    if (index < chunks.length - 1 && delay > 0) {
      while (shouldPause?.() && !shouldStop?.()) await sleep(500);
      if (shouldStop?.()) return { saved, errors, lastError, stopped: true };
      const until = Date.now() + delay;
      while (Date.now() < until && !shouldStop?.()) {
        await sleep(Math.min(500, Math.max(0, until - Date.now())));
      }
      if (shouldStop?.()) return { saved, errors, lastError, stopped: true };
    }
  }

  if (errors === chunks.length && saved === 0) {
    clearCheckpoint(checkpointKey);
    throw new Error(
      lastError ?? `${meta.name} could not analyze the book with model "${model}". Check the model in Settings.`,
    );
  }

  clearCheckpoint(checkpointKey);
  return { saved, errors, lastError };
}

function loadCheckpoint(
  key: string,
  bookId: string,
  totalChunks: number,
  provider: ProviderId,
  model: string,
): GlossaryCheckpoint | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? "null") as GlossaryCheckpoint | null;
    if (!parsed || parsed.bookId !== bookId || parsed.totalChunks !== totalChunks) return null;
    // A checkpoint from another engine or model cannot be resumed safely.
    if (parsed.provider !== provider || parsed.model !== model) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveCheckpoint(key: string, checkpoint: GlossaryCheckpoint): void {
  try {
    localStorage.setItem(key, JSON.stringify(checkpoint));
  } catch {
    // Checkpoints are helpful but never block extraction when storage is full.
  }
}

function clearCheckpoint(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore storage cleanup failures.
  }
}

export function parseGlossaryResponse(
  raw: string,
  invalidMessage = "The AI returned glossary data that was not valid JSON. The studio will retry this part.",
): ExtractedGlossaryItem[] {
  let text = raw.trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) text = fenced[1].trim();
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start >= 0 && end > start) text = text.slice(start, end + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(invalidMessage);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Glossary response was not a JSON array.");
  }
  return parsed as ExtractedGlossaryItem[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}
