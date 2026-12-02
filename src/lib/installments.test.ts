import { describe, expect, it } from 'vitest'
import { interestSourceKey, periodSourceKey } from './installmentMaterialiser'
import { unclearedPeriodRowIds } from './installments'

describe('unclearedPeriodRowIds', () => {
  // Three periods, each with its interest line.
  const rows = [1, 2, 3].flatMap((n) => [
    { id: `p${n}`, source_key: periodSourceKey('plan-1', n) },
    { id: `i${n}`, source_key: interestSourceKey('plan-1', n) },
  ])

  it('takes every period not ticked as paid, with its interest line', () => {
    expect(unclearedPeriodRowIds(rows, new Set([1]), new Set())).toEqual(['p2', 'i2', 'p3', 'i3'])
  })

  it('keeps a period whose Debt was repaid, even when it is not ticked', () => {
    // The interest line of period 3 was settled between members: period 3 stays whole.
    expect(unclearedPeriodRowIds(rows, new Set([1]), new Set(['i3']))).toEqual(['p2', 'i2'])
  })

  it('takes nothing once every period is cleared, and ignores rows that are not periods', () => {
    expect(unclearedPeriodRowIds(rows, new Set([1, 2, 3]), new Set())).toEqual([])
    expect(unclearedPeriodRowIds([{ id: 'x', source_key: 'import:transactions:4' }], new Set(), new Set())).toEqual([])
  })
})
