// Catalogue for every translation engine the studio can call.
// Holds display names, key signup links, default models, and fallback model
// lists (used before the live list loads or when it cannot be reached).

import type { ProviderConfig, ProviderId } from "../types";

export interface ModelOption {
  id: string;
  label?: string;
  note?: string;
  /** Suggested requests-per-minute cap for a free tier. */
  freeRpm?: number;
}

export interface ProviderMeta {
  id: ProviderId;
  /** Product name shown in Settings, headers, and messages. */
  name: string;
  /** Short engine name for tight spaces (status pills, badges). */
  shortName: string;
  description: string;
  keyUrl: string;
  keyUrlLabel: string;
  placeholder: string;
  keySteps: string[];
  keyNote: string;
  /** Help text under the model field. */
  modelHint: string;
  defaultModel: string;
  /** Safe requests-per-minute cap when the model is not in the fallback list. */
  defaultRpm: number;
  fallbackModels: ModelOption[];
  /** False when the engine needs no API key (the local DeepSeek helper). */
  requiresKey: boolean;
  /** Extra badge shown next to the engine name in Settings. */
  badge?: string;
}

export const PROVIDER_ORDER: ProviderId[] = [
  "gemini",
  "groq",
  "nvidia",
  "openrouter",
  "deepseek",
];

export const PROVIDER_META: Record<ProviderId, ProviderMeta> = {
  gemini: {
    id: "gemini",
    name: "Google AI Studio",
    shortName: "Gemini",
    description:
      "Gemini models through the Gemini API. A free key from Google AI Studio is enough for most books. The studio can load every text model your key can use.",
    keyUrl: "https://aistudio.google.com/apikey",
    keyUrlLabel: "Google AI Studio",
    placeholder: "AIza…",
    keySteps: [
      "Open Google AI Studio and sign in with a Google account.",
      "Click Create API key and copy it.",
      "Paste the key below. It is saved encrypted in this browser, and in your cloud copy when you sign in.",
    ],
    keyNote:
      "Optional. Keys from different Google projects have separate daily quotas. If one key reaches its limit, the studio tries the next key automatically.",
    modelHint:
      "Pick a model from the list or type any model ID. Press Refresh to load every text model your key can use.",
    defaultModel: "gemini-3.5-flash-lite",
    defaultRpm: 10,
    requiresKey: true,
    fallbackModels: [
      {
        id: "gemini-3.5-flash-lite",
        label: "Gemini 3.5 Flash-Lite",
        note: "Recommended. Fast and free-friendly: about 15 requests/minute and 500/day on a free key.",
        freeRpm: 15,
      },
      {
        id: "gemini-3.1-flash-lite",
        label: "Gemini 3.1 Flash-Lite",
        note: "Alternative free-friendly model: about 15 requests/minute and 500/day.",
        freeRpm: 15,
      },
      {
        id: "gemini-3.8-flash",
        label: "Gemini 3.8 Flash",
        note: "Highest quality. The free tier is small: about 5 requests/minute and 20/day.",
        freeRpm: 5,
      },
      {
        id: "gemini-3.6-flash",
        label: "Gemini 3.6 Flash",
        note: "Smart model. The free tier is small: about 5 requests/minute and 20/day.",
        freeRpm: 5,
      },
      {
        id: "gemini-2.5-flash-lite",
        label: "Gemini 2.5 Flash-Lite (legacy)",
        note: "Older model: about 10 requests/minute and a small daily limit.",
        freeRpm: 10,
      },
    ],
  },
  groq: {
    id: "groq",
    name: "Groq",
    shortName: "Groq",
    description:
      "Very fast open models on Groq. The free plan allows about 10 requests a minute and 100 a day for each chat model.",
    keyUrl: "https://console.groq.com/keys",
    keyUrlLabel: "Groq Console",
    placeholder: "gsk_…",
    keySteps: [
      "Open the Groq Console and sign in.",
      "Open API Keys and create a key.",
      "Paste the key below. It is saved encrypted in this browser, and in your cloud copy when you sign in.",
    ],
    keyNote:
      "Optional. Free limits apply to your whole Groq account, so extra keys share the same quota.",
    modelHint:
      "Pick a model from the list or type any model ID. Press Refresh to load the chat models your key can use.",
    defaultModel: "openai/gpt-oss-120b",
    defaultRpm: 8,
    requiresKey: true,
    fallbackModels: [
      {
        id: "openai/gpt-oss-120b",
        label: "GPT-OSS 120B (recommended)",
        note: "Best quality on the free plan.",
        freeRpm: 8,
      },
      {
        id: "openai/gpt-oss-20b",
        label: "GPT-OSS 20B (faster)",
        note: "Faster and lighter. Good for quick passes.",
        freeRpm: 8,
      },
      {
        id: "qwen/qwen3.8-27b",
        label: "Qwen 3.8 27B (preview)",
        note: "Preview model. Good for multilingual text.",
        freeRpm: 8,
      },
    ],
  },
  nvidia: {
    id: "nvidia",
    name: "NVIDIA",
    shortName: "NVIDIA",
    description:
      "Open models hosted by NVIDIA NIM. Requests go through the studio's built-in relay (a free Cloudflare Worker that runs with this site), so you do not need to set up a proxy. Just paste a free NVIDIA API key.",
    keyUrl: "https://build.nvidia.com/settings/api-keys",
    keyUrlLabel: "NVIDIA build",
    placeholder: "nvapi-…",
    keySteps: [
      "Sign in at build.nvidia.com.",
      "Open API Keys and create a key (it starts with nvapi-).",
      "Paste the key below. It is saved encrypted in this browser, and in your cloud copy when you sign in.",
    ],
    keyNote: "Optional. Extra keys are tried when one is rate limited.",
    modelHint:
      "Pick a model from the list or type any model ID. Press Refresh to load the chat models your key can use.",
    defaultModel: "moonshotai/kimi-k3.1-pro",
    defaultRpm: 20,
    requiresKey: true,
    badge: "Built-in relay",
    fallbackModels: [
      { id: "moonshotai/kimi-k3.1-pro", label: "Kimi K3.1 Pro", freeRpm: 20 },
      { id: "z-ai/glm-5.3-flash", label: "GLM 5.3 Flash", freeRpm: 20 },
      { id: "qwen/qwen4-35b-a3b", label: "Qwen 4 35B A3B", freeRpm: 20 },
      { id: "minimaxai/minimax-m3.1-flash", label: "MiniMax M3.1 Flash", freeRpm: 20 },
      { id: "stepfun-ai/step-5-preview", label: "Step 5 (preview)", freeRpm: 20 },
      {
        id: "nvidia/nemotron-3.5-lightning-30b-a3b",
        label: "Nemotron 3.5 Lightning 30B",
        freeRpm: 20,
      },
      {
        id: "nvidia/nemotron-3-ultra-550b-a55b",
        label: "Nemotron 3 Ultra",
        freeRpm: 20,
      },
      {
        id: "thinkingmachines/inkling-2-small",
        label: "Inkling 2 Small",
        freeRpm: 20,
      },
      { id: "google/gemma-3-12b-it", label: "Gemma 3 12B IT", freeRpm: 20 },
    ],
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    shortName: "OpenRouter",
    description:
      "One key for hundreds of models. Models whose ID ends in :free cost nothing and have low daily limits. Other models use your OpenRouter credits.",
    keyUrl: "https://openrouter.ai/keys",
    keyUrlLabel: "OpenRouter",
    placeholder: "sk-or-v1-…",
    keySteps: [
      "Open OpenRouter and sign in.",
      "Open Keys and create a key.",
      "Paste the key below. It is saved encrypted in this browser, and in your cloud copy when you sign in.",
    ],
    keyNote:
      "Optional. Extra keys are tried when one is rate limited. Free models are capped per account and per day.",
    modelHint:
      "Pick a model from the list or type any model ID. Press Refresh to load all models (no key needed).",
    defaultModel: "google/gemma-4-31b-it:free",
    defaultRpm: 12,
    requiresKey: true,
    fallbackModels: [
      {
        id: "google/gemma-4-31b-it:free",
        label: "Gemma 4 31B (free)",
        note: "Free model. Low daily limit.",
        freeRpm: 12,
      },
      {
        id: "z-ai/glm-5.3:free",
        label: "GLM 5.3 (free)",
        note: "Free model. Low daily limit.",
        freeRpm: 12,
      },
      {
        id: "nvidia/nemotron-3.5-lightning:free",
        label: "Nemotron 3.5 Lightning (free)",
        note: "Free model. Low daily limit.",
        freeRpm: 12,
      },
      {
        id: "nvidia/nemotron-3-ultra-550b-a55b:free",
        label: "Nemotron 3 Ultra (free)",
        note: "Free model. Low daily limit.",
        freeRpm: 12,
      },
      {
        id: "google/gemma-4-26b-a4b-it:free",
        label: "Gemma 4 26B A4B (free)",
        note: "Free model. Low daily limit.",
        freeRpm: 12,
      },
      {
        id: "google/gemini-helium",
        label: "Gemini Helium (paid via OpenRouter)",
        note: "Uses your OpenRouter credits.",
        freeRpm: 20,
      },
    ],
  },
  deepseek: {
    id: "deepseek",
    name: "DeepSeek",
    shortName: "DeepSeek",
    description:
      "DeepSeek Chat through your free chat.deepseek.com account. A small helper runs on your computer, so no API key is needed. Download the one-click setup; the helper runs in the background, then translate. The helper handles one request at a time, and the studio pauses briefly between requests, so long books run slowly.",
    keyUrl: "https://github.com/sums001/Deepseek-API",
    keyUrlLabel: "Deepseek-API on GitHub",
    placeholder: "",
    keySteps: [],
    keyNote: "",
    modelHint:
      "Pick a model from the list or type any ID. Press Refresh to load the models from the local DeepSeek server.",
    defaultModel: "deepseek-chat",
    defaultRpm: 12,
    requiresKey: false,
    badge: "Local helper · no API key",
    fallbackModels: [
      {
        id: "deepseek-chat",
        label: "DeepSeek Chat (fast)",
        note: "Instant model. Best for long books. The studio sends requests one at a time with a short pause between them.",
        freeRpm: 12,
      },
      {
        id: "deepseek-expert",
        label: "DeepSeek Expert (stronger)",
        note: "Stronger and slower. The studio sends requests one at a time with a short pause between them.",
        freeRpm: 12,
      },
    ],
  },
};

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && (PROVIDER_ORDER as string[]).includes(value);
}

export function getProviderMeta(id: ProviderId): ProviderMeta {
  return PROVIDER_META[id] ?? PROVIDER_META.gemini;
}

/** Unique, trimmed API keys for a provider, in the order they should be tried. */
export function getApiKeys(cfg: ProviderConfig | undefined | null): string[] {
  if (!cfg) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const key of [cfg.apiKey, ...(cfg.apiKeys ?? [])]) {
    const trimmed = key?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    keys.push(trimmed);
  }
  return keys;
}

export function hasApiKey(cfg: ProviderConfig | undefined | null): boolean {
  return getApiKeys(cfg).length > 0;
}

export function getProviderConfig(
  providers: ProviderConfig[] | undefined,
  id: ProviderId,
): ProviderConfig | undefined {
  return providers?.find((p) => p.id === id);
}

export function defaultProviderConfig(id: ProviderId): ProviderConfig {
  const meta = getProviderMeta(id);
  return {
    id,
    enabled: true,
    apiKey: "",
    apiKeys: [],
    model: meta.defaultModel,
  };
}

export function defaultProviders(): ProviderConfig[] {
  return PROVIDER_ORDER.map(defaultProviderConfig);
}

const MODEL_ID_RE = /^[A-Za-z0-9~][A-Za-z0-9._:/@~-]*$/;

/** Accept any plausible model ID; fall back to the provider default otherwise. */
export function normalizeModelFor(id: ProviderId, model?: string): string {
  const meta = getProviderMeta(id);
  let value = (model ?? "").trim();
  if (id === "gemini") {
    if (value.startsWith("models/")) value = value.slice("models/".length);
    // A retired Gemini model that older settings may still carry.
    if (value === "gemini-2.5-flash") return meta.defaultModel;
  }
  if (!value || value.length > 200 || !MODEL_ID_RE.test(value)) return meta.defaultModel;
  return value;
}

export function fallbackModelLabel(id: ProviderId, model: string): string {
  return getProviderMeta(id).fallbackModels.find((m) => m.id === model)?.label ?? model;
}

/** Safe requests-per-minute value for a provider and model. */
export function recommendedRpmFor(id: ProviderId, model?: string): number {
  const meta = getProviderMeta(id);
  const id2 = normalizeModelFor(id, model);
  const known = meta.fallbackModels.find((m) => m.id === id2);
  return Math.min(120, Math.max(1, known?.freeRpm ?? meta.defaultRpm));
}
