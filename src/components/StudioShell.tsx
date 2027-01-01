// Shared layout shell for the studio pages. Provides the brand bar,
// route tabs, an engine key indicator, and a quiet footer.

import { Link, NavLink, useLocation } from "react-router";
import { motion } from "framer-motion";
import {
  BookOpenCheck,
  Library,
  Menu,
  Settings as SettingsIcon,
  Sun,
  Moon,
  LaptopMinimal,
  X,
  KeyRound,
  BookMarked,
  CircleHelp,
  Coffee,
} from "lucide-react";
import { useSettings } from "@/hooks/use-settings";
import { BackgroundScanBar } from "@/components/BackgroundScanBar";
import { DeepSeekHelperWaitBanner } from "@/components/DeepSeekHelperWaitBanner";
import { getActiveEngine } from "@/lib/translators/types";
import { cn } from "@/lib/utils";
import { useEffect, useState } from "react";

interface StudioShellProps {
  children: React.ReactNode;
  hideChrome?: boolean;
}

const NAV_ITEMS = [
  { to: "/library", label: "Library", icon: Library, match: "/library" },
  { to: "/full-book", label: "Translate a book", icon: BookOpenCheck, match: "/full-book" },
  { to: "/settings", label: "Settings", icon: SettingsIcon, match: "/settings" },
  { to: "/how-to-use", label: "Guide", icon: CircleHelp, match: "/how-to-use" },
];

export function StudioShell({ children, hideChrome }: StudioShellProps) {
  const { settings, update } = useSettings();
  const location = useLocation();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Close mobile menu on route change
  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const pref = settings.themePref;
    const root = document.documentElement;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const inLowLightHours = () => {
      const h = new Date().getHours();
      return h >= 20 || h < 7;
    };
    const apply = () => {
      const isDark =
        pref === "dark" || (pref === "system" && (mq.matches || inLowLightHours()));
      root.classList.toggle("dark", isDark);
    };
    apply();
    if (pref === "system") {
      mq.addEventListener("change", apply);
      const timer = window.setInterval(apply, 60_000);
      return () => {
        mq.removeEventListener("change", apply);
        window.clearInterval(timer);
      };
    }
    return () => window.clearInterval(0);
  }, [settings.themePref]);

  const ThemeIcon =
    settings.themePref === "dark"
      ? Moon
      : settings.themePref === "light"
        ? Sun
        : LaptopMinimal;

  const engine = getActiveEngine(settings);

  return (
    <div className="min-h-screen flex flex-col bg-background">
      {!hideChrome && (
        <header className="border-b border-border/80 sticky top-0 z-40 bg-background/85 backdrop-blur-md">
          <div className="mx-auto max-w-[1200px] px-5 sm:px-8 h-16 flex items-center justify-between gap-4">
            <Link
              to="/"
              className="flex items-center gap-2.5 min-w-0 group"
              aria-label="RaynETS home"
            >
              <span className="w-9 h-9 rounded-lg bg-foreground text-background grid place-items-center shrink-0">
                <BookMarked className="w-4.5 h-4.5" strokeWidth={1.6} />
              </span>
              <span className="flex flex-col leading-none min-w-0">
                <span className="font-display text-lg font-semibold tracking-tight truncate">
                  RaynETS
                </span>
                <span className="hidden lg:block text-[10px] uppercase tracking-[0.16em] text-muted-foreground mt-1">
                  EPUB translation studio
                </span>
              </span>
            </Link>

            <nav className="hidden md:flex items-center gap-1" aria-label="Main">
              {NAV_ITEMS.map((item) => (
                <StudioTab
                  key={item.to}
                  to={item.to}
                  label={item.label}
                  active={location.pathname.startsWith(item.match)}
                />
              ))}
            </nav>

            <div className="flex items-center gap-1.5">
              <Link
                to="/settings"
                className={cn(
                  "hidden lg:inline-flex items-center gap-1.5 h-8 px-3 rounded-full border text-xs font-medium whitespace-nowrap transition-colors",
                  engine.ready
                    ? "border-accent/30 bg-accent/[0.07] text-accent hover:bg-accent/10"
                    : "border-primary/35 bg-primary/[0.06] text-primary hover:bg-primary/10",
                )}
                title={
                  engine.ready
                    ? engine.meta.requiresKey
                      ? `${engine.meta.name} key saved in this browser`
                      : `${engine.meta.name} runs through the helper on your computer`
                    : `Add your ${engine.meta.name} API key`
                }
              >
                <KeyRound className="w-3.5 h-3.5" strokeWidth={1.7} />
                {engine.ready ? `${engine.meta.shortName} ready` : "Add API key"}
              </Link>

              <a
                href="https://ko-fi.com/raynjee"
                target="_blank"
                rel="noreferrer noopener"
                aria-label="Support on Ko-fi"
                title="Support Rayn on Ko-fi"
                className="inline-flex items-center h-11 w-11 xl:w-auto xl:px-4 justify-center xl:justify-start gap-1.5 rounded-full border border-border bg-card text-xs font-medium text-muted-foreground hover:text-foreground hover:border-primary/40 hover:bg-muted transition-colors shrink-0"
              >
                <Coffee className="w-4 h-4 text-primary" strokeWidth={1.8} />
                <span className="hidden xl:inline">Ko-fi</span>
              </a>

              <button
                onClick={() => update({ themePref: nextTheme(settings.themePref) })}
                aria-label={`Theme: ${settings.themePref}. Switch theme`}
                title={`Theme: ${settings.themePref}`}
                className="w-10 h-10 grid place-items-center rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
              >
                <ThemeIcon className="w-4.5 h-4.5" strokeWidth={1.5} />
              </button>

              <button
                onClick={() => setMobileMenuOpen((v) => !v)}
                aria-label={mobileMenuOpen ? "Close menu" : "Open menu"}
                aria-expanded={mobileMenuOpen}
                className="md:hidden w-10 h-10 grid place-items-center rounded-lg text-foreground hover:bg-muted transition-colors"
              >
                {mobileMenuOpen ? (
                  <X className="w-5 h-5" strokeWidth={1.5} />
                ) : (
                  <Menu className="w-5 h-5" strokeWidth={1.5} />
                )}
              </button>
            </div>
          </div>

          {/* Mobile slide-down menu */}
          {mobileMenuOpen && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              transition={{ duration: 0.18 }}
              className="md:hidden border-t border-border bg-background overflow-hidden"
            >
              <nav className="px-5 py-4 flex flex-col gap-1.5" aria-label="Mobile">
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const active = location.pathname.startsWith(item.match);
                  return (
                    <Link
                      key={item.to}
                      to={item.to}
                      className={cn(
                        "h-12 px-4 inline-flex items-center gap-3 rounded-lg text-sm font-medium transition-colors",
                        active
                          ? "bg-primary text-primary-foreground"
                          : "text-foreground hover:bg-muted",
                      )}
                    >
                      <Icon className="w-4.5 h-4.5" strokeWidth={1.6} />
                      {item.label}
                    </Link>
                  );
                })}
                <div className="my-1.5 border-t border-border" />
                <a
                  href="https://ko-fi.com/raynjee"
                  target="_blank"
                  rel="noreferrer noopener"
                  className="h-12 px-4 inline-flex items-center gap-3 rounded-lg text-sm font-medium text-foreground hover:bg-muted transition-colors"
                >
                  <Coffee className="w-4.5 h-4.5 text-primary" strokeWidth={1.6} />
                  Buy me a coffee
                  <span className="ml-auto text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
                    Ko-fi
                  </span>
                </a>
              </nav>
            </motion.div>
          )}
        </header>
      )}

      <DeepSeekHelperWaitBanner />

      <BackgroundScanBar />

      <motion.main
        key={location.pathname}
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.22 }}
        className="flex-1 w-full"
      >
        {children}
      </motion.main>

      {!hideChrome && (
        <footer className="border-t border-border/80 bg-background/70">
          <div className="mx-auto max-w-[1200px] px-5 sm:px-8 py-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs text-muted-foreground">
            <p className="leading-relaxed">
              <span className="font-display text-sm text-foreground">RaynETS</span> · Translate
              stories. Keep their soul. Everything stays in your browser.
            </p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <a
                href="https://ko-fi.com/raynjee"
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex items-center gap-1.5 hover:text-foreground transition-colors"
              >
                <Coffee className="w-3.5 h-3.5 text-primary" strokeWidth={1.8} />
                Buy me a coffee
              </a>
              <Link to="/how-to-use" className="hover:text-foreground transition-colors">
                Guide
              </Link>
              <Link to="/settings" className="hover:text-foreground transition-colors">
                Settings
              </Link>
              <a
                href="https://github.com/raynjee/raynjee.github.io"
                target="_blank"
                rel="noreferrer noopener"
                className="hover:text-foreground transition-colors"
              >
                Original project by Rayn
              </a>
            </div>
          </div>
        </footer>
      )}
    </div>
  );
}

function StudioTab({
  to,
  label,
  active,
}: {
  to: string;
  label: string;
  active: boolean;
}) {
  return (
    <NavLink
      to={to}
      className={cn(
        "relative px-4 h-10 inline-flex items-center text-sm rounded-lg whitespace-nowrap transition-colors",
        active
          ? "text-foreground font-semibold bg-muted"
          : "text-muted-foreground hover:text-foreground hover:bg-muted/60",
      )}
    >
      {label}
    </NavLink>
  );
}

function nextTheme(p: "light" | "dark" | "system"): "light" | "dark" | "system" {
  const order: Array<"light" | "dark" | "system"> = ["light", "dark", "system"];
  return order[(order.indexOf(p) + 1) % order.length];
}
