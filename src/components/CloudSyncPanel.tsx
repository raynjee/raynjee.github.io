// Cloud sync panel — Supabase project setup, email sign-in, and sync status.
// Rendered inside Settings. The sync engine lives in src/lib/cloud-sync.ts.

import { useState } from "react";
import { motion } from "framer-motion";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Cloud,
  CloudOff,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  LogIn,
  LogOut,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/ConfirmDialog";
import { useCloudSync } from "@/hooks/use-cloud-sync";
import {
  cloudConfigureProject,
  cloudDisconnectProject,
  cloudForcePull,
  cloudForcePush,
  cloudLoadUpdate,
  cloudSignIn,
  cloudSignOut,
  cloudSignUp,
  syncCloudNow,
  type CloudSyncView,
} from "@/lib/cloud-sync";
import { cn } from "@/lib/utils";
import { formatRelativeTime } from "@/lib/util";

export const SUPABASE_SETUP_SQL = `-- RaynETS cloud sync: private per-user backup bucket
insert into storage.buckets (id, name, public)
values ('raynets-sync', 'raynets-sync', false)
on conflict (id) do nothing;

drop policy if exists "RaynETS sync own files" on storage.objects;
create policy "RaynETS sync own files"
on storage.objects for all to authenticated
using (
  bucket_id = 'raynets-sync'
  and (storage.foldername(name))[1] = (select auth.uid())::text
)
with check (
  bucket_id = 'raynets-sync'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);`;

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

const primaryButton =
  "h-11 px-4 inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors text-sm font-semibold";
const secondaryButton =
  "h-11 px-4 inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-background hover:bg-muted disabled:opacity-50 transition-colors text-sm font-medium";
const inputClass =
  "w-full h-11 rounded-lg border border-border bg-background px-3.5 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/15 transition-colors";

export function CloudSyncPanel() {
  const view = useCloudSync();
  const adminOnly = view.signupStatus === "disabled";

  return (
    <motion.section
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25 }}
      className="rounded-2xl border border-border bg-card shadow-[0_1px_2px_rgba(0,0,0,0.03)] overflow-hidden"
    >
      <details className="group">
        <summary className="flex items-start gap-3.5 p-5 sm:p-6 cursor-pointer list-none select-none transition-colors hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
          <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary grid place-items-center shrink-0">
            <Cloud className="w-5 h-5" strokeWidth={1.7} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[11px] uppercase tracking-[0.15em] text-muted-foreground font-semibold">
              Cross-browser sync
            </div>
            <div className="flex flex-wrap items-center gap-2.5 mt-0.5">
              <h2 className="font-display text-2xl tracking-tight">Cloud sync</h2>
              {adminOnly && (
                <span className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-primary">
                  <Lock className="w-3 h-3" strokeWidth={2} />
                  Admin only
                </span>
              )}
            </div>
            <p className="text-sm text-muted-foreground leading-relaxed mt-1.5 max-w-[68ch]">
              {adminOnly
                ? "Only the admin can sign in. Cloud sync keeps books, translations, glossaries, and characters together across browsers."
                : "Sign in on any browser to keep your books, translations, glossaries, and characters together. Synced to your own Supabase project."}{" "}
              When you are signed in, your engine API keys are saved in your cloud copy too.
            </p>
          </div>
          <ChevronDown
            className="w-5 h-5 text-muted-foreground transition-transform group-open:rotate-180 shrink-0 mt-0.5"
            strokeWidth={1.7}
          />
        </summary>

        <div className="border-t border-border p-5 sm:p-6">
          {!view.configured ? (
            <ProjectSetup />
          ) : view.authLoading ? (
            <div className="rounded-2xl border border-border bg-background p-5 flex items-center gap-3 text-sm text-muted-foreground">
              <Loader2 className="w-4 h-4 animate-spin text-primary shrink-0" />
              Checking sign-in…
            </div>
          ) : view.signedIn ? (
            <SignedIn view={view} />
          ) : (
            <SignedOut view={view} />
          )}
        </div>
      </details>
    </motion.section>
  );
}

// ── First-time project setup ─────────────────────────────────────────────

function ProjectSetup() {
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async () => {
    setBusy(true);
    setError(null);
    const res = await cloudConfigureProject(url, key);
    setBusy(false);
    if (!res.ok) {
      setError(res.message);
      toast.error(res.message);
      return;
    }
    setKey("");
    toast.success("Supabase project connected.");
  };

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-primary/30 bg-primary/[0.05] p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-sm font-semibold">Connect your Supabase project</div>
            <p className="mt-1 text-sm text-muted-foreground leading-relaxed">
              Connect once in each browser. After that, you only sign in with your email
              and password.
            </p>
          </div>
          <a
            href="https://supabase.com/dashboard"
            target="_blank"
            rel="noopener noreferrer"
            className="h-11 px-4 inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-background hover:bg-muted transition-colors text-sm font-medium shrink-0"
          >
            Open Supabase
            <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.8} />
          </a>
        </div>

        <ol className="mt-4 space-y-2 text-sm text-muted-foreground list-decimal pl-5 marker:text-primary marker:font-semibold leading-relaxed">
          <li>Create a free project at supabase.com (any name and region).</li>
          <li>
            Open <span className="text-foreground font-medium">SQL Editor</span>, paste the
            setup SQL below, and click <span className="text-foreground font-medium">Run</span>.
          </li>
          <li>
            Open <span className="text-foreground font-medium">Project Settings → API</span>{" "}
            (or <span className="text-foreground font-medium">API Keys</span>) and copy the{" "}
            <span className="text-foreground font-medium">Project URL</span> and the{" "}
            <span className="text-foreground font-medium">Publishable key</span> (also called
            the anon public key).
          </li>
          <li>Paste both values below and click Connect project.</li>
        </ol>
        <p className="mt-3 text-xs text-muted-foreground leading-relaxed">
          To skip this screen on every browser, set{" "}
          <code className="font-mono text-foreground">VITE_SUPABASE_URL</code> and{" "}
          <code className="font-mono text-foreground">VITE_SUPABASE_ANON_KEY</code> in the
          site&apos;s environment variables once. Browsers then go straight to sign-in.
        </p>

        <SetupSqlDetails initiallyOpen />

        <form
          className="mt-5 grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void connect();
          }}
        >
          <label className="block">
            <span className="text-sm font-medium">Project URL</span>
            <input
              type="url"
              inputMode="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://xxxxx.supabase.co"
              autoComplete="off"
              spellCheck={false}
              className={cn(inputClass, "mt-2 font-mono")}
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium">Publishable key (or anon public key)</span>
            <div className="mt-2 flex items-stretch gap-2">
              <input
                type={showKey ? "text" : "password"}
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder="sb_publishable_… or eyJ…"
                autoComplete="off"
                spellCheck={false}
                className={cn(inputClass, "font-mono")}
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                aria-label={showKey ? "Hide key" : "Show key"}
                title={showKey ? "Hide key" : "Show key"}
                className="shrink-0 w-11 h-11 grid place-items-center rounded-lg border border-border text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
              >
                {showKey ? (
                  <EyeOff className="w-4 h-4" strokeWidth={1.6} />
                ) : (
                  <Eye className="w-4 h-4" strokeWidth={1.6} />
                )}
              </button>
            </div>
          </label>

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/[0.06] p-3.5 text-sm"
            >
              <AlertCircle className="w-4 h-4 text-destructive shrink-0 mt-0.5" strokeWidth={1.8} />
              <span className="text-foreground leading-relaxed">{error}</span>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center gap-3">
            <button type="submit" disabled={busy} className={primaryButton}>
              {busy ? (
                <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.8} />
              ) : (
                <Cloud className="w-4 h-4" strokeWidth={1.8} />
              )}
              Connect project
            </button>
            <p className="text-xs text-muted-foreground leading-relaxed">
              Use the Publishable key (or anon public key). Never paste the secret or
              service_role key here.
            </p>
          </div>
        </form>
      </div>
    </div>
  );
}

function SetupSqlDetails({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    const ok = await copyText(SUPABASE_SETUP_SQL);
    if (!ok) {
      toast.error("Could not copy. Select the SQL and copy it by hand.");
      return;
    }
    setCopied(true);
    toast.success("Setup SQL copied.");
    window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <details
      open={initiallyOpen || undefined}
      className="mt-4 rounded-xl border border-border bg-background overflow-hidden"
    >
      <summary className="min-h-11 px-4 flex items-center justify-between gap-2 cursor-pointer list-none text-sm font-medium hover:bg-muted/50 transition-colors [&::-webkit-details-marker]:hidden">
        <span>Setup SQL (run once in Supabase)</span>
        <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" strokeWidth={1.8} />
      </summary>
      <div className="border-t border-border p-4">
        <p className="text-xs text-muted-foreground leading-relaxed">
          This creates a private sync bucket. Each signed-in account can read and write
          only its own backup file.
        </p>
        <pre className="mt-3 max-h-64 overflow-auto rounded-lg border border-border bg-muted p-3 text-[11px] leading-relaxed font-mono text-foreground whitespace-pre-wrap break-words">
          {SUPABASE_SETUP_SQL}
        </pre>
        <button
          type="button"
          onClick={() => void copy()}
          className={cn(secondaryButton, "mt-3")}
        >
          {copied ? (
            <Check className="w-4 h-4 text-accent" strokeWidth={1.8} />
          ) : (
            <Copy className="w-4 h-4" strokeWidth={1.7} />
          )}
          {copied ? "Copied" : "Copy setup SQL"}
        </button>
      </div>
    </details>
  );
}

// ── Signed-out view ──────────────────────────────────────────────────────

function SignedOut({ view }: { view: CloudSyncView }) {
  const askConfirm = useConfirm();

  const changeProject = async () => {
    const ok = await askConfirm({
      title: "Change Supabase project?",
      description:
        "This clears the saved Project URL and key in this browser. Your local books and translations stay here.",
      actionLabel: "Disconnect",
      destructive: true,
    });
    if (!ok) return;
    cloudDisconnectProject();
    toast("Project disconnected.");
  };

  return (
    <div className="space-y-4">
      {view.configSource === "app" && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => void changeProject()}
            className="min-h-11 px-2 inline-flex items-center text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground transition-colors"
          >
            Change project
          </button>
        </div>
      )}

      {view.phase === "error" && view.message && (
        <div
          role="alert"
          className="rounded-xl border border-destructive/30 bg-destructive/[0.06] p-4"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle
              className="w-4 h-4 text-destructive shrink-0 mt-0.5"
              strokeWidth={1.8}
            />
            <div className="text-sm text-foreground leading-relaxed">{view.message}</div>
          </div>
        </div>
      )}

      <AuthForm
        signupAllowed={view.signupStatus === "enabled" || view.signupStatus === "unknown"}
      />
      <SetupSqlDetails />
    </div>
  );
}

function AuthForm({ signupAllowed }: { signupAllowed: boolean }) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const activeMode: "signin" | "signup" = signupAllowed ? mode : "signin";

  const switchMode = (next: "signin" | "signup") => {
    setMode(next);
    setError(null);
    setInfo(null);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    setInfo(null);
    const res =
      activeMode === "signin"
        ? await cloudSignIn(email, password)
        : await cloudSignUp(email, password);
    setBusy(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setPassword("");
    if (res.needsConfirmation) {
      setInfo(res.message);
      setMode("signin");
      return;
    }
    toast.success(activeMode === "signup" ? "Account created." : "Signed in.");
  };

  return (
    <div className="rounded-2xl border border-border bg-background p-4 sm:p-5">
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary grid place-items-center shrink-0">
          <LogIn className="w-5 h-5" strokeWidth={1.7} />
        </div>
        <div>
          <h3 className="font-display text-xl leading-tight">Sign in to sync</h3>
          <p className="mt-1 text-sm text-muted-foreground leading-relaxed max-w-[64ch]">
            {signupAllowed
              ? "Use the same email and password on every browser. On the first visit, create the account here."
              : "Use the same email and password on every browser."}
          </p>
        </div>
      </div>

      {signupAllowed && (
        <div
          className="mt-5 grid grid-cols-2 gap-1 rounded-lg bg-muted p-1"
          role="tablist"
          aria-label="Account action"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === "signin"}
            onClick={() => switchMode("signin")}
            className={cn(
              "h-11 rounded-md text-sm font-medium transition-colors",
              activeMode === "signin"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Sign in
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === "signup"}
            onClick={() => switchMode("signup")}
            className={cn(
              "h-11 rounded-md text-sm font-medium transition-colors",
              activeMode === "signup"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Create account
          </button>
        </div>
      )}

      <form
        className="mt-4 grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="block">
          <span className="text-sm font-medium">Email</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            autoComplete="email"
            spellCheck={false}
            className={cn(inputClass, "mt-2")}
            required
          />
        </label>
        <label className="block">
          <span className="text-sm font-medium">Password</span>
          <div className="mt-2 flex items-stretch gap-2">
            <input
              type={showPassword ? "text" : "password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="At least 6 characters"
              autoComplete={activeMode === "signin" ? "current-password" : "new-password"}
              minLength={activeMode === "signup" ? 6 : undefined}
              className={inputClass}
              required
            />
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword ? "Hide password" : "Show password"}
              title={showPassword ? "Hide password" : "Show password"}
              className="shrink-0 w-11 h-11 grid place-items-center rounded-lg border border-border text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
            >
              {showPassword ? (
                <EyeOff className="w-4 h-4" strokeWidth={1.6} />
              ) : (
                <Eye className="w-4 h-4" strokeWidth={1.6} />
              )}
            </button>
          </div>
        </label>

        {error && (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/[0.06] p-3.5 text-sm"
          >
            <AlertCircle
              className="w-4 h-4 text-destructive shrink-0 mt-0.5"
              strokeWidth={1.8}
            />
            <span className="text-foreground leading-relaxed">{error}</span>
          </div>
        )}
        {info && (
          <div className="flex items-start gap-2.5 rounded-xl border border-accent/30 bg-accent/[0.06] p-3.5 text-sm">
            <CheckCircle2 className="w-4 h-4 text-accent shrink-0 mt-0.5" strokeWidth={1.8} />
            <span className="text-foreground leading-relaxed">{info}</span>
          </div>
        )}

        <div className="flex flex-col sm:flex-row sm:items-center gap-3">
          <button type="submit" disabled={busy} className={primaryButton}>
            {busy ? (
              <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.8} />
            ) : (
              <LogIn className="w-4 h-4" strokeWidth={1.8} />
            )}
            {activeMode === "signin" ? "Sign in" : "Create account"}
          </button>
          <p className="text-xs text-muted-foreground leading-relaxed">
            {activeMode === "signin"
              ? "If you turned on email confirmation, confirm your address first."
              : "Use at least 6 characters. If Supabase asks you to confirm your email, open the link, then return here and sign in."}
          </p>
        </div>
      </form>
    </div>
  );
}

// ── Signed-in view ───────────────────────────────────────────────────────

function SignedIn({ view }: { view: CloudSyncView }) {
  const askConfirm = useConfirm();
  const [actionBusy, setActionBusy] = useState(false);

  const isConflict = view.phase === "conflict" || view.conflict;
  const showUpdate = view.phase === "update-available";
  const isError = view.phase === "error";
  const isOffline = view.phase === "offline";
  const isSyncing = view.phase === "syncing";
  const pending = view.hasPendingChanges && !isError && !isConflict && !isOffline;

  const statusLabel = isSyncing
    ? "Syncing…"
    : isConflict
      ? "Action needed"
      : isError
        ? "Sync needs attention"
        : showUpdate
          ? "Newer copy ready"
          : isOffline
            ? "Offline"
            : pending
              ? "Saving changes…"
              : view.phase === "synced"
                ? "Synced"
                : "Signed in";
  const StatusIcon = isSyncing
    ? Loader2
    : isConflict || isError
      ? AlertCircle
      : isOffline
        ? CloudOff
        : showUpdate || pending
          ? RefreshCw
          : view.phase === "synced"
            ? CheckCircle2
            : Cloud;

  const handleSyncNow = async () => {
    setActionBusy(true);
    const res = await syncCloudNow();
    setActionBusy(false);
    if (!res.ok) {
      if (res.status !== "conflict") toast.error(res.message);
      return;
    }
    if (res.status === "noop") toast.success("Already up to date.");
    else if (res.status === "pushed") toast.success("Synced to the cloud.");
    else if (res.status === "update-available") toast("A newer copy is ready to load.");
  };

  const handleLoadUpdate = async () => {
    setActionBusy(true);
    const res = await cloudLoadUpdate();
    setActionBusy(false);
    if (!res.ok) toast.error(res.message);
  };

  const handleForcePush = async () => {
    const ok = await askConfirm({
      title: "Keep this browser's copy?",
      description:
        "This uploads all data from this browser and replaces the cloud copy. Other browsers will load this copy next time.",
      actionLabel: "Upload browser",
      destructive: true,
    });
    if (!ok) return;
    setActionBusy(true);
    const res = await cloudForcePush();
    setActionBusy(false);
    if (res.ok) toast.success("Cloud copy replaced with this browser.");
    else toast.error(res.message);
  };

  const handleForcePull = async () => {
    const ok = await askConfirm({
      title: "Use the cloud copy?",
      description:
        "This replaces all books, translations, glossaries, characters, and settings in this browser with the cloud copy. Engine API keys from the cloud copy are applied too.",
      actionLabel: "Use cloud copy",
      destructive: true,
    });
    if (!ok) return;
    setActionBusy(true);
    const res = await cloudForcePull();
    setActionBusy(false);
    if (!res.ok) toast.error(res.message);
  };

  const handleSignOut = async () => {
    setActionBusy(true);
    const res = await cloudSignOut();
    setActionBusy(false);
    toast(res.message);
  };

  const handleChangeProject = async () => {
    const ok = await askConfirm({
      title: "Change Supabase project?",
      description:
        "This signs you out in this browser and clears the saved Project URL and key. Your local books and translations stay here.",
      actionLabel: "Disconnect",
      destructive: true,
    });
    if (!ok) return;
    cloudDisconnectProject();
    toast("Project disconnected.");
  };

  const buttonsDisabled = actionBusy || isSyncing;

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-border bg-background p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div
            className={cn(
              "w-10 h-10 rounded-xl grid place-items-center shrink-0",
              isError ? "bg-destructive/10 text-destructive" : "bg-primary/10 text-primary",
            )}
          >
            <StatusIcon
              className={cn("w-5 h-5", isSyncing && "animate-spin")}
              strokeWidth={1.7}
            />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold">{statusLabel}</div>
            <div className="text-xs text-muted-foreground mt-0.5 break-all">
              {view.email}
            </div>
            {view.lastSyncedAt && (
              <div className="text-xs text-muted-foreground mt-1">
                Last sync: {formatRelativeTime(view.lastSyncedAt)}
              </div>
            )}
          </div>
        </div>

        {isConflict && (
          <div className="mt-4 rounded-xl border border-primary/30 bg-primary/[0.05] p-4">
            <div className="text-sm font-semibold">Both copies changed</div>
            <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
              This browser and the cloud have different changes since the last sync. Pick
              the copy to keep. The other copy will be replaced.
            </p>
            <div className="mt-3 flex flex-wrap gap-2.5">
              <button
                type="button"
                onClick={() => void handleForcePush()}
                disabled={actionBusy}
                className={primaryButton}
              >
                Keep this browser
              </button>
              <button
                type="button"
                onClick={() => void handleForcePull()}
                disabled={actionBusy}
                className={secondaryButton}
              >
                Use cloud copy
              </button>
            </div>
          </div>
        )}

        {showUpdate && (
          <div className="mt-4 rounded-xl border border-accent/30 bg-accent/[0.06] p-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="text-sm font-semibold">Newer copy is ready</div>
                <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                  Load it to bring the latest changes from your other browser into this one.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleLoadUpdate()}
                disabled={actionBusy}
                className={cn(primaryButton, "shrink-0")}
              >
                {actionBusy ? (
                  <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.8} />
                ) : (
                  <RefreshCw className="w-4 h-4" strokeWidth={1.7} />
                )}
                Load now
              </button>
            </div>
          </div>
        )}

        {isError && view.message && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-destructive/30 bg-destructive/[0.06] p-4"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle
                className="w-4 h-4 text-destructive shrink-0 mt-0.5"
                strokeWidth={1.8}
              />
              <div className="min-w-0">
                <div className="text-sm font-semibold">Sync problem</div>
                <p className="mt-1 text-sm text-muted-foreground leading-relaxed">
                  {view.message}
                </p>
              </div>
            </div>
          </div>
        )}

        {isOffline && (
          <div className="mt-4 rounded-xl border border-border bg-muted/50 p-4 text-sm text-muted-foreground leading-relaxed">
            {view.message ?? "You are offline. Changes stay in this browser and upload when you reconnect."}
          </div>
        )}

        {isError && view.needsStorageSetup && <SetupSqlDetails initiallyOpen />}

        <div className="mt-4 flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void handleSyncNow()}
            disabled={buttonsDisabled || isConflict}
            className={primaryButton}
          >
            {isSyncing ? (
              <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.8} />
            ) : (
              <RefreshCw className="w-4 h-4" strokeWidth={1.7} />
            )}
            Sync now
          </button>
          <button
            type="button"
            onClick={() => void handleSignOut()}
            disabled={actionBusy}
            className={secondaryButton}
          >
            <LogOut className="w-4 h-4" strokeWidth={1.7} />
            Sign out
          </button>
          {view.configSource === "app" && (
            <button
              type="button"
              onClick={() => void handleChangeProject()}
              disabled={buttonsDisabled}
              className="min-h-11 px-2 inline-flex items-center text-sm font-medium text-muted-foreground hover:text-foreground underline underline-offset-4 disabled:opacity-50 transition-colors"
            >
              Change project
            </button>
          )}
        </div>

        {!isConflict && !showUpdate && (
          <div className="mt-4 flex flex-wrap gap-x-5 border-t border-border pt-2">
            <button
              type="button"
              onClick={() => void handleForcePush()}
              disabled={buttonsDisabled}
              className="min-h-11 inline-flex items-center text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground disabled:opacity-50 transition-colors"
            >
              Upload this browser to cloud
            </button>
            <button
              type="button"
              onClick={() => void handleForcePull()}
              disabled={buttonsDisabled}
              className="min-h-11 inline-flex items-center text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground disabled:opacity-50 transition-colors"
            >
              Replace this browser with cloud copy
            </button>
          </div>
        )}

        <p className="mt-3 flex items-start gap-2 text-xs text-muted-foreground leading-relaxed">
          <ShieldCheck className="w-3.5 h-3.5 text-accent shrink-0 mt-0.5" strokeWidth={1.7} />
          <span>Stored in your private Supabase bucket, including engine API keys.</span>
        </p>
      </div>
    </div>
  );
}
