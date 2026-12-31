// Live "Fastest API" and "Least busy API" labels for engine sections.
// Refreshes when new speed samples or API activity are recorded.

import { useEffect, useState } from "react";
import type { ProviderConfig } from "@/lib/types";
import {
  SPEED_UPDATED_EVENT,
  getEngineHighlights,
  type EngineHighlights,
} from "@/lib/translators/speed";

export function useEngineHighlights(providers: ProviderConfig[]): EngineHighlights {
  const [highlights, setHighlights] = useState<EngineHighlights>(() =>
    getEngineHighlights(providers),
  );

  useEffect(() => {
    const refresh = () => setHighlights(getEngineHighlights(providers));
    refresh();
    window.addEventListener(SPEED_UPDATED_EVENT, refresh);
    window.addEventListener("storage", refresh);
    const timer = window.setInterval(refresh, 20_000);
    return () => {
      window.removeEventListener(SPEED_UPDATED_EVENT, refresh);
      window.removeEventListener("storage", refresh);
      window.clearInterval(timer);
    };
  }, [providers]);

  return highlights;
}
