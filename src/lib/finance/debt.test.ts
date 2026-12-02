import { describe, expect, it } from 'vitest'
import { avalanche, debts, endings, payoffByMonth, type Debt, type PlanLike } from './debt.ts'

const plan = (over: Partial<PlanLike>): PlanLike => ({
  id: 'p',
  name: 'Phone',
  start_date: '2026-09-05',
  total_periods: 3,
  monthly_amount: 1000,
  final_amount: null,
  annual_interest_rate: 0,
  ...over,
})

describe('debt', () => {
  it('ranks by rate, then smaller balance first', () => {
    const d = (id: string, rate: number, outstanding: number): Debt => ({ id, name: id, kind: 'installment', rate, outstanding, monthly: 0, endsIn: '' })
    expect(avalanche([d('a', 0, 100), d('b', 12, 5000), d('c', 12, 2000)]).map((x) => x.id)).toEqual(['c', 'b', 'a'])
  })

  it('owes the periods after today, with an odd final one', () => {
    const [d] = debts([plan({ final_amount: 400 })], [], '2026-10-05')
    expect(d.outstanding).toBe(400) // Sep and 5 Oct are posted already; Nov is the odd final one
    expect(d.endsIn).toBe('2026-11')
  })

  it('finds the debt-free month and counts a carried card once', () => {
    const months = payoffByMonth(
      [plan({}), plan({ id: 'q', name: 'Laptop', start_date: '2026-10-20', total_periods: 2, monthly_amount: 500 })],
      [{ id: 'c', name: 'Card A', annual_interest_rate: 16, amount: 300 }],
      '2026-10-10',
    )
    expect(months.map((m) => [m.month, m.due, m.remaining])).toEqual([
      ['2026-10', 800, 1500], // Laptop 20 Oct + the card
      ['2026-11', 1500, 0],
    ])
    expect(months[1].ending).toEqual(['Phone', 'Laptop'])
  })

  it('says what each ending frees from the month after', () => {
    const months = payoffByMonth(
      [plan({}), plan({ id: 'q', name: 'Laptop', start_date: '2026-10-20', total_periods: 4, monthly_amount: 500 })],
      [],
      '2026-10-10',
    )
    expect(endings(months, 1500).map((e) => [e.after, e.ending, e.dueAfter, e.freed])).toEqual([
      ['2026-12', ['Phone'], 500, 1000],
      ['2027-02', ['Laptop'], 0, 500],
    ])
  })

  it('is empty with no debt', () => {
    expect(payoffByMonth([], [], '2026-10-10')).toEqual([])
  })
})

describe('estimateInstallmentInterest', () => {
  it('classifies 0%, low, medium, and high EIR from original principal vs total paid', async () => {
    const { estimateInstallmentInterest } = await import('./debt')
    expect(estimateInstallmentInterest(6000, 6000, 6)).toEqual({
      totalInterest: 0,
      flatMonthlyPct: 0,
      eirAnnualPct: 0,
      level: 'zero',
    })
    // Less paid back than the price: no estimate rather than a false 0%.
    expect(estimateInstallmentInterest(6000, 5800, 6)).toBeNull()
    // 0.35%/mo flat over 6 months -> ~7.1% EIR (low)
    const low = estimateInstallmentInterest(10000, 10210, 6)!
    expect(low.flatMonthlyPct).toBeCloseTo(0.35, 2)
    expect(low.level).toBe('low')

    // 0.74%/mo flat over 6 months -> ~15.0% EIR (medium)
    const med = estimateInstallmentInterest(10000, 10444, 6)!
    expect(med.flatMonthlyPct).toBeCloseTo(0.74, 2)
    expect(med.eirAnnualPct).toBeGreaterThan(14)
    expect(med.eirAnnualPct).toBeLessThan(16)
    expect(med.level).toBe('medium')

    // 1.1%/mo flat over 10 months -> ~23% EIR (high)
    const high = estimateInstallmentInterest(10000, 11100, 10)!
    expect(high.level).toBe('high')
  })
})

describe('splitBundledInterest', () => {
  it('takes the cash price as principal and the rest of each charge as interest', async () => {
    const { splitBundledInterest } = await import('./debt')
    expect(splitBundledInterest(6000, 1021, 6)).toEqual({ monthly: 1000, final: 1000, interest: 21 })
  })

  it('adds principal back to the cash price when it does not divide evenly', async () => {
    const { splitBundledInterest } = await import('./debt')
    expect(splitBundledInterest(10000, 1740, 6)).toEqual({ monthly: 1666.66, final: 1666.7, interest: 73.34 })
  })

  it('leaves a 0% plan and the bank rounding alone', async () => {
    const { splitBundledInterest } = await import('./debt')
    expect(splitBundledInterest(6000, 1000, 6)).toBeNull()
    expect(splitBundledInterest(10000, 1666.67, 6)).toBeNull()
    expect(splitBundledInterest(6000, 900, 6)).toBeNull()
  })
})
