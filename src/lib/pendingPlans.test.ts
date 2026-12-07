import { describe, expect, it } from 'vitest'
import { outstandingPendingPlans, type PendingPlan } from './pendingPlans'

const waiting = (sourceKey: string): PendingPlan => ({
  id: `p-${sourceKey}`,
  source_key: sourceKey,
  description: 'DEMO SOFA 001/006',
  statement_date: '2026-11-18',
  amount: 1048,
  period_no: 1,
  total_periods: 6,
  account_id: null,
  card_id: 'card-1',
  prefill: { name: 'DEMO SOFA', kind: 'expense', categoryId: null, amount: 6288, ownerId: null, from: { accountId: null, cardId: 'card-1' }, date: '2026-11-18', sourceKey },
  created_at: '2026-11-20T00:00:00Z',
})

describe('outstandingPendingPlans', () => {
  it('drops a line once a plan made from it exists, keeps the rest', () => {
    const pending = [waiting('line-a'), waiting('line-b')]
    expect(outstandingPendingPlans(pending, [{ source_key: 'line-a' }, { source_key: null }]).map((p) => p.source_key)).toEqual(['line-b'])
  })

  it('keeps every line while no plan carries a statement key', () => {
    expect(outstandingPendingPlans([waiting('line-a')], [{ source_key: null }, { source_key: 'import:installments:3' }])).toHaveLength(1)
  })
})
