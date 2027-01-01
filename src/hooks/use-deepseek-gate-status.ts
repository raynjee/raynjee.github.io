// Shared polling hook for the DeepSeek gate state. One interval per mounted
// consumer, and no re-render when the state did not change.

import { useEffect, useState } from "react";
import { getDeepSeekGateStatus, type DeepSeekGateStatus } from "@/lib/translators/deepseek-gate";

function sameStatus(a: DeepSeekGateStatus, b: DeepSeekGateStatus): boolean {
  return (
    a.used === b.used &&
    a.limit === b.limit &&
    a.active === b.active &&
    a.waitReason === b.waitReason &&
    a.waitMs === b.waitMs
  );
}

export function useDeepSeekGateStatus(intervalMs = 500): DeepSeekGateStatus {
  const [status, setStatus] = useState(() => getDeepSeekGateStatus());

  useEffect(() => {
    const id = window.setInterval(() => {
      const next = getDeepSeekGateStatus();
      setStatus((previous) => (sameStatus(previous, next) ? previous : next));
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);

  return status;
}
