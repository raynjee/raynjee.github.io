// Kokoro TTS engine — runs fully in the browser through a Web Worker.
//
// The model downloads once from Hugging Face and stays in the browser cache
// (Transformers.js Cache API). Voice files are fetched on first use (~0.5 MB
// each) and cached too. Audio is generated on the device. Nothing is uploaded.

export interface KokoroVoice {
  id: string;
  name: string;
  gender: "Female" | "Male";
  /** Kokoro quality grade from the model card (A is best). */
  grade: string;
}

// American English voices, ordered by quality grade.
export const KOKORO_FEMALE_VOICES = [
  { id: "af_heart", name: "Heart", gender: "Female", grade: "A" },
  { id: "af_bella", name: "Bella", gender: "Female", grade: "A-" },
  { id: "af_nicole", name: "Nicole", gender: "Female", grade: "B-" },
  { id: "af_aoede", name: "Aoede", gender: "Female", grade: "C+" },
  { id: "af_kore", name: "Kore", gender: "Female", grade: "C+" },
  { id: "af_sarah", name: "Sarah", gender: "Female", grade: "C+" },
  { id: "af_alloy", name: "Alloy", gender: "Female", grade: "C" },
  { id: "af_nova", name: "Nova", gender: "Female", grade: "C" },
  { id: "af_sky", name: "Sky", gender: "Female", grade: "C-" },
  { id: "af_jessica", name: "Jessica", gender: "Female", grade: "D" },
  { id: "af_river", name: "River", gender: "Female", grade: "D" },
] as const satisfies readonly KokoroVoice[];

export const KOKORO_MALE_VOICES = [
  { id: "am_michael", name: "Michael", gender: "Male", grade: "C+" },
  { id: "am_fenrir", name: "Fenrir", gender: "Male", grade: "C+" },
  { id: "am_puck", name: "Puck", gender: "Male", grade: "C+" },
  { id: "am_echo", name: "Echo", gender: "Male", grade: "D" },
  { id: "am_eric", name: "Eric", gender: "Male", grade: "D" },
  { id: "am_liam", name: "Liam", gender: "Male", grade: "D" },
  { id: "am_onyx", name: "Onyx", gender: "Male", grade: "D" },
  { id: "am_santa", name: "Santa", gender: "Male", grade: "D-" },
  { id: "am_adam", name: "Adam", gender: "Male", grade: "F+" },
] as const satisfies readonly KokoroVoice[];

export type KokoroVoiceId =
  | (typeof KOKORO_FEMALE_VOICES)[number]["id"]
  | (typeof KOKORO_MALE_VOICES)[number]["id"];

const VOICE_MAP: Record<string, KokoroVoice> = {};
for (const voice of [...KOKORO_FEMALE_VOICES, ...KOKORO_MALE_VOICES]) {
  VOICE_MAP[voice.id] = voice;
}

export function getKokoroVoice(id: string): KokoroVoice | null {
  return VOICE_MAP[id] ?? null;
}

export interface KokoroProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface KokoroState {
  status: "idle" | "loading" | "ready" | "error";
  device: "webgpu" | "wasm" | null;
  dtype: "fp32" | "q8" | null;
  progress: KokoroProgress | null;
  error: string | null;
}

type WorkerResponse =
  | { type: "progress"; loaded: number; total: number }
  | { type: "ready"; device: "webgpu" | "wasm"; dtype: "fp32" | "q8" }
  | { type: "load-error"; message: string; canFallback?: boolean }
  | { type: "chunk"; id: number; wav: ArrayBuffer }
  | { type: "done"; id: number }
  | { type: "generate-error"; id: number; message: string; canFallback?: boolean };

type JobHandlers = {
  onChunk: (wav: ArrayBuffer) => void;
  onDone: () => void;
  onError: (message: string) => void;
  onCancel?: () => void;
};

type Job = {
  text: string;
  voice: KokoroVoiceId;
  speed: number;
  wasmRetry: boolean;
  handlers: JobHandlers;
};

let worker: Worker | null = null;
let forceWasm = false;
let state: KokoroState = {
  status: "idle",
  device: null,
  dtype: null,
  progress: null,
  error: null,
};
const listeners = new Set<() => void>();
const jobs = new Map<number, Job>();
let nextJobId = 1;
let loadPromise: Promise<void> | null = null;
let resolveLoad: (() => void) | null = null;
let rejectLoad: ((err: Error) => void) | null = null;

function emit() {
  for (const listener of listeners) listener();
}

function setState(next: KokoroState) {
  state = next;
  emit();
}

function clearLoadWaiter() {
  loadPromise = null;
  resolveLoad = null;
  rejectLoad = null;
}

function disposeWorker(instance: Worker | null) {
  if (!instance) return;
  instance.onmessage = null;
  instance.onerror = null;
  instance.onmessageerror = null;
  try {
    instance.terminate();
  } catch {
    /* noop */
  }
}

function failLoad(message: string) {
  const reject = rejectLoad;
  clearLoadWaiter();
  for (const [id, job] of jobs) {
    jobs.delete(id);
    job.handlers.onError(message);
  }
  const old = worker;
  worker = null;
  disposeWorker(old);
  setState({ status: "error", device: null, dtype: null, progress: null, error: message });
  reject?.(new Error(message));
}

function handleWorkerMessage(msg: WorkerResponse) {
  switch (msg.type) {
    case "progress": {
      if (state.status !== "loading" && state.status !== "ready") return;
      const total = msg.total;
      const loaded = Math.min(msg.loaded, total);
      const percent = total > 0 ? Math.min(100, Math.floor((loaded / total) * 100)) : 0;
      // Progress while ready means a fallback model download started.
      setState({ ...state, status: "loading", progress: { loaded, total, percent } });
      return;
    }
    case "ready": {
      setState({ status: "ready", device: msg.device, dtype: msg.dtype, progress: null, error: null });
      const resolve = resolveLoad;
      clearLoadWaiter();
      resolve?.();
      return;
    }
    case "load-error": {
      if (msg.canFallback && !forceWasm && loadPromise) {
        restartWorkerWithWasm();
        return;
      }
      failLoad(msg.message);
      return;
    }
    case "chunk":
      jobs.get(msg.id)?.handlers.onChunk(msg.wav);
      return;
    case "done": {
      const job = jobs.get(msg.id);
      jobs.delete(msg.id);
      job?.handlers.onDone();
      return;
    }
    case "generate-error": {
      const job = jobs.get(msg.id);
      if (!job) return;
      if (msg.canFallback && !job.wasmRetry) {
        job.wasmRetry = true;
        retryJobWithWasm(msg.id);
        return;
      }
      jobs.delete(msg.id);
      if (state.status === "loading") {
        setState({ ...state, status: "error", error: msg.message, progress: null });
      }
      job.handlers.onError(msg.message);
      return;
    }
  }
}

function createWorker(): Worker {
  const instance = new Worker(new URL("./kokoro-worker.ts", import.meta.url), {
    type: "module",
  });
  instance.onmessage = (event: MessageEvent<WorkerResponse>) => handleWorkerMessage(event.data);
  instance.onerror = (event: ErrorEvent) => {
    event.preventDefault?.();
    failLoad(event.message || "The Kokoro voice engine stopped unexpectedly.");
  };
  instance.onmessageerror = () => {
    failLoad("The Kokoro voice engine returned an unreadable message.");
  };
  return instance;
}

// Replace the WebGPU worker with a clean quantized WASM worker.
function restartWorkerWithWasm() {
  forceWasm = true;
  const old = worker;
  worker = null;
  disposeWorker(old);
  if (!loadPromise) {
    setState({ status: "idle", device: null, dtype: null, progress: null, error: null });
    return;
  }
  setState({ status: "loading", device: null, dtype: null, progress: null, error: null });
  worker = createWorker();
  worker.postMessage({ type: "load", forceWasm });
}

function retryJobWithWasm(jobId: number) {
  const job = jobs.get(jobId);
  if (!job) return;
  forceWasm = true;
  const old = worker;
  worker = null;
  disposeWorker(old);
  // Only one job runs at a time; settle any others.
  for (const [otherId, other] of jobs) {
    if (otherId === jobId) continue;
    jobs.delete(otherId);
    other.handlers.onCancel?.();
  }
  clearLoadWaiter();
  setState({ status: "loading", device: null, dtype: null, progress: null, error: null });
  load()
    .then(() => {
      const current = jobs.get(jobId);
      if (!current || !worker) return;
      worker.postMessage({
        type: "generate",
        id: jobId,
        text: current.text,
        voice: current.voice,
        speed: current.speed,
      });
    })
    .catch((err: unknown) => {
      const current = jobs.get(jobId);
      jobs.delete(jobId);
      current?.handlers.onError(err instanceof Error ? err.message : String(err));
    });
}

function load(): Promise<void> {
  if (state.status === "ready" && worker) return Promise.resolve();
  if (loadPromise) return loadPromise;
  if (!worker) worker = createWorker();
  setState({ status: "loading", device: null, dtype: null, progress: null, error: null });
  loadPromise = new Promise<void>((resolve, reject) => {
    resolveLoad = resolve;
    rejectLoad = reject;
  });
  worker.postMessage({ type: "load", forceWasm });
  return loadPromise;
}

// Add a job to the worker queue without stopping the jobs already running.
function enqueue(
  text: string,
  voice: KokoroVoiceId,
  speed: number,
  handlers: JobHandlers,
): { id: number } {
  const id = nextJobId++;
  if (!worker || state.status !== "ready") {
    handlers.onError("The Kokoro voice is not ready.");
    return { id };
  }
  jobs.set(id, { text, voice, speed, wasmRetry: false, handlers });
  worker.postMessage({ type: "generate", id, text, voice, speed });
  return { id };
}

// Start a job and settle every older job first (used when a player starts).
function generate(
  text: string,
  voice: KokoroVoiceId,
  speed: number,
  handlers: JobHandlers,
): { id: number } {
  if (!worker || state.status !== "ready") {
    const id = nextJobId++;
    handlers.onError("The Kokoro voice is not ready.");
    return { id };
  }
  for (const [oldId, oldJob] of jobs) {
    jobs.delete(oldId);
    try {
      worker.postMessage({ type: "cancel", id: oldId });
    } catch {
      /* noop */
    }
    oldJob.handlers.onCancel?.();
  }
  return enqueue(text, voice, speed, handlers);
}

function cancel(id: number) {
  const job = jobs.get(id);
  jobs.delete(id);
  try {
    worker?.postMessage({ type: "cancel", id });
  } catch {
    /* noop */
  }
  job?.handlers.onCancel?.();
}

export const kokoroEngine = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getState(): KokoroState {
    return state;
  },
  load,
  generate,
  enqueue,
  cancel,
};
