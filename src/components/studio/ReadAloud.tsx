// ReadAloud — text-to-speech player.
//
// Two voice engines:
//   • Browser voices — the Web SpeechSynthesis API speaks on the device.
//   • Kokoro voices — an American English neural TTS model runs locally in
//     a Web Worker (kokoro-js). The first use downloads the model once and
//     the browser caches it; audio is generated on the device.
// A tiny preference blob (engine, voices, rate, auto-advance) is kept in
// localStorage.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  Download,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  Search,
  Square,
  Volume2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Slider } from "@/components/ui/slider";
import {
  KOKORO_FEMALE_VOICES,
  KOKORO_MALE_VOICES,
  getKokoroVoice,
  kokoroEngine,
  type KokoroVoice,
  type KokoroVoiceId,
} from "@/lib/kokoro-tts";

const PREFS_KEY = "raynets.readAloud.prefs";

type ReadPrefs = {
  engine: "browser" | "kokoro";
  voiceName: string | null;
  kokoroVoice: KokoroVoiceId;
  rate: number;
  pitch: number;
  autoAdvance: boolean;
};

const DEFAULT_PREFS: ReadPrefs = {
  engine: "browser",
  voiceName: null,
  kokoroVoice: "af_heart",
  rate: 1,
  pitch: 1,
  autoAdvance: true,
};

function loadPrefs(): ReadPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const saved = JSON.parse(raw) as Partial<ReadPrefs>;
    const engine = saved.engine === "kokoro" ? "kokoro" : "browser";
    const kokoroVoice =
      typeof saved.kokoroVoice === "string" && getKokoroVoice(saved.kokoroVoice)
        ? (saved.kokoroVoice as KokoroVoiceId)
        : DEFAULT_PREFS.kokoroVoice;
    return { ...DEFAULT_PREFS, ...saved, engine, kokoroVoice };
  } catch {
    return DEFAULT_PREFS;
  }
}

function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 100) return `${Math.round(mb)} MB`;
  if (mb >= 10) return `${mb.toFixed(0)} MB`;
  return `${mb.toFixed(1)} MB`;
}
function savePrefs(p: ReadPrefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* ignore quota */
  }
}

// Detect high-quality voices — Siri, Google, Neural, Natural, Premium, Enhanced.
// On iOS Safari the best voices are Siri voices; on Edge they're "Natural".
// We also include voices marked as "default" on some platforms (Safari's
// high-quality defaults) and exclude known-low-quality names like "Zarvox".
const LOW_QUALITY_PATTERNS = /\b(zarvox|bells|boing|bubbles|cellos|deranged|good news|hysterical|junior|organ|pipe|trinoids|whisper|bad news|bahh|albert|fred)\b/i;

function isNaturalVoice(name: string): boolean {
  if (LOW_QUALITY_PATTERNS.test(name)) return false;
  const n = name.toLowerCase();
  return (
    n.includes("natural") ||
    n.includes("neural") ||
    n.includes("online") ||
    n.includes("premium") ||
    n.includes("enhanced") ||
    n.includes("siri") ||
    n.includes("google") ||
    // iOS 17+ marks Siri voices as just the name without "Siri" in some regions
    (n.includes("samantha") && !n.includes("compact")) ||
    (n.includes("daniel") && n.includes("gb")) ||
    n.includes("aurelie") ||
    n.includes("karen") && n.includes("au")
  );
}

export interface ReadAloudController {
  jumpTo: (idx: number) => void;
  isActive: () => boolean;
}

interface ReadAloudProps {
  paragraphs: string[];
  documentId: string;
  hasNext: boolean;
  onAdvanceNext: () => void;
  isTranslation: boolean;
  controllerRef?: React.MutableRefObject<ReadAloudController | null>;
  /** Fires when reading advances to a new paragraph (passes readable-paragraph index). */
  onParagraphChange?: (readableIdx: number) => void;
}

// One paragraph of Kokoro audio, buffered while earlier paragraphs play.
type KokoroClip = {
  chunks: ArrayBuffer[];
  speed: number;
  done: boolean;
  error: string | null;
  cancelled: boolean;
  jobId: number | null;
  wake: (() => void) | null;
};

// How many paragraphs ahead Kokoro prepares while the current one plays.
const KOKORO_LOOKAHEAD = 4;

export function ReadAloud({
  paragraphs,
  documentId,
  hasNext,
  onAdvanceNext,
  isTranslation,
  controllerRef,
  onParagraphChange,
}: ReadAloudProps) {
  // ── Voices ────────────────────────────────────────────────────────────
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [voicesRefreshing, setVoicesRefreshing] = useState(false);

  // Load voices — on iOS Safari voices may load asynchronously after first
  // user interaction. We poll `voiceschanged` and also attempt a warm-up
  // utterance that forces the OS voice registry to populate.
  const refreshVoices = useCallback(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const synth = window.speechSynthesis;
    if (!synth) return;
    setVoicesRefreshing(true);

    const collect = () => {
      try {
        const v = synth.getVoices?.() ?? [];
        setVoices(v);
      } catch { /* noop */ }
      setVoicesRefreshing(false);
    };

    // On iOS, getVoices() may return [] on the first call. Speak a silent
    // utterance to force the voice registry to load.
    const current = synth.getVoices?.() ?? [];
    if (current.length === 0) {
      try {
        const wu = new SpeechSynthesisUtterance("");
        wu.volume = 0;
        wu.rate = 2;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          try { synth.cancel(); } catch { /* noop */ }
          collect();
        };
        wu.onstart = finish;
        wu.onend = finish;
        wu.onerror = finish;
        synth.speak(wu);
        setTimeout(finish, 600);
      } catch {
        collect();
      }
    } else {
      collect();
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const synth = window.speechSynthesis;
    if (!synth) return;

    // Initial load
    refreshVoices();

    // Listen for async voice loading (critical on iOS / Safari)
    const onVoicesChanged = () => refreshVoices();
    try { synth.addEventListener?.("voiceschanged", onVoicesChanged); } catch { /* noop */ }

    return () => {
      try { synth.removeEventListener?.("voiceschanged", onVoicesChanged); } catch { /* noop */ }
    };
  }, [refreshVoices]);

  // Filter to English voices only
  const englishVoices = useMemo(
    () => voices.filter((v) => v.lang.startsWith("en") || /english/i.test(v.name)),
    [voices],
  );

  const naturalVoices = useMemo(
    () => englishVoices.filter((v) => isNaturalVoice(v.name)),
    [englishVoices],
  );

  const [prefs, setPrefs] = useState<ReadPrefs>(() => loadPrefs());

  const selectedVoice = useMemo(() => {
    if (prefs.voiceName) {
      const m = englishVoices.find((v) => v.name === prefs.voiceName);
      if (m) return m;
    }
    return naturalVoices[0] ?? englishVoices[0] ?? null;
  }, [englishVoices, naturalVoices, prefs.voiceName]);

  const persist = useCallback((next: Partial<ReadPrefs>) => {
    setPrefs((prev) => {
      const merged = { ...prev, ...next };
      savePrefs(merged);
      return merged;
    });
  }, []);

  // ── Playback state ────────────────────────────────────────────────────
  const [open, setOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [paused, setPaused] = useState(false);
  const [currentIdx, setCurrentIdx] = useState(0);
  // Voice picker dropdown open state
  const [voiceDropdownOpen, setVoiceDropdownOpen] = useState(false);
  const [voiceSearch, setVoiceSearch] = useState("");

  // ── Kokoro playback state ─────────────────────────────────────────────
  const kokoroState = useSyncExternalStore(kokoroEngine.subscribe, kokoroEngine.getState);
  const [kokoroPreparing, setKokoroPreparing] = useState(false);
  const pausedRef = useRef(false);
  const kokoroJobRef = useRef(0);
  const kokoroClipsRef = useRef<Map<number, KokoroClip>>(new Map());
  const kokoroSessionClaimedRef = useRef(false);
  const activeKokoroClipRef = useRef<KokoroClip | null>(null);
  const kokoroSpeedRef = useRef(1);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const audioStopRef = useRef<(() => void) | null>(null);
  const speakImplRef = useRef<(idx: number) => void>(() => {});

  const stopKokoroAudio = useCallback(() => {
    const audio = audioRef.current;
    audioRef.current = null;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      try { audio.pause(); } catch { /* noop */ }
      try { audio.removeAttribute("src"); audio.load(); } catch { /* noop */ }
    }
    const url = audioUrlRef.current;
    audioUrlRef.current = null;
    if (url) {
      try { URL.revokeObjectURL(url); } catch { /* noop */ }
    }
    const stop = audioStopRef.current;
    audioStopRef.current = null;
    stop?.();
  }, []);

  const clearKokoroClips = useCallback(() => {
    const clips = kokoroClipsRef.current;
    for (const clip of clips.values()) {
      if (clip.jobId != null && !clip.done) {
        try { kokoroEngine.cancel(clip.jobId); } catch { /* noop */ }
      }
      const wake = clip.wake;
      clip.wake = null;
      wake?.();
    }
    clips.clear();
    kokoroSessionClaimedRef.current = false;
  }, []);

  const cancelKokoro = useCallback(() => {
    kokoroJobRef.current += 1;
    clearKokoroClips();
    stopKokoroAudio();
    setKokoroPreparing(false);
  }, [clearKokoroClips, stopKokoroAudio]);

  const advanceRequestedRef = useRef(false);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      try { window.speechSynthesis.cancel(); } catch { /* noop */ }
      kokoroJobRef.current += 1;
      clearKokoroClips();
      stopKokoroAudio();
    };
  }, [clearKokoroClips, stopKokoroAudio]);

  const readable = useMemo(
    () => paragraphs.filter((p) => typeof p === "string" && p.trim().length > 0),
    [paragraphs],
  );

  const onParagraphChangeRef = useRef(onParagraphChange);
  onParagraphChangeRef.current = onParagraphChange;

  const ctxRef = useRef({
    readable: [] as string[],
    voices: [] as SpeechSynthesisVoice[],
    selectedVoice: null as SpeechSynthesisVoice | null,
    prefs: DEFAULT_PREFS,
    advance: () => {},
    hasNext: false,
  });
  ctxRef.current.readable = readable;
  ctxRef.current.voices = voices;
  ctxRef.current.selectedVoice = selectedVoice;
  ctxRef.current.prefs = prefs;
  ctxRef.current.advance = onAdvanceNext;
  ctxRef.current.hasNext = hasNext;

  function resolveVoice(
    fresh: SpeechSynthesisVoice[],
    savedName: string | null,
  ): SpeechSynthesisVoice | null {
    if (savedName) {
      const m = ctxRef.current.selectedVoice;
      if (m && m.name === savedName) return m;
      const n = fresh.find((v) => v.name === savedName);
      if (n) return n;
    }
    return (
      fresh.find(
        (v) => isNaturalVoice(v.name) && (v.lang.startsWith("en") || /english/i.test(v.name)),
      ) ??
      fresh.find((v) => v.lang.startsWith("en") || /english/i.test(v.name)) ??
      fresh[0] ??
      null
    );
  }

  function speakUtterance(idx: number, voice: SpeechSynthesisVoice | null) {
    const ctx = ctxRef.current;
    const text = ctx.readable[idx];
    if (!text) return;

    // ── Native SpeechSynthesis path ────────────────────────────────
    const synth = window.speechSynthesis;
    if (!synth) return;
    try {
      const utterance = new SpeechSynthesisUtterance(text);
      if (voice) utterance.voice = voice;
      utterance.rate = ctx.prefs.rate;
      utterance.pitch = ctx.prefs.pitch;
      utterance.lang = voice?.lang ?? "en-US";
      utterance.onstart = () => {
        if (!isMountedRef.current) return;
        setCurrentIdx(idx);
        onParagraphChangeRef.current?.(idx);
      };
      utterance.onend = () => {
        if (!isMountedRef.current) return;
        speakImplRef.current(idx + 1);
      };
      utterance.onerror = (ev) => {
        const err = (ev as SpeechSynthesisErrorEvent).error;
        if (err && err !== "interrupted" && err !== "canceled") {
          toast.error(`Read aloud failed: ${err}`);
          setPlaying(false);
          setPaused(false);
        }
      };
      synth.speak(utterance);
    } catch {
      setPlaying(false);
      setPaused(false);
    }
  }

  // ── Kokoro playback ───────────────────────────────────────────────────
  const playWavChunk = useCallback(
    (wav: ArrayBuffer, jobId: number, jobSpeed: number) =>
      new Promise<void>((resolve) => {
        if (kokoroJobRef.current !== jobId || !isMountedRef.current) {
          resolve();
          return;
        }
        const blob = new Blob([wav], { type: "audio/wav" });
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        audio.preload = "auto";
        // Speech was generated at jobSpeed. Apply later speed changes live.
        const ratio = ctxRef.current.prefs.rate / Math.max(0.1, jobSpeed);
        audio.playbackRate = Math.min(4, Math.max(0.25, ratio));
        audioRef.current = audio;
        audioUrlRef.current = url;
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          if (audioStopRef.current === finish) audioStopRef.current = null;
          if (audioRef.current === audio) audioRef.current = null;
          if (audioUrlRef.current === url) {
            audioUrlRef.current = null;
            try { URL.revokeObjectURL(url); } catch { /* noop */ }
          }
          audio.onended = null;
          audio.onerror = null;
          resolve();
        };
        audioStopRef.current = finish;
        audio.onended = finish;
        audio.onerror = () => finish();
        if (!pausedRef.current) {
          void audio.play().catch((err: unknown) => {
            if (kokoroJobRef.current !== jobId || !isMountedRef.current || audioRef.current !== audio) return;
            const name = err instanceof DOMException ? err.name : "";
            if (name === "NotAllowedError") {
              // The browser needs a fresh click before it plays sound.
              pausedRef.current = true;
              setPaused(true);
              toast("Tap Play to start the Kokoro voice.");
            } else {
              finish();
            }
          });
        }
      }),
    [],
  );

  const ensureKokoroClip = useCallback(
    (idx: number, text: string, voice: KokoroVoiceId, speed: number): KokoroClip => {
      const clips = kokoroClipsRef.current;
      const existing = clips.get(idx);
      if (existing && !existing.cancelled) return existing;
      if (existing) clips.delete(idx);
      const clip: KokoroClip = {
        chunks: [],
        speed,
        done: false,
        error: null,
        cancelled: false,
        jobId: null,
        wake: null,
      };
      clips.set(idx, clip);
      const wakeClip = () => {
        const wake = clip.wake;
        clip.wake = null;
        wake?.();
      };
      const handlers = {
        onChunk: (wav: ArrayBuffer) => {
          clip.chunks.push(wav);
          wakeClip();
        },
        onDone: () => {
          clip.done = true;
          wakeClip();
        },
        onError: (message: string) => {
          clip.error = message;
          clip.done = true;
          wakeClip();
        },
        onCancel: () => {
          clip.cancelled = true;
          clip.done = true;
          wakeClip();
          // Stop the current audio at once if another player took over the engine.
          if (activeKokoroClipRef.current === clip) stopKokoroAudio();
        },
      };
      if (!kokoroSessionClaimedRef.current) {
        // First clip of a reading session: settle jobs from any other player.
        kokoroSessionClaimedRef.current = true;
        clip.jobId = kokoroEngine.generate(text, voice, speed, handlers).id;
      } else {
        clip.jobId = kokoroEngine.enqueue(text, voice, speed, handlers).id;
      }
      return clip;
    },
    [stopKokoroAudio],
  );

  // Queue the next paragraphs so they are ready before the current one ends.
  const prefetchKokoro = useCallback(
    (fromIdx: number, voice: KokoroVoiceId, speed: number, session: number) => {
      if (kokoroEngine.getState().status !== "ready") return;
      const list = ctxRef.current.readable;
      const end = Math.min(list.length - 1, fromIdx + KOKORO_LOOKAHEAD - 1);
      for (let i = fromIdx; i <= end; i++) {
        if (kokoroJobRef.current !== session) return;
        const text = list[i];
        if (!text) continue;
        ensureKokoroClip(i, text, voice, speed);
      }
    },
    [ensureKokoroClip],
  );

  const speakKokoro = useCallback(
    (idx: number) => {
      const ctx = ctxRef.current;
      const text = ctx.readable[idx];
      if (!text) return;

      // One session covers every paragraph until a stop, jump, voice change,
      // or another player takes over the shared engine.
      const session = kokoroJobRef.current;
      try { window.speechSynthesis.cancel(); } catch { /* noop */ }
      pausedRef.current = false;
      setPaused(false);
      setCurrentIdx(idx);
      onParagraphChangeRef.current?.(idx);

      const voice = ctx.prefs.kokoroVoice;
      const speed = ctx.prefs.rate;
      kokoroSpeedRef.current = speed;

      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      const stopTimer = () => {
        if (stallTimer != null) {
          clearTimeout(stallTimer);
          stallTimer = null;
        }
      };

      const fail = (err: unknown) => {
        stopTimer();
        if (kokoroJobRef.current !== session || !isMountedRef.current) return;
        // Stop this Kokoro session so it does not keep running behind the fallback.
        kokoroJobRef.current += 1;
        clearKokoroClips();
        stopKokoroAudio();
        setKokoroPreparing(false);
        const message = err instanceof Error ? err.message : String(err ?? "Unknown error");
        ctxRef.current.prefs = { ...ctxRef.current.prefs, engine: "browser" };
        persist({ engine: "browser" });
        pausedRef.current = false;
        setPaused(false);
        if (typeof window === "undefined" || !("speechSynthesis" in window)) {
          toast.error(`The Kokoro voice could not run (${message}). This browser has no fallback voice.`);
          setPlaying(false);
          return;
        }
        toast.error(`The Kokoro voice could not run (${message}). Using a browser voice instead.`);
        speakImplRef.current(idx);
      };

      void (async () => {
        try {
          await kokoroEngine.load();
          if (kokoroJobRef.current !== session || !isMountedRef.current) return;
          const clip = ensureKokoroClip(idx, text, voice, speed);
          if (clip.error) {
            fail(new Error(clip.error));
            return;
          }
          kokoroSpeedRef.current = clip.speed;
          // Prepare the following paragraphs while this one plays.
          prefetchKokoro(idx + 1, voice, speed, session);
          setKokoroPreparing(clip.chunks.length === 0 && !clip.done);
          activeKokoroClipRef.current = clip;

          while (kokoroJobRef.current === session && isMountedRef.current && !clip.cancelled) {
            if (clip.chunks.length === 0) {
              if (clip.done) break;
              setKokoroPreparing(true);
              stallTimer = setTimeout(() => {
                stallTimer = null;
                if (clip.done || clip.cancelled) return;
                clip.error = "The voice took too long to respond.";
                clip.done = true;
                const wake = clip.wake;
                clip.wake = null;
                wake?.();
              }, 120000);
              await new Promise<void>((resolve) => { clip.wake = resolve; });
              stopTimer();
              continue;
            }
            const wav = clip.chunks.shift()!;
            setKokoroPreparing(false);
            await playWavChunk(wav, session, clip.speed);
          }
          stopTimer();
          if (activeKokoroClipRef.current === clip) activeKokoroClipRef.current = null;
          if (kokoroJobRef.current !== session || !isMountedRef.current) return;
          if (kokoroClipsRef.current.get(idx) === clip) kokoroClipsRef.current.delete(idx);
          if (clip.cancelled) {
            // Another player took over the shared engine; stop this one quietly.
            kokoroJobRef.current += 1;
            clearKokoroClips();
            stopKokoroAudio();
            setKokoroPreparing(false);
            pausedRef.current = false;
            setPaused(false);
            setPlaying(false);
            return;
          }
          if (clip.error) {
            fail(new Error(clip.error));
            return;
          }
          speakImplRef.current(idx + 1);
        } catch (err) {
          stopTimer();
          fail(err);
        }
      })();
    },
    [stopKokoroAudio, playWavChunk, persist, clearKokoroClips, ensureKokoroClip, prefetchKokoro],
  );

  // After a model load or CPU restart, fill the look-ahead queue again while
  // the current paragraph keeps playing.
  useEffect(() => {
    if (!playing || kokoroState.status !== "ready") return;
    const ctx = ctxRef.current;
    if (ctx.prefs.engine !== "kokoro") return;
    const current = kokoroClipsRef.current.get(currentIdx);
    if (!current || current.cancelled) return;
    prefetchKokoro(currentIdx + 1, ctx.prefs.kokoroVoice, ctx.prefs.rate, kokoroJobRef.current);
  }, [kokoroState.status, playing, currentIdx, prefetchKokoro]);

  speakImplRef.current = (idx: number) => {
    const ctx = ctxRef.current;
    if (idx >= ctx.readable.length) {
      setPlaying(false);
      pausedRef.current = false;
      setPaused(false);
      setCurrentIdx(ctx.readable.length);
      if (ctx.prefs.autoAdvance && ctx.hasNext && isMountedRef.current) {
        toast("Advancing to the next chapter…", { icon: "⏭️" });
        advanceRequestedRef.current = true;
        ctx.advance();
      } else if (isMountedRef.current) {
        toast("Finished reading.");
      }
      return;
    }
    if (ctx.prefs.engine === "kokoro") {
      speakKokoro(idx);
      return;
    }
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const synth = window.speechSynthesis;
    if (!synth) return;

    // ── Aggressive voice warm-up (critical for mobile Edge) ──────
    const freshVoices = synth.getVoices?.() ?? [];
    const hasNatural = freshVoices.some(
      (v) => isNaturalVoice(v.name) && (v.lang.startsWith("en") || /english/i.test(v.name)),
    );

    const proceed = (voicesSnapshot: SpeechSynthesisVoice[]) => {
      const voice = resolveVoice(voicesSnapshot, ctx.prefs.voiceName);
      if (voicesSnapshot.length !== voices.length) {
        setVoices(voicesSnapshot);
      }
      speakUtterance(idx, voice);
    };

    if (!hasNatural && freshVoices.length > 0) {
      try {
        const wu = new SpeechSynthesisUtterance(".");
        wu.volume = 0;
        wu.rate = 2;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          try { synth.cancel(); } catch { /* noop */ }
          const updated = synth.getVoices?.() ?? freshVoices;
          proceed(updated);
        };
        wu.onstart = finish;
        wu.onerror = finish;
        synth.speak(wu);
        setTimeout(finish, 500);
        return;
      } catch {
        /* proceed with whatever we had */
      }
    }

    proceed(freshVoices);
  };

  useEffect(() => {
    const wasAdvance = advanceRequestedRef.current;
    advanceRequestedRef.current = false;
    setCurrentIdx(0);
    cancelKokoro();

    if (wasAdvance) {
      try { window.speechSynthesis.cancel(); } catch { /* noop */ }
      pausedRef.current = false;
      setPlaying(true);
      setPaused(false);
      queueMicrotask(() => speakImplRef.current(0));
    } else if (playing) {
      try { window.speechSynthesis.cancel(); } catch { /* noop */ }
      setPlaying(false);
      pausedRef.current = false;
      setPaused(false);
    }
  }, [documentId, readable, cancelKokoro]);

  const jumpTo = useCallback((idx: number) => {
    try { window.speechSynthesis.cancel(); } catch { /* noop */ }
    cancelKokoro();
    pausedRef.current = false;
    setCurrentIdx(idx);
    setPlaying(true);
    setPaused(false);
    speakImplRef.current(idx);
  }, [cancelKokoro]);

  const isActive = useCallback(() => open || playing, [open, playing]);

  const ctrl = useMemo(() => ({ jumpTo, isActive }), [jumpTo, isActive]);
  useEffect(() => {
    if (controllerRef) {
      controllerRef.current = ctrl;
      return () => { controllerRef.current = null; };
    }
  }, [controllerRef, ctrl]);

  // ── UI actions ─────────────────────────────────────────────────────────
  const beginAt = useCallback((idx: number) => {
    try { window.speechSynthesis.cancel(); } catch { /* noop */ }
    cancelKokoro();
    pausedRef.current = false;
    setOpen(true);
    setCurrentIdx(idx);
    setPlaying(true);
    setPaused(false);
    speakImplRef.current(idx);
  }, [cancelKokoro]);

  const onTogglePlay = useCallback(() => {
    if (playing) {
      if (ctxRef.current.prefs.engine === "kokoro") {
        if (paused) {
          pausedRef.current = false;
          setPaused(false);
          const audio = audioRef.current;
          if (audio) {
            void audio.play().catch(() => {
              if (!isMountedRef.current) return;
              pausedRef.current = true;
              setPaused(true);
            });
          }
        } else {
          pausedRef.current = true;
          setPaused(true);
          try { audioRef.current?.pause(); } catch { /* noop */ }
        }
        return;
      }
      // Native SpeechSynthesis pause/resume
      const win = typeof window !== "undefined" ? window.speechSynthesis : null;
      if (!win) return;
      try {
        if (paused) { win.resume?.(); setPaused(false); }
        else { win.pause?.(); setPaused(true); }
      } catch { setPaused(false); }
      return;
    }
    beginAt(currentIdx);
  }, [playing, paused, beginAt, currentIdx]);

  const onStop = useCallback(() => {
    try { window.speechSynthesis.cancel(); } catch { /* noop */ }
    cancelKokoro();
    pausedRef.current = false;
    setPlaying(false);
    setPaused(false);
    setCurrentIdx(0);
  }, [cancelKokoro]);

  const onClose = useCallback(() => {
    try { window.speechSynthesis.cancel(); } catch { /* noop */ }
    cancelKokoro();
    pausedRef.current = false;
    setPlaying(false);
    setPaused(false);
    setCurrentIdx(0);
    setOpen(false);
  }, [cancelKokoro]);

  // Format voice name for display — strip vendor prefixes
  const selectedKokoro = prefs.engine === "kokoro" ? getKokoroVoice(prefs.kokoroVoice) : null;
  const voiceDisplay = useMemo(() => {
    if (selectedKokoro) return `Kokoro · ${selectedKokoro.name}`;
    if (!selectedVoice) return "Default voice";
    return selectedVoice.name
      .replace(/^Microsoft\s+/i, "")
      .replace(/^Google\s+/i, "")
      .replace(/\s*\(Natural\)\s*/i, "")
      .slice(0, 36);
  }, [selectedKokoro, selectedVoice]);

  // All voices grouped for the dropdown
  const voiceOptions = useMemo(() => {
    const seen = new Set<string>();
    const result: Array<{ v: SpeechSynthesisVoice; kind: string }> = [];
    for (const v of [...naturalVoices, ...englishVoices.filter((v) => !isNaturalVoice(v.name))]) {
      if (seen.has(v.name)) continue;
      seen.add(v.name);
      result.push({ v, kind: isNaturalVoice(v.name) ? "Natural" : "Standard" });
    }
    return result;
  }, [naturalVoices, englishVoices]);

  return (
    <>
      <ReadAloudTrigger
        onClick={() => {
          if (open || playing) { onClose(); return; }
          beginAt(0);
        }}
        active={open || playing}
      />
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="fixed left-1/2 -translate-x-1/2 bottom-4 md:bottom-6 z-40 w-[calc(100vw-1.5rem)] max-w-[420px]"
          >
            <div className="bg-background border border-border shadow-lg rounded-lg overflow-hidden">
              {/* ── Top row: transport controls + progress ────────── */}
              <div className="flex items-center gap-2 px-3 py-2.5">
                {/* Play/Pause */}
                <button
                  type="button"
                  onClick={onTogglePlay}
                  className={cn(
                    "h-9 w-9 grid place-items-center rounded-md border transition-colors shrink-0",
                    playing && !paused
                      ? "bg-foreground text-background border-foreground"
                      : "border-border hover:border-foreground/40",
                  )}
                  aria-label={playing && !paused ? "Pause" : "Play"}
                >
                  {playing && !paused ? (
                    <Pause className="w-4 h-4" strokeWidth={1.6} />
                  ) : (
                    <Play className="w-4 h-4" strokeWidth={1.6} />
                  )}
                </button>

                {/* Stop */}
                <button
                  type="button"
                  onClick={onStop}
                  className="h-9 w-9 grid place-items-center rounded-md border border-border hover:border-foreground/40 transition-colors shrink-0"
                  aria-label="Stop"
                  title="Stop"
                >
                  <Square className="w-3.5 h-3.5" strokeWidth={1.6} />
                </button>

                {/* Progress bar + label */}
                <div className="flex-1 min-w-0 flex items-center gap-2">
                  <div className="h-1.5 flex-1 bg-border/60 rounded-full overflow-hidden">
                    <motion.div
                      className="h-full bg-foreground rounded-full"
                      layout
                      transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
                      style={{
                        width: `${readable.length ? Math.min(100, (currentIdx / readable.length) * 100) : 0}%`,
                      }}
                    />
                  </div>
                  <span className="text-[11px] tabular-nums text-muted-foreground whitespace-nowrap font-medium">
                    {Math.min(currentIdx + 1, readable.length)}/{readable.length}
                  </span>
                </div>

                {/* Close */}
                <button
                  type="button"
                  onClick={onClose}
                  className="h-9 w-9 grid place-items-center rounded-md border border-border hover:border-foreground/40 transition-colors shrink-0"
                  aria-label="Close"
                >
                  <X className="w-4 h-4" strokeWidth={1.6} />
                </button>
              </div>

              {/* ── Divider ──────────────────────────────────────── */}
              <div className="border-t border-border" />

              {/* ── Bottom row: voice + speed + auto-advance ────── */}
              <div className="flex items-center gap-2.5 px-3 py-2.5 flex-wrap">
                {/* Voice picker button */}
                <div className="relative flex-1 min-w-0">
                  <button
                    type="button"
                    onClick={() => setVoiceDropdownOpen((v) => !v)}
                    className={cn(
                      "w-full h-9 px-2.5 inline-flex items-center justify-between gap-1.5 rounded-md border text-xs transition-colors truncate",
                      "border-border hover:border-foreground/40",
                      voiceDropdownOpen && "border-foreground/40",
                    )}
                    title={
                      selectedKokoro
                        ? `Kokoro voice: ${selectedKokoro.name} (American ${selectedKokoro.gender})`
                        : selectedVoice?.name ?? "Default"
                    }
                  >
                    <span className="truncate text-left">
                      <span className="text-[9px] uppercase tracking-[0.15em] text-muted-foreground mr-1.5">
                        Voice
                      </span>
                      {!selectedKokoro && isNaturalVoice(selectedVoice?.name ?? "") && (
                        <span className="text-[9px] text-emerald-400/60 mr-0.5">✦</span>
                      )}
                      {voiceDisplay}
                    </span>
                    <ChevronDown
                      className={cn(
                        "w-3.5 h-3.5 shrink-0 text-muted-foreground transition-transform",
                        voiceDropdownOpen && "rotate-180",
                      )}
                      strokeWidth={1.6}
                    />
                  </button>
                </div>

                {/* Rate control */}
                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="text-[9px] uppercase tracking-[0.15em] text-muted-foreground">
                    Speed
                  </span>
                  <Slider
                    value={[prefs.rate]}
                    min={0.5}
                    max={2}
                    step={0.05}
                    onValueChange={([v]) => {
                      if (!v) return;
                      persist({ rate: v });
                      ctxRef.current.prefs = { ...ctxRef.current.prefs, rate: v };
                      if (playing) {
                        if (ctxRef.current.prefs.engine === "kokoro") {
                          // Apply the new speed to the audio already playing.
                          const audio = audioRef.current;
                          if (audio) {
                            const ratio = v / Math.max(0.1, kokoroSpeedRef.current);
                            audio.playbackRate = Math.min(4, Math.max(0.25, ratio));
                          }
                        } else {
                          try { window.speechSynthesis.cancel(); } catch { /* noop */ }
                          speakImplRef.current(currentIdx);
                        }
                      }
                    }}
                    className="w-16"
                    aria-label="Playback speed"
                  />
                  <span className="text-[10px] tabular-nums text-foreground/80 w-7 text-right font-medium">
                    {prefs.rate.toFixed(1)}×
                  </span>
                </div>

                {/* Auto-advance toggle */}
                <button
                  type="button"
                  onClick={() => persist({ autoAdvance: !prefs.autoAdvance })}
                  className={cn(
                    "h-8 px-2.5 inline-flex items-center gap-1.5 rounded-md border text-[10px] uppercase tracking-[0.12em] shrink-0 transition-colors",
                    prefs.autoAdvance
                      ? "bg-foreground text-background border-foreground"
                      : "border-border text-muted-foreground hover:text-foreground hover:border-foreground/40",
                  )}
                  aria-label="Auto-advance"
                  title={hasNext ? "Auto-advance to next chapter" : "No next chapter"}
                >
                  <Repeat className="w-3 h-3" strokeWidth={1.6} />
                  Next
                </button>
              </div>

              {/* ── Kokoro download / preparation status ────────── */}
              {prefs.engine === "kokoro" && (kokoroState.status === "loading" || kokoroPreparing) && (
                <div className="border-t border-border px-3 py-2">
                  {kokoroState.status === "loading" ? (
                    <>
                      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        <span className="inline-flex items-center gap-1.5 min-w-0">
                          <Download className="w-3 h-3 shrink-0" strokeWidth={1.6} />
                          <span className="truncate">Downloading Kokoro voice…</span>
                        </span>
                        <span className="tabular-nums shrink-0 font-medium text-foreground/80">
                          {kokoroState.progress ? `${kokoroState.progress.percent}%` : "…"}
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 rounded-full bg-border/60 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-foreground transition-[width] duration-200"
                          style={{ width: `${kokoroState.progress?.percent ?? 0}%` }}
                        />
                      </div>
                      <div className="mt-1 text-[10px] text-muted-foreground/80">
                        {kokoroState.progress
                          ? `${formatMb(kokoroState.progress.loaded)} of ${formatMb(kokoroState.progress.total)} · saved in this browser`
                          : "One-time download, saved in this browser."}
                      </div>
                    </>
                  ) : (
                    <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" strokeWidth={1.6} />
                      Preparing audio…
                    </div>
                  )}
                </div>
              )}

              {/* ── Reading mode label ──────────────────────────── */}
              <div className="border-t border-border px-3 py-1.5">
                <span className="text-[9px] uppercase tracking-[0.16em] text-muted-foreground/60">
                  Reading {isTranslation ? "English translation" : "original text"}
                </span>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Voice picker modal — rendered via portal to escape framer-motion transforms */}
      {voiceDropdownOpen && createPortal(
        <div className="fixed inset-0 z-[100] flex items-end justify-center">
          <div className="absolute inset-0 bg-black/50" onClick={() => { setVoiceDropdownOpen(false); setVoiceSearch(""); }} />
          <div className="relative w-full max-w-[420px] max-h-[75vh] flex flex-col rounded-t-xl border border-border bg-background shadow-2xl overflow-hidden">
            <div className="flex items-center justify-center pt-2 pb-1"><div className="w-10 h-1 rounded-full bg-muted-foreground/30" /></div>
            <div className="px-3 pb-2 flex items-center justify-between">
              <h3 className="text-sm font-medium">Select Voice</h3>
              <button type="button" onClick={() => { setVoiceDropdownOpen(false); setVoiceSearch(""); }} className="h-7 w-7 grid place-items-center rounded-md hover:bg-muted transition-colors"><X className="w-4 h-4" strokeWidth={1.6} /></button>
            </div>
            <div className="px-3 pb-2">
              <div className="flex items-center gap-2 px-3 h-9 rounded-md border border-border bg-muted/50">
                <Search className="w-3.5 h-3.5 text-muted-foreground shrink-0" strokeWidth={1.4} />
                <input type="text" value={voiceSearch} onChange={(e) => setVoiceSearch(e.target.value)} placeholder="Search voices\u2026" className="flex-1 bg-transparent outline-none text-sm text-foreground placeholder:text-muted-foreground" />
                <button type="button" onClick={(e) => { e.stopPropagation(); refreshVoices(); }} disabled={voicesRefreshing} className="p-1 text-muted-foreground hover:text-foreground transition-colors" title="Refresh voices"><RefreshCw className={cn("w-3.5 h-3.5", voicesRefreshing && "animate-spin")} strokeWidth={1.6} /></button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto overscroll-contain px-2 pb-4 min-h-0">
              {(() => {
                const q = voiceSearch.trim().toLowerCase();
                const matchKokoro = (v: KokoroVoice) =>
                  !q ||
                  v.name.toLowerCase().includes(q) ||
                  v.id.toLowerCase().includes(q) ||
                  `kokoro american ${v.gender}`.toLowerCase().includes(q);
                const kokoroGroups = [
                  { key: "kf", label: "Kokoro · American Female", items: KOKORO_FEMALE_VOICES.filter(matchKokoro) },
                  { key: "km", label: "Kokoro · American Male", items: KOKORO_MALE_VOICES.filter(matchKokoro) },
                ];
                const kokoroCount = kokoroGroups.reduce((n, g) => n + g.items.length, 0);
                const filtered = q ? voiceOptions.filter(({ v }) => v.name.toLowerCase().includes(q) || v.lang.toLowerCase().includes(q)) : voiceOptions;
                const groups: Record<string, typeof filtered> = {};
                for (const item of filtered) { (groups[item.kind] ??= []).push(item); }
                const groupOrder = ["Natural", "Standard"];
                const selectKokoro = (voice: KokoroVoiceId) => {
                  ctxRef.current.prefs = { ...ctxRef.current.prefs, engine: "kokoro", kokoroVoice: voice };
                  persist({ engine: "kokoro", kokoroVoice: voice });
                  setVoiceDropdownOpen(false);
                  setVoiceSearch("");
                  if (playing) {
                    try { window.speechSynthesis.cancel(); } catch { /* noop */ }
                    cancelKokoro();
                    pausedRef.current = false;
                    setPaused(false);
                    speakImplRef.current(currentIdx);
                  }
                };
                const selectBrowser = (name: string) => {
                  ctxRef.current.prefs = { ...ctxRef.current.prefs, engine: "browser", voiceName: name };
                  persist({ engine: "browser", voiceName: name });
                  setVoiceDropdownOpen(false);
                  setVoiceSearch("");
                  if (playing) {
                    try { window.speechSynthesis.cancel(); } catch { /* noop */ }
                    cancelKokoro();
                    pausedRef.current = false;
                    setPaused(false);
                    speakImplRef.current(currentIdx);
                  }
                };
                return (
                  <>
                    {kokoroCount > 0 && (
                      <div className="mx-1 mb-2 mt-1 rounded-lg border border-border bg-muted/40 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
                        Kokoro voices run in this browser. The first use downloads the English voice model once: about 110 MB on CPU-only devices, or about 330 MB with a graphics card. The browser caches it after that.
                      </div>
                    )}
                    {kokoroGroups.map((group) => {
                      if (group.items.length === 0) return null;
                      return (
                        <div key={group.key} className="mb-2">
                          <div className="px-3 py-1.5 text-[10px] uppercase tracking-[0.14em] text-muted-foreground/60 font-medium">{group.label}</div>
                          {group.items.map((v) => (
                            <button
                              key={v.id}
                              type="button"
                              onClick={() => selectKokoro(v.id)}
                              className={cn(
                                "w-full text-left px-3 py-2.5 text-sm rounded-lg transition-colors",
                                "hover:bg-muted active:bg-muted/80",
                                prefs.engine === "kokoro" && prefs.kokoroVoice === v.id && "bg-foreground/10 font-medium ring-1 ring-foreground/20",
                              )}
                            >
                              <div className="flex items-center gap-2.5">
                                <span className="flex-1 truncate">{v.name}</span>
                                <span className="text-[10px] tabular-nums text-muted-foreground shrink-0" title={`Kokoro voice quality grade: ${v.grade}`}>{v.grade}</span>
                              </div>
                            </button>
                          ))}
                        </div>
                      );
                    })}
                    {groupOrder.map((kind) => {
                      const items = groups[kind];
                      if (!items || items.length === 0) return null;
                      return (
                        <div key={kind} className="mb-2">
                          <div className="px-3 py-1.5 text-[10px] uppercase tracking-[0.14em] text-muted-foreground/60 font-medium">Browser · {kind}</div>
                          {items.map(({ v, kind: k }) => (
                            <button
                              key={v.name}
                              type="button"
                              onClick={() => selectBrowser(v.name)}
                              className={cn(
                                "w-full text-left px-3 py-2.5 text-sm rounded-lg transition-colors",
                                "hover:bg-muted active:bg-muted/80",
                                prefs.engine === "browser" && selectedVoice?.name === v.name && "bg-foreground/10 font-medium ring-1 ring-foreground/20",
                              )}
                            >
                              <div className="flex items-center gap-2.5">
                                {k === "Natural" && <span className="text-emerald-400/60 text-xs">✦</span>}
                                <span className="flex-1 truncate">{v.name.replace(/^Microsoft\s+/i, "").replace(/^Google\s+/i, "")}</span>
                                <span className="text-xs text-muted-foreground shrink-0">{v.lang}</span>
                              </div>
                            </button>
                          ))}
                        </div>
                      );
                    })}
                    {filtered.length === 0 && kokoroCount === 0 && (
                      <div className="px-3 py-8 text-sm text-muted-foreground text-center">No matching voices</div>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

function ReadAloudTrigger({
  onClick,
  active,
}: {
  onClick: () => void;
  active: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "h-11 px-3 sm:px-4 inline-flex items-center gap-2 rounded-lg border transition-all active:scale-95",
        active
          ? "bg-foreground text-background border-foreground"
          : "border-border hover:border-foreground/40",
      )}
      title={active ? "Read aloud is on" : "Read this chapter aloud"}
      aria-label="Read aloud"
    >
      <Volume2 className="w-4 h-4" strokeWidth={1.4} />
      <span className="hidden sm:inline text-xs uppercase tracking-[0.18em]">Listen</span>
    </button>
  );
}
