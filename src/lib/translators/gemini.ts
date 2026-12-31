// Gemini adapter for the official Google AI Studio (Generative Language) API.
// Supports several API keys with automatic rotation on rate limits. The shared
// sliding-window limiter in rate-limit.ts keeps requests under free-tier RPM.

import type { ProviderConfig } from "../types";
import type { RawRequest, TranslateRequest, TranslateResult } from "./types";
import {
  getApiKeys,
  normalizeModelFor,
  recommendedRpmFor,
  type ModelOption,
} from "./catalog";
import { waitForRpmSlot } from "./rate-limit";
import { recordProviderCall } from "./speed";
import { buildTranslationPrompts, parseNumberedResponse } from "./prompt";

// ── Model catalogue ──────────────────────────────────────────────────────

/** Accept any valid model ID; retired names fall back to the recommended one. */
export function normalizeGeminiModel(model?: string): string {
  return normalizeModelFor("gemini", model);
}

export function recommendedRpmForModel(model?: string): number {
  return recommendedRpmFor("gemini", model);
}

export function getGeminiKeys(cfg: ProviderConfig | undefined | null): string[] {
  return getApiKeys(cfg);
}

export function hasGeminiKey(cfg: ProviderConfig | undefined | null): boolean {
  return getApiKeys(cfg).length > 0;
}

/** Load every text chat model the key can use (the full AI Studio list). */
export async function listGeminiModels(cfg: ProviderConfig): Promise<ModelOption[]> {
  const keys = getGeminiKeys(cfg);
  if (keys.length === 0) {
    throw makeError("Add a Google AI Studio API key in Settings to load models.", {
      status: 401,
      fatal: true,
    });
  }
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  let pageToken = "";
  let keyCursor = 0;
  for (let page = 0; page < 5; page++) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000${
      pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""
    }`;
    // Try each saved key in turn so one dead key does not block the list.
    let res: Response | null = null;
    let lastError: GeminiError | null = null;
    for (let attempt = 0; attempt < keys.length && !res; attempt++) {
      const keyIndex = (keyCursor + attempt) % keys.length;
      try {
        const candidate = await fetch(url, {
          headers: { "x-goog-api-key": keys[keyIndex] },
          signal: AbortSignal.timeout(20_000),
        });
        if (candidate.ok) {
          res = candidate;
          keyCursor = keyIndex;
          break;
        }
        const raw = await safeText(candidate);
        let parsed: GeminiErrorBody | null = null;
        try {
          parsed = JSON.parse(raw) as GeminiErrorBody;
        } catch {
          parsed = null;
        }
        const described = describeGeminiHttpError(candidate.status, "model list", raw, parsed);
        lastError = makeError(described.message, {
          status: candidate.status,
          fatal: described.fatal,
        });
      } catch {
        lastError = makeError(
          "Could not reach Google AI Studio to load models. Check your network connection.",
          { status: 0 },
        );
      }
    }
    if (!res) {
      throw lastError ?? makeError("Could not load Google AI Studio models.", { status: 0 });
    }
    const data = (await res.json().catch(() => null)) as {
      models?: Array<{
        name?: string;
        displayName?: string;
        supportedGenerationMethods?: string[];
      }>;
      nextPageToken?: string;
    } | null;
    for (const item of data?.models ?? []) {
      const rawId = (item?.name ?? "").replace(/^models\//, "").trim();
      if (!rawId || seen.has(rawId)) continue;
      const methods = item?.supportedGenerationMethods;
      // When the API lists methods, keep only models that can generate text.
      // If the field is absent on every entry, the name filter below decides.
      if (Array.isArray(methods) && methods.length > 0 && !methods.includes("generateContent")) {
        continue;
      }
      // Keep text chat models; skip speech, image, video, and embedding models.
      if (
        /embedding|embed|tts|text-to-speech|image|imagen|veo|live|native-audio|audio|robotics|computer-use|aqa/i.test(
          rawId,
        )
      ) {
        continue;
      }
      seen.add(rawId);
      out.push({ id: rawId, label: item?.displayName || rawId });
    }
    if (!data?.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  const current = normalizeGeminiModel(cfg.model);
  if (current && !seen.has(current)) out.unshift({ id: current });
  out.sort((a, b) => a.id.localeCompare(b.id));
  if (out.length === 0) {
    throw makeError("Google AI Studio returned no text models for this key.", { status: 404 });
  }
  return out;
}

// ── Errors ───────────────────────────────────────────────────────────────

export interface GeminiError extends Error {
  status?: number;
  retryAfterMs?: number;
  /** Config problems (bad key, wrong model) will not improve on retry. */
  fatal?: boolean;
}

function makeError(
  message: string,
  options: { status?: number; retryAfterMs?: number; fatal?: boolean } = {},
): GeminiError {
  const error = new Error(message) as GeminiError;
  error.status = options.status;
  error.retryAfterMs = options.retryAfterMs;
  error.fatal = options.fatal;
  return error;
}

interface GeminiErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{
      "@type"?: string;
      retryDelay?: string;
      violations?: Array<{ quotaId?: string }>;
    }>;
  };
}

function parseRetryDelayMs(body: GeminiErrorBody | null, headerValue: string | null): number | undefined {
  const raw = headerValue?.trim();
  if (raw && /^\d+(\.\d+)?$/.test(raw)) return Math.ceil(Number(raw) * 1000);
  const delay = body?.error?.details?.find((d) => d.retryDelay)?.retryDelay;
  if (!delay) return undefined;
  const seconds = Number.parseFloat(delay.replace(/s$/i, ""));
  return Number.isFinite(seconds) ? Math.ceil(seconds * 1000) : undefined;
}

function describeGeminiHttpError(
  status: number,
  model: string,
  rawBody: string,
  body: GeminiErrorBody | null,
): { message: string; retryAfterMs?: number; fatal: boolean } {
  const apiMessage = body?.error?.message ?? rawBody.slice(0, 240);
  const lower = apiMessage.toLowerCase();
  const quotaId = body?.error?.details
    ?.flatMap((d) => d.violations ?? [])
    .map((v) => v.quotaId ?? "")
    .join(" ")
    .toLowerCase() ?? "";
  const retryAfterMs = parseRetryDelayMs(body, null);

  if (status === 400 && (lower.includes("api key") || lower.includes("api_key"))) {
    return {
      message: "This Gemini API key is not valid. Check the key in Settings.",
      fatal: true,
    };
  }
  if (status === 400) {
    return {
      message: `Gemini rejected the request: ${apiMessage.slice(0, 180)}`,
      fatal: false,
    };
  }
  if (status === 401 || status === 403) {
    return {
      message: "Gemini refused this API key. Create a new key in Google AI Studio and paste it in Settings.",
      fatal: true,
    };
  }
  if (status === 404) {
    return {
      message: `The model "${model}" is not available for this API key. Choose another model in Settings.`,
      fatal: true,
    };
  }
  if (status === 429) {
    const daily =
      lower.includes("per day") ||
      lower.includes("perday") ||
      lower.includes("daily") ||
      quotaId.includes("perday");
    if (daily) {
      return {
        message:
          "The daily free limit is used up for all Gemini keys. Wait for the daily reset (midnight Pacific time) or add a key from another Google project.",
        fatal: false,
      };
    }
    return {
      message:
        "Gemini rate limit reached. The studio will wait briefly and try again. Add another free key in Settings for more headroom.",
      retryAfterMs,
      fatal: false,
    };
  }
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return {
      message: "Gemini is busy right now. The studio will try again shortly.",
      retryAfterMs,
      fatal: false,
    };
  }
  return {
    message: `Gemini error ${status}: ${apiMessage.slice(0, 180)}`,
    fatal: false,
  };
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return res.statusText;
  }
}

// ── Low-level request helper (also used by glossary extraction) ──────────

export type GeminiRawRequest = RawRequest;

export async function callGeminiRaw(
  cfg: ProviderConfig | undefined,
  request: GeminiRawRequest,
): Promise<string> {
  if (!cfg) {
    throw makeError("No Gemini configuration found. Open Settings and add your free API key.", {
      status: 401,
      fatal: true,
    });
  }
  const keys = getGeminiKeys(cfg);
  if (keys.length === 0) {
    throw makeError("Add a Gemini API key in Settings before translating.", {
      status: 401,
      fatal: true,
    });
  }
  if (cfg.enabled === false) {
    throw makeError("Gemini is turned off. Open Settings and test your key.", {
      status: 401,
      fatal: true,
    });
  }

  const model = normalizeGeminiModel(cfg.model);
  await waitForRpmSlot();
  recordProviderCall("gemini");

  const body = {
    systemInstruction: {
      role: "system",
      parts: [{ text: request.system }],
    },
    contents: [
      {
        role: "user",
        parts: [{ text: request.user }],
      },
    ],
    generationConfig: {
      temperature: request.temperature ?? 0.5,
      maxOutputTokens: request.maxOutputTokens ?? 8192,
    },
  };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent`;

  let lastError: GeminiError | null = null;
  let rateLimited = false;

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 120_000);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": key,
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const raw = await safeText(res);
        let parsed: GeminiErrorBody | null = null;
        try {
          parsed = JSON.parse(raw) as GeminiErrorBody;
        } catch {
          parsed = null;
        }
        const described = describeGeminiHttpError(res.status, model, raw, parsed);
        const retryAfterMs =
          described.retryAfterMs ?? parseRetryDelayMs(parsed, res.headers.get("retry-after"));
        const error = makeError(described.message, {
          status: res.status,
          retryAfterMs,
          fatal: described.fatal,
        });
        if (described.fatal) {
          // A bad or revoked key is key-specific: try the next saved key
          // before giving up. Model and safety failures are not key-specific.
          const keyProblem = res.status === 400 || res.status === 401 || res.status === 403;
          if (!keyProblem) throw error;
          lastError = error;
          continue;
        }
        if (res.status === 429 || res.status >= 500) {
          lastError = error;
          if (res.status === 429) rateLimited = true;
          // Try the next key without waiting.
          continue;
        }
        throw error;
      }

      const data = (await res.json().catch(() => null)) as GeminiResponse | null;
      if (!data) {
        throw makeError("Gemini sent an unreadable response. The studio will try again.", {
          status: 502,
        });
      }
      const extracted = pickText(data);
      if (!extracted) {
        const blocked =
          data.promptFeedback?.blockReason ||
          data.candidates?.[0]?.finishReason ||
          "";
        if (/safety|recitation|prohibited|blocklist|policy/i.test(blocked)) {
          throw makeError(
            "Gemini blocked this passage with its safety filter. Check the book's content rating in the brief or edit this chapter in the reader.",
            { status: 451, fatal: true },
          );
        }
        throw makeError("Gemini returned an empty answer. The studio will try again.", {
          status: 502,
        });
      }
      return extracted;
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        lastError = makeError("Gemini took too long to answer. The studio will try again.", {
          status: 408,
        });
        continue;
      }
      if ((err as GeminiError).fatal) throw err;
      if (
        typeof (err as GeminiError).status === "number" &&
        (err as GeminiError).status! >= 400
      ) {
        lastError = err as GeminiError;
        continue;
      }
      // Network failure (offline, DNS, CORS) — try the next key, then report.
      lastError = makeError(
        "Could not reach Gemini. Check your internet connection and try again.",
        { status: 0 },
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  if (lastError) {
    // A rate limit on every key is retryable by the caller after a pause.
    if (rateLimited && !lastError.message.toLowerCase().includes("daily")) {
      lastError.retryAfterMs = lastError.retryAfterMs ?? 5_000;
    }
    throw lastError;
  }
  throw makeError("All Gemini keys failed. Open Settings and test your key.", { status: 429 });
}

// ── Response helpers ─────────────────────────────────────────────────────

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
    finishReason?: string;
  }>;
  promptFeedback?: { blockReason?: string };
}

function pickText(data: GeminiResponse): string | null {
  const candidate = data.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];
  const text = parts
    .filter((part) => !part.thought && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
    .trim();
  if (text) return text;
  // A cut-off answer is not a usable translation. Signal a retryable error so
  // the caller can split the chunk and try again.
  if (candidate?.finishReason === "MAX_TOKENS") {
    throw makeError("Gemini's answer was cut off. The studio will split the text and try again.", {
      status: 413,
    });
  }
  return null;
}

// ── Main translation call ────────────────────────────────────────────────

export async function callGemini(
  cfg: ProviderConfig,
  req: TranslateRequest,
): Promise<Omit<TranslateResult, "provider">> {
  const { system, user } = buildTranslationPrompts(req);
  const text = await callGeminiRaw(cfg, {
    system,
    user,
    temperature: req.quality === "high" ? 0.35 : req.quality === "balanced" ? 0.5 : 0.7,
    maxOutputTokens: 8192,
  });
  return { paragraphs: parseNumberedResponse(text, req.paragraphs), cachedCount: 0 };
}

// ── Connection test ──────────────────────────────────────────────────────

export async function testGemini(cfg: ProviderConfig): Promise<{ ok: boolean; message: string }> {
  const keys = getGeminiKeys(cfg);
  if (keys.length === 0) {
    return { ok: false, message: "No API key yet. Paste a free key from Google AI Studio." };
  }
  const model = normalizeGeminiModel(cfg.model);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}`;
  let rateLimited = false;
  let lastFailure: string | null = null;
  for (let i = 0; i < keys.length; i++) {
    try {
      const res = await fetch(url, {
        headers: { "x-goog-api-key": keys[i] },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        return {
          ok: true,
          message: `${model} is ready${keys.length > 1 ? ` (key ${i + 1})` : ""}.`,
        };
      }
      if (res.status === 429) {
        rateLimited = true;
        continue;
      }
      const raw = await safeText(res);
      let parsed: GeminiErrorBody | null = null;
      try {
        parsed = JSON.parse(raw) as GeminiErrorBody;
      } catch {
        parsed = null;
      }
      const described = describeGeminiHttpError(res.status, model, raw, parsed);
      // A missing model fails for every key, so stop at once.
      if (res.status === 404) return { ok: false, message: described.message };
      lastFailure = described.message;
      // A rejected key is key-specific: try the next saved key.
      if (res.status === 400 || res.status === 401 || res.status === 403) continue;
      return { ok: false, message: described.message };
    } catch {
      return {
        ok: false,
        message: "Could not reach Gemini. Check your internet connection.",
      };
    }
  }
  if (lastFailure) {
    return {
      ok: false,
      message:
        keys.length > 1
          ? `${lastFailure} (All ${keys.length} keys were checked.)`
          : lastFailure,
    };
  }
  if (rateLimited) {
    return {
      ok: true,
      message: "Key is valid, but Gemini is rate limiting it right now.",
    };
  }
  return { ok: false, message: "Could not verify the key. Try again." };
}
