// Debt payoff (SPEC §4.5, DESIGN.md §6.4): which debt to pay first, when the
// household is debt-free, and what is left each month once debts are paid.
// A plan owes its periods dated after today: every period is already a
// posted row (ADR-0001), so a past one is either paid or sits on a card bill.
// A card counts only a bill carried past its due date — never
// cardOutstanding, which already holds every future period and would count
// each plan twice.

import { periodCharge, periodDate } from './billingCycle.ts'

export interface PlanLike {
  id: string
  name: string
  start_date: string
  total_periods: number
  monthly_amount: number
  final_amount: number | null
  period_interest?: number | null
  annual_interest_rate: number
}

export interface Debt {
  id: string
  name: string
  kind: 'installment' | 'card'
  /** % per year (DESIGN.md §6.4). */
  rate: number
  outstanding: number
  /** What it takes each month; a carried card bill is due in full. */
  monthly: number
  /** yyyy-MM of the last payment. */
  endsIn: string
}

export interface CarriedCard {
  id: string
  name: string
  annual_interest_rate: number
  amount: number
}

function futurePeriods(p: PlanLike, today: string) {
  const out: { month: string; amount: number }[] = []
  for (let n = 1; n <= p.total_periods; n++) {
    const date = periodDate(p.start_date, n)
    if (date <= today) continue
    out.push({ month: date.slice(0, 7), amount: periodCharge(p, n) })
  }
  return out
}

export function debts(plans: PlanLike[], carried: CarriedCard[], today: string): Debt[] {
  const list: Debt[] = []
  for (const p of plans) {
    const periods = futurePeriods(p, today)
    if (!periods.length) continue
    list.push({
      id: p.id,
      name: p.name,
      kind: 'installment',
      rate: p.annual_interest_rate,
      outstanding: periods.reduce((s, x) => s + x.amount, 0),
      monthly: p.monthly_amount + (p.period_interest ?? 0),
      endsIn: periods[periods.length - 1].month,
    })
  }
  for (const c of carried) {
    if (c.amount <= 0) continue
    list.push({ id: c.id, name: c.name, kind: 'card', rate: c.annual_interest_rate, outstanding: c.amount, monthly: c.amount, endsIn: today.slice(0, 7) })
  }
  return avalanche(list)
}

/** Most expensive first; on a tie the smaller one, so a debt actually closes (§6.4). */
export function avalanche(list: Debt[]): Debt[] {
  return [...list].sort((a, b) => b.rate - a.rate || a.outstanding - b.outstanding)
}

export interface EstimatedInterest {
  totalInterest: number
  /** Flat % per month as Thai cards advertise it: (totalPaid - principal) / (principal × periods) × 100. */
  flatMonthlyPct: number
  /** True annualised Effective Interest Rate (EIR, reducing balance) for comparing against card APR (16%) / loans (25%). */
  eirAnnualPct: number
  level: 'zero' | 'low' | 'medium' | 'high'
}

/**
 * Computes total interest, flat monthly %, and true annualised EIR from the original
 * cash price (`principal`) and the sum of all installment payments (`totalPaid`).
 */
export function estimateInstallmentInterest(
  principal: number,
  totalPaid: number,
  periods: number,
): EstimatedInterest | null {
  if (!(principal > 0) || !(totalPaid > 0) || !(periods > 0)) return null
  const diff = Math.round((totalPaid - principal) * 100) / 100
  // Paying back less than the price is not 0% interest: the figures don't belong together.
  if (diff <= -1) return null
  if (diff <= 0.01) {
    return { totalInterest: 0, flatMonthlyPct: 0, eirAnnualPct: 0, level: 'zero' }
  }
  const flatMonthlyPct = Math.round((diff / (principal * periods)) * 10000) / 100
  const monthly = totalPaid / periods
  // Solve principal = sum_{k=1..periods} monthly / (1 + r)^k via binary search on monthly rate r.
  let lo = 0
  let hi = 1
  for (let i = 0; i < 45; i++) {
    const mid = (lo + hi) / 2
    const pv = mid === 0 ? totalPaid : monthly * ((1 - (1 + mid) ** -periods) / mid)
    if (pv > principal) lo = mid
    else hi = mid
  }
  const eirAnnualPct = Math.round(((lo + hi) / 2) * 12 * 10000) / 100
  const level: EstimatedInterest['level'] =
    eirAnnualPct <= 10 ? 'low' : eirAnnualPct <= 18 ? 'medium' : 'high'
  return { totalInterest: diff, flatMonthlyPct, eirAnnualPct, level }
}

/**
 * Splits a card's bundled period charge into principal and a flat interest line
 * (0036), given the cash price it was converted from. Principal adds back to the
 * cash price exactly (the last period absorbs the satang); interest is what the
 * regular period charges on top. Null when there is nothing to split: under a
 * baht of difference in total is the bank's rounding, not interest.
 */
export function splitBundledInterest(
  principal: number,
  monthlyCharge: number,
  periods: number,
): { monthly: number; final: number; interest: number } | null {
  if (!(principal > 0) || !(periods > 0) || monthlyCharge * periods - principal < 1) return null
  const cents = Math.round(principal * 100)
  const monthly = Math.floor(cents / periods)
  const interest = Math.round(monthlyCharge * 100) - monthly
  if (interest <= 0) return null
  return { monthly: monthly / 100, final: (cents - monthly * (periods - 1)) / 100, interest: interest / 100 }
}

const satang = (x: number) => Math.round(x * 100) / 100

/** The principal schedule of a fixed payment at monthly rate r: each period's principal and the balance it is paid off. */
function amortize(price: number, r: number, periods: number): { principal: number; balance: number }[] {
  const payment = (price * r) / (1 - (1 + r) ** -periods)
  const out: { principal: number; balance: number }[] = []
  let balance = price
  for (let k = 0; k < periods; k++) {
    const principal = payment - balance * r
    out.push({ principal, balance })
    balance -= principal
  }
  return out
}

/** Whether `interest` is the balance's interest for a whole number of days (actual/365) at monthly rate r. */
function isDaysOfInterest(balance: number, r: number, interest: number): boolean {
  const perDay = (balance * r * 12) / 365
  const days = Math.round(interest / perDay)
  return days >= 1 && days <= 31 && Math.abs(satang(perDay * days) - interest) <= 0.01
}

/**
 * A card plan on the falling balance (DESIGN §6.4): principal follows a fixed
 * payment at a monthly rate the bank quotes to 0.01%, and each period's interest
 * is the balance's interest for the days the period ran (actual/365), so period 1,
 * which starts on the conversion day, is short. Given the price and period 1's
 * principal and interest: the monthly rate and the interest the plan will cost.
 * Null unless the principal fits a quoted rate to 5 satang and the interest a
 * whole number of days to the satang: anything else is a different plan and
 * nothing is assumed about it. Later periods' interest is estimated at a month each.
 */
export function reducingBalanceFit(
  price: number,
  firstPrincipal: number,
  firstInterest: number,
  periods: number,
): { monthlyPct: number; totalInterest: number } | null {
  if (!(price > 0) || !(firstPrincipal > 0) || !(firstInterest > 0) || !(periods > 1)) return null
  if (firstPrincipal >= price / periods) return null // equal principal or more: not this shape
  // Period 1's principal falls as the rate rises: find the rate, then the quoted rate nearest it.
  let lo = 0
  let hi = 0.1
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2
    if (amortize(price, mid, periods)[0].principal > firstPrincipal) lo = mid
    else hi = mid
  }
  const monthlyPct = Math.round(((lo + hi) / 2) * 10000) / 100
  const r = monthlyPct / 100
  if (!(r > 0)) return null
  const schedule = amortize(price, r, periods)
  if (Math.abs(schedule[0].principal - firstPrincipal) > 0.05) return null
  if (!isDaysOfInterest(price, r, firstInterest)) return null
  const later = schedule.slice(1).reduce((s, p) => s + satang(p.balance * r), 0)
  return { monthlyPct, totalInterest: satang(firstInterest + later) }
}

/**
 * Whether a later period of a falling-balance plan is the card's: its principal is
 * the schedule's period k (to 10 satang, for the bank's rounding along the way) and
 * its interest a whole number of days on the balance before it.
 */
export function reducingBalancePeriodFits(
  price: number,
  monthlyPct: number,
  periods: number,
  k: number,
  principal: number,
  interest: number,
): boolean {
  const r = monthlyPct / 100
  if (!(price > 0) || !(r > 0) || k < 1 || k > periods) return false
  const p = amortize(price, r, periods)[k - 1]
  return Math.abs(p.principal - principal) <= 0.1 && isDaysOfInterest(p.balance, r, interest)
}

export interface DebtMonth {
  month: string
  due: number
  /** Owed after this month's payments. */
  remaining: number
  /** Plans whose last payment is this month. */
  ending: string[]
}

/** Month by month from this month until the last debt is paid; empty when there is no debt. */
export function payoffByMonth(plans: PlanLike[], carried: CarriedCard[], today: string): DebtMonth[] {
  const thisMonth = today.slice(0, 7)
  const due = new Map<string, number>()
  const ending = new Map<string, string[]>()
  const add = (month: string, amount: number) => due.set(month, (due.get(month) ?? 0) + amount)
  for (const p of plans) {
    const periods = futurePeriods(p, today)
    for (const x of periods) add(x.month, x.amount)
    if (periods.length) {
      const last = periods[periods.length - 1].month
      ending.set(last, [...(ending.get(last) ?? []), p.name])
    }
  }
  for (const c of carried) if (c.amount > 0) add(thisMonth, c.amount)
  if (!due.size) return []

  const last = [...due.keys()].sort().at(-1)!
  let remaining = [...due.values()].reduce((s, x) => s + x, 0)
  const months: DebtMonth[] = []
  for (let m = thisMonth; m <= last; m = nextMonth(m)) {
    const d = due.get(m) ?? 0
    remaining -= d
    months.push({ month: m, due: d, remaining: Math.max(0, Math.round(remaining * 100) / 100), ending: ending.get(m) ?? [] })
  }
  return months
}

export interface PlanEnding {
  /** yyyy-MM of the last payment. */
  month: string
  /** The first month without it. */
  after: string
  ending: string[]
  /** Debt due from `after` on. */
  dueAfter: number
  /** What this ending frees each month, against the step before it (the first against `dueNow`). */
  freed: number
}

/** The months plans end, read as steps down from `dueNow`. */
export function endings(months: DebtMonth[], dueNow: number): PlanEnding[] {
  let before = dueNow
  return months
    .filter((m) => m.ending.length)
    .map((m) => {
      const after = nextMonth(m.month)
      const dueAfter = months.find((x) => x.month === after)?.due ?? 0
      const freed = before - dueAfter
      before = dueAfter
      return { month: m.month, after, ending: m.ending, dueAfter, freed }
    })
}

function nextMonth(m: string): string {
  const [y, mo] = m.split('-').map(Number)
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`
}
