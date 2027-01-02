// Settings — AI engine keys, translation preferences, activity log, and
// local backup. Everything stays on this device.

import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  Cpu,
  Download,
  Eye,
  EyeOff,
  ExternalLink,
  Gauge,
  Globe,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Timer,
  Upload,
  X,
  Zap,
} from "lucide-react";
import { StudioShell } from "@/components/StudioShell";
import { Switch } from "@/components/ui/switch";
import { DeepSeekHelperStatusPanel } from "@/components/DeepSeekHelperStatus";
import { CloudSyncPanel } from "@/components/CloudSyncPanel";
import {
  EngineHighlightBadge,
  EngineSpeedComparison,
} from "@/components/EngineSpeedComparison";
import { useEngineHighlights } from "@/hooks/use-engine-highlights";
import { cn } from "@/lib/utils";
import { useSettings } from "@/hooks/use-settings";
import { PROVIDERS, getActiveEngine, type ModelOption } from "@/lib/translators/types";
import {
  PROVIDER_ORDER,
  defaultProviderConfig,
  getProviderConfig,
  getProviderMeta,
  normalizeModelFor,
  recommendedRpmFor,
} from "@/lib/translators/catalog";
import { rpmUsage, setRpmLimit } from "@/lib/translators/rate-limit";
import { useDeepSeekGateStatus } from "@/hooks/use-deepseek-gate-status";
import { buildBackup, restoreBackup, listLogs, appendLog } from "@/lib/db";
import { stopAllAutoCharacterScans } from "@/lib/auto-glossary";
import { toast } from "sonner";
import { useConfirm } from "@/components/ConfirmDialog";
import { formatRelativeTime } from "@/lib/util";
import type {
  ApiCallLog,
  ProviderConfig,
  ProviderId,
  Quality,
  SourceLanguage,
  StudioSettings,
} from "@/lib/types";

export default function SettingsPage() {
  const { settings, update } = useSettings();
  const engine = getActiveEngine(settings);
  const [logsVersion, setLogsVersion] = useState(0);

  return (
    <StudioShell>
      <div className="mx-auto max-w-[1040px] px-5 sm:px-8 pt-10 pb-24">
        <header className="max-w-[64ch]">
          <div className="text-xs uppercase tracking-[0.16em] text-accent font-semibold">
            Studio settings
          </div>
          <h1 className="font-display text-4xl sm:text-5xl tracking-tight mt-2">Settings</h1>
          <p className="text-muted-foreground mt-3 leading-relaxed">
            Connect your AI engine — Google AI Studio (Gemini), Groq, NVIDIA, OpenRouter, or
            DeepSeek — and choose how the studio translates. Keys stay encrypted in this
            browser. Signed-in cloud sync (admin only) saves your keys and library across
            browsers.
          </p>
        </header>

        <div className="mt-10 space-y-6 sm:space-y-8">
          <EnginePanel
            settings={settings}
            update={update}
            onLogged={() => setLogsVersion((v) => v + 1)}
          />
          <SpeedPanel />
          <PreferencesPanel settings={settings} update={update} />
          <LogsPanel refreshKey={logsVersion} />
          <CloudSyncPanel />
          <BackupPanel />
        </div>

        <p className="mt-10 flex items-center gap-2 text-xs text-muted-foreground">
          <ShieldCheck className="w-4 h-4 text-accent" strokeWidth={1.6} />
          {!engine.meta.requiresKey
            ? "DeepSeek runs through the small helper on your computer. Run the setup once; the helper runs in the background."
            : engine.ready
              ? `Your ${engine.meta.name} key is saved and encrypted in this browser.`
              : `No ${engine.meta.name} key yet. Add one above to start translating.`}
        </p>
      </div>
    </StudioShell>
  );
}

// ── Speed comparison ─────────────────────────────────────────────────────

function SpeedPanel() {
  return (
    <Panel
      icon={<Timer className="w-5 h-5" strokeWidth={1.7} />}
      eyebrow="Benchmark"
      title="API speed comparison"
      description="See how fast each engine translates on this device. Results come from real book translations and show the fastest API and the least busy API."
    >
      <EngineSpeedComparison />
    </Panel>
  );
}

// ── Reusable panel ───────────────────────────────────────────────────────

function Panel({
  icon,
  eyebrow,
  title,
  description,
  children,
}: {
  icon: React.ReactNode;
  eyebrow: string;
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <motion.section
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25 }}
      className="rounded-2xl border border-border bg-card p-5 sm:p-7 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
    >
      <div className="flex items-start gap-3.5">
        <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary grid place-items-center shrink-0">
          {icon}
        </div>
        <div className="min-w-0">
          <div className="text-[11px] uppercase tracking-[0.15em] text-muted-foreground font-semibold">
            {eyebrow}
          </div>
          <h2 className="font-display text-2xl tracking-tight mt-0.5">{title}</h2>
          {description && (
            <p className="text-sm text-muted-foreground leading-relaxed mt-1.5 max-w-[68ch]">
              {description}
            </p>
          )}
        </div>
      </div>
      <div className="mt-6">{children}</div>
    </motion.section>
  );
}

// ── Engine selection and key ─────────────────────────────────────────────

const PROVIDER_ICONS: Record<ProviderId, React.ReactNode> = {
  gemini: <Sparkles className="w-4 h-4" strokeWidth={1.7} />,
  groq: <Zap className="w-4 h-4" strokeWidth={1.7} />,
  nvidia: <Cpu className="w-4 h-4" strokeWidth={1.7} />,
  openrouter: <Globe className="w-4 h-4" strokeWidth={1.7} />,
  deepseek: <Bot className="w-4 h-4" strokeWidth={1.7} />,
};

function EnginePanel({
  settings,
  update,
  onLogged,
}: {
  settings: StudioSettings;
  update: (patch: Partial<StudioSettings>) => void;
  onLogged: () => void;
}) {
  const activeId = settings.activeProvider;
  const activeMeta = getProviderMeta(activeId);
  const highlights = useEngineHighlights(settings.providers);
  const [selectedId, setSelectedId] = useState<ProviderId>(activeId);
  const isActive = selectedId === activeId;
  const meta = getProviderMeta(selectedId);
  const cfg = getProviderConfig(settings.providers, selectedId) ?? defaultProviderConfig(selectedId);
  const client = PROVIDERS[selectedId];
  const model = normalizeModelFor(selectedId, cfg.model);
  const keyReady = client.hasKey(cfg);
  const [showKeys, setShowKeys] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  const patchCfg = (patch: Partial<ProviderConfig>) => {
    update({
      providers: PROVIDER_ORDER.map((id) => {
        const current = getProviderConfig(settings.providers, id) ?? defaultProviderConfig(id);
        return id === selectedId ? { ...current, ...patch, id } : current;
      }),
    });
  };

  const activateEngine = () => {
    setResult(null);
    const rpm = recommendedRpmFor(selectedId, model);
    setRpmLimit(rpm);
    update({ activeProvider: selectedId, geminiRpmLimit: rpm });
    toast.success(`${meta.name} is now the active engine.`);
  };

  const changeModel = (raw: string) => {
    const nextModel = normalizeModelFor(selectedId, raw);
    if (nextModel === model) return;
    const patch: Partial<StudioSettings> = {
      providers: PROVIDER_ORDER.map((id) => {
        const current = getProviderConfig(settings.providers, id) ?? defaultProviderConfig(id);
        return id === selectedId ? { ...current, id, model: nextModel } : current;
      }),
    };
    if (isActive) {
      const rpm = recommendedRpmFor(selectedId, nextModel);
      setRpmLimit(rpm);
      patch.geminiRpmLimit = rpm;
    }
    update(patch);
  };

  const runTest = async () => {
    setTesting(true);
    setResult(null);
    try {
      const res = await client.testConnection({ ...cfg, model });
      setResult(res);
      await appendLog({
        id: `${selectedId}_test_${Date.now()}`,
        provider: selectedId,
        ok: res.ok,
        status: res.ok ? 200 : 0,
        message: res.message,
        at: Date.now(),
      });
      onLogged();
      if (res.ok) toast.success(`${meta.name} is ready.`);
      else toast.error(res.message);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Test failed.";
      setResult({ ok: false, message });
      toast.error(message);
    } finally {
      setTesting(false);
    }
  };

  return (
    <Panel
      icon={<KeyRound className="w-5 h-5" strokeWidth={1.7} />}
      eyebrow="Step 1 · Translation engine"
      title="AI translation engines"
      description="Pick the engine for translations and glossary work. Each engine keeps its own key, model, and limits. Only the active engine makes requests. Keys are saved in this browser, and in your cloud copy when you sign in."
    >
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5" role="tablist" aria-label="Translation engine">
        {PROVIDER_ORDER.map((id) => {
          const m = getProviderMeta(id);
          const c = getProviderConfig(settings.providers, id);
          const ready = PROVIDERS[id].hasKey(c);
          const active = id === activeId;
          const selected = id === selectedId;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => {
                setSelectedId(id);
                setResult(null);
              }}
              className={cn(
                "min-h-11 px-2.5 sm:px-3 py-3 rounded-xl border text-left transition-colors flex items-start gap-2 sm:gap-2.5",
                selected
                  ? "border-primary bg-primary/[0.06] shadow-sm"
                  : "border-border bg-background hover:border-primary/35 hover:bg-muted/50",
              )}
            >
              <span
                className={cn(
                  "mt-0.5 w-7 h-7 rounded-lg grid place-items-center shrink-0",
                  selected ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
                )}
              >
                {PROVIDER_ICONS[id]}
              </span>
              <span className="min-w-0">
                <span className="block text-[13px] sm:text-sm font-semibold leading-tight break-words">{m.name}</span>
                <span className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground whitespace-nowrap">
                  <span
                    className={cn(
                      "w-1.5 h-1.5 rounded-full shrink-0",
                      ready ? "bg-accent" : "bg-border",
                    )}
                  />
                  {active
                    ? "Active engine"
                    : ready
                      ? m.requiresKey
                        ? "Key saved"
                        : "Local helper"
                      : "Not set up"}
                </span>
                {(highlights.fastest === id || highlights.leastBusy === id) && (
                  <span className="mt-1.5 flex flex-wrap items-center gap-1">
                    {highlights.fastest === id && (
                      <EngineHighlightBadge
                        kind="fastest"
                        className="px-1.5 text-[9px] gap-0.5"
                      />
                    )}
                    {highlights.leastBusy === id && (
                      <EngineHighlightBadge
                        kind="least-busy"
                        className="px-1.5 text-[9px] gap-0.5"
                      />
                    )}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      <div className="mt-5 rounded-2xl border border-border bg-background p-4 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-display text-xl leading-tight">{meta.name}</h3>
              {isActive ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-accent/30 bg-accent/[0.07] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-accent">
                  Active
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                  Inactive
                </span>
              )}
              {meta.badge && (
                <span className="inline-flex items-center gap-1 rounded-full border border-accent/30 bg-accent/[0.07] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-accent">
                  {meta.badge}
                </span>
              )}
              {highlights.fastest === selectedId && <EngineHighlightBadge kind="fastest" />}
              {highlights.leastBusy === selectedId && <EngineHighlightBadge kind="least-busy" />}
            </div>
            <p className="mt-1.5 text-sm text-muted-foreground leading-relaxed max-w-[72ch]">
              {meta.description}
            </p>
          </div>
          {!isActive && (
            <button
              type="button"
              onClick={activateEngine}
              className="h-11 px-4 inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors text-sm font-semibold shrink-0"
            >
              <CheckCircle2 className="w-4 h-4" strokeWidth={1.8} />
              Use this engine
            </button>
          )}
        </div>
        {!isActive && (
          <p className="mt-3 text-xs text-muted-foreground leading-relaxed">
            Translations and glossary calls use {activeMeta.name} now. Choose “Use this engine”
            to switch to {meta.name}.
          </p>
        )}

        {!keyReady && (
          <div className="mt-5 rounded-xl border border-primary/30 bg-primary/[0.05] p-4 sm:p-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="font-semibold text-sm">
                  Get your {meta.name} key in about a minute
                </div>
                <ol className="mt-2 space-y-1.5 text-sm text-muted-foreground list-decimal pl-4 marker:text-primary marker:font-semibold">
                  {meta.keySteps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              </div>
              <a
                href={meta.keyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="h-11 px-4 inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors text-sm font-semibold shrink-0"
              >
                {meta.keyUrlLabel}
                <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.8} />
              </a>
            </div>
          </div>
        )}

        {!meta.requiresKey && (
          <div className="mt-5 rounded-xl border border-primary/30 bg-primary/[0.05] p-4 sm:p-5">
            <div className="flex items-start gap-3">
              <span className="w-9 h-9 rounded-lg bg-primary/10 text-primary grid place-items-center shrink-0">
                <Download className="w-4 h-4" strokeWidth={1.7} />
              </span>
              <div className="min-w-0">
                <div className="font-semibold text-sm">One-click setup for Windows and Linux</div>
                <p className="mt-1.5 text-sm text-muted-foreground leading-relaxed max-w-[72ch]">
                  Download the setup file for your computer and run it. It installs the helper,
                  opens a browser so you can sign in to chat.deepseek.com once, then starts the
                  local server in the background. No API key is needed.
                </p>
              </div>
            </div>
            <div className="mt-4 flex flex-col sm:flex-row gap-2.5">
              <a
                href="/deepseek/raynets-deepseek-windows.bat"
                download
                className="h-11 px-4 inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors text-sm font-semibold"
              >
                <Download className="w-4 h-4" strokeWidth={1.8} />
                Windows setup (.bat)
              </a>
              <a
                href="/deepseek/raynets-deepseek-linux.sh"
                download
                className="h-11 px-4 inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-background hover:bg-muted transition-colors text-sm font-medium"
              >
                <Download className="w-4 h-4" strokeWidth={1.7} />
                Linux setup (.sh)
              </a>
            </div>
            <p className="mt-3 text-xs text-muted-foreground leading-relaxed">
              Windows: double-click the downloaded file. Linux: run{" "}
              <code className="font-mono text-foreground">bash raynets-deepseek-linux.sh</code> in
              a terminal. Re-run the file to start the helper again or update it; your DeepSeek
              sign-in is kept and a running helper is restarted for you. To use a different
              DeepSeek account, run the file again and press Enter at the prompt. The helper
              reuses one DeepSeek chat for up to 10 chapters and deletes it when done. Local API:{" "}
              <code className="font-mono text-foreground">http://127.0.0.1:8000/v1</code>.
            </p>
            <DeepSeekHelperStatusPanel />
          </div>
        )}

        <div className="mt-5 grid gap-5">
          {/* Primary key */}
          {meta.requiresKey && (
          <label className="block">
            <span className="flex items-center justify-between gap-2 text-sm font-medium">
              <span>Primary API key</span>
              {keyReady && (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-accent">
                  <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={1.8} /> Saved
                </span>
              )}
            </span>
            <div className="mt-2 flex items-stretch gap-2">
              <input
                type={showKeys ? "text" : "password"}
                value={cfg.apiKey ?? ""}
                placeholder={meta.placeholder}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => patchCfg({ apiKey: e.target.value })}
                className="w-full h-11 rounded-lg border border-border bg-background px-3.5 font-mono text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/15 transition-colors"
              />
              <button
                type="button"
                onClick={() => setShowKeys((v) => !v)}
                aria-label={showKeys ? "Hide keys" : "Show keys"}
                title={showKeys ? "Hide keys" : "Show keys"}
                className="shrink-0 w-11 h-11 grid place-items-center rounded-lg border border-border text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
              >
                {showKeys ? (
                  <EyeOff className="w-4 h-4" strokeWidth={1.6} />
                ) : (
                  <Eye className="w-4 h-4" strokeWidth={1.6} />
                )}
              </button>
            </div>
          </label>
          )}

          {/* Extra rotation keys */}
          {meta.requiresKey && (
          <div>
            {(cfg.apiKeys ?? []).map((key, index) => (
              <label key={index} className="block mt-3">
                <span className="text-sm font-medium">Extra key {index + 1}</span>
                <div className="mt-2 flex items-stretch gap-2">
                  <input
                    type={showKeys ? "text" : "password"}
                    value={key}
                    placeholder={meta.placeholder}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) =>
                      patchCfg({
                        apiKeys: (cfg.apiKeys ?? []).map((k, j) =>
                          j === index ? e.target.value : k,
                        ),
                      })
                    }
                    className="w-full h-11 rounded-lg border border-border bg-background px-3.5 font-mono text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/15 transition-colors"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      patchCfg({
                        apiKeys: (cfg.apiKeys ?? []).filter((_, j) => j !== index),
                      })
                    }
                    aria-label={`Remove extra key ${index + 1}`}
                    title="Remove this key"
                    className="shrink-0 w-11 h-11 grid place-items-center rounded-lg border border-border text-muted-foreground hover:text-destructive hover:border-destructive/40 transition-colors"
                  >
                    <X className="w-4 h-4" strokeWidth={1.6} />
                  </button>
                </div>
              </label>
            ))}
            <button
              type="button"
              onClick={() => patchCfg({ apiKeys: [...(cfg.apiKeys ?? []), ""] })}
              className="mt-3 h-11 px-3.5 inline-flex items-center gap-2 rounded-lg border border-dashed border-border text-sm text-muted-foreground hover:text-foreground hover:border-foreground/40 transition-colors"
            >
              <Plus className="w-4 h-4" strokeWidth={1.7} />
              Add another key
            </button>
            <p className="mt-2 text-xs text-muted-foreground leading-relaxed max-w-[70ch]">
              {meta.keyNote}
            </p>
          </div>
          )}

          <div className="grid md:grid-cols-2 gap-5">
            <ModelPicker
              key={selectedId}
              providerId={selectedId}
              cfg={cfg}
              model={model}
              onCommit={changeModel}
            />

            {isActive ? (
              activeId === "deepseek" ? (
                <DeepSeekRateCard />
              ) : (
                <RpmControl
                  rpmLimit={settings.geminiRpmLimit ?? recommendedRpmFor(activeId, model)}
                  maxRpm={Math.max(
                    20,
                    recommendedRpmFor(activeId, model),
                    settings.geminiRpmLimit ?? 0,
                  )}
                  onChange={(value) => {
                    setRpmLimit(value);
                    update({ geminiRpmLimit: value });
                  }}
                />
              )
            ) : (
              <div className="rounded-xl border border-border bg-background p-4">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <Gauge className="w-4 h-4 text-muted-foreground" strokeWidth={1.6} />
                  Requests per minute
                </div>
                <p className="mt-3 text-sm text-muted-foreground leading-relaxed">
                  The rate cap applies to the active engine ({activeMeta.name}). When you switch
                  to {meta.name}, a safe limit for this model is set automatically. You can change
                  it after you switch.
                </p>
              </div>
            )}
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center gap-3 pt-1">
            <button
              type="button"
              disabled={testing || !keyReady}
              onClick={() => void runTest()}
              className="h-11 px-5 inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-background hover:bg-muted disabled:opacity-45 transition-colors text-sm font-medium"
            >
              {testing ? (
                <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.7} />
              ) : (
                <KeyRound className="w-4 h-4" strokeWidth={1.7} />
              )}
              {testing ? "Testing…" : "Test connection"}
            </button>
            {!keyReady && (
              <span className="text-xs text-muted-foreground">Paste a key above to test it.</span>
            )}
            {result && (
              <span
                className={cn(
                  "inline-flex items-start gap-1.5 text-sm leading-snug",
                  result.ok ? "text-accent" : "text-destructive",
                )}
              >
                {result.ok ? (
                  <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" strokeWidth={1.8} />
                ) : (
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" strokeWidth={1.8} />
                )}
                {result.message}
              </span>
            )}
          </div>
        </div>
      </div>
    </Panel>
  );
}

// ── Model picker with live catalogue ─────────────────────────────────────

function ModelPicker({
  providerId,
  cfg,
  model,
  onCommit,
}: {
  providerId: ProviderId;
  cfg: ProviderConfig;
  model: string;
  onCommit: (model: string) => void;
}) {
  const meta = getProviderMeta(providerId);
  const client = PROVIDERS[providerId];
  const fallback = useMemo<ModelOption[]>(
    () => meta.fallbackModels.map((m) => ({ id: m.id, label: m.label })),
    [meta],
  );
  const [options, setOptions] = useState<ModelOption[]>(fallback);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState(model);
  const [syncedModel, setSyncedModel] = useState(model);
  const requestRef = useRef(0);

  // Keep the field in sync when a parent update normalises the model.
  if (model !== syncedModel) {
    setSyncedModel(model);
    setDraft(model);
  }

  const keySig = [cfg.apiKey, ...(cfg.apiKeys ?? [])]
    .map((k) => (k ?? "").trim())
    .filter(Boolean)
    .join("|");
  // DeepSeek uses two known models; refresh only when asked so opening
  // Settings does not spend a DeepSeek request slot.
  const canAutoLoad = providerId === "openrouter" || keySig.length > 0;

  const loadModels = async () => {
    const seq = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const list = await client.listModels(cfg);
      if (seq !== requestRef.current) return;
      if (model && !list.some((o) => o.id === model)) list.unshift({ id: model, label: model });
      setOptions(list);
      setLoaded(true);
    } catch (err) {
      if (seq !== requestRef.current) return;
      setError(err instanceof Error ? err.message : "Could not load the model list.");
    } finally {
      if (seq === requestRef.current) setLoading(false);
    }
  };

  // Load the live catalogue when a key (or public access) is available.
  useEffect(() => {
    if (!canAutoLoad) return;
    const timer = window.setTimeout(
      () => {
        void loadModels();
      },
      providerId === "openrouter" ? 0 : 700,
    );
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId, keySig, canAutoLoad]);

  const commit = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setDraft(model);
      return;
    }
    const next = normalizeModelFor(providerId, trimmed);
    if (next === model) {
      setDraft(model);
      return;
    }
    if (next !== trimmed) setDraft(next);
    onCommit(next);
  };

  const topModels = meta.fallbackModels.slice(0, 3);
  const topSelected = topModels.some((m) => m.id === model);
  const listId = `raynets-models-${providerId}`;

  return (
    <div className="rounded-xl border border-border bg-background p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">Model</span>
        <button
          type="button"
          onClick={() => void loadModels()}
          disabled={loading}
          className="h-11 px-3 -mr-2 inline-flex items-center gap-1.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-50 transition-colors"
        >
          <RefreshCw className={cn("w-3.5 h-3.5", loading && "animate-spin")} strokeWidth={1.7} />
          {loading ? "Loading…" : "Refresh models"}
        </button>
      </div>
      <input
        type="text"
        list={listId}
        value={draft}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => {
          const value = e.target.value;
          setDraft(value);
          // A picked suggestion arrives as an exact ID; commit it at once.
          if (options.some((o) => o.id === value.trim())) commit(value);
        }}
        onBlur={() => commit(draft)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit(draft);
          }
        }}
        placeholder={meta.defaultModel}
        aria-label={`${meta.name} model`}
        className="mt-2.5 w-full h-11 rounded-lg border border-border bg-background px-3.5 font-mono text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/15 transition-colors"
      />
      <datalist id={listId}>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label && o.label !== o.id ? o.label : o.id}
          </option>
        ))}
      </datalist>
      <label className="mt-3 block">
        <span className="text-xs font-medium text-muted-foreground">Top 3 models</span>
        <select
          value={topSelected ? model : ""}
          onChange={(e) => {
            const value = e.target.value;
            if (!value) return;
            setDraft(value);
            commit(value);
          }}
          aria-label={`${meta.name} top 3 models`}
          className="mt-1.5 w-full h-11 rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/15 transition-colors"
        >
          {!topSelected && (
            <option value="" disabled>
              Custom: {model}
            </option>
          )}
          {topModels.map((m, index) => (
            <option key={m.id} value={m.id}>
              {index + 1}. {m.label ?? m.id}
            </option>
          ))}
        </select>
      </label>
      {error ? (
        <p className="mt-2 text-xs text-destructive leading-relaxed">{error}</p>
      ) : null}
      <p className="mt-2 text-xs text-muted-foreground leading-relaxed">
        {loaded ? `${options.length} models loaded. ` : ""}
        {meta.modelHint}
      </p>
    </div>
  );
}

// ── RPM rate-limit control ───────────────────────────────────────────────

function RpmControl({
  rpmLimit,
  maxRpm,
  onChange,
}: {
  rpmLimit: number;
  maxRpm: number;
  onChange: (value: number) => void;
}) {
  const [usage, setUsage] = useState(() => rpmUsage());

  useEffect(() => {
    const id = setInterval(() => setUsage(rpmUsage()), 1000);
    return () => clearInterval(id);
  }, []);

  const pct = rpmLimit > 0 ? Math.min(100, (usage.used / rpmLimit) * 100) : 0;
  const near = pct >= 75;

  return (
    <div className="rounded-xl border border-border bg-background p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Gauge className="w-4 h-4 text-muted-foreground" strokeWidth={1.6} />
          Requests per minute
        </div>
        <span
          className={cn(
            "font-mono text-xs tabular-nums",
            near ? "text-primary font-semibold" : "text-muted-foreground",
          )}
        >
          {usage.used}/{rpmLimit} this minute
        </span>
      </div>
      <div className="mt-3 h-1.5 rounded-full bg-muted overflow-hidden">
        <div
          className={cn(
            "h-full rounded-full transition-all duration-500",
            near ? "bg-primary" : "bg-accent",
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className="mt-3 flex items-center gap-3">
        <input
          type="range"
          min={1}
          max={maxRpm}
          step={1}
          value={Math.min(rpmLimit, maxRpm)}
          onChange={(e) => onChange(Number(e.target.value))}
          aria-label="Requests per minute limit"
          className="flex-1 accent-[var(--primary)]"
        />
        <span className="font-mono text-sm w-7 text-right tabular-nums">{rpmLimit}</span>
      </div>
      <p className="mt-2 text-xs text-muted-foreground leading-relaxed">
        Caps calls to the active engine per minute. Requests beyond the cap wait instead of
        failing. Changing the engine or model sets a safe value for free tiers.
      </p>
    </div>
  );
}

// The DeepSeek helper has a fixed request limit. This card shows the studio's
// own usage and wait state instead of the adjustable RPM slider.
function DeepSeekRateCard() {
  const gate = useDeepSeekGateStatus();

  const pct = Math.min(100, (gate.used / gate.limit) * 100);
  const near = pct >= 75;
  const waitSeconds = Math.ceil(gate.waitMs / 1000);

  return (
    <div className="rounded-xl border border-border bg-background p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Gauge className="w-4 h-4 text-muted-foreground" strokeWidth={1.6} />
          Requests per minute
        </div>
        <span
          className={cn(
            "font-mono text-xs tabular-nums",
            near ? "text-primary font-semibold" : "text-muted-foreground",
          )}
        >
          {gate.used}/{gate.limit} this minute
        </span>
      </div>
      <div className="mt-3 h-1.5 rounded-full bg-muted overflow-hidden">
        <div
          className={cn(
            "h-full rounded-full transition-all duration-500",
            near ? "bg-primary" : "bg-accent",
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
      <p className="mt-3 text-xs text-muted-foreground leading-relaxed">
        The studio sends one request at a time to DeepSeek and leaves a short pause between
        requests, with a cap of {gate.limit} requests a minute. It waits when the cap is reached,
        so long books do not fail.
        {gate.waitReason === "rate-limit" && waitSeconds > 0
          ? ` Waiting for the limit — next request in about ${waitSeconds}s.`
          : ""}
      </p>
    </div>
  );
}

// ── Preferences ──────────────────────────────────────────────────────────

function PreferencesPanel({
  settings,
  update,
}: {
  settings: StudioSettings;
  update: (patch: Partial<StudioSettings>) => void;
}) {
  return (
    <Panel
      icon={<Gauge className="w-5 h-5" strokeWidth={1.7} />}
      eyebrow="Step 2 · Preferences"
      title="Translation behavior"
      description="Defaults for every book. Higher quality is slower; the fast setting skips some nuance."
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <PreferenceCard title="Source language" help="Pick auto-detect if chapters mix languages.">
          <select
            value={settings.sourceLanguage}
            onChange={(e) => update({ sourceLanguage: e.target.value as SourceLanguage })}
            className="w-full h-10 rounded-lg border border-border bg-background px-3 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/15"
          >
            <option value="auto">Auto-detect (recommended)</option>
            <option value="zh">Chinese (中文)</option>
            <option value="ja">Japanese (日本語)</option>
            <option value="ko">Korean (한국어)</option>
            <option value="en">English</option>
            <option value="es">Spanish</option>
            <option value="fr">French</option>
            <option value="de">German</option>
            <option value="ru">Russian</option>
          </select>
        </PreferenceCard>

        <PreferenceCard title="Quality" help="Balanced is recommended for novels.">
          <div className="grid grid-cols-3 gap-1.5 rounded-lg bg-muted p-1">
            {(["fast", "balanced", "high"] as Quality[]).map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => update({ quality: q })}
                className={cn(
                  "h-8 rounded-md text-sm capitalize transition-all",
                  settings.quality === q
                    ? "bg-card text-foreground shadow-sm font-semibold"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {q}
              </button>
            ))}
          </div>
        </PreferenceCard>

        <PreferenceCard
          title="Glossary chunk size"
          help={`${(settings.glossaryChunkSize ?? 4000).toLocaleString()} characters per engine call. Lower is safer for small free quotas.`}
        >
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={1000}
              max={16000}
              step={500}
              value={settings.glossaryChunkSize ?? 4000}
              onChange={(e) => update({ glossaryChunkSize: Number(e.target.value) })}
              className="flex-1 accent-[var(--primary)]"
            />
            <span className="font-mono text-sm w-14 text-right tabular-nums">
              {(settings.glossaryChunkSize ?? 4000).toLocaleString()}
            </span>
          </div>
        </PreferenceCard>

        <PreferenceCard
          title="Delay between glossary calls"
          help={`${((settings.glossaryChunkDelayMs ?? 3000) / 1000).toFixed(1)} seconds of rest between glossary chunks. Longer is safer for rate limits.`}
        >
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={500}
              max={15000}
              step={500}
              value={settings.glossaryChunkDelayMs ?? 3000}
              onChange={(e) => update({ glossaryChunkDelayMs: Number(e.target.value) })}
              className="flex-1 accent-[var(--primary)]"
            />
            <span className="font-mono text-sm w-14 text-right tabular-nums">
              {((settings.glossaryChunkDelayMs ?? 3000) / 1000).toFixed(1)}s
            </span>
          </div>
        </PreferenceCard>

        <PreferenceCard
          title="Character scan after upload"
          help={
            settings.autoCharacterScan !== false
              ? "When you add a book, one small request reads the opening chapters. A background scan then reads the rest of the book for more characters, with Pause and Stop controls. It waits while a translation runs and pauses when the tab is hidden. To limit API use, it sends one request per 16,000 characters, stops after 20 parts, and stops early after 3 parts in a row with no new characters."
              : "Off. Books are added without a character scan. You can still run Extract on the glossary page."
          }
        >
          <label
            htmlFor="auto-character-scan"
            className="flex min-h-11 items-center justify-between gap-3 cursor-pointer"
          >
            <span className="text-sm text-muted-foreground">
              {settings.autoCharacterScan !== false ? "On" : "Off"}
            </span>
            <Switch
              id="auto-character-scan"
              checked={settings.autoCharacterScan !== false}
              onCheckedChange={(checked) => {
                update({ autoCharacterScan: checked });
                if (!checked) stopAllAutoCharacterScans();
              }}
              aria-label="Extract glossary characters automatically after upload and in the background"
            />
          </label>
        </PreferenceCard>
      </div>
    </Panel>
  );
}

function PreferenceCard({
  title,
  help,
  children,
}: {
  title: string;
  help: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-border bg-background p-4">
      <div className="text-sm font-medium mb-2.5">{title}</div>
      {children}
      <p className="text-xs text-muted-foreground mt-2.5 leading-relaxed">{help}</p>
    </div>
  );
}

// ── Activity log ─────────────────────────────────────────────────────────

function LogsPanel({ refreshKey = 0 }: { refreshKey?: number }) {
  const [logs, setLogs] = useState<ApiCallLog[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const list = await listLogs();
        if (!cancelled) setLogs(list);
      } catch {
        // The log is optional.
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  return (
    <Panel
      icon={<RotateCcw className="w-5 h-5" strokeWidth={1.7} />}
      eyebrow="Diagnostics"
      title="Recent engine activity"
      description="Errors from test calls and translations appear here. Only the latest 500 entries are kept."
    >
      {loading ? (
        <div className="text-sm text-muted-foreground">Loading activity…</div>
      ) : logs.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border p-5 text-sm text-muted-foreground">
          No activity yet. Press <strong className="text-foreground">Test connection</strong> above
          or translate a chapter to see calls here.
        </div>
      ) : (
        <div className="rounded-xl border border-border divide-y divide-border max-h-[280px] overflow-auto thin-scrollbar">
          {logs.slice(0, 40).map((log) => (
            <div key={log.id} className="px-4 py-2.5 flex items-start gap-3 text-sm">
              <span
                className={cn(
                  "mt-0.5 shrink-0 inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide w-16",
                  log.ok ? "text-accent" : "text-destructive",
                )}
              >
                {log.ok ? (
                  <Check className="w-3.5 h-3.5" strokeWidth={2.2} />
                ) : (
                  <AlertCircle className="w-3.5 h-3.5" strokeWidth={2} />
                )}
                {log.ok ? "OK" : "Error"}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-foreground/85 break-words leading-snug">{log.message}</div>
                <div className="text-[11px] text-muted-foreground mt-0.5">
                  {getProviderMeta(log.provider).name} · {formatRelativeTime(log.at)}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}

// ── Backup / restore ─────────────────────────────────────────────────────

function BackupPanel() {
  const askConfirm = useConfirm();
  const [busy, setBusy] = useState(false);

  return (
    <Panel
      icon={<Download className="w-5 h-5" strokeWidth={1.7} />}
      eyebrow="Storage"
      title="Backup & restore"
      description="Download a JSON copy of your library, glossary, and translations. API keys are left out of this file; signed-in cloud sync saves them in your cloud copy."
    >
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const data = await buildBackup();
              const blob = new Blob([JSON.stringify(data, null, 2)], {
                type: "application/json",
              });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = `raynets-backup-${new Date().toISOString().slice(0, 10)}.json`;
              a.click();
              setTimeout(() => URL.revokeObjectURL(url), 5000);
              toast.success("Backup downloaded.");
            } catch (error) {
              toast.error(`Backup failed: ${error instanceof Error ? error.message : "unknown error"}`);
            } finally {
              setBusy(false);
            }
          }}
          className="h-11 px-4 inline-flex items-center gap-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors text-sm font-medium"
        >
          <Download className="w-4 h-4" strokeWidth={1.7} />
          Download backup
        </button>
        <label className="h-11 px-4 inline-flex items-center gap-2 rounded-lg border border-border hover:bg-muted cursor-pointer transition-colors text-sm font-medium">
          <Upload className="w-4 h-4" strokeWidth={1.7} />
          Restore backup
          <input
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.currentTarget.value = "";
              if (!file) return;
              try {
                const raw = await file.text();
                const data = JSON.parse(raw);
                if (!data.version) throw new Error("Missing version field");
                const restoreOk = await askConfirm({
                  title: "Restore backup?",
                  description: "This replaces all current books and translations in this browser.",
                  actionLabel: "Restore",
                  destructive: true,
                });
                if (!restoreOk) return;
                await restoreBackup(data);
                toast.success("Backup restored. Reloading…");
                setTimeout(() => window.location.reload(), 600);
              } catch (err) {
                toast.error(`Restore failed: ${err instanceof Error ? err.message : "unknown"}`);
              }
            }}
          />
        </label>
      </div>
      <p className="mt-3 text-xs text-muted-foreground leading-relaxed">
        On restore, your saved engine API keys in this browser are kept. Everything else,
        including books and glossaries, comes back.
      </p>
    </Panel>
  );
}
