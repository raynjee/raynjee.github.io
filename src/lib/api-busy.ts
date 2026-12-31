// Tracks foreground API work (translation and manual glossary scans) so the
// automatic background character scan can wait instead of sending requests at
// the same time and using extra API quota.

let activeCount = 0;

export function beginForegroundApiWork(): void {
  activeCount++;
}

export function endForegroundApiWork(): void {
  activeCount = Math.max(0, activeCount - 1);
}

export function isForegroundApiWorkActive(): boolean {
  return activeCount > 0;
}
