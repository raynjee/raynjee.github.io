# RaynETS — EPUB Translation Studio

A private, browser-based studio for translating novels into English. Bring an EPUB (or
TXT / DOCX) book, translate it chapter by chapter or as one full-book run with Google
AI Studio (Gemini), Groq, NVIDIA, OpenRouter, or DeepSeek, review and edit the result,
and export a clean English EPUB.

Based on the original [RaynETS](https://github.com/raynjee/raynjee.github.io) project by
[Raynjee](https://github.com/raynjee).

## What it does

- **Full-book translation** — translate every chapter in one controlled run, with pause,
  resume, retry, chapter status, and EPUB export.
- **Proofreading pass** — after a chapter is translated, the same engine reads the English
  again and fixes confusing, awkward, or unclear passages so they make sense. It keeps the
  meaning, names, numbers, and glossary terms, and returns unchanged text when a paragraph
  is already clear. If a proofreading request fails, the chapter keeps its translation.
- **Reader & editor** — read the original and translation side by side, edit paragraphs,
  retranslate single lines, compare versions, and listen with browser text-to-speech.
- **Glossary & tags** — extract names, places, slang, and difficult terms with
  your engine, or add them by hand. When you add a book, a quick scan of the opening
  chapters saves its main characters to the glossary automatically. A background scan
  then reads the rest of the book in large parts for more characters, with a progress
  bar and Pause, Resume, and Stop controls. It waits while a translation runs and pauses
  when the tab is hidden. To limit API use it sends one request per 16,000 characters,
  stops after three parts in a row with no new characters, and caps at 20 parts; run
  Extract on the glossary page for a full scan. Tag entries (Character, Location,
  Word, Slang, plus your own tags) and filter the list by tag. Every translation
  request must follow the glossary. Turn the automatic scan off in Settings if you
  prefer.
- **Five AI engines** — Google AI Studio (Gemini), Groq, NVIDIA, OpenRouter, and
  DeepSeek. The first four use your own API key; DeepSeek uses the free local helper
  below and needs no key. Add extra keys and the studio rotates them and paces requests
  to respect free-tier limits. Keys are encrypted at rest in this browser. The model list
  loads live from each provider, and each engine has a **Top 3 models** dropdown for a
  quick pick. NVIDIA blocks browser calls, so the studio sends NVIDIA requests through its
  own built-in relay. DeepSeek requests go to the helper on your computer, one at a time.
- **Local-first** — books, translations, glossaries, and settings stay in your browser
  (IndexedDB + localStorage). No studio server is needed. Optional email sign-in with
  your own Supabase project keeps browsers in sync, including engine API keys.
- **Light and dark themes**, responsive layout, and PWA support.

## Getting started

```bash
npm install
npm run dev
```

Open the printed local URL. Then:

1. Get an API key from one engine: [Google AI Studio](https://aistudio.google.com/apikey),
   [Groq](https://console.groq.com/keys), [NVIDIA](https://build.nvidia.com/settings/api-keys),
   or [OpenRouter](https://openrouter.ai/keys). Or use the DeepSeek local helper below,
   which needs no API key.
2. Open **Settings**, pick the engine, paste the key, and press **Test connection** (for
   DeepSeek, run the setup file first). The studio loads the models that key can use; the
   recommended default is Gemini 3.5 Flash-Lite for Google AI Studio, and each other
   engine has its own default model.
3. Add a book in **Library**, then open **Translate a book** to translate the whole volume.

## NVIDIA relay (built in)

NVIDIA blocks direct browser calls, so the studio sends NVIDIA requests to its own
`/api/nvidia/*` route and that route forwards them to
`https://integrate.api.nvidia.com/v1`. It adds the needed browser headers and passes
your `Authorization` header through. No relay URL or extra setup is needed: paste your
`nvapi-...` key in **Settings → NVIDIA**.

- Deployed site: `worker.js` (Cloudflare Worker) handles `/api/nvidia/*` and serves the
  built app from `dist` (see `sites.manifest.json`).
- Local dev and preview: `vite.config.ts` runs the same relay for `/api/nvidia/*`.

## DeepSeek local helper (Windows & Linux)

DeepSeek uses the free web chat at chat.deepseek.com through a small local helper based
on [sums001/Deepseek-API](https://github.com/sums001/Deepseek-API). No API key and no
DeepSeek billing are needed. In **Settings → DeepSeek**, download the setup file for
your computer:

- **Windows:** `public/deepseek/raynets-deepseek-windows.bat` — double-click it.
- **Linux:** `public/deepseek/raynets-deepseek-linux.sh` — run `bash raynets-deepseek-linux.sh`.

The setup file checks for Python 3.9+ (Windows installs it with winget when missing),
downloads the latest helper, installs its packages and Chromium, opens a browser once so
you can sign in to chat.deepseek.com and pass the human check, then starts a local server
at `http://127.0.0.1:8000/v1` with the CORS headers the studio needs. On Windows the
helper runs in the background with no window. The helper is stored in
`%LOCALAPPDATA%\RaynETS\Deepseek-API` on Windows and
`~/.local/share/raynets/Deepseek-API` on Linux.

The setup also adds a starter and turns on start at sign-in: `RaynETS DeepSeek Helper` in
the Start menu (Windows, also `%LOCALAPPDATA%\RaynETS\DeepSeek Helper.bat`) or the app list
(Linux, also `~/.local/share/raynets/start-helper.sh` when `XDG_DATA_HOME` is not set).
Run the setup file again to update the helper; your sign-in and Python environment are
kept, and a running helper is stopped and started again with the new code. To use a
different DeepSeek account, run the setup file again and press Enter at the prompt. The
setup then clears the saved sign-in and browser data and opens the sign-in page. If you
press nothing, the saved sign-in is kept. The launcher sends only DeepSeek cookies from
the saved browser profile, so the request header stays small. A saved sign-in with too many cookies is captured again from the profile when the
helper starts.

The helper reuses one DeepSeek chat for up to 10 chapters. It deletes that chat when it
starts the next chat or when the translation finishes. It deletes only chats created by
RaynETS requests, never chats from your own DeepSeek website history, and it ignores
delete failures. If DeepSeek rejects the reused chat, RaynETS deletes it and tries the
request in a new chat.

The launcher asks DeepSeek whether the saved sign-in token still works when it starts and
before each background refresh. If DeepSeek says the sign-in ended (code `40003`,
`INVALID_TOKEN`), the helper removes the rejected token from the saved browser profile.
The next translation opens a browser window so you can sign in to chat.deepseek.com
again, and the translation continues by itself after the sign-in.

The launcher also reads the current DeepSeek web reply stream, including its fragment
switches and text deltas, and it shows the reason when DeepSeek sends an error, busy, rate
limit or account limit message inside a successful reply. Before, those replies came back
as an empty answer.

DeepSeek requests are made to look like a person using the web chat. Every DeepSeek
prompt is one plain, friendly message with no "System:" or "User:" labels and varied
wording, instead of a scripted prompt. The studio sends one request at a time with a short
random pause between requests and caps DeepSeek at 12 requests a minute. The launcher also
adds browser-style request headers (client hints, language, fetch site) and the current
web client version. This lowers the risk that DeepSeek treats the account as a bot.

While the helper runs, it refreshes the saved DeepSeek sign-in from its saved browser
profile in the background about one hour before the 6-hour limit, so you rarely need
to sign in again. If the saved sign-in cannot be refreshed, the helper opens a browser
window on the next translation and the request continues after the sign-in.

When the helper is not running, translation requests wait for it and continue by itself
when it answers. A notice at the top of the studio shows the wait and the start steps.
If the helper is running but the browser blocks local network access for the site, the
notice has a **Check connection** button. Press it and allow local network access in the
browser's site settings next to the address bar. Settings → DeepSeek gives the same
check and says when the helper answers but the browser hides its reply.

**Settings → DeepSeek** shows live helper status: running, signed in, or not running. It
also tells you when an older helper install needs the setup file again. It has **Check
again**, **Check for updates** (against the helper repository), and the start-helper
instructions. The launcher serves this status at `/raynets/status`.

The helper handles one request at a time and allows 30 requests per minute, including
model-list calls. The studio's DeepSeek gate queues requests, sends one at a time, leaves a
short random pause (3 to 8 seconds) between requests, caps them at 12 a minute, and
retries a 429 after the server's delay. During a
wait the translation and glossary pages show the countdown. Pause cancels the wait and
resumes it later. Where Stop is shown, Stop also cancels the wait and lets the request in
flight finish. The Glossary page has Pause only. Long books run slowly, but requests wait
instead of failing. The two models are `deepseek-chat` and `deepseek-expert`.

## Test book

A long multilingual test EPUB lives at `public/test-books/raynets-multilingual-test.epub`
and is served at `/test-books/raynets-multilingual-test.epub`. It has three chapters,
and every chapter has long Simplified Chinese, Korean, and Japanese passages. Add it
from the Library with **Add test EPUB**, or download it from the empty Library screen
or from the Guide.

## Cloud sync (optional)

Cloud sync keeps your library, translations, glossaries, characters, versions, and
settings together across browsers. It uses email/password sign-in from your own free
Supabase project. When you are signed in, engine API keys are saved in your private
cloud copy too, so your other browsers get them.

1. Create a project at [supabase.com](https://supabase.com/dashboard).
2. In **Settings → Cloud sync**, copy the setup SQL and run it once in the Supabase SQL
   Editor.
3. Copy the Project URL and the Publishable key (or anon public key) from Supabase, paste
   them in **Settings → Cloud sync**, then create an account or sign in. If Supabase
   asks you to confirm your email, open the link, then return and sign in.

To use the same project in every browser, set `VITE_SUPABASE_URL` and
`VITE_SUPABASE_ANON_KEY` at build time (for example in your hosting project's secrets).
Use only the Publishable or anon public key, never the secret or `service_role` key.

Cloud sync sits in a collapsed dropdown in Settings. If you turn off new sign-ups in
your Supabase project (**Authentication → Sign In / Providers → Allow new users to sign
up**), the dropdown gets an **Admin only** label, hides the **Create account** tab, and
shows only **Sign in**.

## Production build

```bash
npm run build
npm run preview
```

## Tech stack

React 19, TypeScript, Vite, React Router, Tailwind CSS v4, Framer Motion, JSZip,
IndexedDB. Typography: Fraunces, Inter, and JetBrains Mono.

## Privacy

Your books and API keys are stored in your browser. If you turn on optional cloud sync
and sign in, your library and engine API keys are also stored in your private Supabase
bucket. Downloaded JSON backups still leave API keys out.
Translation requests go directly from your browser to Google AI Studio, Groq, or
OpenRouter using your key. NVIDIA requests go
through the studio's built-in relay (`/api/nvidia` on this site), which forwards them to
NVIDIA and does not store your key or requests. DeepSeek requests go to the helper on
your computer at `127.0.0.1:8000`; the helper signs in to chat.deepseek.com with your
session and keeps that session on your computer. Use **Settings → Backup & restore** to
download a JSON backup of your library (API keys are excluded).

## License

MIT. Original project by Ray (Raynjee), https://raynjee.github.io
