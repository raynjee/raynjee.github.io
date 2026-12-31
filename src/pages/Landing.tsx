// RaynETS landing page — clear, bookish, and task-focused.
// Explains the three-step workflow and gets readers into the studio fast.

import { motion } from "framer-motion";
import { Link, useNavigate } from "react-router";
import {
  ArrowRight,
  BookOpen,
  Check,
  Download,
  Feather,
  KeyRound,
  Languages,
  Library,
  ListChecks,
  ShieldCheck,
  Sparkles,
  Upload,
} from "lucide-react";
import { StudioShell } from "@/components/StudioShell";
import { useSettings } from "@/hooks/use-settings";
import { getActiveEngine } from "@/lib/translators/types";
import { getProviderMeta } from "@/lib/translators/catalog";

const FADE_UP = {
  hidden: { opacity: 0, y: 16 },
  show: { opacity: 1, y: 0 },
};

const STEPS = [
  {
    number: "01",
    icon: Upload,
    title: "Add your book",
    body: "Upload an EPUB (or a TXT / DOCX file). The studio reads the spine, collects every chapter, and builds your library card.",
  },
  {
    number: "02",
    icon: KeyRound,
    title: "Connect an AI engine",
    body: "Add a key from Google AI Studio (Gemini), Groq, NVIDIA, or OpenRouter in Settings. For DeepSeek, run the free local helper with one click. Keys stay encrypted in this browser, and signed-in cloud sync saves them for your other browsers.",
  },
  {
    number: "03",
    icon: Languages,
    title: "Translate & export",
    body: "Run the whole book at once — optionally build a glossary first — then download a clean English EPUB to read anywhere.",
  },
];

const FEATURES = [
  {
    icon: ListChecks,
    title: "Whole-book workflow",
    body: "Translate every chapter in one controlled run. Pause, stop after a chapter, resume later, and watch progress save section by section.",
  },
  {
    icon: BookOpen,
    title: "Names that stay consistent",
    body: "Add a book and a quick scan pulls its main characters into a tag-organized glossary (Character, Location, Word, Slang, plus your own tags). A background scan then reads the rest of the book for more characters — pause or stop it anytime. Extract more names, places, and terms when you need them. Every translation request must follow the glossary, with a built-in reference list too.",
  },
  {
    icon: Feather,
    title: "Read, edit, relisten",
    body: "Review chapters side by side with the original. Edit lines, retranslate a single paragraph, or let the browser read the translation aloud.",
  },
  {
    icon: ShieldCheck,
    title: "Private by design",
    body: "No account and no studio server. Books and translations live in your browser's local storage. Export a JSON backup whenever you like.",
  },
];

export default function Landing() {
  const navigate = useNavigate();
  const { settings } = useSettings();
  const engine = getActiveEngine(settings);
  const keyReady = engine.ready;

  return (
    <StudioShell>
      {/* ── Hero ─────────────────────────────────────────────── */}
      <section className="relative mx-auto max-w-[1200px] px-5 sm:px-8 pt-12 sm:pt-20 pb-16 sm:pb-24">
        <div className="grid lg:grid-cols-[1.05fr_0.95fr] gap-12 lg:gap-14 items-center">
          <motion.div
            initial="hidden"
            animate="show"
            variants={{ show: { transition: { staggerChildren: 0.08 } } }}
          >
            <motion.div
              variants={FADE_UP}
              className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-medium text-muted-foreground"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-primary" />
              EPUB in · English out · Five AI engines
            </motion.div>

            <motion.h1
              variants={FADE_UP}
              className="mt-6 font-display text-[2.65rem] leading-[1.02] sm:text-6xl xl:text-7xl tracking-tight text-foreground"
            >
              Read any novel.
              <br />
              <span className="italic text-primary">In English.</span>
            </motion.h1>

            <motion.p
              variants={FADE_UP}
              className="mt-6 text-base sm:text-lg text-muted-foreground leading-relaxed max-w-[54ch]"
            >
              RaynETS turns an EPUB into a finished English book. Add an API key from
              Google AI Studio (Gemini), Groq, NVIDIA, or OpenRouter, or use the free
              DeepSeek helper on your computer. Translate the whole volume in one clean
              run, then download your new EPUB.
            </motion.p>

            <motion.div
              variants={FADE_UP}
              className="mt-8 flex flex-col sm:flex-row items-stretch sm:items-center gap-3"
            >
              <button
                onClick={() => navigate(keyReady ? "/library" : "/settings")}
                className="h-12 px-6 inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 active:scale-[0.98] transition-all text-sm font-semibold shadow-sm"
              >
                {keyReady ? "Open your library" : "Add your API key"}
                <ArrowRight className="w-4 h-4" strokeWidth={1.8} />
              </button>
              <button
                onClick={() => navigate("/full-book")}
                className="h-12 px-6 inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-card hover:bg-muted active:scale-[0.98] transition-all text-sm font-medium text-foreground"
              >
                <Sparkles className="w-4 h-4 text-primary" strokeWidth={1.7} />
                Translate a full book
              </button>
            </motion.div>

            <motion.p
              variants={FADE_UP}
              className="mt-5 text-xs text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1.5"
            >
              <span className="inline-flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5 text-accent" strokeWidth={2} /> No account
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5 text-accent" strokeWidth={2} /> No studio server
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5 text-accent" strokeWidth={2} /> Your books stay on this device
              </span>
            </motion.p>
          </motion.div>

          {/* Studio preview card */}
          <motion.div
            initial={{ opacity: 0, y: 24, rotate: 1 }}
            animate={{ opacity: 1, y: 0, rotate: 0 }}
            transition={{ delay: 0.15, duration: 0.55, ease: "easeOut" }}
            className="relative"
          >
            <div className="absolute -inset-4 rounded-[2rem] bg-primary/[0.06] border border-primary/10 -rotate-1" aria-hidden />
            <div className="relative rounded-2xl border border-border bg-card shadow-[0_24px_60px_-30px_rgba(35,25,15,0.30)] p-5 sm:p-6">
              <div className="flex items-start gap-4">
                <div className="w-16 sm:w-20 aspect-[3/4] rounded-lg bg-foreground text-background grid place-items-center shrink-0 shadow-inner">
                  <div className="text-center px-1">
                    <Feather className="w-4 h-4 mx-auto text-primary mb-1" strokeWidth={1.6} />
                    <span className="font-display text-[11px] leading-tight block">The Lantern Keeper</span>
                  </div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
                      Full-book translation
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-full bg-accent/10 px-2 py-0.5 text-[10px] font-semibold text-accent">
                      <span className="w-1.5 h-1.5 rounded-full bg-accent" />
                      {engine.meta.shortName} ready
                    </span>
                  </div>
                  <h3 className="font-display text-xl mt-1 truncate">The Lantern Keeper</h3>
                  <p className="text-xs text-muted-foreground mt-0.5">By Lin Yue · 24 chapters</p>
                  <div className="mt-4">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground mb-1.5">
                      <span>Chapter 7 of 24</span>
                      <span className="font-mono tabular-nums">68%</span>
                    </div>
                    <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                      <motion.div
                        initial={{ width: 0 }}
                        animate={{ width: "68%" }}
                        transition={{ delay: 0.5, duration: 0.9, ease: "easeOut" }}
                        className="h-full rounded-full bg-primary"
                      />
                    </div>
                  </div>
                </div>
              </div>

              <div className="mt-5 grid grid-cols-2 gap-3">
                <div className="rounded-xl border border-border bg-muted/35 p-3">
                  <div className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground mb-1.5">
                    Original
                  </div>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    灯火在河面上摇晃，像一群不肯睡去的星。
                  </p>
                </div>
                <div className="rounded-xl border border-primary/20 bg-primary/[0.04] p-3">
                  <div className="text-[10px] uppercase tracking-[0.14em] text-primary mb-1.5">
                    English
                  </div>
                  <p className="text-sm leading-relaxed text-foreground">
                    The lanterns swayed on the river, like a flock of stars that refused to sleep.
                  </p>
                </div>
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border px-3.5 py-2.5 text-xs">
                <span className="inline-flex items-center gap-2 text-muted-foreground">
                  <BookOpen className="w-3.5 h-3.5 text-accent" strokeWidth={1.7} />
                  26 glossary terms saved
                </span>
                <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                  <Download className="w-3.5 h-3.5" strokeWidth={1.7} />
                  Export EPUB
                </span>
              </div>
            </div>
          </motion.div>
        </div>
      </section>

      {/* ── How it works ─────────────────────────────────────── */}
      <section className="mx-auto max-w-[1200px] px-5 sm:px-8 pb-16 sm:pb-20">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 mb-8">
          <div>
            <div className="text-xs uppercase tracking-[0.16em] text-accent font-semibold">How it works</div>
            <h2 className="font-display text-3xl sm:text-4xl mt-2 tracking-tight">
              From EPUB to finished book in three steps
            </h2>
          </div>
          <Link
            to="/how-to-use"
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors shrink-0"
          >
            Read the full guide <ArrowRight className="w-3.5 h-3.5" strokeWidth={1.7} />
          </Link>
        </div>

        <div className="grid md:grid-cols-3 gap-4 sm:gap-5">
          {STEPS.map((step) => {
            const Icon = step.icon;
            return (
              <div
                key={step.number}
                className="relative rounded-2xl border border-border bg-card p-6 hover:border-primary/30 transition-colors"
              >
                <div className="flex items-center justify-between">
                  <span className="w-10 h-10 rounded-xl bg-primary/10 text-primary grid place-items-center">
                    <Icon className="w-5 h-5" strokeWidth={1.7} />
                  </span>
                  <span className="font-display text-3xl text-border select-none">{step.number}</span>
                </div>
                <h3 className="font-display text-xl mt-5">{step.title}</h3>
                <p className="text-sm text-muted-foreground leading-relaxed mt-2">{step.body}</p>
              </div>
            );
          })}
        </div>
      </section>

      {/* ── Features ─────────────────────────────────────────── */}
      <section className="border-y border-border/80 bg-card/60">
        <div className="mx-auto max-w-[1200px] px-5 sm:px-8 py-16 sm:py-20">
          <div className="max-w-[60ch]">
            <div className="text-xs uppercase tracking-[0.16em] text-accent font-semibold">Built for readers</div>
            <h2 className="font-display text-3xl sm:text-4xl mt-2 tracking-tight">
              A careful studio, not a black box
            </h2>
            <p className="text-muted-foreground mt-3 leading-relaxed">
              Every part of the workflow is visible. You decide the brief, check the
              glossary, and review the result before you export.
            </p>
          </div>
          <div className="mt-10 grid sm:grid-cols-2 lg:grid-cols-4 gap-x-8 gap-y-9">
            {FEATURES.map((feature) => {
              const Icon = feature.icon;
              return (
                <div key={feature.title}>
                  <div className="w-9 h-9 rounded-lg border border-border bg-background grid place-items-center">
                    <Icon className="w-4.5 h-4.5 text-primary" strokeWidth={1.7} />
                  </div>
                  <h3 className="font-display text-lg mt-4">{feature.title}</h3>
                  <p className="text-sm text-muted-foreground leading-relaxed mt-1.5">{feature.body}</p>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* ── API key callout ──────────────────────────────────── */}
      <section className="mx-auto max-w-[1200px] px-5 sm:px-8 py-16 sm:py-20">
        <div className="rounded-2xl bg-foreground text-background p-7 sm:p-10 grid lg:grid-cols-[1fr_auto] gap-8 items-center">
          <div>
            <div className="inline-flex items-center gap-2 text-[11px] uppercase tracking-[0.16em] text-background/65 font-semibold">
              <KeyRound className="w-3.5 h-3.5" strokeWidth={1.8} /> Free to start
            </div>
            <h2 className="font-display text-3xl sm:text-4xl mt-3 tracking-tight">
              Free to start, no subscription
            </h2>
            <p className="mt-3 text-sm sm:text-base text-background/70 leading-relaxed max-w-[62ch]">
              Pick Google AI Studio (Gemini), Groq, NVIDIA, OpenRouter, or DeepSeek in
              Settings. The studio saves your keys encrypted in this browser (and in your cloud
              copy when you sign in), rotates extra keys when one hits a limit, and paces
              requests to stay inside free limits.
            </p>
            <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-background/70">
              <span className="inline-flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5" strokeWidth={2} /> No credit card
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5" strokeWidth={2} /> Keys encrypted at rest
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5" strokeWidth={2} /> Multiple keys supported
              </span>
            </div>
          </div>
          <div className="flex flex-col sm:flex-row lg:flex-col gap-3 shrink-0">
            <button
              onClick={() => navigate("/settings")}
              className="h-12 px-6 inline-flex items-center justify-center gap-2 rounded-lg bg-background text-foreground hover:bg-background/90 active:scale-[0.98] transition-all text-sm font-semibold"
            >
              <KeyRound className="w-4 h-4" strokeWidth={1.7} />
              {keyReady ? "Manage API keys" : "Open Settings"}
            </button>
            <a
              href={getProviderMeta(engine.id).keyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="h-12 px-6 inline-flex items-center justify-center gap-2 rounded-lg border border-background/25 text-background hover:bg-background/10 active:scale-[0.98] transition-all text-sm font-medium"
            >
              {getProviderMeta(engine.id).requiresKey ? "Get a free key" : "Setup guide"}
              <ArrowRight className="w-4 h-4" strokeWidth={1.7} />
            </a>
          </div>
        </div>
      </section>

      {/* ── Closing CTA ──────────────────────────────────────── */}
      <section className="mx-auto max-w-[1200px] px-5 sm:px-8 pb-20 text-center">
        <Library className="w-6 h-6 mx-auto text-primary" strokeWidth={1.5} />
        <h2 className="font-display text-2xl sm:text-3xl mt-3 tracking-tight">
          Your next favourite novel is one upload away
        </h2>
        <p className="text-sm text-muted-foreground mt-2 max-w-[52ch] mx-auto leading-relaxed">
          Start with the sample volume to see how the studio works, or bring your own EPUB.
        </p>
        <button
          onClick={() => navigate("/library")}
          className="mt-6 h-11 px-6 inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 active:scale-[0.98] transition-all text-sm font-semibold"
        >
          Open library
          <ArrowRight className="w-4 h-4" strokeWidth={1.8} />
        </button>
      </section>
    </StudioShell>
  );
}
