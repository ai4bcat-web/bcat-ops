/**
 * Alert bookkeeping for the TMS health monitor: pure, so the "post once, remind slowly, say when it's fixed"
 * rules are testable without AWS. A check that is failing is announced the first time, repeated every
 * REMIND_MS while it keeps failing, and announced again as fixed when it passes. A check that did not
 * report this run keeps whatever state it had.
 */
export interface CheckResult { key: string; ok: boolean; title: string; detail: string }
export interface StateEntry { since: string; lastAlertAt: string }
export type HealthState = Record<string, StateEntry>
export interface Post { kind: 'alert' | 'reminder' | 'recovered'; key: string; text: string }

export const REMIND_MS = 3 * 60 * 60 * 1000

export function evaluate(prev: HealthState, results: readonly CheckResult[], nowIso: string): { posts: Post[]; next: HealthState } {
  const now = Date.parse(nowIso)
  const next: HealthState = { ...prev }
  const posts: Post[] = []
  for (const r of results) {
    const was = prev[r.key]
    if (!r.ok) {
      if (!was) {
        next[r.key] = { since: nowIso, lastAlertAt: nowIso }
        posts.push({ kind: 'alert', key: r.key, text: `:rotating_light: *${r.title}*\n${r.detail}` })
      } else if (now - Date.parse(was.lastAlertAt) >= REMIND_MS) {
        next[r.key] = { ...was, lastAlertAt: nowIso }
        posts.push({ kind: 'reminder', key: r.key, text: `:warning: *Still failing: ${r.title}* (since ${was.since})\n${r.detail}` })
      }
    } else if (was) {
      delete next[r.key]
      posts.push({ kind: 'recovered', key: r.key, text: `:white_check_mark: *Fixed: ${r.title}* (was failing since ${was.since})` })
    }
  }
  return { posts, next }
}
