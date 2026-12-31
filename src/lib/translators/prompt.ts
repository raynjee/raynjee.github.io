// Shared translation prompts and the numbered-paragraph parser.
// Every provider receives the same instructions and returns the same shape,
// so switching engines never changes how chapters are assembled.

import type { GlossaryEntry } from "../types";
import type { TranslateRequest } from "./types";

export function buildTranslationPrompts(req: TranslateRequest): {
  system: string;
  user: string;
} {
  return { system: buildSystemPrompt(req), user: buildUserPrompt(req) };
}

function buildSystemPrompt(req: TranslateRequest): string {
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
  const glossaryBlock = buildGlossaryBlock(req.glossary);
  return glossaryBlock ? `${glossaryBlock}\n\n${base.join(" ")}` : base.join(" ");
}

function buildGlossaryBlock(entries?: GlossaryEntry[]): string | null {
  if (!entries || entries.length === 0) return null;
  const lines = entries.map(
    (e) =>
      `${e.term} → ${e.translation}${e.gender === "F" || e.gender === "M" ? ` (${e.gender})` : ""}`,
  );
  return [
    "=== GLOSSARY — CANONICAL TRANSLATIONS ===",
    "These are the approved English names for this book. They OVERRIDE any other translation you may know. Use them EXACTLY for characters, locations, and defined terms. If a term appears in the source and has a glossary entry, you MUST use the glossary translation.",
    "",
    ...lines,
  ].join("\n");
}

function buildUserPrompt(req: TranslateRequest): string {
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
