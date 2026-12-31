// Shared glossary tag helpers. The category (character, location, word,
// slang) is the primary tag on every entry. Users can add more tags to
// organize entries with their own labels.

import type { GlossaryEntry } from "./types";

export const GLOSSARY_CATEGORIES: Array<GlossaryEntry["category"]> = [
  "character",
  "location",
  "word",
  "slang",
];

export const GLOSSARY_CATEGORY_LABELS: Record<GlossaryEntry["category"], string> = {
  character: "Character",
  location: "Location",
  word: "Word",
  slang: "Slang",
};

const MAX_TAGS = 8;
const MAX_TAG_LENGTH = 32;

/** Clean one tag: trim, drop a leading #, collapse spaces, lowercase. */
export function normalizeTag(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, "")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .slice(0, MAX_TAG_LENGTH)
    .trim();
}

/** Normalize tags from AI output, a backup, or an array/string input. */
export function normalizeTagList(raw: unknown): string[] {
  let items: unknown[];
  if (Array.isArray(raw)) items = raw;
  else if (typeof raw === "string") items = raw.split(",");
  else return [];

  const tags: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== "string") continue;
    const tag = normalizeTag(item);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

/** Parse the comma-separated tag field used in the glossary forms. */
export function parseTagInput(raw: string): string[] {
  return normalizeTagList(raw);
}

/**
 * All tags for an entry: the category first, then extra tags. Duplicates
 * (including an extra tag that repeats the category) are removed.
 */
export function entryTags(entry: Pick<GlossaryEntry, "category" | "tags">): string[] {
  const tags = [entry.category, ...normalizeTagList(entry.tags)];
  return [...new Set(tags)];
}

/** Compare glossary terms without case or surrounding spaces. */
export function termKey(term: string): string {
  return term.trim().toLowerCase();
}

export function formatTags(tags?: string[]): string {
  return (tags ?? []).join(", ");
}

export function glossaryTagLabel(tag: string): string {
  return GLOSSARY_CATEGORY_LABELS[tag as GlossaryEntry["category"]] ?? tag;
}
