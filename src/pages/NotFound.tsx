// How to use RaynETS — a friendly guide for new readers.

import { Link } from "react-router";
import {
  ArrowRight,
  BookOpen,
  ChevronDown,
  Download,
  KeyRound,
  Sparkles,
  Upload,
} from "lucide-react";
import { StudioShell } from "@/components/StudioShell";
import { useSettings } from "@/hooks/use-settings";
import { getActiveEngine } from "@/lib/translators/types";
import { TEST_EPUB_FILENAME, TEST_EPUB_URL } from "@/lib/seed";

const STEPS = [
  {
    icon: Upload,
    title: "Add your book",
    body: (
      <>
        Open the{" "}
        <Link to="/library" className="text-primary font-medium hover:underline">
          Library
        </Link>{" "}
        and drop an EPUB, TXT, or DOCX file, or click the upload box. Every chapter is
        read automatically. No sample file? Try the sample volume or the long Chinese ·
        Korean · Japanese test EPUB on the empty library page.
      </>
    ),
  },
  {
    icon: KeyRound,
    title: "Connect an AI engine",
    body: (
      <>
        Open your engine's site (for example{" "}
        <a
          href="https://aistudio.google.com/apikey"
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary font-medium hover:underline"
        >
          Google AI Studio
        </a>{" "}
        for Gemini), create an API key, and paste it in{" "}
        <Link to="/settings" className="text-primary font-medium hover:underline">
          Settings
        </Link>
        . The studio also supports Groq, NVIDIA, and OpenRouter. DeepSeek runs with a
        free helper on your computer and needs no key. Keys stay encrypted in this browser,
        and all five engines work from this page.
      </>
    ),
  },
  {
    icon: Sparkles,
    title: "Translate the book",
    body: (
      <>
        Open{" "}
        <Link to="/full-book" className="text-primary font-medium hover:underline">
          Translate a book
        </Link>
        , pick your EPUB, and press <strong className="text-foreground">Start full-book
        translation</strong>. Optionally extract a glossary first so names and special
        terms stay consistent. You can pause, reload the page, and resume later. For
        chapter-by-chapter work — with the original beside the translation — open the
        book in the Library reader instead.
      </>
    ),
  },
  {
    icon: Download,
    title: "Export your EPUB",
    body: (
      <>
        When every chapter is translated, press{" "}
        <strong className="text-foreground">Export EPUB</strong>. You get a clean English
        EPUB to read on any phone, tablet, or e-reader. Use the Library reader to review
        and edit chapters before exporting.
      </>
    ),
  },
];

const FAQ = [
  {
    q: "Is RaynETS free?",
    a: "Yes. The studio runs in your browser and has no subscription. You use your own API key from Google AI Studio (Gemini), Groq, NVIDIA, or OpenRouter, or the free DeepSeek helper on your computer. Each provider has its own free limits and terms.",
  },
  {
    q: "Do I need to know coding?",
    a: "No. Open Settings, pick an engine, add its key (or download the DeepSeek setup file), and press Test connection. That is the whole setup.",
  },
  {
    q: "Which languages can I translate from?",
    a: "Chinese, Japanese, Korean, English, Spanish, French, German, and Russian are listed in Settings. Auto-detect works well when a book mixes languages between chapters.",
  },
  {
    q: "Where are my books stored?",
    a: "Books, translations, and glossaries live in this browser's local storage (IndexedDB). Nothing is uploaded to a RaynETS server. Use Settings → Backup & restore to save a JSON copy you can move to another browser.",
  },
  {
    q: "What happens when I reach a free limit on a long book?",
    a: "Each engine has its own limits. Gemini Flash-Lite models allow roughly 500 requests a day per project; Groq allows about 100 requests a day for each model on the free plan; OpenRouter free models have low daily caps. DeepSeek's local helper handles one request at a time, and the studio pauses briefly between requests; it queues them and waits instead of failing. The studio splits the text into safe sections and paces requests. If a limit is reached, add another key, wait for the reset, switch engine in Settings, or press Resume translation. Your progress is saved.",
  },
  {
    q: "Can I edit a translation?",
    a: "Yes. Open any chapter in the Library reader and click the pencil button to edit the text. You can also re-translate one paragraph at a time from the paragraph menu.",
  },
  {
    q: "What is a glossary and why use it?",
    a: "A glossary lists names and terms with the English spelling you prefer. Add entries by hand or let your engine extract them. Tag each entry (Character, Location, Word, Slang, or your own tags) and filter the list by tag to keep it organized. A quick scan also saves the main characters to the glossary right after you add a book, and a background scan looks for more characters in the rest of the book with pause and stop controls. Every translation request includes the glossary and requires the engine to use the listed translations, so characters and places stay consistent across chapters. After you change an entry, retranslate the chapter to apply it.",
  },
  {
    q: "Can I listen to the book?",
    a: "Yes. Open a chapter and press the speaker button. The browser's built-in voices read the translated text aloud. On Edge and Chrome, several natural voices are usually available.",
  },
  {
    q: "A chapter has an error. What do I do?",
    a: "Open Translate a book and press Resume translation — only incomplete chapters are retried. If one paragraph is stubborn, open that chapter in the reader and edit it or use the paragraph re-translate action. Error messages appear in the chapter list and in Settings → Recent engine activity.",
  },
];

export default function NotFound() {
  const { settings } = useSettings();
  const engine = getActiveEngine(settings);
  const keyReady = engine.ready;

  return (
    <StudioShell>
      <div className="mx-auto max-w-[920px] px-5 sm:px-8 pt-10 pb-24">
        <header className="max-w-[64ch]">
          <div className="text-xs uppercase tracking-[0.16em] text-accent font-semibold">
            Guide
          </div>
          <h1 className="font-display text-4xl sm:text-5xl tracking-tight mt-2">
            How RaynETS works
          </h1>
          <p className="text-muted-foreground mt-3 leading-relaxed">
            A quiet EPUB translation studio. Add a novel, translate it with your chosen
            AI engine, and download the finished English book — all in your browser.
          </p>
          <div className="mt-5 flex flex-wrap gap-2.5">
            <Link
              to={keyReady ? "/library" : "/settings"}
              className="h-11 px-5 inline-flex items-center gap-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors text-sm font-semibold"
            >
              {keyReady ? "Open Library" : "Add API key"}
              <ArrowRight className="w-4 h-4" strokeWidth={1.8} />
            </Link>
            <Link
              to="/full-book"
              className="h-11 px-5 inline-flex items-center gap-2 rounded-lg border border-border bg-card hover:bg-muted transition-colors text-sm font-medium"
            >
              <Sparkles className="w-4 h-4 text-primary" strokeWidth={1.7} />
              Translate a full book
            </Link>
          </div>
        </header>

        {/* Steps */}
        <section className="mt-12">
          <h2 className="font-display text-2xl sm:text-3xl tracking-tight">Four simple steps</h2>
          <div className="mt-5 grid sm:grid-cols-2 gap-4">
            {STEPS.map((step, index) => {
              const Icon = step.icon;
              return (
                <div
                  key={step.title}
                  className="rounded-2xl border border-border bg-card p-5 sm:p-6"
                >
                  <div className="flex items-center justify-between">
                    <span className="w-10 h-10 rounded-xl bg-primary/10 text-primary grid place-items-center">
                      <Icon className="w-5 h-5" strokeWidth={1.7} />
                    </span>
                    <span className="font-display text-2xl text-border select-none">
                      {String(index + 1).padStart(2, "0")}
                    </span>
                  </div>
                  <h3 className="font-display text-xl mt-4">{step.title}</h3>
                  <p className="text-sm text-muted-foreground leading-relaxed mt-1.5">
                    {step.body}
                  </p>
                </div>
              );
            })}
          </div>
        </section>

        {/* Test EPUB */}
        <section className="mt-6 rounded-2xl border border-border bg-card p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3.5">
            <span className="w-10 h-10 rounded-xl bg-accent/10 text-accent grid place-items-center shrink-0">
              <Download className="w-5 h-5" strokeWidth={1.7} />
            </span>
            <div>
              <h2 className="font-display text-xl tracking-tight">Need a book to test?</h2>
              <p className="text-sm text-muted-foreground leading-relaxed mt-1 max-w-[58ch]">
                Download the long CJK test EPUB. It has three chapters, and every chapter
                has long Simplified Chinese, Korean, and Japanese passages. Add it from
                the Library with{" "}
                <strong className="text-foreground font-medium">Add test EPUB</strong>, or
                upload the downloaded file.
              </p>
            </div>
          </div>
          <a
            href={TEST_EPUB_URL}
            download={TEST_EPUB_FILENAME}
            className="h-11 px-5 inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors text-sm font-semibold shrink-0"
          >
            <Download className="w-4 h-4" strokeWidth={1.8} />
            Download test EPUB
          </a>
        </section>

        {/* Compared workflows */}
        <section className="mt-12 grid sm:grid-cols-2 gap-4">
          <div className="rounded-2xl border border-border bg-card p-5 sm:p-6">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Sparkles className="w-4 h-4 text-primary" strokeWidth={1.8} />
              Full-book translation
            </div>
            <p className="text-sm text-muted-foreground leading-relaxed mt-2">
              Best for finishing a whole novel. Translate every chapter in one run, pause
              or resume any time, and export a ready EPUB. You do not need to read along.
            </p>
          </div>
          <div className="rounded-2xl border border-border bg-card p-5 sm:p-6">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <BookOpen className="w-4 h-4 text-accent" strokeWidth={1.8} />
              Reader & editor
            </div>
            <p className="text-sm text-muted-foreground leading-relaxed mt-2">
              Best for checking and polishing. Read the original and English side by side,
              translate one chapter, edit paragraphs, compare versions, and listen aloud.
            </p>
          </div>
        </section>

        {/* FAQ */}
        <section className="mt-12">
          <h2 className="font-display text-2xl sm:text-3xl tracking-tight">Questions</h2>
          <div className="mt-5 space-y-2.5">
            {FAQ.map((item) => (
              <details
                key={item.q}
                className="group rounded-xl border border-border bg-card overflow-hidden"
              >
                <summary className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 cursor-pointer list-none select-none text-sm font-medium hover:bg-muted/40 transition-colors">
                  {item.q}
                  <ChevronDown
                    className="w-4 h-4 text-muted-foreground shrink-0 transition-transform group-open:rotate-180"
                    strokeWidth={1.7}
                  />
                </summary>
                <p className="px-4 sm:px-5 pb-4 text-sm text-muted-foreground leading-relaxed">
                  {item.a}
                </p>
              </details>
            ))}
          </div>
        </section>

        <section className="mt-12 rounded-2xl bg-foreground text-background p-6 sm:p-8 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="font-display text-2xl tracking-tight">Ready to try it?</h2>
            <p className="text-sm text-background/70 mt-1 leading-relaxed">
              Add the sample book from the Library, or bring your own EPUB.
            </p>
          </div>
          <Link
            to="/library"
            className="h-11 px-5 inline-flex items-center justify-center gap-2 rounded-lg bg-background text-foreground hover:bg-background/90 transition-colors text-sm font-semibold shrink-0"
          >
            Go to Library
            <ArrowRight className="w-4 h-4" strokeWidth={1.8} />
          </Link>
        </section>
      </div>
    </StudioShell>
  );
}
