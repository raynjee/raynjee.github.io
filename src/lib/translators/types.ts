// Provider abstraction for the translation pipeline.
// The studio can translate with Google AI Studio (Gemini), Groq, NVIDIA,
// OpenRouter, or DeepSeek. One engine is active at a time and cache entries
// are per engine.

import type {
  GlossaryEntry,
  ProviderConfig,
  ProviderId,
  ProviderStatus,
  Quality,
  SourceLanguage,
} from "../types";
import { countWords, detectLanguage, sha256Hex } from "../util";
import {
  getProviderConfig,
  getProviderMeta,
  hasApiKey,
  normalizeModelFor,
  type ModelOption,
} from "./catalog";
import {
  callGemini,
  callGeminiRaw,
  hasGeminiKey,
  listGeminiModels,
  normalizeGeminiModel,
  testGemini,
} from "./gemini";
import {
  callOpenAI,
  callOpenAIRaw,
  listOpenAIModels,
  testOpenAI,
  type OpenAICompatId,
} from "./openai-compat";
import { beginDeepSeekChapter, type DeepSeekChatHandle } from "./deepseek-chat";
import { isDeepSeekWaitAbort } from "./deepseek-gate";
import { recordEngineSpeed } from "./speed";
import { buildDeepSeekReviewPrompt, buildReviewPrompts, parseNumberedResponse } from "./prompt";
import { beginForegroundApiWork, endForegroundApiWork } from "../api-busy";

export type { ModelOption } from "./catalog";

export interface RawRequest {
  system: string;
  user: string;
  temperature?: number;
  maxOutputTokens?: number;
  /** Cancels a DeepSeek request that is still waiting for its turn. */
  signal?: AbortSignal;
  /** DeepSeek chat to reuse for this request; omit for a one-off chat. */
  deepseekChat?: DeepSeekChatHandle;
  /** Wait for a closed DeepSeek helper instead of failing at once. */
  waitForHelper?: boolean;
}

export interface TranslateRequest {
  paragraphs: string[];
  source: SourceLanguage;
  target: "en";
  quality: Quality;
  contextHint?: string;
  glossary?: GlossaryEntry[];
  /** DeepSeek chat to reuse for this request; omit for a one-off chat. */
  deepseekChat?: DeepSeekChatHandle;
  /** Cancels a DeepSeek request that is still waiting for its turn. */
  signal?: AbortSignal;
}

export interface TranslateResult {
  provider: ProviderId;
  paragraphs: string[];
  cachedCount: number;
}

export interface ProviderClient {
  id: ProviderId;
  name: string;
  hasKey(cfg: ProviderConfig | undefined | null): boolean;
  normalizeModel(model?: string): string;
  translate(cfg: ProviderConfig, req: TranslateRequest): Promise<Omit<TranslateResult, "provider">>;
  testConnection(cfg: ProviderConfig): Promise<{
    ok: boolean;
    message: string;
  }>;
  /** Single system + user prompt call. Used by glossary extraction. */
  callRaw(cfg: ProviderConfig, req: RawRequest): Promise<string>;
  listModels(cfg: ProviderConfig): Promise<ModelOption[]>;
}

function openAIProvider(id: OpenAICompatId): ProviderClient {
  const meta = getProviderMeta(id);
  return {
    id,
    name: meta.name,
    // DeepSeek runs through a local helper and needs no API key.
    hasKey: meta.requiresKey ? (cfg) => hasApiKey(cfg) : () => true,
    normalizeModel: (model) => normalizeModelFor(id, model),
    translate: (cfg, req) => callOpenAI(id, cfg, req),
    testConnection: (cfg) => testOpenAI(id, cfg),
    callRaw: (cfg, req) => callOpenAIRaw(id, cfg, req),
    listModels: (cfg) => listOpenAIModels(id, cfg),
  };
}

export const PROVIDERS: Record<ProviderId, ProviderClient> = {
  gemini: {
    id: "gemini",
    name: getProviderMeta("gemini").name,
    hasKey: hasGeminiKey,
    normalizeModel: normalizeGeminiModel,
    translate: callGemini,
    testConnection: testGemini,
    callRaw: callGeminiRaw,
    listModels: listGeminiModels,
  },
  groq: openAIProvider("groq"),
  nvidia: openAIProvider("nvidia"),
  openrouter: openAIProvider("openrouter"),
  deepseek: openAIProvider("deepseek"),
};

/** Resolve the active engine, its config, and whether a key is saved. */
export function getActiveEngine(settings: {
  providers: ProviderConfig[];
  activeProvider: ProviderId;
}) {
  const meta = getProviderMeta(settings.activeProvider);
  const cfg = getProviderConfig(settings.providers, meta.id);
  const client = PROVIDERS[meta.id];
  return {
    id: meta.id,
    meta,
    cfg,
    client,
    ready: client.hasKey(cfg),
    model: client.normalizeModel(cfg?.model),
  };
}

// ── Manager: chunking, retries, caching ──────────────────────────────────

export interface ManagerOptions {
  providers: ProviderConfig[];
  preferred?: ProviderId;
  parallelRequests?: number;
  pauseOnError: boolean;
  quality: Quality;
  source: SourceLanguage;
  target: "en";
}

export interface ManagedProgress {
  done: number;
  total: number;
  provider: ProviderId | null;
  index: number;
  /** "reviewing" while the proofreading pass runs after translation. */
  stage?: "translating" | "reviewing";
}

const CHUNK_CHARS = 3_000;
const MAX_ATTEMPTS = 3;

class TranslationMemory {
  async get(key: string): Promise<string | null> {
    const entry = await (await import("../db")).getCachedTranslation(key);
    return entry?.translated ?? null;
  }
  async put(key: string, translated: string, provider: ProviderId) {
    const { putCachedTranslation, trimCache } = await import("../db");
    await putCachedTranslation({
      key,
      translated,
      provider,
      cachedAt: Date.now(),
    });
    if (Math.random() < 0.01) void trimCache();
  }
  static async cacheKey(
    text: string,
    target: string,
    quality: Quality,
    provider: ProviderId,
    glossary?: GlossaryEntry[],
  ): Promise<string> {
    const gHash =
      glossary && glossary.length > 0
        ? glossary
            .map(
              (e) =>
                `${e.term}=${e.translation}|${e.category}|${e.gender ?? ""}|${e.notes ?? ""}|${(e.tags ?? []).join(",")}`,
            )
            .sort()
            .join(",")
        : "";
    return sha256Hex(`${provider}|${quality}|${target}|${gHash}|${text}`);
  }
}

interface ProviderError extends Error {
  status?: number;
  retryAfterMs?: number;
  fatal?: boolean;
}

interface TranslateChapterArgs {
  paragraphs: string[];
  contextHint?: string;
  onProgress?: (p: ManagedProgress) => void;
  onPartialRows?: (rows: (string | null)[]) => void;
  checkPause?: () => Promise<void>;
  glossary?: GlossaryEntry[];
  skipCache?: boolean;
  /** Book and chapter ids let DeepSeek reuse one chat for 10 chapters. */
  bookId?: string;
  chapterId?: string;
}

interface TranslateChapterRunResult {
  rows: string[];
  provider: ProviderId | null;
  failed: boolean;
  error?: string;
  stopped?: boolean;
}

export class TranslationManager {
  private opts: ManagerOptions;
  private mem = new TranslationMemory();
  private status: ProviderStatus;
  private pauseRequested = false;
  /** Set when the caller abandons the run (for example, leaving the page). */
  private stopRequested = false;
  /** Aborts DeepSeek requests that are still waiting for a rate slot. */
  private waitAbort = new AbortController();
  /** Set when the active engine cannot serve more requests in this run. */
  private blockedMessage: string | null = null;
  private blockedUntil = 0;
  private readonly providerId: ProviderId;
  private readonly client: ProviderClient;

  constructor(opts: ManagerOptions) {
    this.opts = opts;
    this.providerId = opts.preferred && PROVIDERS[opts.preferred] ? opts.preferred : "gemini";
    this.client = PROVIDERS[this.providerId];
    this.status = {
      id: this.providerId,
      name: this.client.name,
      ok: null,
      message: null,
      rateLimitedUntil: null,
      lastUsed: null,
      callCount: 0,
      errorCount: 0,
    };
  }

  pause() {
    this.pauseRequested = true;
    this.waitAbort.abort();
  }

  resume() {
    if (!this.pauseRequested) return;
    this.pauseRequested = false;
    this.waitAbort = new AbortController();
  }

  isPaused() {
    return this.pauseRequested;
  }

  /** Stop after the request that is already in flight. Waiting requests cancel. */
  stop() {
    this.stopRequested = true;
    this.pauseRequested = false;
    this.waitAbort.abort();
  }

  isStopped() {
    return this.stopRequested;
  }

  statuses(): ProviderStatus[] {
    return [{ ...this.status, rateLimitedUntil: this.blockedUntil || null }];
  }

  async testAll(): Promise<ProviderStatus[]> {
    const cfg = this.cfg();
    if (cfg) {
      const res = await this.client.testConnection(cfg);
      this.status.ok = res.ok;
      this.status.message = res.message;
    }
    return this.statuses();
  }

  private cfg(): ProviderConfig | undefined {
    return this.opts.providers.find((p) => p.id === this.providerId);
  }

  private missingKeyMessage(): string {
    return `Add your ${this.client.name} API key in Settings before translating.`;
  }

  private isBlocked(): string | null {
    if (!this.blockedMessage) return null;
    if (this.blockedUntil === 0 || Date.now() > this.blockedUntil) {
      this.blockedMessage = null;
      this.blockedUntil = 0;
      return null;
    }
    return this.blockedMessage;
  }

  async translateChapter(args: TranslateChapterArgs): Promise<TranslateChapterRunResult> {
    // Let the background character scan know that a translation is running,
    // so it waits instead of spending API quota at the same time.
    beginForegroundApiWork();
    try {
      return await this.runTranslateChapter(args);
    } finally {
      endForegroundApiWork();
    }
  }

  private async runTranslateChapter(
    args: TranslateChapterArgs,
  ): Promise<TranslateChapterRunResult> {
    const total = args.paragraphs.length;
    const rows: string[] = Array(total).fill("");
    if (total === 0) {
      return { rows, provider: this.providerId, failed: false };
    }
    if (this.stopRequested) {
      return { rows, provider: null, failed: true, stopped: true, error: "Stopped." };
    }

    const cfg = this.cfg();
    const blocked = this.isBlocked();
    if (!cfg || !this.client.hasKey(cfg)) {
      const error = this.missingKeyMessage();
      args.onProgress?.({ done: 0, total, provider: null, index: 0 });
      return { rows, provider: null, failed: true, error };
    }
    if (blocked) {
      args.onProgress?.({ done: 0, total, provider: null, index: 0 });
      return { rows, provider: null, failed: true, error: blocked };
    }

    args.onProgress?.({ done: 0, total, provider: null, index: 0 });
    if (this.pauseRequested) {
      await waitForResume(() => this.pauseRequested, () => args.checkPause?.());
    }
    if (this.stopRequested) {
      return { rows, provider: null, failed: true, stopped: true, error: "Stopped." };
    }

    const chunks = buildChunks(args.paragraphs, CHUNK_CHARS);
    const deepseekChat =
      this.providerId === "deepseek" && args.bookId && args.chapterId
        ? await beginDeepSeekChapter(args.bookId, args.chapterId)
        : undefined;
    let doneCount = 0;
    let failed = false;
    let lastError: string | undefined;
    const stoppedResult = () => ({
      rows,
      provider: this.providerId,
      failed: false,
      stopped: true,
    });

    for (const chunk of chunks) {
      if (this.stopRequested) return stoppedResult();
      if (this.pauseRequested) {
        await waitForResume(() => this.pauseRequested, () => args.checkPause?.());
      }
      if (this.stopRequested) return stoppedResult();
      if (args.checkPause) await args.checkPause();
      if (this.stopRequested) return stoppedResult();

      const chunkResult = await this.translateParagraphs(
        chunk.paragraphs,
        args.contextHint,
        args.glossary,
        args.skipCache,
        deepseekChat,
      );
      for (let k = 0; k < chunk.paragraphs.length; k++) {
        rows[chunk.startIdx + k] = chunkResult.rows[k] ?? "";
      }
      if (chunkResult.failed) {
        failed = true;
        if (chunkResult.error) lastError = chunkResult.error;
      }
      doneCount += chunk.paragraphs.length;
      args.onProgress?.({
        done: doneCount,
        total,
        provider: chunkResult.provider,
        index: chunk.startIdx,
      });
      args.onPartialRows?.([...rows]);
      if (this.stopRequested) return stoppedResult();
    }

    // 2. Proofread the finished translation so confusing or awkward passages
    // make sense. A failed review never fails the chapter; the translated row
    // stays as it was.
    if (!failed && !this.stopRequested) {
      const review = await this.reviewRows(rows, args, deepseekChat);
      if (review.stopped || this.stopRequested) return stoppedResult();
    }

    return {
      rows,
      provider: failed && rows.every((r) => !r.trim()) ? null : this.providerId,
      failed,
      error: lastError,
    };
  }

  /**
   * Proofread the translated rows in place, one text-sized group at a time.
   * Any failed or suspicious reply leaves the translated rows as they were,
   * so proofreading only improves the result and never loses text.
   */
  private async reviewRows(
    rows: string[],
    args: TranslateChapterArgs,
    deepseekChat?: DeepSeekChatHandle,
  ): Promise<{ stopped: boolean }> {
    const cfg = this.cfg();
    if (!cfg || !this.client.hasKey(cfg)) return { stopped: false };
    const indices: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (isSkippableParagraph(args.paragraphs[i])) continue;
      const text = rows[i]?.trim() ?? "";
      if (!text) continue;
      // Rows that stayed in the source language are not translated text.
      if (normalizeForComparison(text) === normalizeForComparison(args.paragraphs[i])) continue;
      indices.push(i);
    }
    if (indices.length === 0) return { stopped: false };

    // Use the same character budget as translation so prompts stay small.
    const groups: number[][] = [];
    let group: number[] = [];
    let groupChars = 0;
    for (const index of indices) {
      const len = rows[index].length;
      if (group.length > 0 && groupChars + len > CHUNK_CHARS) {
        groups.push(group);
        group = [];
        groupChars = 0;
      }
      group.push(index);
      groupChars += len;
    }
    if (group.length > 0) groups.push(group);

    let reviewed = 0;
    args.onProgress?.({
      done: 0,
      total: indices.length,
      provider: this.providerId,
      index: indices[0],
      stage: "reviewing",
    });
    for (const ids of groups) {
      if (this.stopRequested) return { stopped: true };
      if (this.pauseRequested) {
        await waitForResume(() => this.pauseRequested, () => args.checkPause?.());
      }
      if (this.stopRequested) return { stopped: true };
      if (args.checkPause) await args.checkPause();
      if (this.stopRequested) return { stopped: true };
      if (this.isBlocked()) break;

      const sourceParagraphs = ids.map((i) => args.paragraphs[i]);
      const englishParagraphs = ids.map((i) => rows[i]);
      const reviewInput = {
        paragraphs: englishParagraphs,
        sourceParagraphs,
        source: resolveSourceLanguage(this.opts.source, sourceParagraphs),
        quality: this.opts.quality,
        contextHint: args.contextHint,
        glossary: args.glossary,
      };
      const { system, user } =
        this.providerId === "deepseek"
          ? { system: "", user: buildDeepSeekReviewPrompt(reviewInput) }
          : buildReviewPrompts(reviewInput);
      const reply = await this.callReview(cfg, system, user, deepseekChat);
      if (this.stopRequested) return { stopped: true };
      if (reply.stop) break;
      if (reply.text) {
        const revisedRows = parseNumberedResponse(reply.text, englishParagraphs);
        for (let k = 0; k < ids.length; k++) {
          const index = ids[k];
          const revised = revisedRows[k]?.trim() ?? "";
          if (!isUsableRevision(sourceParagraphs[k], rows[index], revised)) continue;
          rows[index] = revised;
          try {
            const key = await TranslationMemory.cacheKey(
              args.paragraphs[index],
              this.opts.target,
              this.opts.quality,
              this.providerId,
              args.glossary,
            );
            await this.mem.put(key, revised, this.providerId);
          } catch {
            // Cache failures never block the reviewed text.
          }
        }
      }
      reviewed += ids.length;
      args.onProgress?.({
        done: reviewed,
        total: indices.length,
        provider: this.providerId,
        index: ids[0],
        stage: "reviewing",
      });
      args.onPartialRows?.([...rows]);
    }
    return { stopped: false };
  }

  /** One proofreading request with retries. Never blocks the translation. */
  private async callReview(
    cfg: ProviderConfig,
    system: string,
    user: string,
    deepseekChat?: DeepSeekChatHandle,
  ): Promise<{ text: string | null; stop: boolean }> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (this.stopRequested) return { text: null, stop: true };
      if (this.pauseRequested) {
        await waitForResume(() => this.pauseRequested, () => undefined);
      }
      if (this.stopRequested) return { text: null, stop: true };
      try {
        const text = await this.client.callRaw(cfg, {
          system,
          user,
          temperature: 0.2,
          maxOutputTokens: 8192,
          signal: this.waitAbort.signal,
          deepseekChat,
          waitForHelper: true,
        });
        const trimmed = text.trim();
        return { text: trimmed || null, stop: false };
      } catch (err) {
        if (isDeepSeekWaitAbort(err)) {
          if (this.stopRequested) return { text: null, stop: true };
          if (this.pauseRequested) {
            await waitForResume(() => this.pauseRequested, () => undefined);
          }
          attempt--;
          continue;
        }
        const apiErr = err as ProviderError;
        const status = apiErr.status ?? 0;
        this.status.message = describeError(err);
        // A rejected request (bad key, missing sign-in, wrong model) fails
        // again for every group, so stop reviewing this chapter.
        if (apiErr.fatal) return { text: null, stop: true };
        const retryable =
          status === 0 ||
          status === 408 ||
          status === 413 ||
          status === 422 ||
          status === 429 ||
          status >= 500;
        if (!retryable || attempt >= MAX_ATTEMPTS) return { text: null, stop: false };
        const suggested =
          apiErr.retryAfterMs ??
          (status === 429
            ? 5_000
            : this.providerId === "deepseek" && status >= 500
              ? 3_000 * attempt
              : 1_200 * attempt);
        await sleep(Math.min(Math.max(suggested, 500), 30_000));
        if (this.stopRequested) return { text: null, stop: true };
      }
    }
    return { text: null, stop: false };
  }

  /** Translate a list of paragraphs. Splits a failed chunk to salvage text. */
  private async translateParagraphs(
    paragraphs: string[],
    contextHint?: string,
    glossary?: GlossaryEntry[],
    skipCache?: boolean,
    deepseekChat?: DeepSeekChatHandle,
  ): Promise<{
    rows: string[];
    provider: ProviderId | null;
    failed: boolean;
    error?: string;
    stopped?: boolean;
  }> {
    const rows: string[] = Array(paragraphs.length).fill("");
    if (this.stopRequested) {
      return { rows, provider: null, failed: true, stopped: true, error: "Stopped." };
    }
    const blocked = this.isBlocked();
    if (blocked) {
      return { rows, provider: null, failed: true, error: blocked };
    }

    const cfg = this.cfg();
    if (!cfg || !this.client.hasKey(cfg)) {
      return {
        rows,
        provider: null,
        failed: true,
        error: this.missingKeyMessage(),
      };
    }

    // 1. Translation memory lookup. Scene breaks, blank lines, and symbol-only
    // lines are passed through untouched — the engine never needs to see them.
    const missing: number[] = [];
    for (let i = 0; i < paragraphs.length; i++) {
      if (isSkippableParagraph(paragraphs[i])) {
        rows[i] = paragraphs[i];
        continue;
      }
      if (skipCache) {
        missing.push(i);
        continue;
      }
      const key = await TranslationMemory.cacheKey(
        paragraphs[i],
        this.opts.target,
        this.opts.quality,
        this.providerId,
        glossary,
      );
      const cached = await this.mem.get(key);
      if (cached && isUsableTranslation(paragraphs[i], cached)) {
        rows[i] = cached;
      } else {
        missing.push(i);
      }
    }
    if (missing.length === 0) {
      return { rows, provider: this.providerId, failed: false };
    }

    // 2. Call the active engine with bounded retries.
    let lastError = `${this.client.name} could not translate this section.`;
    let lastStatus = 0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (this.stopRequested) {
        return { rows, provider: null, failed: true, stopped: true, error: "Stopped." };
      }
      if (this.pauseRequested) {
        await waitForResume(() => this.pauseRequested, () => undefined);
      }
      if (this.stopRequested) {
        return { rows, provider: null, failed: true, stopped: true, error: "Stopped." };
      }
      try {
        const source = resolveSourceLanguage(
          this.opts.source,
          missing.map((i) => paragraphs[i]),
        );
        const speedStartedAt =
          typeof performance !== "undefined" ? performance.now() : Date.now();
        const res = await this.client.translate(cfg, {
          paragraphs: missing.map((i) => paragraphs[i]),
          source,
          target: this.opts.target,
          quality: this.opts.quality,
          contextHint,
          glossary,
          deepseekChat,
          signal: this.waitAbort.signal,
        });

        if (res.paragraphs.length !== missing.length) {
          throw makeProviderError(
            `${this.client.name} returned ${res.paragraphs.length} paragraph(s) for ${missing.length} source paragraph(s).`,
            { status: 502 },
          );
        }

        // Save how fast this engine answered, for the speed comparison.
        const speedElapsed =
          (typeof performance !== "undefined" ? performance.now() : Date.now()) -
          speedStartedAt;
        const sourceTexts = missing.map((i) => paragraphs[i]);
        recordEngineSpeed({
          provider: this.providerId,
          model: this.client.normalizeModel(cfg.model),
          durationMs: speedElapsed,
          chars: sourceTexts.reduce((total, text) => total + text.trim().length, 0),
          words: sourceTexts.reduce((total, text) => total + countWords(text), 0),
        });

        const usable: string[] = [];
        const bad: number[] = [];
        for (let k = 0; k < missing.length; k++) {
          const sourceText = paragraphs[missing[k]];
          const translated = res.paragraphs[k]?.trim() ?? "";
          if (isUsableTranslation(sourceText, translated)) {
            usable[k] = translated;
          } else {
            bad.push(k);
          }
        }

        if (usable.length === 0 && bad.length > 0) {
          throw makeProviderError(
            `${this.client.name} returned text that still contained the source language.`,
            { status: 422 },
          );
        }

        // Store good rows in memory and results.
        for (let k = 0; k < missing.length; k++) {
          if (bad.includes(k)) continue;
          const sourceText = paragraphs[missing[k]];
          rows[missing[k]] = usable[k];
          try {
                          const key = await TranslationMemory.cacheKey(
                sourceText,
                this.opts.target,
                this.opts.quality,
                this.providerId,
                glossary,
              );
              await this.mem.put(key, usable[k], this.providerId);
          } catch {
            // Cache failures never block translation output.
          }
        }

        this.status.ok = bad.length === 0;
        this.status.message = bad.length === 0 ? "OK" : `${bad.length} row(s) rejected`;
        this.status.callCount++;
        this.status.lastUsed = Date.now();

        if (bad.length > 0) {
          // Try the rejected paragraphs one at a time so one hard line does not
          // spoil the whole chapter.
          const singleResults: Array<string | null> = [];
          if (this.providerId === "deepseek") {
            // Reuse one chat in order so each retry follows the previous reply.
            for (const k of bad) {
              singleResults.push(
                await this.retrySingle(paragraphs[missing[k]], contextHint, glossary, deepseekChat),
              );
            }
          } else {
            singleResults.push(
              ...(await Promise.all(
                bad.map((k) => this.retrySingle(paragraphs[missing[k]], contextHint, glossary)),
              )),
            );
          }
          if (this.stopRequested) {
            return { rows, provider: null, failed: true, stopped: true, error: "Stopped." };
          }
          let stillBad = 0;
          for (let s = 0; s < bad.length; s++) {
            const k = bad[s];
            const single = singleResults[s];
            if (single) {
              rows[missing[k]] = single;
              const key = await TranslationMemory.cacheKey(
                paragraphs[missing[k]],
                this.opts.target,
                this.opts.quality,
                this.providerId,
                glossary,
              );
              await this.mem.put(key, single, this.providerId);
            } else {
              stillBad++;
            }
          }
          if (stillBad > 0) {
            this.status.ok = false;
            this.status.errorCount++;
            return {
              rows,
              provider: this.providerId,
              failed: true,
              error: `${stillBad} paragraph(s) could not be translated cleanly. Open the chapter in the reader to retry them.`,
            };
          }
        }

        return { rows, provider: this.providerId, failed: false };
      } catch (err) {
        if (isDeepSeekWaitAbort(err)) {
          if (this.stopRequested) {
            return { rows, provider: null, failed: true, stopped: true, error: "Stopped." };
          }
          if (this.pauseRequested) {
            await waitForResume(() => this.pauseRequested, () => undefined);
          }
          if (this.stopRequested) {
            return { rows, provider: null, failed: true, stopped: true, error: "Stopped." };
          }
          // Retry the same attempt after Pause or Stop cancelled the wait.
          attempt--;
          continue;
        }
        const apiErr = err as ProviderError;
        lastError = describeError(err);
        lastStatus = apiErr.status ?? 0;
        this.status.ok = false;
        this.status.message = lastError;
        this.status.errorCount++;
        await logCall({
          provider: this.providerId,
          ok: false,
          status: lastStatus,
          message: lastError,
        });

        if (apiErr.fatal) {
          this.blockedMessage = lastError;
          this.blockedUntil = 0;
          return { rows, provider: null, failed: true, error: lastError };
        }

        if (this.stopRequested) {
          return { rows, provider: null, failed: true, stopped: true, error: "Stopped." };
        }

        const retryable =
          lastStatus === 0 ||
          lastStatus === 408 ||
          lastStatus === 413 ||
          lastStatus === 422 ||
          lastStatus === 429 ||
          lastStatus >= 500;
        if (!retryable) {
          return { rows, provider: null, failed: true, error: lastError };
        }

        const dailyLimit = /daily/i.test(lastError);
        if (dailyLimit) {
          this.blockedMessage = lastError;
          this.blockedUntil = Date.now() + 60_000;
          return { rows, provider: null, failed: true, error: lastError };
        }

        if (attempt < MAX_ATTEMPTS) {
          // Per-minute rate limits are recoverable: wait for the advised delay
          // (or a short backoff) and try the same section again.
          const backoff =
            this.providerId === "deepseek" && lastStatus >= 500
              ? 3_000 * attempt
              : 1_200 * attempt;
          const suggested = apiErr.retryAfterMs ?? (lastStatus === 429 ? 5_000 : backoff);
          const delay = Math.min(Math.max(suggested, 500), 30_000);
          await sleep(delay);
          continue;
        }

        if (lastStatus === 429) {
          // Still limited after retries — stop hammering the engine in this run.
          this.blockedMessage = lastError;
          this.blockedUntil = Date.now() + 30_000;
          return { rows, provider: null, failed: true, error: lastError };
        }
      }
    }

    if (this.stopRequested) {
      return { rows, provider: null, failed: true, stopped: true, error: "Stopped." };
    }

    // 3. Still failing. Split a multi-paragraph chunk only when the failure
    // depends on the text (cut-off answer, source left behind, or a timeout).
    // Server and sign-in errors fail the same way for every piece, so do not
    // turn them into many failing requests.
    if (
      paragraphs.length > 1 &&
      (lastStatus === 413 || lastStatus === 422 || lastStatus === 408)
    ) {
      const mid = Math.ceil(paragraphs.length / 2);
      const left = await this.translateParagraphs(
        paragraphs.slice(0, mid),
        contextHint,
        glossary,
        skipCache,
        deepseekChat,
      );
      const right = await this.translateParagraphs(
        paragraphs.slice(mid),
        contextHint,
        glossary,
        skipCache,
        deepseekChat,
      );
      const combined = [...left.rows, ...right.rows];
      const anyFailed = left.failed || right.failed;
      return {
        rows: combined,
        provider: this.providerId,
        failed: anyFailed,
        error: left.error ?? right.error ?? lastError,
      };
    }

    return { rows, provider: null, failed: true, error: lastError };
  }

  private async retrySingle(
    text: string,
    contextHint?: string,
    glossary?: GlossaryEntry[],
    deepseekChat?: DeepSeekChatHandle,
  ): Promise<string | null> {
    for (;;) {
      if (this.stopRequested) return null;
      if (this.pauseRequested) {
        await waitForResume(() => this.pauseRequested, () => undefined);
      }
      if (this.stopRequested) return null;
      const cfg = this.cfg();
      if (!cfg || !this.client.hasKey(cfg) || this.isBlocked()) return null;
      try {
        const res = await this.client.translate(cfg, {
          paragraphs: [text],
          source: resolveSourceLanguage(this.opts.source, [text]),
          target: this.opts.target,
          quality: this.opts.quality,
          contextHint: contextHint ? `${contextHint} Translate this single paragraph carefully.` : undefined,
          glossary,
          deepseekChat,
          signal: this.waitAbort.signal,
        });
        const translated = res.paragraphs[0]?.trim() ?? "";
        return isUsableTranslation(text, translated) ? translated : null;
      } catch (err) {
        if (!isDeepSeekWaitAbort(err)) return null;
      }
    }
  }
}

function buildChunks(
  paragraphs: string[],
  maxChars: number,
): Array<{ startIdx: number; paragraphs: string[] }> {
  const chunks: Array<{ startIdx: number; paragraphs: string[] }> = [];
  let buf: string[] = [];
  let bufStart = 0;
  let bufChars = 0;
  for (let i = 0; i < paragraphs.length; i++) {
    const len = paragraphs[i].length;
    if (buf.length > 0 && bufChars + len > maxChars) {
      chunks.push({ startIdx: bufStart, paragraphs: buf });
      buf = [];
      bufChars = 0;
      bufStart = i;
    }
    buf.push(paragraphs[i]);
    bufChars += len;
  }
  if (buf.length > 0) chunks.push({ startIdx: bufStart, paragraphs: buf });
  return chunks;
}

function isSkippableParagraph(text: string): boolean {
  if (!text?.trim()) return true;
  if (text.includes("SCENE_BREAK")) return true;
  return !/[\p{L}\p{N}]/u.test(text);
}

function resolveSourceLanguage(
  configured: SourceLanguage,
  paragraphs: string[],
): SourceLanguage {
  const detected = detectLanguage(paragraphs.join("\n\n").slice(0, 8000));
  if (detected === "zh" || detected === "ja" || detected === "ko") return detected;
  if (configured === "en" && detected !== "en") return "auto";
  return configured;
}

function isUsableTranslation(source: string, translated: string | undefined): translated is string {
  if (!translated?.trim()) return false;
  if (looksLikeSsePayload(translated)) return false;
  const sourceTrimmed = normalizeForComparison(source);
  const translatedTrimmed = normalizeForComparison(translated);
  if (!sourceTrimmed || !translatedTrimmed) return false;
  const sourceIsCjk = containsCjk(source);
  if (!sourceIsCjk) return true;
  if (translatedTrimmed === sourceTrimmed) return false;
  const sourceCjk = countCjk(source);
  const translatedCjk = countCjk(translated);
  // Near-zero tolerance for CJK in English output. Allow at most 2 CJK chars
  // (a romanization edge case) and never more than 5% of the source density.
  const maxAllowed = Math.min(2, Math.ceil(sourceCjk * 0.05));
  return translatedCjk <= maxAllowed;
}

function normalizeForComparison(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isUsableRevision(source: string, original: string, revised: string): boolean {
  if (!isUsableTranslation(source, revised)) return false;
  const before = normalizeForComparison(original).length;
  const after = normalizeForComparison(revised).length;
  if (before === 0) return false;
  // A proofread edit keeps the text mostly intact. Reject a reply that drops
  // most of the paragraph or pads it heavily, so a bad answer never replaces
  // a good translation.
  return after >= before * 0.5 && after <= before * 2.5;
}

function looksLikeSsePayload(text: string): boolean {
  return (
    /(?:^|\n)\s*data:\s*(?:\{|\[DONE\])/m.test(text) ||
    /^\[DONE\]$/i.test(text.trim())
  );
}

function containsCjk(text: string): boolean {
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/.test(text);
}

function countCjk(text: string): number {
  return text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g)?.length ?? 0;
}

function makeProviderError(
  message: string,
  options: { status?: number; retryAfterMs?: number; fatal?: boolean } = {},
): ProviderError {
  const error = new Error(message) as ProviderError;
  error.status = options.status;
  error.retryAfterMs = options.retryAfterMs;
  error.fatal = options.fatal;
  return error;
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message.slice(0, 240);
  return String(err).slice(0, 240);
}

function waitForResume(
  isPaused: () => boolean,
  onCheck: () => Promise<void> | void,
): Promise<void> {
  return new Promise((resolve) => {
    const tick = async () => {
      if (!isPaused()) {
        resolve();
        return;
      }
      await onCheck();
      setTimeout(tick, 600);
    };
    void tick();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function logCall(args: {
  provider: ProviderId;
  ok: boolean;
  status: number;
  message: string;
}) {
  try {
    const { appendLog } = await import("../db");
    await appendLog({
      id: `${args.provider}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
      provider: args.provider,
      ok: args.ok,
      status: args.status,
      message: args.message,
      at: Date.now(),
    });
  } catch {
    // Logging is best-effort.
  }
}

export { normalizeGeminiModel };
