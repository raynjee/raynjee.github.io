// Shared translation and proofreading prompts and the numbered-paragraph
// parser. Every provider receives the same instructions and returns the same
// shape, so switching engines never changes how chapters are assembled.

import type { GlossaryEntry } from "../types";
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

function buildGlossaryBlock(
  entries: GlossaryEntry[] | undefined,
  paragraphs: string[],
  contextHint?: string,
): string | null {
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
