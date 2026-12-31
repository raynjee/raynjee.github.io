// IndexedDB-backed local storage for the translation studio.
// Specifically designed for blob-heavy data: original EPUBs, chapter HTML,
// translation memory cache, and provider call logs.

import { encryptApiKey, decryptApiKey } from "./crypto";
import {
  PROVIDER_ORDER,
  defaultProviders,
  getApiKeys,
  getProviderMeta,
  isProviderId,
  normalizeModelFor,
  recommendedRpmFor,
} from "./translators/catalog";
import { setRpmLimit } from "./translators/rate-limit";
import { REFERENCE_GLOSSARY } from "../data/reference-glossary";
import type {
  ApiCallLog,
  Book,
  Chapter,
  ChapterTranslation,
  Character,
  GlossaryEntry,
  ProviderStatus,
  ReaderPrefs,
  StudioSettings,
  TranslationCacheEntry,
  TranslationVersion,
} from "./types";
import { DEFAULT_READER_PREFS, migrateReaderPrefs } from "./types";

const DB_NAME = "raynets-studio";
const DB_VERSION = 4;

export type StoreName =
  | "books"
  | "chapters"
  | "translations"
  | "epubs"
  | "logs"
  | "cache"
  | "glossary"
  | "characters"
  | "versions"
  | "providerStatus";

const STORES: StoreName[] = [
  "books",
  "chapters",
  "translations",
  "epubs",
  "logs",
  "cache",
  "glossary",
  "characters",
  "versions",
  "providerStatus",
];

const SETTINGS_KEY = "raynets.settings.v1";

const DEFAULT_SETTINGS: StudioSettings = {
  providers: defaultProviders(),
  activeProvider: "gemini",
  sourceLanguage: "auto",
  targetLanguage: "en",
  quality: "balanced",
  parallelRequests: 1,
  geminiRpmLimit: recommendedRpmFor("gemini", getProviderMeta("gemini").defaultModel),
  glossaryChunkSize: 4000,
  glossaryChunkDelayMs: 3000,
  autoCharacterScan: true,
  pauseOnError: false,
  themePref: "light",
  defaultReaderPrefs: { ...DEFAULT_READER_PREFS },
  bookReaderPrefs: {},
};

function isBrowser(): boolean {
  return typeof window !== "undefined" && typeof indexedDB !== "undefined";
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!isBrowser()) {
      reject(new Error("IndexedDB is not available in this environment"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const store of STORES) {
        if (!db.objectStoreNames.contains(store)) {
          if (store === "cache") {
            db.createObjectStore(store, { keyPath: "key" });
          } else if (store === "logs") {
            db.createObjectStore(store, { keyPath: "id" });
          } else {
            db.createObjectStore(store, { keyPath: "id" });
          }
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(
  db: IDBDatabase,
  store: StoreName,
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T> | Promise<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const objectStore = transaction.objectStore(store);
    const result = fn(objectStore);
    if (result instanceof IDBRequest) {
      result.onsuccess = () => resolve(result.result as T);
      result.onerror = () => reject(result.error);
    } else {
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error);
    }
  });
}

export function db(): Promise<IDBDatabase> {
  // Cache connection per page
  const globalW = window as unknown as { __raynetsDb?: IDBDatabase };
  if (globalW.__raynetsDb) return Promise.resolve(globalW.__raynetsDb);
  return openDb().then((d) => {
    globalW.__raynetsDb = d;
    d.onclose = () => {
      globalW.__raynetsDb = undefined;
    };
    return d;
  });
}

// ── Data change notifications (used by cloud sync) ───────────────────────

/* Called after every local write that changes synced data. `restoreBackup`
 * suppresses these only when its caller (cloud sync pull) asks for silence,
 * because it owns the resulting sync state itself. A manual restore notifies
 * so cloud sync uploads the restored copy. */
type DataChangeListener = (store: StoreName | "settings") => void;
const dataChangeListeners = new Set<DataChangeListener>();
let suppressDataChangeNotifications = 0;

export function onDataChanged(listener: DataChangeListener): () => void {
  dataChangeListeners.add(listener);
  return () => {
    dataChangeListeners.delete(listener);
  };
}

function notifyDataChanged(store: StoreName | "settings"): void {
  if (suppressDataChangeNotifications > 0) return;
  for (const listener of dataChangeListeners) {
    try {
      listener(store);
    } catch {
      // A listener must never block a local write.
    }
  }
}

// ── Settings (localStorage) ──────────────────────────────────────────────

export function loadSettings(): StudioSettings {
  if (typeof window === "undefined") return DEFAULT_SETTINGS;
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (!raw) {
      setRpmLimit(DEFAULT_SETTINGS.geminiRpmLimit);
      return DEFAULT_SETTINGS;
    }
    const parsed = JSON.parse(raw) as Partial<StudioSettings> & {
      driveClientId?: unknown;
      driveEmail?: unknown;
      lastSyncAt?: unknown;
    };
    // Discard legacy Google Drive settings so removed integration data is not
    // carried forward or re-saved by newer versions of the app.
    const {
      driveClientId: _legacyDriveClientId,
      driveEmail: _legacyDriveEmail,
      lastSyncAt: _legacyLastSyncAt,
      ...settingsWithoutDrive
    } = parsed;
    void _legacyDriveClientId;
    void _legacyDriveEmail;
    void _legacyLastSyncAt;
    // Hydrate new reader-prefs keys for users whose saved settings pre-date
    // the feature, so existing localStorage payloads keep working without
    // leaking undefined through the UI. We deep-merge defaultReaderPrefs so
    // future additions land on existing installs automatically, and we
    // validate each per-book patch is a real ReaderPrefs object so a corrupt
    // entry never crashes the reader. Migrate legacy `scale` enum entries
    // (and any other field-shape drift) to the new continuous fontSize
    // model via migrateReaderPrefs().
    const hydratedDefaults: ReaderPrefs = migrateReaderPrefs({
      ...DEFAULT_READER_PREFS,
      ...(parsed.defaultReaderPrefs ?? {}),
    });
    const hydratedBookPrefs: Record<string, Partial<ReaderPrefs>> = {};
    for (const [bookId, patch] of Object.entries(parsed.bookReaderPrefs ?? {})) {
      if (!patch || typeof patch !== "object") continue;
      // Partial<ReaderPrefs> on disk may be sparse (only the keys the user
      // touched). Re-run migrateReaderPrefs over the patch against defaults
      // so the resulting override is always a self-consistent slice.
      hydratedBookPrefs[bookId] = migrateReaderPrefs({
        ...DEFAULT_READER_PREFS,
        ...(patch as Partial<ReaderPrefs>),
      });
    }
    // Keep every known engine, merging saved config over defaults. Unknown or
    // removed provider ids from older settings are ignored.
    const savedProviders = Array.isArray(settingsWithoutDrive.providers)
      ? (settingsWithoutDrive.providers as Array<Partial<StudioSettings["providers"][number]>>)
      : [];
    const providers = PROVIDER_ORDER.map((id) => {
      const base = {
        id,
        enabled: true,
        apiKey: "",
        apiKeys: [] as string[],
        model: normalizeModelFor(id, getProviderMeta(id).defaultModel),
      };
      const saved = savedProviders.find((x) => x && x.id === id);
      if (!saved) return base;
      const merged = { ...base, ...saved, id, enabled: true };
      merged.model = normalizeModelFor(id, saved.model);
      return merged;
    });
    const rpmFromSaved =
      typeof settingsWithoutDrive.geminiRpmLimit === "number" &&
      settingsWithoutDrive.geminiRpmLimit > 0
        ? Math.round(settingsWithoutDrive.geminiRpmLimit)
        : DEFAULT_SETTINGS.geminiRpmLimit;
    const activeProvider = isProviderId(settingsWithoutDrive.activeProvider)
      ? settingsWithoutDrive.activeProvider
      : "gemini";
    const result: StudioSettings = {
      ...DEFAULT_SETTINGS,
      ...settingsWithoutDrive,
      providers,
      activeProvider,
      geminiRpmLimit: Math.min(120, Math.max(1, rpmFromSaved)),
      parallelRequests: 1,
      defaultReaderPrefs: hydratedDefaults,
      bookReaderPrefs: hydratedBookPrefs,
    };
    // Decrypt API keys that were encrypted at rest in localStorage.
    // Plaintext keys (from before encryption was added) pass through
    // transparently — decryptApiKey returns them as-is.
    result.providers = result.providers.map((p) => ({
      ...p,
      apiKey: p.apiKey ? decryptApiKey(p.apiKey) : "",
      apiKeys: p.apiKeys ? p.apiKeys.map((k) => (k ? decryptApiKey(k) : "")) : undefined,
    }));
    // Sync the RPM rate limiter with the loaded setting.
    setRpmLimit(result.geminiRpmLimit ?? DEFAULT_SETTINGS.geminiRpmLimit);
    return result;
  } catch {
    setRpmLimit(DEFAULT_SETTINGS.geminiRpmLimit);
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: StudioSettings): void {
  if (typeof window === "undefined") return;
  // Discard legacy Google Drive fields if an older backup or runtime payload
  // still carries them, so the removed integration cannot be re-persisted.
  const {
    driveClientId: _legacyDriveClientId,
    driveEmail: _legacyDriveEmail,
    lastSyncAt: _legacyLastSyncAt,
    ...settingsWithoutDrive
  } = settings as StudioSettings & {
    driveClientId?: unknown;
    driveEmail?: unknown;
    lastSyncAt?: unknown;
  };
  void _legacyDriveClientId;
  void _legacyDriveEmail;
  void _legacyLastSyncAt;
  // Encrypt API keys before persisting so localStorage never holds
  // plaintext credentials — even a casual disk read reveals nothing.
  const safe = {
    ...settingsWithoutDrive,
    activeProvider: isProviderId(settings.activeProvider) ? settings.activeProvider : "gemini",
    providers: PROVIDER_ORDER.map((id) => {
      const cfg = settings.providers.find((p) => p.id === id);
      const out: {
        id: typeof id;
        enabled: boolean;
        model: string;
        apiKey: string;
        apiKeys?: string[];
      } = {
        id,
        enabled: true,
        model: normalizeModelFor(id, cfg?.model),
        apiKey: cfg?.apiKey ? encryptApiKey(cfg.apiKey) : "",
        apiKeys: cfg?.apiKeys
          ? cfg.apiKeys.map((k) => (k ? encryptApiKey(k) : ""))
          : undefined,
      };
      return out;
    }),
  };
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(safe));
  notifyDataChanged("settings");
}

// ── Books ─────────────────────────────────────────────────────────────────

export async function putBook(book: Book): Promise<void> {
  const d = await db();
  await tx(d, "books", "readwrite", (s) => s.put(book));
  notifyDataChanged("books");
}

export async function getBook(id: string): Promise<Book | undefined> {
  const d = await db();
  return tx<Book | undefined>(d, "books", "readonly", (s) => s.get(id));
}

export async function listBooks(): Promise<Book[]> {
  const d = await db();
  const all = await tx<Book[]>(d, "books", "readonly", (s) => s.getAll());
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

// True when this browser has any library data or API keys worth keeping in
// a sync conflict. An empty browser can safely pull an existing cloud copy.
export async function hasLocalData(): Promise<boolean> {
  if (hasSavedApiKeys()) return true;
  const d = await db();
  const counts = await Promise.all([
    tx<number>(d, "books", "readonly", (s) => s.count()),
    tx<number>(d, "translations", "readonly", (s) => s.count()),
    tx<number>(d, "glossary", "readonly", (s) => s.count()),
    tx<number>(d, "characters", "readonly", (s) => s.count()),
  ]);
  return counts.some((n) => n > 0);
}

export async function deleteBookCascade(id: string): Promise<void> {
  const d = await db();
  await Promise.all([
    tx(d, "books", "readwrite", (s) => s.delete(id)),
    clearByCursor(d, "chapters", (v) => (v as Chapter).bookId === id),
    clearByCursor(d, "translations", (v) => (v as ChapterTranslation).bookId === id),
    clearByCursor(d, "characters", (v) => (v as Character).bookId === id),
    clearByCursor(d, "glossary", (v) => (v as GlossaryEntry).bookId === id),
    clearByCursor(d, "versions", (v) => (v as TranslationVersion).bookId === id),
    tx(d, "epubs", "readwrite", (s) => s.delete(id)),
  ]);
  await clearTranslationCache();
  notifyDataChanged("books");
}

// Iterate a store with a cursor applying a predicate to every record,
// resolving only when the transaction fully completes. The store-level
// `tx()` helper resolves on the first cursor `onsuccess` (one record per
// cursor step), so we can't reuse it for multi-record deletes — callers
// would think the delete is done while cursor iterations are still live.
function clearByCursor(
  d: IDBDatabase,
  store: StoreName,
  predicate: (value: unknown) => boolean,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const t = d.transaction(store, "readwrite");
    const s = t.objectStore(store);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error ?? new Error("IndexedDB transaction failed"));
    t.onabort = () => reject(t.error ?? new Error("IndexedDB transaction aborted"));
    const req = s.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        if (predicate(cursor.value)) cursor.delete();
        cursor.continue();
      }
    };
    req.onerror = () => reject(req.error);
  });
}

// ── Chapters ─────────────────────────────────────────────────────────────

export async function putChapter(chapter: Chapter): Promise<void> {
  const d = await db();
  await tx(d, "chapters", "readwrite", (s) => s.put(chapter));
  notifyDataChanged("chapters");
}

export async function putChapters(chapters: Chapter[]): Promise<void> {
  if (chapters.length === 0) return;
  const d = await db();
  await new Promise<void>((resolve, reject) => {
    const t = d.transaction("chapters", "readwrite");
    const s = t.objectStore("chapters");
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    for (const c of chapters) s.put(c);
  });
  notifyDataChanged("chapters");
}

export async function getChapter(id: string): Promise<Chapter | undefined> {
  const d = await db();
  return tx<Chapter | undefined>(d, "chapters", "readonly", (s) => s.get(id));
}

export async function listChapters(bookId: string): Promise<Chapter[]> {
  const d = await db();
  const all = await tx<Chapter[]>(d, "chapters", "readonly", (s) => s.getAll());
  return all
    .filter((c) => c.bookId === bookId)
    .sort((a, b) => a.index - b.index);
}

// ── Translations ─────────────────────────────────────────────────────────

export async function putTranslation(t: ChapterTranslation): Promise<void> {
  const d = await db();
  await tx(d, "translations", "readwrite", (s) => s.put(t));
  notifyDataChanged("translations");
}

export async function getTranslation(
  bookId: string,
  chapterId: string,
): Promise<ChapterTranslation | undefined> {
  const d = await db();
  return tx<ChapterTranslation | undefined>(d, "translations", "readonly", (s) =>
    s.get(`${bookId}:${chapterId}`),
  );
}

// Fetch every translation entry belonging to a single book by id-key prefix
// (keys are stored as `${bookId}:${chapterId}`). Uses IDBKeyRange so we don't
// pull the entire store.
export async function listTranslationsByBook(
  bookId: string,
): Promise<ChapterTranslation[]> {
  const d = await db();
  return new Promise<ChapterTranslation[]>((resolve, reject) => {
    const t = d.transaction("translations", "readonly");
    const s = t.objectStore("translations");
    const range = IDBKeyRange.bound(
      `${bookId}:`,
      `${bookId}:\uffff`,
      false,
      true,
    );
    const req = s.getAll(range);
    req.onsuccess = () => resolve((req.result ?? []) as ChapterTranslation[]);
    req.onerror = () => reject(req.error);
    t.onerror = () => reject(t.error);
  });
}

// ── Translation cache ────────────────────────────────────────────────────

export async function getCachedTranslation(
  key: string,
): Promise<TranslationCacheEntry | undefined> {
  const d = await db();
  return tx<TranslationCacheEntry | undefined>(d, "cache", "readonly", (s) =>
    s.get(key),
  );
}

export async function putCachedTranslation(
  entry: TranslationCacheEntry,
): Promise<void> {
  const d = await db();
  await tx(d, "cache", "readwrite", (s) => s.put(entry));
}

// Clear the entire translation cache. Called when a translation is deleted
// so that retranslating with updated glossary entries actually reaches the
// AI instead of returning stale cached results.
export async function clearTranslationCache(): Promise<void> {
  const d = await db();
  await tx(d, "cache", "readwrite", (s) => s.clear());
}

// Maintain a soft cap on cache entries to avoid IDB bloat.
const CACHE_CAP = 5000;

export async function trimCache(): Promise<void> {
  const d = await db();
  await new Promise<void>((resolve, reject) => {
    const t = d.transaction("cache", "readwrite");
    const s = t.objectStore("cache");
    const all: TranslationCacheEntry[] = [];
    const req = s.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        all.push(cursor.value as TranslationCacheEntry);
        cursor.continue();
      } else {
        if (all.length <= CACHE_CAP) {
          resolve();
          return;
        }
        all.sort((a, b) => a.cachedAt - b.cachedAt);
        const toRemove = all.slice(0, all.length - CACHE_CAP);
        for (const e of toRemove) s.delete(e.key);
      }
    };
    req.onerror = () => reject(req.error);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

// Delete a translation entry and wipe the cache so future retranslations
// run fresh against the current glossary.
export async function deleteTranslation(
  bookId: string,
  chapterId: string,
): Promise<void> {
  const d = await db();
  await tx(d, "translations", "readwrite", (s) => s.delete(`${bookId}:${chapterId}`));
  await clearTranslationCache();
  notifyDataChanged("translations");
}

// Remove every translation for one book (used by "Start over" in full-book mode).
export async function clearTranslationsForBook(bookId: string): Promise<void> {
  const d = await db();
  await clearByCursor(
    d,
    "translations",
    (v) => (v as ChapterTranslation).bookId === bookId,
  );
  await clearTranslationCache();
  notifyDataChanged("translations");
}

// ── Original EPUB blobs (for re-export) ──────────────────────────────────

export async function putEpubBlob(
  id: string,
  blob: Blob,
): Promise<void> {
  const d = await db();
  await tx(d, "epubs", "readwrite", (s) => s.put({ id, blob }));
}

export async function getEpubBlob(id: string): Promise<Blob | undefined> {
  const d = await db();
  const result = await tx<{ id: string; blob: Blob } | undefined>(
    d,
    "epubs",
    "readonly",
    (s) => s.get(id),
  );
  return result?.blob;
}

// ── Characters ───────────────────────────────────────────────────────────

export async function putCharacter(character: Character): Promise<void> {
  const d = await db();
  await tx(d, "characters", "readwrite", (s) => s.put(character));
  notifyDataChanged("characters");
}

export async function listCharacters(bookId: string): Promise<Character[]> {
  const d = await db();
  const all = await tx<Character[]>(d, "characters", "readonly", (s) => s.getAll());
  return all
    .filter((c) => c.bookId === bookId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

export async function deleteCharacter(id: string): Promise<void> {
  const d = await db();
  await tx(d, "characters", "readwrite", (s) => s.delete(id));
  notifyDataChanged("characters");
}

// ── Translation Versions ─────────────────────────────────────────────────

const VERSIONS_PER_CHAPTER_CAP = 10;

export async function putVersion(version: TranslationVersion): Promise<void> {
  const d = await db();
  await tx(d, "versions", "readwrite", (s) => s.put(version));
  // Auto-prune: keep only the most recent N versions per chapter.
  const all = await listVersions(version.bookId, version.chapterId);
  if (all.length > VERSIONS_PER_CHAPTER_CAP) {
    const toRemove = all.slice(0, all.length - VERSIONS_PER_CHAPTER_CAP);
    const d2 = await db();
    await new Promise<void>((resolve, reject) => {
      const t = d2.transaction("versions", "readwrite");
      const s = t.objectStore("versions");
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      for (const v of toRemove) s.delete(v.id);
    });
  }
  notifyDataChanged("versions");
}

export async function listVersions(
  bookId: string,
  chapterId: string,
): Promise<TranslationVersion[]> {
  const d = await db();
  const all = await tx<TranslationVersion[]>(d, "versions", "readonly", (s) => s.getAll());
  return all
    .filter((v) => v.bookId === bookId && v.chapterId === chapterId)
    .sort((a, b) => a.savedAt - b.savedAt);
}

export async function deleteVersion(id: string): Promise<void> {
  const d = await db();
  await tx(d, "versions", "readwrite", (s) => s.delete(id));
  notifyDataChanged("versions");
}

export async function clearVersions(bookId: string, chapterId: string): Promise<void> {
  const versions = await listVersions(bookId, chapterId);
  await Promise.all(versions.map((v) => deleteVersion(v.id)));
}

// ── Glossary ─────────────────────────────────────────────────────────────

export async function putGlossaryEntry(entry: GlossaryEntry): Promise<void> {
  const d = await db();
  await tx(d, "glossary", "readwrite", (s) => s.put(entry));
  notifyDataChanged("glossary");
}

// Save several entries in one transaction and notify listeners once.
export async function putGlossaryEntries(entries: GlossaryEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const d = await db();
  await new Promise<void>((resolve, reject) => {
    const t = d.transaction("glossary", "readwrite");
    const s = t.objectStore("glossary");
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    for (const entry of entries) s.put(entry);
  });
  notifyDataChanged("glossary");
}

export async function listGlossaryEntries(
  bookId: string,
): Promise<GlossaryEntry[]> {
  const d = await db();
  const all = await tx<GlossaryEntry[]>(
    d,
    "glossary",
    "readonly",
    (s) => s.getAll(),
  );
  const bookEntries = all
    .filter((e) => e.bookId === bookId)
    .sort((a, b) => a.createdAt - b.createdAt);

  // Book-specific entries override built-in reference terms with the same
  // source text, so the AI never gets two different approved translations.
  const bookTerms = new Set(bookEntries.map((e) => e.term.trim().toLowerCase()));

  // Merge built-in reference glossary (Chinese wuxia/xianxia & Korean terms).
  // Reference entries use bookId="ref:global" and synthetic IDs so they never
  // collide with user-created entries. They are read-only and always available.
  const refEntries: GlossaryEntry[] = REFERENCE_GLOSSARY.map((r, i) => ({
    id: `ref:global:${i}`,
    bookId: "ref:global",
    term: r.term,
    translation: r.translation,
    category: r.category,
    gender: r.gender,
    notes: r.notes,
    createdAt: 0,
    updatedAt: 0,
  })).filter((r) => !bookTerms.has(r.term.trim().toLowerCase()));

  // Book entries come first so the user's own glossary is easy to find.
  return [...bookEntries, ...refEntries];
}

export async function deleteGlossaryEntry(id: string): Promise<void> {
  const d = await db();
  await tx(d, "glossary", "readwrite", (s) => s.delete(id));
  notifyDataChanged("glossary");
}

export async function appendLog(log: ApiCallLog): Promise<void> {
  const d = await db();
  await tx(d, "logs", "readwrite", (s) => s.put(log));
  await trimLogs(d);
}

const LOG_CAP = 500;

async function trimLogs(d: IDBDatabase): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const t = d.transaction("logs", "readwrite");
    const s = t.objectStore("logs");
    const all: ApiCallLog[] = [];
    const req = s.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        all.push(cursor.value as ApiCallLog);
        cursor.continue();
      } else {
        if (all.length <= LOG_CAP) return;
        all.sort((a, b) => b.at - a.at);
        const toRemove = all.slice(LOG_CAP);
        for (const e of toRemove) s.delete(e.id);
      }
    };
    req.onerror = () => reject(req.error);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export async function listLogs(): Promise<ApiCallLog[]> {
  const d = await db();
  const all = await tx<ApiCallLog[]>(d, "logs", "readonly", (s) => s.getAll());
  return all.sort((a, b) => b.at - a.at);
}

// ── Provider status snapshot ─────────────────────────────────────────────

export async function saveProviderStatus(
  status: ProviderStatus[],
): Promise<void> {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(
    "raynets.provider-status.v1",
    JSON.stringify(status),
  );
}

export function loadProviderStatus(): ProviderStatus[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem("raynets.provider-status.v1");
    return raw ? (JSON.parse(raw) as ProviderStatus[]) : [];
  } catch {
    return [];
  }
}

// ── Backup / Restore ─────────────────────────────────────────────────────

export interface StudioBackup {
  version: 1;
  exportedAt: number;
  // True only for the private cloud copy: providers then carry real API keys.
  // Manual backups and older cloud copies leave keys out or mark them "[REDACTED]".
  apiKeysIncluded?: boolean;
  books: Book[];
  chapters: Chapter[];
  translations: ChapterTranslation[];
  glossary: GlossaryEntry[];
  characters: Character[];
  versions: TranslationVersion[];
  settings: StudioSettings;
  providerStatus: ProviderStatus[];
}

// True when this browser holds at least one engine API key. Cloud sync uses
// this to add keys to older cloud copies that left them out.
export function hasSavedApiKeys(): boolean {
  return loadSettings().providers.some((p) => getApiKeys(p).length > 0);
}

// True when a cloud snapshot carries real API keys. Older cloud copies redact
// keys, so they do not count as data to pull into a fresh browser.
export function backupHasApiKeys(backup: StudioBackup): boolean {
  if (backup.apiKeysIncluded !== true) return false;
  const providers = backup.settings?.providers;
  if (!Array.isArray(providers)) return false;
  return providers.some((p) => getApiKeys(p).length > 0);
}

export async function buildBackup(
  options: { includeApiKeys?: boolean } = {},
): Promise<StudioBackup> {
  const d = await db();
  const [books, chapters, translations, glossary, characters, versions] = await Promise.all([
    tx<Book[]>(d, "books", "readonly", (s) => s.getAll()),
    tx<Chapter[]>(d, "chapters", "readonly", (s) => s.getAll()),
    tx<ChapterTranslation[]>(d, "translations", "readonly", (s) => s.getAll()),
    tx<GlossaryEntry[]>(d, "glossary", "readonly", (s) => s.getAll()),
    tx<Character[]>(d, "characters", "readonly", (s) => s.getAll()),
    tx<TranslationVersion[]>(d, "versions", "readonly", (s) => s.getAll()),
  ]);
  // Only include user-created glossary entries — exclude the built-in
  // reference glossary (bookId === "ref:global") since those are hardcoded.
  const userGlossary = glossary.filter((e) => e.bookId !== "ref:global");
  // Manual JSON backups redact API keys so downloaded files never hold
  // credentials. Signed-in cloud sync passes `includeApiKeys` to save the
  // real keys in the user's private Supabase bucket.
  const includeApiKeys = options.includeApiKeys === true;
  const safe = loadSettings();
  if (!includeApiKeys) {
    safe.providers = safe.providers.map((p) => ({
      ...p,
      apiKey: p.apiKey ? "[REDACTED]" : "",
      apiKeys: p.apiKeys ? p.apiKeys.map(() => "[REDACTED]") : undefined,
    }));
  }
  return {
    version: 1,
    exportedAt: Date.now(),
    apiKeysIncluded: includeApiKeys || undefined,
    books,
    chapters,
    translations,
    glossary: userGlossary,
    characters,
    versions,
    settings: safe,
    providerStatus: loadProviderStatus(),
  };
}

export async function restoreBackup(
  backup: StudioBackup,
  options: { silent?: boolean } = {},
): Promise<void> {
  const silent = options.silent === true;
  if (silent) suppressDataChangeNotifications++;
  try {
    const d = await db();
    await new Promise<void>((resolve, reject) => {
      const t = d.transaction(["books", "chapters", "translations", "glossary", "characters", "versions"], "readwrite");
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      const bs = t.objectStore("books");
      const cs = t.objectStore("chapters");
      const ts = t.objectStore("translations");
      const gs = t.objectStore("glossary");
      const chs = t.objectStore("characters");
      const vs = t.objectStore("versions");
      bs.clear();
      cs.clear();
      ts.clear();
      gs.clear();
      chs.clear();
      vs.clear();
      for (const b of backup.books) bs.put(b);
      for (const c of backup.chapters) cs.put(c);
      for (const tr of backup.translations) ts.put(tr);
      for (const g of backup.glossary ?? []) gs.put(g);
      for (const ch of backup.characters ?? []) chs.put(ch);
      for (const v of backup.versions ?? []) vs.put(v);
    });
    // Old cache entries must not mask restored edits.
    await clearTranslationCache();
    // Manual backups and older cloud copies redact API keys as "[REDACTED]"
    // or leave them out. Keep the keys already saved in this browser for
    // those. Cloud copies marked `apiKeysIncluded` carry the real keys, so
    // apply them exactly, including keys the user cleared.
    const REDACTED = "[REDACTED]";
    const keysIncluded = backup.apiKeysIncluded === true;
    const previous = loadSettings();
    const savedProviders = Array.isArray(backup.settings.providers)
      ? backup.settings.providers
      : [];
    const cleanProviders = defaultProviders().map((base) => {
      const saved = savedProviders.find((p) => p && p.id === base.id);
      const local = previous.providers.find((p) => p.id === base.id);
      if (!saved) return local ?? base;
      if (keysIncluded) {
        const savedKey = typeof saved.apiKey === "string" ? saved.apiKey : "";
        const savedExtra = Array.isArray(saved.apiKeys)
          ? saved.apiKeys.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
          : [];
        return {
          ...base,
          ...saved,
          id: base.id,
          apiKey: savedKey,
          apiKeys: savedExtra.length > 0 ? savedExtra : undefined,
        };
      }
      const savedKey = saved.apiKey && saved.apiKey !== REDACTED ? saved.apiKey : "";
      const savedExtra = Array.isArray(saved.apiKeys)
        ? saved.apiKeys.filter((k): k is string => !!k && k !== REDACTED)
        : [];
      const localExtra = local?.apiKeys?.filter(Boolean) ?? [];
      return {
        ...base,
        ...saved,
        id: base.id,
        apiKey: savedKey || local?.apiKey || "",
        apiKeys: savedExtra.length > 0 ? savedExtra : localExtra.length > 0 ? localExtra : undefined,
      };
    });
    saveSettings({ ...backup.settings, providers: cleanProviders });
    saveProviderStatus(backup.providerStatus ?? []);
  } finally {
    if (silent) suppressDataChangeNotifications--;
  }
  if (!silent) notifyDataChanged("books");
}

// ── Tiny types used only here ───────────────────────────────────────────
type IDBCursorWithValue = IDBCursor & { value: any };
