// Shared translation and proofreading prompts and the numbered-paragraph
// parser. Every provider receives the same instructions and returns the same
// shape, so switching engines never changes how chapters are assembled.

import type { GlossaryEntry, Quality } from "../types";
import { entryTags } from "../glossary";
import type { TranslateRequest } from "./types";

export function buildTranslationPrompts(req: TranslateRequest): {
  system: string;
  user: string;
} {
  const glossaryBlock = buildGlossaryBlock(req.glossary, req.paragraphs, req.contextHint);
  return {
    system: buildSystemPrompt(req, glossaryBlock),
    user: buildUserPrompt(req, !!glossaryBlock),
  };
}

export interface ReviewRequest {
  /** Translated English paragraphs to proofread. */
  paragraphs: string[];
  /** Matching source paragraphs, used to pick glossary terms to enforce. */
  sourceParagraphs: string[];
  source: TranslateRequest["source"];
  quality?: TranslateRequest["quality"];
  contextHint?: string;
  glossary?: GlossaryEntry[];
}

/**
 * Proofreading pass after translation. The engine revises awkward or confusing
 * English so each paragraph makes sense, while keeping the meaning, events,
 * tone, and every mandatory glossary term.
 */
export function buildReviewPrompts(req: ReviewRequest): {
  system: string;
  user: string;
} {
  const glossaryBlock = buildGlossaryBlock(req.glossary, req.sourceParagraphs, req.contextHint);
  return {
    system: buildReviewSystemPrompt(req, glossaryBlock),
    user: buildReviewUserPrompt(req, !!glossaryBlock),
  };
}

function buildReviewSystemPrompt(req: ReviewRequest, glossaryBlock: string | null): string {
  const source = sourceLabel(req.source);
  const isCjkSource =
    req.source === "zh" || req.source === "ja" || req.source === "ko" || req.source === "auto";
  const base = [
    "You are a careful English proofreader and line editor for a translated novel.",
    `You receive numbered English paragraphs translated from ${source}.`,
    isCjkSource
      ? "CRITICAL: Output ONLY English text. Do not leave Chinese, Japanese, or Korean characters in the revised text. Romanize every name and phrase."
      : "CRITICAL: Output ONLY natural English text.",
    "Fix anything confusing, awkward, unclear, unnatural, or grammatically wrong so that every paragraph makes sense on its own and reads smoothly.",
    "Keep the meaning, plot details, names, numbers, jokes, and tone. Keep the author's choices. Do not add or remove events. Do not summarize, shorten, censor, or explain.",
    "If a paragraph is already clear and natural, return it unchanged. Do not rewrite only for style.",
    "Keep the same paragraph count and order. Do not merge or split paragraphs.",
    "Do NOT add commentary, explanations, or translator's notes.",
    `Quality preference: ${req.quality ?? "balanced"}.`,
    'Output each revised paragraph prefixed with its index in square brackets, for example "[1] Revised text".',
    "Start each paragraph on a new line. Each numbered paragraph may be several sentences long — keep all of it.",
  ];
  // Keep the glossary last so it is the final, strongest instruction.
  return glossaryBlock ? `${base.join(" ")}\n\n${glossaryBlock}` : base.join(" ");
}

function buildReviewUserPrompt(req: ReviewRequest, hasGlossary: boolean): string {
  const header = req.contextHint ? `Context: ${req.contextHint}\n\n` : "";
  const lines = req.paragraphs.map((p, i) => `[${i + 1}] ${p}`).join("\n");
  return [
    header,
    "Proofread and revise each numbered English paragraph below. Make confusing or unclear parts make sense.",
    'IMPORTANT: Start EVERY revised paragraph with "[N]" where N is its paragraph number.',
    'Example: "[1] This is the first revised paragraph."',
    "Do NOT wrap the output in markdown code fences. Do NOT add commentary.",
    "",
    lines,
    ...(hasGlossary
      ? [
          "",
          "REMINDER: The book glossary is mandatory. Use its exact English translation for every listed term.",
        ]
      : []),
  ].join("\n");
}

function buildSystemPrompt(req: TranslateRequest, glossaryBlock: string | null): string {
  const source = sourceLabel(req.source);
  const isCjkSource =
    req.source === "zh" || req.source === "ja" || req.source === "ko" || req.source === "auto";
  const base = [
    `You are a literary translator working from ${source} into English.`,
    isCjkSource
      ? "CRITICAL: Output ONLY English text. Do not leave Chinese, Japanese, or Korean characters in the translation. Romanize every name and phrase."
      : "CRITICAL: Output ONLY natural English text.",
    "Preserve narration, tone, character voice, idioms (adapted naturally), and onomatopoeia.",
    "Keep honorifics or archaic terms when they matter, and add a short English gloss in parentheses only when it reads naturally.",
    "Do NOT add commentary, explanations, or translator's notes.",
    `Quality preference: ${req.quality}.`,
    'Output each translated paragraph prefixed with its index in square brackets, for example "[1] Translated text".',
    "Start each paragraph on a new line. Keep the paragraph order intact. Each numbered paragraph may be several sentences long — keep all of it.",
  ];
  // Keep the glossary last so it is the final, strongest instruction.
  return glossaryBlock ? `${base.join(" ")}\n\n${glossaryBlock}` : base.join(" ");
}

const GLOSSARY_GROUPS: Array<{ category: GlossaryEntry["category"]; heading: string }> = [
  { category: "character", heading: "Characters & people" },
  { category: "location", heading: "Places & locations" },
  { category: "word", heading: "Terms & words" },
  { category: "slang", heading: "Slang & expressions" },
];

function glossarySections(
  entries: GlossaryEntry[] | undefined,
  paragraphs: string[],
  contextHint?: string,
): string[] | null {
  if (!entries || entries.length === 0) return null;

  const sourceText = `${contextHint ?? ""}\n${paragraphs.join("\n")}`.toLowerCase();

  // One approved translation per term. Book entries always go to the model
  // and beat reference entries. Built-in reference entries go only when
  // their term appears in this request, so the prompt stays small and the
  // book's own terms stay prominent. Newer edits win within each kind.
  const byTerm = new Map<string, GlossaryEntry>();
  for (const entry of entries) {
    const term = entry.term?.trim();
    const translation = entry.translation?.trim();
    if (!term || !translation) continue;
    const isRef = entry.bookId === "ref:global";
    const key = term.toLowerCase();
    const existing = byTerm.get(key);
    if (existing && existing.bookId !== "ref:global" && isRef) continue;
    if (isRef && !sourceText.includes(key)) continue;
    byTerm.set(key, { ...entry, term, translation });
  }
  if (byTerm.size === 0) return null;

  const grouped = new Map<GlossaryEntry["category"], string[]>();
  for (const entry of byTerm.values()) {
    const isRef = entry.bookId === "ref:global";
    const category = (GLOSSARY_GROUPS.some((g) => g.category === entry.category)
      ? entry.category
      : "word") as GlossaryEntry["category"];
    const extras: string[] = [];
    if (entry.gender === "F") extras.push("female");
    else if (entry.gender === "M") extras.push("male");
    else if (entry.gender === "N") extras.push("gender-neutral");
    const extraTags = entryTags(entry).filter((tag) => tag !== category);
    if (extraTags.length > 0) extras.push(extraTags.join(", "));
    // Reference entries stay terse; book entries carry notes for context.
    const note = isRef ? "" : entry.notes?.trim();
    const line = `- ${entry.term} → ${entry.translation}${
      extras.length > 0 ? ` (${extras.join("; ")})` : ""
    }${note ? ` — ${note}` : ""}`;
    const bucket = grouped.get(category) ?? [];
    bucket.push(line);
    grouped.set(category, bucket);
  }

  const sections: string[] = [];
  for (const group of GLOSSARY_GROUPS) {
    const lines = grouped.get(group.category);
    if (lines && lines.length > 0) sections.push(`${group.heading}:`, ...lines);
  }
  if (sections.length === 0) return null;
  return sections;
}

function buildGlossaryBlock(
  entries: GlossaryEntry[] | undefined,
  paragraphs: string[],
  contextHint?: string,
): string | null {
  const sections = glossarySections(entries, paragraphs, contextHint);
  if (!sections) return null;
  return [
    "=== BOOK GLOSSARY — MANDATORY TERMINOLOGY ===",
    "The entries below are the approved English translations for this book. Following them is MANDATORY:",
    "1. Every time a listed source term appears in the text, use its approved English translation EXACTLY as written. Never use another spelling, a synonym, a paraphrase, or a different romanization.",
    "2. The glossary overrides your own knowledge and every other translation. If a term is listed, the glossary wins.",
    "3. Apply an entry inside longer names, titles, and phrases as well.",
    "4. Keep the same spelling for each term in every paragraph and every chapter.",
    "5. Use gender, tags, and notes only for grammar and context (for example, pronoun choice). Never change the approved translation.",
    "",
    ...sections,
  ].join("\n");
}

function buildDeepSeekGlossaryNote(
  entries: GlossaryEntry[] | undefined,
  paragraphs: string[],
  contextHint?: string,
): string | null {
  const sections = glossarySections(entries, paragraphs, contextHint);
  if (!sections) return null;
  return [
    "One important thing: this book has an approved term list. Whenever one of the original terms below appears in the text, please use its English version exactly as written. These take priority over any other wording, and each term should keep the same spelling in every paragraph. The tags and notes are only for grammar and context (like choosing a pronoun), so please don't change the approved English wording.",
    "",
    ...sections,
  ].join("\n");
}

function buildUserPrompt(req: TranslateRequest, hasGlossary: boolean): string {
  const header = req.contextHint ? `Context: ${req.contextHint}\n\n` : "";
  const lines = req.paragraphs.map((p, i) => `[${i + 1}] ${p}`).join("\n");
  return [
    header,
    "Translate each paragraph below into English.",
    'IMPORTANT: Start EVERY translated paragraph with "[N]" where N is its paragraph number.',
    'Example: "[1] This is the first translated paragraph."',
    "Do NOT wrap the output in markdown code fences. Do NOT add commentary.",
    "",
    lines,
    ...(hasGlossary
      ? [
          "",
          "REMINDER: The book glossary is mandatory. Use its exact English translation for every listed term.",
        ]
      : []),
  ].join("\n");
}

// ── DeepSeek natural prompts ─────────────────────────────────────────────
// DeepSeek runs through the user's own web account. The helper sends one
// plain text message, so these prompts read like a note from a translator:
// no "System:" / "User:" labels, no all-caps commands, and a few different
// phrasings so repeated requests do not look like a script.

const DEEPSEEK_TRANSLATE_OPENERS = [
  "Hi! I'm translating a novel and could use your help with the next part.",
  "Hey, can you help me translate another piece of this novel?",
  "Hello! I have another passage from a novel I'm translating into English.",
  "Hi again — could you translate the following part of my book for me?",
  "Hey there! I'm working on a novel translation and would appreciate your help with this passage.",
];

const DEEPSEEK_REVIEW_OPENERS = [
  "Hey, could you proofread an English translation for me?",
  "Hi! Can you help me polish an English translation?",
  "Hello again — I'd like a careful proofread of the English text below.",
  "Hey, would you mind reading over this English translation?",
];

const DEEPSEEK_CLOSERS = [
  "Thanks a lot!",
  "Thank you — that's a big help.",
  "Thanks for the help!",
  "Thanks, I really appreciate it.",
  "Many thanks!",
];

function pickOne<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

function naturalQualityNote(quality: Quality | undefined, review: boolean): string {
  if (quality === "high") {
    return review
      ? "- I'd like it polished to a published-novel standard."
      : "- I'd like a polished, literary translation that reads like a published novel.";
  }
  if (quality === "fast") {
    return review
      ? "- A light touch is fine — just make it clear and easy to read."
      : "- A clear, straightforward translation is fine — no need to make it fancy.";
  }
  return review
    ? "- Natural and smooth is the goal."
    : "- I'd like a natural, balanced translation that reads smoothly.";
}

function isCjkSourceLanguage(source: ReviewRequest["source"]): boolean {
  return source === "zh" || source === "ja" || source === "ko" || source === "auto";
}

/** One natural message for a DeepSeek translation request. */
export function buildDeepSeekTranslationPrompt(req: TranslateRequest): string {
  const source = sourceLabel(req.source);
  const isCjkSource = isCjkSourceLanguage(req.source);
  const glossary = buildDeepSeekGlossaryNote(req.glossary, req.paragraphs, req.contextHint);
  const lines: string[] = [pickOne(DEEPSEEK_TRANSLATE_OPENERS), ""];
  if (req.contextHint?.trim()) {
    lines.push(`A little context: ${req.contextHint.trim()}`, "");
  }
  lines.push(
    `Could you translate the numbered paragraphs below from ${source} into English? Please keep the narrator's voice, the tone, the jokes, the idioms and the sound effects natural, and keep the author's style. If an honorific or old-fashioned term matters, you can keep it and add a short English gloss in parentheses where it reads naturally.`,
    "",
    "A few things that would help:",
    isCjkSource
      ? "- Please write only in English. Don't leave any Chinese, Japanese or Korean characters in the translation — spell names and phrases out in Latin letters."
      : "- Please write only in natural English.",
    naturalQualityNote(req.quality, false),
    '- Put each translated paragraph on its own line, starting with its number in square brackets like "[1] ...". Keep every sentence, the same order and the same number of paragraphs.',
    "- Please don't add notes, explanations or commentary — just the translation.",
  );
  if (glossary) lines.push("", glossary);
  lines.push(
    "",
    "Here is the text:",
    req.paragraphs.map((p, i) => `[${i + 1}] ${p}`).join("\n"),
    "",
    pickOne(DEEPSEEK_CLOSERS),
  );
  return lines.join("\n");
}

/** One natural message for a DeepSeek proofreading request. */
export function buildDeepSeekReviewPrompt(req: ReviewRequest): string {
  const source = sourceLabel(req.source);
  const isCjkSource = isCjkSourceLanguage(req.source);
  const glossary = buildDeepSeekGlossaryNote(req.glossary, req.sourceParagraphs, req.contextHint);
  const lines: string[] = [pickOne(DEEPSEEK_REVIEW_OPENERS), ""];
  if (req.contextHint?.trim()) {
    lines.push(`A little context: ${req.contextHint.trim()}`, "");
  }
  lines.push(
    `These paragraphs were translated from ${source} into English. Please fix anything that sounds awkward, confusing, unclear, unnatural or grammatically wrong, so every paragraph makes sense on its own and reads smoothly. Keep the meaning, plot details, names, numbers, jokes and tone, and keep the author's choices — please don't add or remove events, summarize, shorten, censor or explain. If a paragraph is already clear and natural, just leave it unchanged.`,
    "",
    "A few small things to keep in mind:",
    isCjkSource
      ? "- Please write only in English. Don't leave any Chinese, Japanese or Korean characters in the revised text — spell names and phrases out in Latin letters."
      : "- Please write only in natural English.",
    naturalQualityNote(req.quality, true),
    '- Keep the same paragraphs in the same order and with the same numbers. Start each one on a new line, like "[1] Revised text", and keep all of it even when a paragraph is several sentences long.',
    "- Please don't add commentary, explanations or translator's notes.",
  );
  if (glossary) lines.push("", glossary);
  lines.push(
    "",
    "Here are the paragraphs:",
    req.paragraphs.map((p, i) => `[${i + 1}] ${p}`).join("\n"),
    "",
    pickOne(DEEPSEEK_CLOSERS),
  );
  return lines.join("\n");
}

/** Short natural check for the DeepSeek helper connection test. */
export function buildDeepSeekPingPrompt(): string {
  return 'Hi! Quick connection test — please reply with just "OK". Thanks!';
}

function sourceLabel(s: string): string {
  switch (s) {
    case "zh":
      return "Chinese";
    case "ja":
      return "Japanese";
    case "ko":
      return "Korean";
    case "en":
      return "English";
    case "es":
      return "Spanish";
    case "fr":
      return "French";
    case "de":
      return "German";
    case "ru":
      return "Russian";
    default:
      return "the source language (detect it from the text)";
  }
}

// ── Numbered response parser ─────────────────────────────────────────────

export function parseNumberedResponse(
  text: string,
  sourceParagraphs: string[],
): string[] {
  const out: string[] = Array(sourceParagraphs.length).fill("");
  const cleaned = stripCodeFence(text);
  const lines = cleaned.split(/\r?\n/);
  const re = /^\s*(?:\[(\d+)\]|(\d+)[.)：:])\s*(.*)$/;
  let current = -1;
  let matchedAny = false;

  const append = (idx: number, piece: string) => {
    const value = piece.trim();
    if (!value) return;
    out[idx] = out[idx] ? `${out[idx]} ${value}` : value;
  };

  for (const line of lines) {
    const m = re.exec(line);
    if (m) {
      const idx = Number(m[1] ?? m[2]) - 1;
      if (Number.isFinite(idx) && idx >= 0 && idx < sourceParagraphs.length) {
        current = idx;
        matchedAny = true;
        append(idx, m[3]);
      } else {
        current = -1;
      }
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (current >= 0) {
      // Continuation line for the current paragraph (wrapped by the model).
      append(current, trimmed);
    }
  }

  if (!matchedAny) {
    // The model ignored numbering. Try blank-line blocks first, then plain lines.
    const blocks = cleaned
      .split(/\n\s*\n/)
      .map((b) => b.trim())
      .filter((b) => b.length > 0 && !/^(translation|translated|english)\b/i.test(b));
    if (blocks.length === sourceParagraphs.length) return blocks;
    const nonBlank = lines
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^(translation|translated|english)\b/i.test(l));
    for (let i = 0; i < Math.min(nonBlank.length, sourceParagraphs.length); i++) {
      out[i] = nonBlank[i];
    }
  }

  return out;
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:\w+)?\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}
