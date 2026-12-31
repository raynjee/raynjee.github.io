// Supabase cloud sync — email sign-in plus a private per-user backup file.
//
// The backup lives in Supabase Storage at "<user-id>/raynets-backup.json" in a
// private bucket ("raynets-sync"). The setup SQL in the Cloud sync panel makes
// each signed-in account able to read and write only its own folder.
//
// Sync rules:
//   - Each snapshot is the full StudioBackup plus a revision number.
//   - Local edits mark the browser dirty and upload a new revision after a
//     short debounce.
//   - The browser polls storage metadata and downloads only when the remote
//     object changed. A clean browser loads the new copy on connect or after
//     the user clicks Load. If both this browser and the cloud changed, the
//     user picks which copy to keep instead of silently overwriting data.

import type { Session, SupabaseClient, User } from "@supabase/supabase-js";
import { toast } from "sonner";
import {
  backupHasApiKeys,
  buildBackup,
  hasLocalData,
  hasSavedApiKeys,
  onDataChanged,
  restoreBackup,
} from "./db";
import type { StudioBackup } from "./db";
import { uid } from "./util";

const CONFIG_KEY = "raynets.supabase.config.v1";
const STATE_PREFIX = "raynets.cloud-state.v2.";
const DEVICE_KEY = "raynets.cloud-device.v1";
const DIRTY_KEY = "raynets.cloud-dirty.v1";
const BUCKET = "raynets-sync";
const FILE_NAME = "raynets-backup.json";
const POLL_MS = 20_000;
const PUSH_DEBOUNCE_MS = 2_500;
const UPDATE_TOAST_ID = "raynets-cloud-update";

const CONFLICT_MESSAGE =
  "Both this browser and the cloud have changes. Choose which copy to keep.";
const UPDATE_MESSAGE = "A newer copy is in the cloud.";
const OFFLINE_MESSAGE =
  "You are offline. Changes stay in this browser and upload when you reconnect.";
const SIGNUP_DISABLED_MESSAGE =
  "New sign-ups are turned off for this project. Sign in with an existing account.";

export type CloudConfigSource = "env" | "app";

export interface CloudConfig {
  url: string;
  key: string;
  source: CloudConfigSource;
}

export type CloudPhase =
  | "idle"
  | "syncing"
  | "synced"
  | "error"
  | "conflict"
  | "update-available"
  | "offline";

export type CloudSignupStatus = "pending" | "enabled" | "disabled" | "unknown";

export interface CloudSyncView {
  configured: boolean;
  configSource: CloudConfigSource | null;
  authLoading: boolean;
  // "pending" until the project's sign-up setting is checked; "unknown" if the check failed.
  signupStatus: CloudSignupStatus;
  signedIn: boolean;
  email: string | null;
  phase: CloudPhase;
  message: string | null;
  needsStorageSetup: boolean;
  lastSyncedAt: number | null;
  conflict: boolean;
  updateAvailable: boolean;
  hasPendingChanges: boolean;
  offline: boolean;
  busy: boolean;
}

export type CloudResultStatus =
  | "synced"
  | "pushed"
  | "pulled"
  | "update-available"
  | "conflict"
  | "noop"
  | "error";

export interface CloudActionResult {
  ok: boolean;
  status?: CloudResultStatus;
  message: string;
  needsConfirmation?: boolean;
}

interface CloudSnapshot {
  version: 1;
  revision: number;
  updatedAt: number;
  deviceId: string;
  backup: StudioBackup;
}

interface UserSyncState {
  remoteRevision: number;
  remoteUpdatedAt: number;
  remoteStamp: string | null;
  lastSyncedAt: number | null;
  pendingChangeAt: number | null;
  conflictRemoteRevision: number | null;
}

interface RemoteMeta {
  stamp: string;
  size: number | null;
}

interface RemoteSnapshot {
  snapshot: CloudSnapshot;
  stamp: string;
}

type SyncReason = "connect" | "poll" | "manual" | "push";

// ── Local storage helpers ────────────────────────────────────────────────

function safeGet(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // A full or blocked localStorage must not break sync calls.
  }
}

function safeRemove(key: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function defaultUserState(): UserSyncState {
  return {
    remoteRevision: 0,
    remoteUpdatedAt: 0,
    remoteStamp: null,
    lastSyncedAt: null,
    pendingChangeAt: null,
    conflictRemoteRevision: null,
  };
}

function stateKey(userId: string): string {
  return `${STATE_PREFIX}${userId}`;
}

function loadUserState(userId: string): UserSyncState {
  const raw = safeGet(stateKey(userId));
  if (!raw) return defaultUserState();
  try {
    const parsed = JSON.parse(raw) as Partial<UserSyncState>;
    const numberOr = (value: unknown, fallback: number | null) =>
      typeof value === "number" && Number.isFinite(value) ? value : fallback;
    return {
      remoteRevision: Math.max(0, Math.floor(numberOr(parsed.remoteRevision, 0) ?? 0)),
      remoteUpdatedAt: numberOr(parsed.remoteUpdatedAt, 0) ?? 0,
      remoteStamp: typeof parsed.remoteStamp === "string" ? parsed.remoteStamp : null,
      lastSyncedAt: numberOr(parsed.lastSyncedAt, null),
      pendingChangeAt: numberOr(parsed.pendingChangeAt, null),
      conflictRemoteRevision: numberOr(parsed.conflictRemoteRevision, null),
    };
  } catch {
    return defaultUserState();
  }
}

function readDirtyAt(): number | null {
  const raw = safeGet(DIRTY_KEY);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function getDeviceId(): string {
  const existing = safeGet(DEVICE_KEY);
  if (existing) return existing;
  const id = uid("device");
  safeSet(DEVICE_KEY, id);
  return id;
}

// ── Project URL / key validation ─────────────────────────────────────────

type ConfigValidation =
  | { ok: true; url: string; key: string; message: string }
  | { ok: false; message: string };

function validateKey(key: string): string | null {
  if (!key) return "Enter the Publishable key (or anon public key).";
  if (key.startsWith("sb_secret_") || key.startsWith("sb_service_role")) {
    return "Use the Publishable key (or anon public key), not the secret key.";
  }
  if (key.length < 20) {
    return "That key looks too short. Copy the full Publishable key (or anon public key).";
  }
  if (key.startsWith("eyJ")) {
    try {
      const payloadPart = key.split(".")[1];
      if (payloadPart) {
        const padded = payloadPart
          .replace(/-/g, "+")
          .replace(/_/g, "/")
          .padEnd(Math.ceil(payloadPart.length / 4) * 4, "=");
        const payload = JSON.parse(atob(padded)) as { role?: string };
        if (payload.role === "service_role" || payload.role === "supabase_admin") {
          return "That is a secret key. Use the Publishable key (or anon public key) instead.";
        }
      }
    } catch {
      // Not a JWT we can decode; continue with the length check.
    }
  }
  return null;
}

function validateCloudConfig(rawUrl: string, rawKey: string): ConfigValidation {
  const urlInput = rawUrl.trim();
  const key = rawKey.trim();
  if (!urlInput) return { ok: false, message: "Enter your Supabase Project URL." };
  let parsed: URL;
  try {
    parsed = new URL(urlInput);
  } catch {
    return {
      ok: false,
      message: "Use the Project URL from Supabase. It looks like https://xxxxx.supabase.co.",
    };
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === "localhost" || host === "127.0.0.1";
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || (!host.endsWith(".supabase.co") && !isLocal)) {
    return {
      ok: false,
      message: "Use the Project URL from Supabase. It looks like https://xxxxx.supabase.co.",
    };
  }
  const keyError = validateKey(key);
  if (keyError) return { ok: false, message: keyError };
  return { ok: true, url: parsed.origin, key, message: "" };
}

function readEnvConfig(): CloudConfig | null {
  const url = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim();
  const key = (
    (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined) ??
    (import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined)
  )?.trim();
  if (!url || !key) return null;
  const validation = validateCloudConfig(url, key);
  if (!validation.ok) {
    console.warn("cloud-sync: invalid Supabase environment config:", validation.message);
    return null;
  }
  return { url: validation.url, key: validation.key, source: "env" };
}

function readStoredConfig(): CloudConfig | null {
  const raw = safeGet(CONFIG_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { url?: unknown; key?: unknown };
    if (typeof parsed.url !== "string" || typeof parsed.key !== "string") return null;
    const validation = validateCloudConfig(parsed.url, parsed.key);
    if (!validation.ok) return null;
    return { url: validation.url, key: validation.key, source: "app" };
  } catch {
    return null;
  }
}

function getCloudConfig(): CloudConfig | null {
  return readEnvConfig() ?? readStoredConfig();
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// ── Engine state ─────────────────────────────────────────────────────────

let started = false;
let generation = 0;
let activeConfig: CloudConfig | null = null;
let client: SupabaseClient | null = null;
let authUnsub: (() => void) | null = null;
let currentUser: User | null = null;
let initializedUserId: string | null = null;
let currentState: UserSyncState = defaultUserState();
let authLoading = false;
let signupStatus: CloudSignupStatus = "pending";
let phase: CloudPhase = "idle";
let message: string | null = null;
let needsStorageSetup = false;
let pendingAvailableRevision: number | null = null;
let lastAnnouncedRevision = 0;
let offline = typeof navigator !== "undefined" ? !navigator.onLine : false;
let reloadScheduled = false;
let pushTimer: number | null = null;
let pollTimer: number | null = null;
let lastAutoCheckAt = 0;
let localDirtySeq = 0;
let suppressLocalDirty = false;
let syncQueue: Promise<unknown> = Promise.resolve();
let viewCache: CloudSyncView | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  viewCache = null;
  for (const listener of listeners) listener();
}

export function subscribeCloudSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCloudSyncView(): CloudSyncView {
  if (viewCache) return viewCache;
  const config = activeConfig ?? getCloudConfig();
  viewCache = {
    configured: !!config,
    configSource: config?.source ?? null,
    authLoading,
    signupStatus,
    signedIn: !!currentUser,
    email: currentUser?.email ?? null,
    phase,
    message,
    needsStorageSetup,
    lastSyncedAt: currentState.lastSyncedAt,
    conflict: phase === "conflict" || currentState.conflictRemoteRevision != null,
    updateAvailable: phase === "update-available",
    hasPendingChanges: currentState.pendingChangeAt != null || readDirtyAt() != null,
    offline,
    busy: phase === "syncing",
  };
  return viewCache;
}

function persistState(): void {
  if (!currentUser) return;
  safeSet(stateKey(currentUser.id), JSON.stringify(currentState));
}

function setPhase(next: CloudPhase, nextMessage: string | null = null): void {
  phase = next;
  message = nextMessage;
  emit();
}

function markSynced(): void {
  phase = "synced";
  message = null;
  needsStorageSetup = false;
  emit();
}

function stopTimers(): void {
  if (typeof window === "undefined") return;
  if (pushTimer !== null) {
    window.clearTimeout(pushTimer);
    pushTimer = null;
  }
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

function scheduleReload(): void {
  if (typeof window === "undefined" || reloadScheduled) return;
  reloadScheduled = true;
  window.setTimeout(() => window.location.reload(), 350);
}

function schedulePush(): void {
  if (typeof window === "undefined") return;
  if (pushTimer !== null) window.clearTimeout(pushTimer);
  pushTimer = window.setTimeout(() => {
    pushTimer = null;
    if (currentUser) void runSync("push");
  }, PUSH_DEBOUNCE_MS);
}

function startPollTimer(): void {
  if (typeof window === "undefined") return;
  if (pollTimer !== null) window.clearInterval(pollTimer);
  pollTimer = window.setInterval(() => {
    if (!currentUser) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void runSync("poll");
  }, POLL_MS);
}

function dismissUpdateToast(): void {
  try {
    toast.dismiss(UPDATE_TOAST_ID);
  } catch {
    // best effort
  }
}

function announceUpdate(revision: number): void {
  if (revision === lastAnnouncedRevision) return;
  lastAnnouncedRevision = revision;
  try {
    toast("New cloud changes are ready.", {
      id: UPDATE_TOAST_ID,
      description: "Load them to refresh this browser.",
      action: {
        label: "Load",
        onClick: () => {
          void cloudLoadUpdate();
        },
      },
    });
  } catch {
    // A toast failure must not block syncing.
  }
}

// ── Local change tracking ────────────────────────────────────────────────

function handleLocalDataChange(): void {
  if (suppressLocalDirty) return;
  localDirtySeq++;
  const now = Date.now();
  safeSet(DIRTY_KEY, String(now));
  if (!currentUser) return;

  if (currentState.conflictRemoteRevision != null) {
    currentState.pendingChangeAt = currentState.pendingChangeAt ?? now;
    persistState();
    emit();
    return;
  }

  if (phase === "update-available") {
    const remoteRevision =
      pendingAvailableRevision ?? Math.max(currentState.remoteRevision + 1, 1);
    currentState.pendingChangeAt = now;
    currentState.conflictRemoteRevision = Math.max(
      remoteRevision,
      currentState.remoteRevision + 1,
    );
    pendingAvailableRevision = null;
    dismissUpdateToast();
    persistState();
    setPhase("conflict", CONFLICT_MESSAGE);
    return;
  }

  currentState.pendingChangeAt = now;
  persistState();
  emit();
  schedulePush();
}

// ── Remote storage helpers ───────────────────────────────────────────────

function storagePath(userId: string): string {
  return `${userId}/${FILE_NAME}`;
}

function dataError(text: string): Error {
  const error = new Error(text);
  error.name = "CloudDataError";
  return error;
}

function isMissingObjectError(error: unknown): boolean {
  const e = error as {
    status?: number;
    statusCode?: string;
    code?: string;
    message?: string;
    error?: string;
  } | null;
  const code = String(e?.code ?? e?.statusCode ?? e?.error ?? "").toLowerCase();
  const msg = String(e?.message ?? "").toLowerCase();
  if (code.includes("nosuchbucket") || msg.includes("bucket not found")) return false;
  if (code.includes("nosuchkey") || msg.includes("object not found") || msg.includes("key not found")) {
    return true;
  }
  if (e?.status === 404) return !msg.includes("bucket");
  return false;
}

async function fetchRemoteMeta(
  syncClient: SupabaseClient,
  userId: string,
): Promise<RemoteMeta | null> {
  const { data, error } = await syncClient.storage.from(BUCKET).list(userId, { limit: 50 });
  if (error) throw error;
  const file = (data ?? []).find((f) => f.name === FILE_NAME && f.id !== null);
  if (!file) return null;
  const stamp =
    file.updated_at ??
    file.metadata?.lastModified ??
    file.id ??
    String(file.metadata?.size ?? 0);
  return { stamp, size: file.metadata?.size ?? null };
}

function validateSnapshot(value: unknown): CloudSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<CloudSnapshot>;
  if (v.version !== 1) return null;
  if (typeof v.revision !== "number" || !Number.isFinite(v.revision) || v.revision < 1) {
    return null;
  }
  if (typeof v.updatedAt !== "number" || !Number.isFinite(v.updatedAt)) return null;
  if (typeof v.deviceId !== "string") return null;
  const b = v.backup as Partial<StudioBackup> | undefined;
  if (!b || typeof b !== "object") return null;
  if (b.version !== 1) return null;
  if (!Array.isArray(b.books) || !Array.isArray(b.chapters) || !Array.isArray(b.translations)) {
    return null;
  }
  if (!b.settings || typeof b.settings !== "object") return null;
  return v as CloudSnapshot;
}

async function fetchRemoteSnapshot(
  syncClient: SupabaseClient,
  userId: string,
): Promise<RemoteSnapshot | null> {
  const { data: blob, error } = await syncClient.storage
    .from(BUCKET)
    .download(storagePath(userId), {}, { cache: "no-store" });
  if (error) {
    if (isMissingObjectError(error)) return null;
    throw error;
  }
  if (!blob) return null;
  const text = await blob.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw dataError(
      "The cloud copy is not valid JSON. Upload this browser's copy to repair it.",
    );
  }
  const snapshot = validateSnapshot(parsed);
  if (!snapshot) {
    throw dataError(
      "The cloud copy has an unknown format. Upload this browser's copy to repair it.",
    );
  }
  const meta = await fetchRemoteMeta(syncClient, userId);
  return {
    snapshot,
    stamp: meta?.stamp ?? `${snapshot.updatedAt}:${snapshot.revision}`,
  };
}

function snapshotHasData(backup: StudioBackup): boolean {
  return (
    (backup.books?.length ?? 0) > 0 ||
    (backup.chapters?.length ?? 0) > 0 ||
    (backup.translations?.length ?? 0) > 0 ||
    (backup.glossary?.length ?? 0) > 0 ||
    (backup.characters?.length ?? 0) > 0 ||
    backupHasApiKeys(backup)
  );
}

function classifyCloudError(err: unknown): { message: string; needsSetup: boolean } {
  if (err instanceof Error && err.name === "CloudDataError") {
    return { message: err.message, needsSetup: false };
  }
  const e = err as {
    message?: string;
    status?: number;
    statusCode?: string;
    code?: string;
    error?: string;
  } | null;
  const raw = e?.message ?? (typeof err === "string" ? err : "");
  const lower = raw.toLowerCase();
  const code = String(e?.code ?? e?.statusCode ?? e?.error ?? "").toLowerCase();
  const status = typeof e?.status === "number" ? e.status : undefined;
  if (
    code.includes("nosuchbucket") ||
    lower.includes("bucket not found") ||
    lower.includes("bucket does not exist")
  ) {
    return {
      message: "Cloud storage is not ready. Run the setup SQL in Supabase, then click Sync now.",
      needsSetup: true,
    };
  }
  if (
    lower.includes("row-level security") ||
    lower.includes("accessdenied") ||
    lower.includes("not authorized") ||
    lower.includes("permission") ||
    status === 403
  ) {
    return {
      message: "Supabase refused the request. Run the setup SQL again, then click Sync now.",
      needsSetup: true,
    };
  }
  if (
    status === 401 ||
    lower.includes("invalid jwt") ||
    lower.includes("jwt expired") ||
    lower.includes("not authenticated")
  ) {
    return { message: "Your sign-in expired. Sign out and sign in again.", needsSetup: false };
  }
  if (
    err instanceof TypeError ||
    lower.includes("failed to fetch") ||
    lower.includes("networkerror") ||
    lower.includes("load failed") ||
    lower.includes("network request failed")
  ) {
    return {
      message: "Cannot reach Supabase. Check your internet connection and try again.",
      needsSetup: false,
    };
  }
  return { message: raw || "Sync failed. Try again.", needsSetup: false };
}

function handleSyncError(err: unknown): CloudActionResult {
  const info = classifyCloudError(err);
  needsStorageSetup = info.needsSetup;
  setPhase("error", info.message);
  return { ok: false, status: "error", message: info.message };
}

function mapAuthError(raw: string): string {
  const m = (raw || "").toLowerCase();
  if (m.includes("invalid login credentials")) return "Wrong email or password.";
  if (m.includes("email not confirmed")) {
    return "Confirm your email first. Open the link in your inbox, then sign in here.";
  }
  if (m.includes("user already registered") || m.includes("already been registered")) {
    return "This email already has an account. Sign in instead.";
  }
  if (m.includes("password should be") || (m.includes("password") && m.includes("6"))) {
    return "Use a password with at least 6 characters.";
  }
  if (m.includes("signups not allowed") || m.includes("signup is disabled")) {
    return SIGNUP_DISABLED_MESSAGE;
  }
  if (m.includes("rate limit") || m.includes("too many")) {
    return "Too many tries. Wait a minute and try again.";
  }
  if (m.includes("invalid email")) return "Enter a valid email address.";
  if (m.includes("failed to fetch") || m.includes("network")) {
    return "Cannot reach Supabase. Check your internet connection.";
  }
  return raw || "Sign-in failed. Try again.";
}

// ── Sync operations (serialized) ─────────────────────────────────────────

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = syncQueue.then(task, task);
  syncQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function runSync(reason: SyncReason): Promise<CloudActionResult> {
  return enqueue(() => doSync(reason));
}

async function enterConflict(
  remoteRevision: number,
  stamp: string | null,
  updatedAt: number,
): Promise<CloudActionResult> {
  currentState.pendingChangeAt =
    currentState.pendingChangeAt ?? readDirtyAt() ?? Date.now();
  currentState.conflictRemoteRevision = remoteRevision;
  currentState.remoteStamp = stamp;
  currentState.remoteUpdatedAt = updatedAt;
  persistState();
  pendingAvailableRevision = null;
  dismissUpdateToast();
  setPhase("conflict", CONFLICT_MESSAGE);
  return { ok: false, status: "conflict", message: CONFLICT_MESSAGE };
}

async function pushSnapshot(
  syncClient: SupabaseClient,
  userId: string,
  baseRevision: number,
): Promise<CloudActionResult> {
  const seqBefore = localDirtySeq;
  const dirtyAtBefore = readDirtyAt();
  // The cloud copy is private to the signed-in user, so it keeps API keys.
  const backup = await buildBackup({ includeApiKeys: true });
  const revision = Math.max(currentState.remoteRevision, baseRevision, 0) + 1;
  const snapshot: CloudSnapshot = {
    version: 1,
    revision,
    updatedAt: Date.now(),
    deviceId: getDeviceId(),
    backup,
  };
  setPhase("syncing", null);
  const { error } = await syncClient.storage.from(BUCKET).upload(
    storagePath(userId),
    JSON.stringify(snapshot),
    {
      upsert: true,
      contentType: "application/json",
      cacheControl: "0",
    },
  );
  if (error) return handleSyncError(error);
  if (client !== syncClient || currentUser?.id !== userId) {
    return { ok: true, status: "noop", message: "Sync stopped." };
  }

  let stamp: string | null = null;
  try {
    const meta = await fetchRemoteMeta(syncClient, userId);
    stamp = meta?.stamp ?? null;
  } catch {
    // The upload succeeded; the next poll can learn the stamp again.
  }
  if (client !== syncClient || currentUser?.id !== userId) {
    return { ok: true, status: "noop", message: "Sync stopped." };
  }

  currentState.remoteRevision = revision;
  currentState.remoteUpdatedAt = snapshot.updatedAt;
  currentState.remoteStamp = stamp;
  currentState.lastSyncedAt = Date.now();
  currentState.conflictRemoteRevision = null;
  const noNewLocal = localDirtySeq === seqBefore && readDirtyAt() === dirtyAtBefore;
  if (noNewLocal) {
    currentState.pendingChangeAt = null;
    safeRemove(DIRTY_KEY);
  }
  persistState();
  pendingAvailableRevision = null;
  needsStorageSetup = false;
  markSynced();
  if (!noNewLocal) schedulePush();
  return {
    ok: true,
    status: "pushed",
    message: dirtyAtBefore != null ? "Cloud copy updated." : "Cloud copy created.",
  };
}

async function applyRemote(
  remote: RemoteSnapshot,
  force: boolean,
): Promise<CloudActionResult> {
  if (!client || !currentUser) {
    return { ok: false, status: "error", message: "Sign in to sync." };
  }
  if (
    !force &&
    (currentState.pendingChangeAt != null || readDirtyAt() != null)
  ) {
    return await enterConflict(
      remote.snapshot.revision,
      remote.stamp,
      remote.snapshot.updatedAt,
    );
  }
  const syncClient = client;
  const userId = currentUser.id;
  suppressLocalDirty = true;
  try {
    await restoreBackup(remote.snapshot.backup, { silent: true });
  } finally {
    suppressLocalDirty = false;
  }
  if (client !== syncClient || currentUser?.id !== userId) {
    return { ok: true, status: "noop", message: "Sync stopped." };
  }
  currentState.remoteRevision = remote.snapshot.revision;
  currentState.remoteUpdatedAt = remote.snapshot.updatedAt;
  currentState.remoteStamp = remote.stamp;
  currentState.lastSyncedAt = Date.now();
  currentState.pendingChangeAt = null;
  currentState.conflictRemoteRevision = null;
  persistState();
  safeRemove(DIRTY_KEY);
  pendingAvailableRevision = null;
  needsStorageSetup = false;
  markSynced();
  dismissUpdateToast();
  scheduleReload();
  return { ok: true, status: "pulled", message: "Cloud data loaded." };
}

async function doSync(reason: SyncReason): Promise<CloudActionResult> {
  if (!client || !currentUser) {
    return { ok: false, status: "error", message: "Sign in to sync." };
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    offline = true;
    if (phase !== "conflict") setPhase("offline", OFFLINE_MESSAGE);
    return { ok: false, status: "error", message: OFFLINE_MESSAGE };
  }
  offline = false;
  if (currentState.conflictRemoteRevision != null) {
    setPhase("conflict", CONFLICT_MESSAGE);
    return { ok: false, status: "conflict", message: CONFLICT_MESSAGE };
  }

  const dirtyAt = readDirtyAt();
  if (dirtyAt && currentState.pendingChangeAt == null) {
    currentState.pendingChangeAt = dirtyAt;
    persistState();
  }

  const syncClient = client;
  const userId = currentUser.id;
  try {
    setPhase("syncing", null);
    const meta = await fetchRemoteMeta(syncClient, userId);
    if (client !== syncClient || currentUser?.id !== userId) {
      return { ok: true, status: "noop", message: "Sync stopped." };
    }
    needsStorageSetup = false;
    if (!meta) {
      return await pushSnapshot(syncClient, userId, 0);
    }

    const knownStamp = currentState.remoteStamp;
    const isDirty = currentState.pendingChangeAt != null || readDirtyAt() != null;
    const needFetch =
      reason === "manual" ||
      reason === "connect" ||
      knownStamp === null ||
      knownStamp !== meta.stamp ||
      currentState.remoteRevision <= 0;
    if (!needFetch) {
      if (isDirty) return await pushSnapshot(syncClient, userId, 0);
      if (phase === "update-available" || pendingAvailableRevision != null) {
        phase = "update-available";
        message = UPDATE_MESSAGE;
        emit();
        return { ok: true, status: "update-available", message: UPDATE_MESSAGE };
      }
      markSynced();
      return { ok: true, status: "noop", message: "Already up to date." };
    }

    const remote = await fetchRemoteSnapshot(syncClient, userId);
    if (!remote) {
      currentState.remoteStamp = null;
      persistState();
      return await pushSnapshot(syncClient, userId, 0);
    }
    if (client !== syncClient || currentUser?.id !== userId) {
      return { ok: true, status: "noop", message: "Sync stopped." };
    }
    const remoteSnapshot = remote.snapshot;
    const dirtyNow = currentState.pendingChangeAt != null || readDirtyAt() != null;

    if (remoteSnapshot.revision === currentState.remoteRevision) {
      currentState.remoteUpdatedAt = remoteSnapshot.updatedAt;
      currentState.remoteStamp = remote.stamp;
      persistState();
      if (dirtyNow) return await pushSnapshot(syncClient, userId, 0);
      if (!remoteSnapshot.backup.apiKeysIncluded && hasSavedApiKeys()) {
        // Older cloud copies left API keys out. Save this browser's keys now
        // that the user is signed in.
        return await pushSnapshot(syncClient, userId, remoteSnapshot.revision);
      }
      pendingAvailableRevision = null;
      markSynced();
      return { ok: true, status: "noop", message: "Already up to date." };
    }

    if (remoteSnapshot.revision > currentState.remoteRevision) {
      if (dirtyNow) {
        return await enterConflict(
          remoteSnapshot.revision,
          remote.stamp,
          remoteSnapshot.updatedAt,
        );
      }

      if (currentState.remoteRevision === 0) {
        const remoteHasData = snapshotHasData(remoteSnapshot.backup);
        const localHas = await hasLocalData();
        if (localHas && remoteHasData) {
          return await enterConflict(
            remoteSnapshot.revision,
            remote.stamp,
            remoteSnapshot.updatedAt,
          );
        }
        if (localHas && !remoteHasData) {
          return await pushSnapshot(syncClient, userId, remoteSnapshot.revision);
        }
        if (!localHas && !remoteHasData) {
          currentState.remoteRevision = remoteSnapshot.revision;
          currentState.remoteUpdatedAt = remoteSnapshot.updatedAt;
          currentState.remoteStamp = remote.stamp;
          currentState.lastSyncedAt = Date.now();
          currentState.pendingChangeAt = null;
          currentState.conflictRemoteRevision = null;
          persistState();
          safeRemove(DIRTY_KEY);
          pendingAvailableRevision = null;
          markSynced();
          return { ok: true, status: "noop", message: "Already up to date." };
        }
      }

      if (reason === "manual" || reason === "connect") {
        return await applyRemote(remote, false);
      }

      currentState.remoteStamp = remote.stamp;
      currentState.remoteUpdatedAt = remoteSnapshot.updatedAt;
      persistState();
      pendingAvailableRevision = remoteSnapshot.revision;
      phase = "update-available";
      message = UPDATE_MESSAGE;
      emit();
      announceUpdate(remoteSnapshot.revision);
      return { ok: true, status: "update-available", message: UPDATE_MESSAGE };
    }

    // The remote revision is older than the base this browser last synced.
    currentState.remoteStamp = remote.stamp;
    persistState();
    const localHas = await hasLocalData();
    if (!localHas) {
      return await applyRemote(remote, false);
    }
    return await pushSnapshot(syncClient, userId, remoteSnapshot.revision);
  } catch (err) {
    return handleSyncError(err);
  }
}

// ── Auth session handling ────────────────────────────────────────────────

async function handleAuthSession(session: Session | null): Promise<void> {
  authLoading = false;
  const user = session?.user ?? null;
  if (!user) {
    stopTimers();
    currentUser = null;
    initializedUserId = null;
    currentState = defaultUserState();
    pendingAvailableRevision = null;
    phase = "idle";
    message = null;
    needsStorageSetup = false;
    dismissUpdateToast();
    emit();
    return;
  }

  if (initializedUserId === user.id && currentUser?.id === user.id) {
    currentUser = user;
    emit();
    return;
  }

  stopTimers();
  currentUser = user;
  initializedUserId = user.id;
  currentState = loadUserState(user.id);
  const dirtyAt = readDirtyAt();
  if (dirtyAt && currentState.pendingChangeAt == null) {
    currentState.pendingChangeAt = dirtyAt;
    persistState();
  }
  phase = currentState.conflictRemoteRevision != null ? "conflict" : "idle";
  message = currentState.conflictRemoteRevision != null ? CONFLICT_MESSAGE : null;
  needsStorageSetup = false;
  pendingAvailableRevision = null;
  lastAnnouncedRevision = 0;
  startPollTimer();
  emit();
  if (currentState.conflictRemoteRevision != null) return;
  await runSync("connect");
}

function detachClient(): void {
  generation++;
  if (authUnsub) {
    try {
      authUnsub();
    } catch {
      // ignore
    }
    authUnsub = null;
  }
  if (client) {
    const old = client;
    client = null;
    try {
      void old.auth.stopAutoRefresh();
    } catch {
      // ignore
    }
  }
  stopTimers();
  dismissUpdateToast();
  currentUser = null;
  initializedUserId = null;
  currentState = defaultUserState();
  pendingAvailableRevision = null;
  authLoading = false;
  signupStatus = "pending";
  phase = "idle";
  message = null;
  needsStorageSetup = false;
  reloadScheduled = false;
}

async function readSignupDisabled(config: CloudConfig): Promise<boolean | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${config.url}/auth/v1/settings`, {
      headers: { apikey: config.key },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { disable_signup?: unknown };
    return typeof body.disable_signup === "boolean" ? body.disable_signup : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

async function loadSignupSettings(config: CloudConfig, gen: number): Promise<void> {
  const disabled = await readSignupDisabled(config);
  if (gen !== generation) return;
  signupStatus = disabled === null ? "unknown" : disabled ? "disabled" : "enabled";
  emit();
}

function beginAttach(config: CloudConfig): void {
  detachClient();
  activeConfig = config;
  authLoading = true;
  emit();
  const gen = generation;
  void loadSignupSettings(config, gen);
  void (async () => {
    try {
      const { createClient } = await import("@supabase/supabase-js");
      if (gen !== generation) return;
      const supabase = createClient(config.url, config.key, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
          storageKey: `raynets.supabase.auth.${hostOf(config.url)}`,
        },
      });
      client = supabase;
      const { data } = supabase.auth.onAuthStateChange((_event, session) => {
        if (gen !== generation) return;
        window.setTimeout(() => {
          if (gen !== generation) return;
          void handleAuthSession(session);
        }, 0);
      });
      authUnsub = () => data.subscription.unsubscribe();
      emit();
      const { data: sessionData, error } = await supabase.auth.getSession();
      if (gen !== generation) return;
      if (error) {
        authLoading = false;
        phase = "error";
        message = "Could not check the sign-in. Check your connection and try again.";
        emit();
        return;
      }
      await handleAuthSession(sessionData.session ?? null);
    } catch (err) {
      if (gen !== generation) return;
      authLoading = false;
      phase = "error";
      message =
        err instanceof Error && err.message
          ? `Could not connect to Supabase: ${err.message}`
          : "Could not connect to Supabase. Check the Project URL and key.";
      emit();
    }
  })();
}

function handleAutoCheck(): void {
  if (!currentUser || !client) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const now = Date.now();
  if (now - lastAutoCheckAt < 2_000) return;
  lastAutoCheckAt = now;
  void runSync("poll");
}

function handleOffline(): void {
  offline = true;
  if (currentUser && phase !== "conflict") {
    setPhase("offline", OFFLINE_MESSAGE);
  } else {
    emit();
  }
}

function handleOnline(): void {
  offline = false;
  lastAutoCheckAt = 0;
  if (!currentUser || !client) {
    emit();
    return;
  }
  if (phase === "offline") {
    phase = "idle";
    message = null;
  }
  emit();
  void runSync("poll");
}

// ── Public API ───────────────────────────────────────────────────────────

export function startCloudSync(): void {
  if (typeof window === "undefined" || started) return;
  started = true;
  window.addEventListener("online", handleOnline);
  window.addEventListener("offline", handleOffline);
  window.addEventListener("focus", handleAutoCheck);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") handleAutoCheck();
  });
  onDataChanged(handleLocalDataChange);
  offline = typeof navigator !== "undefined" ? !navigator.onLine : false;
  const config = getCloudConfig();
  if (!config) {
    activeConfig = null;
    authLoading = false;
    emit();
    return;
  }
  beginAttach(config);
}

export async function cloudConfigureProject(
  rawUrl: string,
  rawKey: string,
): Promise<CloudActionResult> {
  const validation = validateCloudConfig(rawUrl, rawKey);
  if (!validation.ok) return { ok: false, message: validation.message };
  safeSet(CONFIG_KEY, JSON.stringify({ url: validation.url, key: validation.key }));
  const config: CloudConfig = { url: validation.url, key: validation.key, source: "app" };
  if (!started) {
    startCloudSync();
  } else {
    beginAttach(config);
  }
  return {
    ok: true,
    message: "Supabase project connected. Create your account or sign in.",
  };
}

export function cloudDisconnectProject(): void {
  safeRemove(CONFIG_KEY);
  // Clear the stored session for the old project before detaching. The local
  // session is removed first, so this does not wait on the network.
  const old = client;
  if (old) {
    try {
      void old.auth.signOut({ scope: "local" }).catch(() => undefined);
    } catch {
      // ignore
    }
  }
  const env = readEnvConfig();
  if (env) {
    beginAttach(env);
    return;
  }
  detachClient();
  activeConfig = null;
  authLoading = false;
  emit();
}

export async function cloudSignUp(
  email: string,
  password: string,
): Promise<CloudActionResult> {
  if (!client) return { ok: false, message: "Connect your Supabase project first." };
  if (signupStatus === "disabled") {
    return { ok: false, message: SIGNUP_DISABLED_MESSAGE };
  }
  const trimmed = email.trim();
  if (!trimmed || !password) return { ok: false, message: "Enter your email and password." };
  try {
    const { data, error } = await client.auth.signUp({ email: trimmed, password });
    if (error) {
      const raw = (error.message || "").toLowerCase();
      const code = ((error as { code?: string }).code || "").toLowerCase();
      if (
        code === "signup_disabled" ||
        raw.includes("signups not allowed") ||
        raw.includes("signup is disabled")
      ) {
        // The project changed its setting after this page loaded.
        signupStatus = "disabled";
        emit();
      }
      return { ok: false, message: mapAuthError(error.message) };
    }
    if (data.session) {
      return { ok: true, message: "Account created. Syncing…" };
    }
    return {
      ok: true,
      needsConfirmation: true,
      message:
        "Check your email to confirm your account. Open the link, then return here and sign in.",
    };
  } catch {
    return { ok: false, message: "Cannot reach Supabase. Check your internet connection." };
  }
}

export async function cloudSignIn(
  email: string,
  password: string,
): Promise<CloudActionResult> {
  if (!client) return { ok: false, message: "Connect your Supabase project first." };
  const trimmed = email.trim();
  if (!trimmed || !password) return { ok: false, message: "Enter your email and password." };
  try {
    const { data, error } = await client.auth.signInWithPassword({
      email: trimmed,
      password,
    });
    if (error) return { ok: false, message: mapAuthError(error.message) };
    if (!data.session) return { ok: false, message: "Sign-in failed. Try again." };
    return { ok: true, message: "Signed in." };
  } catch {
    return { ok: false, message: "Cannot reach Supabase. Check your internet connection." };
  }
}

export async function cloudSignOut(): Promise<CloudActionResult> {
  stopTimers();
  const active = client;
  try {
    if (active) await active.auth.signOut({ scope: "local" });
  } catch {
    // The local session is cleared even when the server revoke fails.
  }
  await handleAuthSession(null);
  return { ok: true, message: "Signed out. Your local data stays in this browser." };
}

export function syncCloudNow(): Promise<CloudActionResult> {
  return runSync("manual");
}

export function cloudLoadUpdate(): Promise<CloudActionResult> {
  return runSync("manual");
}

export function cloudForcePush(): Promise<CloudActionResult> {
  return enqueue(async () => {
    if (!client || !currentUser) {
      return { ok: false, status: "error", message: "Sign in to sync." };
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      offline = true;
      return { ok: false, status: "error", message: OFFLINE_MESSAGE };
    }
    const syncClient = client;
    const userId = currentUser.id;
    try {
      setPhase("syncing", null);
      let remoteRevision = 0;
      const meta = await fetchRemoteMeta(syncClient, userId);
      if (meta) {
        try {
          const remote = await fetchRemoteSnapshot(syncClient, userId);
          if (remote) remoteRevision = remote.snapshot.revision;
        } catch (err) {
          // An unreadable or corrupt cloud copy has no usable revision. The
          // upload below replaces it, which is the repair path offered by the
          // error message. Other errors (network, auth) still stop the push.
          if (!(err instanceof Error && err.name === "CloudDataError")) throw err;
        }
      }
      if (client !== syncClient || currentUser?.id !== userId) {
        return { ok: true, status: "noop", message: "Sync stopped." };
      }
      currentState.conflictRemoteRevision = null;
      persistState();
      const base = Math.max(remoteRevision, currentState.remoteRevision, pendingAvailableRevision ?? 0);
      return await pushSnapshot(syncClient, userId, base);
    } catch (err) {
      return handleSyncError(err);
    }
  });
}

export function cloudForcePull(): Promise<CloudActionResult> {
  return enqueue(async () => {
    if (!client || !currentUser) {
      return { ok: false, status: "error", message: "Sign in to sync." };
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      offline = true;
      return { ok: false, status: "error", message: OFFLINE_MESSAGE };
    }
    const syncClient = client;
    const userId = currentUser.id;
    try {
      setPhase("syncing", null);
      const meta = await fetchRemoteMeta(syncClient, userId);
      if (!meta) {
        return handleSyncError(
          dataError("No cloud copy yet. Click Sync now to upload this browser first."),
        );
      }
      const remote = await fetchRemoteSnapshot(syncClient, userId);
      if (!remote) {
        return handleSyncError(
          dataError("No cloud copy yet. Click Sync now to upload this browser first."),
        );
      }
      if (client !== syncClient || currentUser?.id !== userId) {
        return { ok: true, status: "noop", message: "Sync stopped." };
      }
      return await applyRemote(remote, true);
    } catch (err) {
      return handleSyncError(err);
    }
  });
}
