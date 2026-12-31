// Reactive cloud-sync state for the Settings panel.

import { useSyncExternalStore } from "react";
import { getCloudSyncView, subscribeCloudSync } from "@/lib/cloud-sync";

export function useCloudSync() {
  return useSyncExternalStore(subscribeCloudSync, getCloudSyncView, getCloudSyncView);
}
