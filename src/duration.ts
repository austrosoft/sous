/** "45s", "2m 30s" or "1h 5m". */
export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  if (!m) return `${r}s`;
  return r ? `${m}m ${r}s` : `${m}m`;
}
