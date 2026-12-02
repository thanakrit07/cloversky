import { describe, expect, it } from 'vitest'
import { buildPeriodRows, interestSourceKey, parsePeriodSourceKey, periodDescription, periodSourceKey } from './installmentMaterialiser'

describe('periodSourceKey', () => {
  it('round-trips through the parser', () => {
    const key = periodSourceKey('abc-123', 7)
    expect(parsePeriodSourceKey(key)).toEqual({ installmentId: 'abc-123', periodNo: 7, interest: false })
  })
  it('tells a period\'s interest line from the period, under the same period number', () => {
    expect(parsePeriodSourceKey(interestSourceKey('abc-123', 7))).toEqual({ installmentId: 'abc-123', periodNo: 7, interest: true })
  })
})

describe('parsePeriodSourceKey', () => {
  it('rejects keys from other sources', () => {
    // Sheet-import keys share the column but not the meaning (§9).
    expect(parsePeriodSourceKey('transactions:row-42')).toBeNull()
  })

  it('rejects a null key', () => {
    expect(parsePeriodSourceKey(null)).toBeNull()
  })

  it('rejects a non-numeric period', () => {
    expect(parsePeriodSourceKey('installment:abc:notanumber')).toBeNull()
  })

  it('rejects a missing installment id', () => {
    expect(parsePeriodSourceKey('installment::3')).toBeNull()
  })
})

describe('buildPeriodRows', () => {
  const plan = {
    id: 'plan-1',
    category_id: 'cat-1',
    start_date: '2026-11-18',
    total_periods: 3,
    monthly_amount: 1000,
    final_amount: 1000.01,
    period_interest: null as number | null,
    owner_id: 'member-1',
    card_id: 'card-1',
    account_id: null,
    note: 'Kitchen upgrade',
  }

  it("writes the plan's Details on every period it posts", () => {
    const rows = buildPeriodRows('hh-1', plan, new Set())
    expect(rows.map((r) => r.description)).toEqual(['Kitchen upgrade', 'Kitchen upgrade', 'Kitchen upgrade'])
    // The name stays out of the row: it is composed from the plan when shown (ADR-0016).
    expect(rows.every((r) => r.note === null)).toBe(true)
  })

  it('writes the Details on the interest line too', () => {
    const rows = buildPeriodRows('hh-1', { ...plan, period_interest: 65 }, new Set())
    const interest = rows.filter((r) => String(r.source_key).endsWith(':interest'))
    expect(interest).toHaveLength(3)
    expect(interest.every((r) => r.description === 'Kitchen upgrade')).toBe(true)
  })

  it('writes an empty Details, never null, when the plan has none', () => {
    const rows = buildPeriodRows('hh-1', { ...plan, note: null, period_interest: 65 }, new Set())
    expect(rows.every((r) => r.description === '')).toBe(true)
  })

  it('posts only what is missing, and the final period carries its own amount', () => {
    const rows = buildPeriodRows('hh-1', plan, new Set([periodSourceKey('plan-1', 1)]))
    expect(rows.map((r) => r.source_key)).toEqual([periodSourceKey('plan-1', 2), periodSourceKey('plan-1', 3)])
    expect(rows.map((r) => r.amount)).toEqual([1000, 1000.01])
  })
})

describe('periodDescription', () => {
  it('trims, and turns no Details into an empty string', () => {
    expect(periodDescription('  Kitchen upgrade ')).toBe('Kitchen upgrade')
    expect(periodDescription(null)).toBe('')
  })
})
