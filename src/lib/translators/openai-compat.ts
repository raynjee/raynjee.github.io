// OpenAI-compatible adapter for Groq, NVIDIA NIM, OpenRouter, and the local
// DeepSeek helper. All four speak the same /chat/completions protocol, so one
// adapter covers them. Groq and OpenRouter accept direct browser calls. NVIDIA
// blocks browser calls, so requests go through the site's built-in relay at
// /api/nvidia. DeepSeek runs on the user's computer at 127.0.0.1:8000 and uses
// only the serial rate gate in deepseek-gate.ts.

import type { ProviderConfig } from "../types";
import type { RawRequest, TranslateRequest, TranslateResult } from "./types";
import {
  getApiKeys,
  getProviderMeta,
  normalizeModelFor,
  type ModelOption,
} from "./catalog";
import { deepseekQueuedFetch, isDeepSeekWaitAbort } from "./deepseek-gate";
import { DEEPSEEK_HELPER_URL } from "./deepseek-helper";
import { waitForRpmSlot } from "./rate-limit";
import { recordProviderCall } from "./speed";
import {
  buildDeepSeekPingPrompt,
  buildDeepSeekTranslationPrompt,
  buildTranslationPrompts,
  parseNumberedResponse,
} from "./prompt";

export type OpenAICompatId = "groq" | "nvidia" | "openrouter" | "deepseek";

const BASE_URLS: Record<OpenAICompatId, string> = {
  groq: "https://api.groq.com/openai/v1",
  nvidia: "/api/nvidia/v1",
  openrouter: "https://openrouter.ai/api/v1",
  deepseek: `${DEEPSEEK_HELPER_URL}/v1`,
};

// DeepSeek may first open a browser window for a one-time sign-in, so its
// timeout is longer than the other engines'.
const DEEPSEEK_TIMEOUT_MS = 360_000;

/** Exclude non-chat models from provider catalogues (speech, embeddings, guards). */
const NON_CHAT =
  /embed|rerank|whisper|orpheus|prompt-guard|safeguard|tts|text-to-speech|nvclip|clip|retriev|detector|guard|pii|gliner|riva|cosmos|calibration|decision|decider|arctic|reward|safety|starcoder|nemoguard/i;

function openAIBaseUrl(id: OpenAICompatId): string {
  return BASE_URLS[id];
}

class ChatApiError extends Error {
  status?: number;
  retryAfterMs?: number;
  fatal?: boolean;
  constructor(message: string) {
    super(message);
    this.name = "ChatApiError";
  }
}

function fail(
  message: string,
  options: { status?: number; retryAfterMs?: number; fatal?: boolean } = {},
): ChatApiError {
  // Use the class itself so `instanceof ChatApiError` in callOpenAIRaw works
  // and HTTP errors are not mistaken for network failures.
  const error = new ChatApiError(message);
  error.status = options.status;
  error.retryAfterMs = options.retryAfterMs;
  error.fatal = options.fatal;
  return error;
}

function networkErrorMessage(id: OpenAICompatId): string {
  const meta = getProviderMeta(id);
  if (id === "nvidia") {
    return "Could not reach the NVIDIA relay. Check your internet connection and try again.";
  }
  if (id === "deepseek") {
    return "Could not reach the DeepSeek helper at 127.0.0.1:8000. Make sure the helper is running, and allow local network access for this site in your browser, then try again.";
  }
  return `Could not reach ${meta.name}. Check your internet connection and try again.`;
}

function parseErrorBody(raw: string): { message: string; code: string } {
  try {
    const parsed = JSON.parse(raw) as {
      error?: string | { message?: string; code?: string | number; type?: string };
      message?: string;
      detail?: string | Array<{ msg?: string }>;
    };
    const err = parsed.error;
    if (typeof err === "string") return { message: err, code: "" };
    if (err && typeof err === "object") {
      return {
        message: String(err.message ?? err.type ?? raw),
        code: String(err.code ?? err.type ?? ""),
      };
    }
    if (typeof parsed.message === "string") return { message: parsed.message, code: "" };
    if (typeof parsed.detail === "string") return { message: parsed.detail, code: "" };
    if (Array.isArray(parsed.detail)) {
      return { message: parsed.detail.map((d) => d?.msg ?? "").join("; "), code: "" };
    }
  } catch {
    // Not JSON — fall through to the raw text.
  }
  return { message: raw.slice(0, 240), code: "" };
}

function parseRetryAfter(res: Response): number | undefined {
  const raw = res.headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.ceil(Number(raw) * 1000);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
}

/**
 * Build a clear message for a DeepSeek helper HTTP 500. The helper puts the
 * real reason in error.message (for example "DeepSeek request failed: ..."
 * or "Failed to initialise DeepSeek session: ..."). Show that reason so a
 * problem is not hidden behind a generic message.
 */
function isDeepSeekStaleChatMessage(message: string): boolean {
  return /rejected the old chat|invalid chat session|illegal_chat_session|chat session[^\n]{0,40}(not found|invalid|expired|does not exist|deleted)|invalid (parent[ _]?)?message[ _]?id|parent[ _]?message[ _]?id[^\n]{0,20}(invalid|not found|does not exist)|message[^\n]{0,20}(not found|does not exist)|invalid conversation|conversation[^\n]{0,40}(not found|invalid|expired|does not exist)|会话[^\n]{0,20}(不存在|已删除|无效|过期)|无效[^\n]{0,10}会话/i.test(
    message,
  );
}

function deepseekHelperError(apiMessage: string): {
  message: string;
  fatal: boolean;
  staleChat?: boolean;
} {
  const detail = apiMessage
    .replace(/^DeepSeek request failed:\s*/i, "")
    .replace(/^Failed to initialise DeepSeek session:\s*/i, "")
    .trim();
  const lower = detail.toLowerCase();
  if (
    /too large|request header|cookie/i.test(lower) ||
    (/400 bad request/.test(lower) && /chat_session\/create/.test(lower))
  ) {
    return {
      message:
        "The DeepSeek helper sent too much saved browser data. Download and run the DeepSeek setup file again to update the helper, then try again.",
      fatal: true,
    };
  }
  if (isDeepSeekStaleChatMessage(detail)) {
    return {
      message: "DeepSeek closed the old chat. The studio will start a new chat and try again.",
      fatal: false,
      staleChat: true,
    };
  }
  if (/limited this account|suspended|abuse|muted|banned|violation|under review/i.test(lower)) {
    const accountDetail = detail.replace(/^DeepSeek limited this account:\s*/i, "");
    return {
      message: `DeepSeek limited this account: ${accountDetail.slice(0, 140)} To use a different account, run the DeepSeek setup file again and press Enter at the prompt.`,
      fatal: true,
    };
  }
  if (/authorization failed|invalid[\s_-]?token|unauthori[sz]ed|\b401\b/.test(lower)) {
    return {
      message:
        "DeepSeek ended the saved sign-in. Start the translation again: the updated helper opens a browser window to sign in to chat.deepseek.com, and the translation continues by itself. If no window opens, download and run the DeepSeek setup file again.",
      fatal: true,
    };
  }
  if (/login timed out|no token captured|no deepseek session/.test(lower)) {
    return {
      message:
        "DeepSeek needs a sign-in. Download and run the DeepSeek setup file again and sign in to chat.deepseek.com in the browser window, then try again.",
      fatal: true,
    };
  }
  if (
    /too many requests|rate.?limit|busy|too frequent|too many messages|\b429\b/.test(lower)
  ) {
    return {
      message: "DeepSeek's website is rate limiting the helper. The studio will wait and try again.",
      fatal: false,
    };
  }
  if (/returned an empty answer|empty answer/i.test(lower)) {
    return {
      message: "DeepSeek returned an empty answer. The studio will try again.",
      fatal: false,
      staleChat: true,
    };
  }
  if (
    /server error '5\d\d'|service unavailable|bad gateway|gateway timeout|\b50[0234]\b/.test(
      lower,
    )
  ) {
    return {
      message: "DeepSeek's website did not answer cleanly. The studio will try again shortly.",
      fatal: false,
    };
  }
  return {
    message: detail
      ? `The DeepSeek helper reported an error: ${detail.slice(0, 130)}`
      : "The DeepSeek local server had a problem. The studio will try again shortly.",
    fatal: false,
  };
}

function describeHttpError(
  id: OpenAICompatId,
  status: number,
  model: string,
  rawBody: string,
): { message: string; fatal: boolean; retryWithNextKey: boolean; staleChat?: boolean } {
  const meta = getProviderMeta(id);
  const { message: apiMessage, code } = parseErrorBody(rawBody);
  const lower = `${apiMessage} ${code}`.toLowerCase();

  if (id === "deepseek") {
    if (status === 503) {
      return {
        message:
          "DeepSeek needs a sign-in. Sign in to chat.deepseek.com in the browser window that opens, then try again.",
        fatal: true,
        retryWithNextKey: false,
      };
    }
    if (status === 404) {
      return {
        message: `The model "${model}" is not available. Choose deepseek-chat or deepseek-expert in Settings.`,
        fatal: true,
        retryWithNextKey: false,
      };
    }
    if (status === 429) {
      return {
        message:
          "DeepSeek is getting requests too fast. The studio will pause and try again.",
        fatal: false,
        retryWithNextKey: false,
      };
    }
    if (status === 400) {
      if (isDeepSeekStaleChatMessage(apiMessage)) {
        return {
          message: "DeepSeek rejected the old chat. The studio will start a new chat and try again.",
          fatal: false,
          retryWithNextKey: false,
          staleChat: true,
        };
      }
      return {
        message: `DeepSeek rejected the request: ${apiMessage.slice(0, 180)}`,
        fatal: false,
        retryWithNextKey: false,
      };
    }
    if (status >= 500) {
      const described = deepseekHelperError(apiMessage);
      return { ...described, retryWithNextKey: false };
    }
    return {
      message: `DeepSeek error ${status}: ${apiMessage.slice(0, 180)}`,
      fatal: false,
      retryWithNextKey: false,
    };
  }

  if (status === 401 || status === 403) {
    return {
      message: `${meta.name} refused this API key. Create a new key at ${meta.keyUrlLabel} and paste it in Settings.`,
      fatal: true,
      retryWithNextKey: true,
    };
  }
  if (status === 402) {
    return {
      message: `${meta.name} says this key has no credits left. Add credits or pick a free (:free) model.`,
      fatal: true,
      retryWithNextKey: true,
    };
  }
  if (status === 400) {
    if (/api.?key|unauthorized|authentication|invalid.*token/.test(lower)) {
      return {
        message: `${meta.name} says this API key is not valid. Check the key in Settings.`,
        fatal: true,
        retryWithNextKey: true,
      };
    }
    if (/model/.test(lower) && /not found|not exist|unknown|invalid|unavailable|does not/.test(lower)) {
      return {
        message: `The model "${model}" is not available for this ${meta.name} key. Choose another model in Settings.`,
        fatal: true,
        retryWithNextKey: false,
      };
    }
    return {
      message: `${meta.name} rejected the request: ${apiMessage.slice(0, 180)}`,
      fatal: false,
      retryWithNextKey: false,
    };
  }
  if (status === 404) {
    return {
      message: `The model "${model}" is not available for this ${meta.name} key. Choose another model in Settings.`,
      fatal: true,
      retryWithNextKey: false,
    };
  }
  if (status === 429) {
    const daily =
      lower.includes("per day") ||
      lower.includes("perday") ||
      lower.includes("daily") ||
      lower.includes("tpd") ||
      lower.includes("quota");
    if (daily) {
      return {
        message: `${meta.name}'s daily limit is used up for this key. Wait for the reset, add another key in Settings, or choose another engine.`,
        fatal: false,
        retryWithNextKey: true,
      };
    }
    return {
      message: `${meta.name} rate limit reached. The studio will wait briefly and try again. Add another key in Settings for more headroom.`,
      fatal: false,
      retryWithNextKey: true,
    };
  }
  if (status >= 500) {
    return {
      message: `${meta.name} is busy right now. The studio will try again shortly.`,
      fatal: false,
      retryWithNextKey: true,
    };
  }
  return {
    message: `${meta.name} error ${status}: ${apiMessage.slice(0, 180)}`,
    fatal: false,
    retryWithNextKey: false,
  };
}

interface ChatCompletionResponse {
  conversation_id?: string | null;
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
    };
    finish_reason?: string | null;
  }>;
}

function extractContent(
  id: OpenAICompatId,
  data: ChatCompletionResponse,
): string | null {
  const meta = getProviderMeta(id);
  const choice = data.choices?.[0];
  const content = choice?.message?.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  text = text.trim();
  if (text) return text;
  if (choice?.finish_reason === "length") {
    throw fail(
      `${meta.name}'s answer was cut off. The studio will split the text and try again.`,
      { status: 413 },
    );
  }
  return null;
}

// ── Low-level request helper (also used by glossary extraction) ──────────

/** One plain message for the DeepSeek helper, with no role labels. */
function mergeDeepSeekPrompt(system: string, user: string): string {
  const parts: string[] = [];
  if (system.trim()) parts.push(system.trim());
  if (user.trim()) parts.push(user.trim());
  return parts.join("\n\n");
}

export async function callOpenAIRaw(
  id: OpenAICompatId,
  cfg: ProviderConfig | undefined,
  request: RawRequest,
): Promise<string> {
  const meta = getProviderMeta(id);
  if (!cfg) {
    throw fail(
      meta.requiresKey
        ? `No ${meta.name} configuration found. Open Settings and add your API key.`
        : `No ${meta.name} configuration found. Open Settings and download the DeepSeek setup.`,
      { status: 401, fatal: true },
    );
  }
  const savedKeys = getApiKeys(cfg);
  if (meta.requiresKey && savedKeys.length === 0) {
    throw fail(`Add a ${meta.name} API key in Settings before translating.`, {
      status: 401,
      fatal: true,
    });
  }
  // The helper ignores API keys. Other engines try each saved key in turn.
  const keys = id === "deepseek" ? ["local"] : savedKeys;
  if (cfg.enabled === false) {
    throw fail(`${meta.name} is turned off. Open Settings and test your key.`, {
      status: 401,
      fatal: true,
    });
  }

  const model = normalizeModelFor(id, cfg.model);
  const base = openAIBaseUrl(id);
  // DeepSeek has its own fixed gate; do not count it twice.
  if (id !== "deepseek") await waitForRpmSlot();
  recordProviderCall(id);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${keys[0]}`,
  };
  if (id === "openrouter") headers["X-Title"] = "RaynETS";
  // RaynETS chats stay open until deleted; one-off calls are deleted by the
  // helper after the answer.
  if (id === "deepseek") headers["X-RaynETS-Chat"] = request.deepseekChat ? "keep" : "temporary";

  // DeepSeek requests go through the user's web account. Send one plain
  // message, so the helper never adds "System:" / "User:" labels.
  const messages =
    id === "deepseek"
      ? [{ role: "user", content: mergeDeepSeekPrompt(request.system, request.user) }]
      : [
          { role: "system", content: request.system },
          { role: "user", content: request.user },
        ];
  const basePayload = {
    model,
    messages,
    temperature: request.temperature ?? 0.5,
    max_tokens: request.maxOutputTokens ?? 8192,
    stream: false,
  };

  const send = async (key: string): Promise<Response> => {
    const payload =
      id === "deepseek" && request.deepseekChat?.conversationId
        ? { ...basePayload, conversation_id: request.deepseekChat.conversationId }
        : basePayload;
    const init: RequestInit = {
      method: "POST",
      headers: { ...headers, Authorization: `Bearer ${key}` },
      body: JSON.stringify(payload),
    };
    if (id === "deepseek") {
      // The gate starts the timeout when the request is sent. The signal only
      // cancels a request that is still waiting for its turn.
      return deepseekQueuedFetch(
        `${base}/chat/completions`,
        init,
        DEEPSEEK_TIMEOUT_MS,
        request.signal,
        request.waitForHelper === true,
      );
    }
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), id === "nvidia" ? 180_000 : 120_000);
    try {
      return await fetch(`${base}/chat/completions`, { ...init, signal: ctrl.signal });
    } finally {
      clearTimeout(timeout);
    }
  };

  let lastError: ChatApiError | null = null;
  let retriedOldChat = false;

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    try {
      const res = await send(key);

      if (!res.ok) {
        const raw = await res.text().catch(() => res.statusText);
        const retryAfterMs = parseRetryAfter(res);
        const described = describeHttpError(id, res.status, model, raw);
        if (
          id === "deepseek" &&
          described.staleChat &&
          request.deepseekChat?.conversationId &&
          !retriedOldChat
        ) {
          // DeepSeek closed or forgot the reused chat. Delete it and try once
          // more in a new chat.
          retriedOldChat = true;
          await request.deepseekChat.reject();
          i -= 1;
          continue;
        }
        const error = fail(described.message, {
          status: res.status,
          retryAfterMs,
          fatal: described.fatal,
        });
        if (described.retryWithNextKey) {
          lastError = error;
          continue;
        }
        throw error;
      }

      const data = (await res.json().catch(() => null)) as ChatCompletionResponse | null;
      if (!data) {
        throw fail(`${meta.name} sent an unreadable response. The studio will try again.`, {
          status: 502,
        });
      }
      if (id === "deepseek" && request.deepseekChat) {
        request.deepseekChat.remember(data.conversation_id);
      }
      const text = extractContent(id, data);
      if (!text) {
        const finish = data.choices?.[0]?.finish_reason ?? "";
        if (/content_filter|safety/i.test(finish)) {
          throw fail(
            `${meta.name} blocked this passage with its safety filter. Check the book's content rating in the brief or edit this chapter in the reader.`,
            { status: 451, fatal: true },
          );
        }
        throw fail(`${meta.name} returned an empty answer. The studio will try again.`, {
          status: 502,
        });
      }
      return text;
    } catch (err) {
      // Every HTTP outcome meant for another key was already routed with
      // `continue` above, so API errors that reach here are final.
      if (err instanceof ChatApiError) throw err;
      if (isDeepSeekWaitAbort(err)) throw err;
      if ((err as Error).name === "AbortError") {
        lastError = fail(`${meta.name} took too long to answer. The studio will try again.`, {
          status: 408,
        });
        continue;
      }
      // Network failure (offline, DNS, or the local DeepSeek helper is off).
      throw fail(networkErrorMessage(id), {
        status: 0,
        fatal: id === "nvidia" || id === "deepseek",
      });
    }
  }

  if (lastError) {
    if (lastError.status === 429 && !/daily|quota/i.test(lastError.message)) {
      lastError.retryAfterMs = lastError.retryAfterMs ?? 5_000;
    }
    throw lastError;
  }
  throw fail(`All ${meta.name} keys failed. Open Settings and test your key.`, { status: 429 });
}

// ── Main translation call ────────────────────────────────────────────────

export async function callOpenAI(
  id: OpenAICompatId,
  cfg: ProviderConfig,
  req: TranslateRequest,
): Promise<Omit<TranslateResult, "provider">> {
  const { system, user } =
    id === "deepseek"
      ? { system: "", user: buildDeepSeekTranslationPrompt(req) }
      : buildTranslationPrompts(req);
  const text = await callOpenAIRaw(id, cfg, {
    system,
    user,
    temperature: req.quality === "high" ? 0.35 : req.quality === "balanced" ? 0.5 : 0.7,
    maxOutputTokens: 8192,
    signal: req.signal,
    deepseekChat: req.deepseekChat,
    // Translations wait for a closed DeepSeek helper, then continue.
    waitForHelper: true,
  });
  return { paragraphs: parseNumberedResponse(text, req.paragraphs), cachedCount: 0 };
}

// ── Connection test ──────────────────────────────────────────────────────

export async function testOpenAI(
  id: OpenAICompatId,
  cfg: ProviderConfig,
): Promise<{ ok: boolean; message: string }> {
  const meta = getProviderMeta(id);
  const keys = getApiKeys(cfg);
  if (meta.requiresKey && keys.length === 0) {
    return {
      ok: false,
      message: `No API key yet. Paste a key from ${meta.keyUrlLabel}.`,
    };
  }
  const model = normalizeModelFor(id, cfg.model);
  try {
    const ping =
      id === "deepseek"
        ? { system: "", user: buildDeepSeekPingPrompt() }
        : {
            system: "You are a connection check. Reply with the single word OK.",
            user: "ping",
          };
    await callOpenAIRaw(id, cfg, {
      ...ping,
      temperature: 0,
      maxOutputTokens: 512,
    });
    return {
      ok: true,
      message: meta.requiresKey
        ? `${model} is ready${keys.length > 1 ? " (a saved key works)" : ""}.`
        : `${model} is ready on the local DeepSeek server.`,
    };
  } catch (err) {
    const apiErr = err as ChatApiError;
    // A cut-off answer still proves the key and model work.
    if (apiErr.status === 413) {
      return { ok: true, message: `${model} is ready.` };
    }
    const message = err instanceof Error ? err.message : "Could not verify the key. Try again.";
    return { ok: false, message };
  }
}

// ── Model catalogue ──────────────────────────────────────────────────────

export async function listOpenAIModels(
  id: OpenAICompatId,
  cfg: ProviderConfig,
): Promise<ModelOption[]> {
  const meta = getProviderMeta(id);
  const keys = getApiKeys(cfg);
  // Groq needs a key to list models. NVIDIA's list is public and goes through
  // the built-in relay. OpenRouter and DeepSeek lists need no key.
  if (keys.length === 0 && id === "groq") {
    throw new Error(`Add a ${meta.name} API key in Settings to load models.`);
  }
  const url = `${openAIBaseUrl(id)}/models`;
  // Try each saved key in turn so one dead key does not block the list.
  const candidates = keys.length > 0 ? keys : [""];
  let res: Response | null = null;
  let lastStatus = 0;
  for (const key of candidates) {
    const headers: Record<string, string> = {};
    if (key) headers.Authorization = `Bearer ${key}`;
    try {
      const candidate =
        id === "deepseek"
          ? await deepseekQueuedFetch(url, { headers }, 30_000)
          : await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
      if (candidate.ok) {
        res = candidate;
        break;
      }
      lastStatus = candidate.status;
    } catch {
      throw new Error(networkErrorMessage(id));
    }
  }
  if (!res) {
    if (id === "deepseek" && lastStatus === 429) {
      throw new Error(
        "DeepSeek is getting requests too fast. Wait a moment and press Refresh models.",
      );
    }
    throw new Error(`Could not load ${meta.name} models (HTTP ${lastStatus}).`);
  }
  const data = (await res.json().catch(() => null)) as {
    data?: Array<{
      id?: string;
      name?: string;
      architecture?: { input_modalities?: string[]; output_modalities?: string[] };
    }>;
  } | null;
  const items = data?.data;
  if (!Array.isArray(items)) {
    throw new Error(`${meta.name} sent an unreadable model list.`);
  }
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const rawId = typeof item?.id === "string" ? item.id.trim() : "";
    if (!rawId || seen.has(rawId)) continue;
    if (id === "openrouter") {
      // Batch and tee variants are billing copies, not chat models.
      if (/:batch$|:tee$/i.test(rawId)) continue;
      const outs = item.architecture?.output_modalities;
      if (Array.isArray(outs) && outs.length > 0 && !outs.includes("text")) continue;
      const ins = item.architecture?.input_modalities;
      if (Array.isArray(ins) && ins.length > 0 && !ins.includes("text")) continue;
      seen.add(rawId);
      out.push({ id: rawId, label: item.name || rawId });
      continue;
    }
    if (NON_CHAT.test(rawId)) continue;
    seen.add(rawId);
    out.push({ id: rawId });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  if (out.length === 0) {
    throw new Error(`${meta.name} returned no chat models for this key.`);
  }
  return out;
}
