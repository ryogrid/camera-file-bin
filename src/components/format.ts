/** Small display-formatting helpers shared by the panels. Pure functions. */

/** Human-readable byte size, e.g. `1.8 MB`. Exact figures are shown
 *  alongside this wherever the design requires them. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  const text =
    value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, '')
  return `${text} ${units[unit]}`
}

/** Duration for estimates and ETAs, e.g. `24 s`, `1 min 5 s`, `8 min`. */
export function formatDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '—'
  const seconds = Math.round(totalSeconds)
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`
}

/** Relative timestamp for the last-frame chip, e.g. `2 s ago`.
 *  Both arguments are on the same clock (the engines timestamp with
 *  `performance.now()`). */
export function formatTimeAgo(at: number, now: number): string {
  const diff = Math.max(0, now - at)
  if (diff < 1500) return 'just now'
  return `${Math.round(diff / 1000)} s ago`
}
