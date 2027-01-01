// Kokoro TTS worker — loads the model and synthesizes speech off the main thread.
//
// Each worker runs one backend: WebGPU (full precision) or quantized WASM.
// The main thread starts a fresh WASM worker if WebGPU fails, because ONNX
// Runtime Web cannot switch backends safely inside one worker.

import { KokoroTTS, type GenerateOptions } from "kokoro-js";

type Request =
  | { type: "load"; forceWasm?: boolean }
  | { type: "generate"; id: number; text: string; voice: string; speed: number }
  | { type: "cancel"; id: number };

type GenerateRequest = Extract<Request, { type: "generate" }>;
type VoiceId = NonNullable<GenerateOptions["voice"]>;

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";

const scope = self as unknown as {
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<Request>) => void) | null;
};

let tts: KokoroTTS | null = null;
let loadPromise: Promise<KokoroTTS> | null = null;
let forceWasm = false;
let triedWebGpu = false;
let device: "webgpu" | "wasm" = "wasm";
let dtype: "fp32" | "q8" = "q8";
let webgpuOk = false;
let activeId = 0;
let queue: Promise<void> = Promise.resolve();

function post(message: unknown, transfer?: Transferable[]) {
  if (transfer && transfer.length > 0) scope.postMessage(message, transfer);
  else scope.postMessage(message);
}

// Aggregate download progress across all model files (weights, tokenizer, config).
const fileProgress = new Map<string, { loaded: number; total: number }>();
let lastPercent = -1;

function progressCallback(info: {
  status: string;
  file?: string;
  loaded?: number;
  total?: number;
}) {
  if (info.status !== "progress" || !info.file || !info.total) return;
  fileProgress.set(info.file, {
    loaded: Math.min(info.loaded ?? 0, info.total),
    total: info.total,
  });
  let loaded = 0;
  let total = 0;
  for (const file of fileProgress.values()) {
    loaded += file.loaded;
    total += file.total;
  }
  if (total <= 0) return;
  const percent = Math.min(100, Math.floor((loaded / total) * 100));
  if (percent === lastPercent) return;
  lastPercent = percent;
  post({ type: "progress", loaded, total });
}

async function detectWebGpu(): Promise<boolean> {
  if (forceWasm) return false;
  try {
    const adapter = (await (
      navigator as unknown as {
        gpu?: { requestAdapter?: () => Promise<unknown | null> };
      }
    ).gpu?.requestAdapter?.()) as
      | {
          isFallbackAdapter?: boolean;
          info?: {
            isFallbackAdapter?: boolean;
            architecture?: string;
            vendor?: string;
            description?: string;
          };
        }
      | null
      | undefined;
    if (!adapter) return false;
    // A software adapter is slower than the quantized CPU model and much larger.
    if (adapter.isFallbackAdapter || adapter.info?.isFallbackAdapter) return false;
    const label = `${adapter.info?.architecture ?? ""} ${adapter.info?.vendor ?? ""} ${adapter.info?.description ?? ""}`.toLowerCase();
    if (label.includes("swiftshader") || label.includes("llvmpipe") || label.includes("software")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function loadModel(): Promise<KokoroTTS> {
  if (tts) return Promise.resolve(tts);
  if (!loadPromise) {
    loadPromise = (async () => {
      const wantWebGpu = await detectWebGpu();
      triedWebGpu = wantWebGpu;
      fileProgress.clear();
      lastPercent = -1;
      const attempt = wantWebGpu
        ? ({ device: "webgpu", dtype: "fp32" } as const)
        : ({ device: "wasm", dtype: "q8" } as const);
      const model = await KokoroTTS.from_pretrained(MODEL_ID, {
        dtype: attempt.dtype,
        device: attempt.device,
        progress_callback: progressCallback,
      });
      device = attempt.device;
      dtype = attempt.dtype;
      return model;
    })().catch((err) => {
      loadPromise = null;
      throw err;
    });
  }
  return loadPromise;
}

function handleLoad() {
  loadModel()
    .then((model) => {
      tts = model;
      post({ type: "ready", device, dtype });
    })
    .catch((err: unknown) => {
      post({
        type: "load-error",
        message: err instanceof Error ? err.message : String(err),
        canFallback: triedWebGpu && !forceWasm,
      });
    });
}

// Kokoro's model context is about 510 tokens. Keep each chunk well below that
// so nothing is silently cut off. kokoro-js stream() waits for a final flush on
// plain strings, so we split the text here and call generate() per chunk.
const MAX_CHUNK_CHARS = 240;

function splitLong(sentence: string): string[] {
  const chars = Array.from(sentence);
  if (chars.length <= MAX_CHUNK_CHARS) return [sentence];
  const parts: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(chars.length, start + MAX_CHUNK_CHARS);
    if (end < chars.length) {
      for (let i = end; i > start + Math.floor(MAX_CHUNK_CHARS * 0.4); i--) {
        if (/[,\s;:，、；：]/.test(chars[i - 1])) {
          end = i;
          break;
        }
      }
    }
    const piece = chars.slice(start, end).join("").trim();
    if (piece) parts.push(piece);
    start = end;
  }
  return parts;
}

function splitText(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim();
  if (!normalized) return [];
  const chars = Array.from(normalized);
  const closers = new Set(['"', "'", "”", "’", "»", ")", "]", "}"]);
  const cjkEnd = new Set(["。", "！", "？"]);
  const latinEnd = new Set([".", "!", "?", "…"]);
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(...splitLong(trimmed));
    current = "";
  };
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (ch === "\n") {
      flush();
      i++;
      continue;
    }
    current += ch;
    if (cjkEnd.has(ch)) {
      let j = i + 1;
      while (j < chars.length && closers.has(chars[j])) {
        current += chars[j];
        j++;
      }
      i = j;
      flush();
      continue;
    }
    if (latinEnd.has(ch)) {
      let j = i + 1;
      while (j < chars.length && (latinEnd.has(chars[j]) || closers.has(chars[j]))) {
        current += chars[j];
        j++;
      }
      const next = chars[j];
      i = j;
      if (next === undefined || /\s/.test(next)) flush();
      continue;
    }
    i++;
  }
  flush();
  return chunks;
}

async function runGenerate(req: GenerateRequest) {
  if (activeId !== req.id) return;
  try {
    const model = tts ?? (await loadModel());
    tts = model;
    if (activeId !== req.id) return;
    for (const piece of splitText(req.text)) {
      if (activeId !== req.id) return;
      const audio = await model.generate(piece, {
        voice: req.voice as VoiceId,
        speed: req.speed,
      });
      if (device === "webgpu") webgpuOk = true;
      if (activeId !== req.id) return;
      const wav = audio.toWav();
      post({ type: "chunk", id: req.id, wav }, [wav]);
      // Let cancel or newer requests arrive between chunks.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    if (activeId !== req.id) return;
    post({ type: "done", id: req.id });
  } catch (err) {
    if (activeId !== req.id) return;
    post({
      type: "generate-error",
      id: req.id,
      message: err instanceof Error ? err.message : String(err),
      canFallback: device === "webgpu" && !webgpuOk && !forceWasm,
    });
  }
}

scope.onmessage = (event: MessageEvent<Request>) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "load") {
    forceWasm = !!msg.forceWasm;
    handleLoad();
    return;
  }
  if (msg.type === "cancel") {
    if (activeId === msg.id) activeId = 0;
    return;
  }
  if (msg.type === "generate") {
    activeId = msg.id;
    queue = queue.then(() => runGenerate(msg)).catch(() => undefined);
  }
};
