import { describe, expect, it } from 'vitest'
import { evaluate, REMIND_MS } from './healthState'

const bad = { key: 'k', ok: false, title: 'T', detail: 'd' }
const good = { ...bad, ok: true }
const t0 = '2026-12-28T10:00:00.000Z'

describe('health alert state', () => {
  it('announces a new failure once, then stays quiet', () => {
    const first = evaluate({}, [bad], t0)
    expect(first.posts.map((p) => p.kind)).toEqual(['alert'])
    const again = evaluate(first.next, [bad], '2026-12-28T10:05:00.000Z')
    expect(again.posts).toEqual([])
  })
  it('reminds after the reminder window', () => {
    const first = evaluate({}, [bad], t0)
    const later = evaluate(first.next, [bad], new Date(Date.parse(t0) + REMIND_MS).toISOString())
    expect(later.posts.map((p) => p.kind)).toEqual(['reminder'])
  })
  it('says when it is fixed and forgets it', () => {
    const first = evaluate({}, [bad], t0)
    const fixed = evaluate(first.next, [good], '2026-12-28T10:10:00.000Z')
    expect(fixed.posts.map((p) => p.kind)).toEqual(['recovered'])
    expect(fixed.next).toEqual({})
  })
  it('keeps the state of a check that did not report', () => {
    const first = evaluate({}, [bad], t0)
    expect(evaluate(first.next, [], '2026-12-28T10:10:00.000Z').next).toEqual(first.next)
  })
})
