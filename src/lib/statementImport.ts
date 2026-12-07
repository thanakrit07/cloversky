// Monthly statement import (ADR-0019). Turns staged statement records into rows
// the review screen can show, each with an identity (source_key) so the same
// line uploaded twice, or two statements whose periods overlap, never inserts
// twice. Matching against hand-entered rows is only ever a suggestion: the
// household confirms it on screen.
import { supabase } from './supabase'
import { parseAmount, parseDate } from './import/values'
import type { TransactionKind, Transaction } from './transactions'
import type { Category } from './categories'
import { computeShareRows, rescaleTransactionShares } from './transactionShares'
import { interestSourceKey, periodSourceKey } from './installmentMaterialiser'
import { normalizeStatementText } from './statements/normalize'

export { normalizeStatementText }

export type RowStatus = 'error' | 'imported' | 'match' | 'review' | 'new'

export interface StatementRow {
  line: number
  status: RowStatus
  issue: string | null
  date: string
  postedDate: string | null
  kind: TransactionKind
  amount: number
  /** The statement's own text for the line, kept in `description` (ADR-0020); `note` stays the household's. */
  description: string
  /**
   * What the household calls the line, typed in review: written as the row's
   * Name (`note`). The statement text stays in `description`, and the row's
   * source_key comes from that text, so naming a line never makes a second
   * import of the same file add it again.
   */
  name?: string
  categoryId: string | null
  fromAccountId: string | null
  fromCardId: string | null
  toAccountId: string | null
  toCardId: string | null
  sourceKey: string
  /** The name after the account on a transfer line, as printed; what the app is asked "who is this?" about. */
  counterparty: string
  /** The statement file this line was read from, when it came from a PDF. */
  file: string
  /** CSV's Owner column as written (a member's name, "shared", or blank). */
  ownerHint: string
  /** For 'match': the hand-entered row the screen suggests this line is. */
  matchId: string | null
  /** An installment period the app has no plan for: never imported, the plan posts it. */
  needsPlan: boolean
  /** Which period of how many, for an installment line. */
  installment: { k: number; total: number } | null
  /** The card's interest line for that period, when the statement printed one. */
  periodInterest: number | null
  /** For a 'match' on a period a plan posted at another amount: what its rows become. */
  override: PeriodOverride | null
  /** Original purchase (and its canceling CR line) converted into this installment in the same batch. */
  convertedFrom: { text: string; date: string; amount: number; category: string; creditText: string; creditDate: string } | null
}

/**
 * A plan's period set to what the statement says it cost (D15 amended,
 * ADR-0024): the period row is `matchId`, its interest row `interestId`.
 * A plan that posts no interest row of its own takes the interest inside
 * the period, so the card's total is still what the ledger holds.
 */
export interface PeriodOverride {
  interestId: string | null
  principal: number
  interest: number
  wasPrincipal: number
  wasInterest: number
}

export interface StatementContext {
  accounts: { id: string; name: string }[]
  cards: { id: string; name: string }[]
  categories: Pick<Category, 'id' | 'name' | 'kind' | 'archived' | 'system'>[]
  existing: Pick<Transaction, 'id' | 'date' | 'amount' | 'source' | 'source_key' | 'from_account_id' | 'from_card_id'>[]
}

// Staging writes this into Details for an installment line whose plan the app
// doesn't have yet: it's shown, never imported — creating the plan posts it.
export const NEEDS_PLAN = 'needs-installment-plan'
const MATCH_WINDOW_DAYS = 3

// FNV-1a: stable, synchronous, and only has to tell descriptions apart within
// one instrument-date-amount bucket, not resist anyone.
function hash(text: string): string {
  let h = 0x811c9dc5
  for (const ch of text.normalize('NFC')) {
    h ^= ch.codePointAt(0)!
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000
}

export function buildStatementRows(rows: Record<string, string>[], ctx: StatementContext): StatementRow[] {
  const byName = <T extends { name: string }>(list: T[], name: string) => list.filter((x) => x.name.trim() === name.trim())
  const liveCategories = ctx.categories.filter((c) => !c.archived && !c.system)
  const existingKeys = new Set(ctx.existing.map((t) => t.source_key).filter(Boolean))
  const claimed = new Set<string>()
  const seen = new Map<string, number>()

  function instrument(name: string): { accountId: string | null; cardId: string | null; issue: string | null } {
    if (!name.trim()) return { accountId: null, cardId: null, issue: 'No account or card' }
    const a = byName(ctx.accounts, name)
    const c = byName(ctx.cards, name)
    if (a.length + c.length === 0) return { accountId: null, cardId: null, issue: `Unknown account or card "${name}"` }
    if (a.length + c.length > 1) return { accountId: null, cardId: null, issue: `"${name}" names more than one account or card` }
    return { accountId: a[0]?.id ?? null, cardId: c[0]?.id ?? null, issue: null }
  }

  return rows.map((raw, i) => {
    const issues: string[] = []
    const date = parseDate(raw['Date'] ?? '', 'dmy')
    if (!date) issues.push('Invalid date')
    const postedRaw = (raw['Posted date'] ?? '').trim()
    const postedDate = postedRaw ? parseDate(postedRaw, 'dmy') : null
    if (postedRaw && !postedDate) issues.push('Invalid posting date')
    const kind = (raw['Kind'] ?? '').trim() as TransactionKind
    if (!['income', 'expense', 'transfer'].includes(kind)) issues.push(`Invalid kind "${raw['Kind']}"`)
    const amount = parseAmount(raw['Amount'] ?? '')
    if (amount == null || amount <= 0) issues.push('Amount must be positive (a refund is income under Refund)')
    const description = (raw['Description'] ?? '').trim()

    const from = instrument(raw['Account or card'] ?? '')
    if (from.issue) issues.push(from.issue)
    let to = { accountId: null as string | null, cardId: null as string | null }
    if (kind === 'transfer') {
      const t = instrument(raw['To account or card'] ?? '')
      if (t.issue) issues.push(`Destination: ${t.issue}`)
      to = t
    }

    // A period a plan already posted: it keeps the plan's category, so only its amount is read here.
    const planId = (raw['Plan'] ?? '').trim()
    let categoryId: string | null = null
    const categoryName = (raw['Category'] ?? '').trim()
    if (kind !== 'transfer' && !planId) {
      const matches = liveCategories.filter((c) => c.kind === kind && c.name === categoryName)
      if (matches.length === 1) categoryId = matches[0].id
      else issues.push(matches.length ? `Category "${categoryName}" is ambiguous` : `Unknown ${kind} category "${categoryName}"`)
    }

    const needsPlan = (raw['Details'] ?? '').trim() === NEEDS_PLAN
    if (needsPlan) issues.unshift('Installment with no plan in the app — create the plan first')
    const period = /^(\d+)\/(\d+)$/.exec((raw['Installment'] ?? '').trim())
    const installment = period ? { k: Number(period[1]), total: Number(period[2]) } : null

    // A line's key follows the statement it came from, not how the app has since
    // classified it, so an overlapping statement imported after the household
    // says who a name is still finds the line it already has. A transfer is the
    // exception: both of its statements describe it differently, so it is keyed
    // by its two ends and day alone and the second statement's copy is a duplicate.
    const statement = raw['Statement'] ? instrument(raw['Statement']) : from
    const key = (id: { accountId: string | null; cardId: string | null }) => id.accountId ?? id.cardId
    const amountKey = (amount ?? 0).toFixed(2)
    const base =
      kind === 'transfer'
        ? `stmt:transfer:${key(from)}>${key(to)}:${date}:${amountKey}`
        : `stmt:${key(statement)}:${date}:${amountKey}:${hash(description)}`
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    const sourceKey = `${base}:${n}`

    let status: RowStatus = 'new'
    let matchId: string | null = null
    let override: PeriodOverride | null = null
    const periodInterest = Number(raw['Interest']) || null
    if (planId && installment && !issues.length) {
      const periodRow = ctx.existing.find((t) => t.source_key === periodSourceKey(planId, installment.k))
      const interestRow = ctx.existing.find((t) => t.source_key === interestSourceKey(planId, installment.k)) ?? null
      if (!periodRow) issues.push('The plan has not posted this period yet')
      else {
        const charged = (amount ?? 0) + (periodInterest ?? 0)
        // A line with no interest of its own is one bundled charge: the plan's interest row
        // keeps its figure and the principal takes what is left.
        const interest = !interestRow ? 0 : (periodInterest ?? (interestRow.amount < charged ? interestRow.amount : 0))
        const principal = Math.round((charged - interest) * 100) / 100
        override = { interestId: interestRow?.id ?? null, principal, interest, wasPrincipal: periodRow.amount, wasInterest: interestRow?.amount ?? 0 }
        matchId = periodRow.id
      }
    }
    if (issues.length) {
      status = 'error'
      override = null
      matchId = null
    } else if (override) status = override.principal === override.wasPrincipal && override.interest === override.wasInterest ? 'imported' : 'match'
    else if (existingKeys.has(sourceKey)) status = 'imported'
    else {
      const candidate = ctx.existing.find(
        (t) =>
          t.source === 'manual' &&
          !t.source_key &&
          !claimed.has(t.id) &&
          t.amount === amount &&
          (from.cardId ? t.from_card_id === from.cardId : t.from_account_id === from.accountId) &&
          daysBetween(t.date, date!) <= MATCH_WINDOW_DAYS,
      )
      if (candidate) {
        status = 'match'
        matchId = candidate.id
        claimed.add(candidate.id)
      } else if (categoryName === 'Other') status = 'review'
    }

    return {
      line: i + 2,
      status,
      issue: issues[0] ?? null,
      date: date ?? '',
      postedDate,
      kind,
      amount: amount ?? 0,
      description,
      categoryId,
      fromAccountId: from.accountId,
      fromCardId: from.cardId,
      toAccountId: to.accountId,
      toCardId: to.cardId,
      sourceKey,
      counterparty: (raw['Counterparty'] ?? '').trim(),
      file: (raw['File'] ?? '').trim(),
      ownerHint: (raw['Owner'] ?? '').trim(),
      matchId,
      needsPlan,
      installment,
      periodInterest,
      override,
      convertedFrom: (raw['Converted from'] ?? '').trim()
        ? {
            text: (raw['Converted from'] ?? '').trim(),
            date: parseDate(raw['Converted date'] ?? '', 'dmy') ?? '',
            amount: parseAmount(raw['Converted amount'] ?? '') ?? 0,
            category: (raw['Converted category'] ?? '').trim(),
            creditText: (raw['Converted credit'] ?? '').trim(),
            creditDate: parseDate(raw['Converted credit date'] ?? '', 'dmy') ?? '',
          }
        : null,
    }
  })
}

// The period keeps its date, key, category and label (the plan's); the card is right about what
// it cost and the day it posted, which decides its cycle (D25). Its Split keeps its proportions.
async function applyPeriodOverride(householdId: string, id: string, amount: number, was: number, postedDate: string | null) {
  const { error } = await supabase
    .from('transactions')
    .update({ amount, ...(postedDate ? { posted_date: postedDate } : {}) })
    .eq('id', id)
  if (error) throw error
  await rescaleTransactionShares(householdId, id, was, amount)
}

/** Who bears a row: a member's id, or SHARED for an even split (D13). */
export const SHARED = 'shared'

export interface ApplyContext {
  categoryKindOf: (id: string) => 'income' | 'expense' | null
  /** The member an instrument belongs to (null = Common Pot) — the one who fronted the money. */
  instrumentOwnerOf: (accountId: string | null, cardId: string | null) => string | null
  memberIds: string[]
  /** line -> member id or SHARED */
  whoOf: (row: StatementRow) => string
}

/**
 * The transactions an import adds: every accepted line not matched to a row
 * already in the ledger. The line's name, when one was typed, is the row's
 * Name; the statement text stays in `description`, and `source_key` comes
 * from the statement, so a name never lets the same file import twice.
 */
export function statementInsertRows(
  householdId: string,
  rows: StatementRow[],
  { categoryKindOf, whoOf }: Pick<ApplyContext, 'categoryKindOf' | 'whoOf'>,
) {
  const ownerOf = (r: StatementRow) => {
    const who = whoOf(r)
    return who === SHARED ? null : who
  }
  return rows
    .filter((r) => !r.matchId)
    .map((r) => ({
      household_id: householdId,
      date: r.date,
      posted_date: r.postedDate,
      kind: r.kind,
      category_id: r.categoryId,
      category_kind: r.categoryId ? categoryKindOf(r.categoryId) : null,
      owner_id: ownerOf(r),
      amount: r.amount,
      from_account_id: r.fromAccountId,
      from_card_id: r.fromCardId,
      to_account_id: r.toAccountId,
      to_card_id: r.toCardId,
      description: r.description,
      note: r.name?.trim() || null,
      source: 'import' as const,
      source_key: r.sourceKey,
    }))
}

/** Accepted new rows are inserted (ON CONFLICT DO NOTHING); confirmed matches update the hand-entered row. */
export async function applyStatementRows(
  householdId: string,
  rows: StatementRow[],
  { categoryKindOf, instrumentOwnerOf, memberIds, whoOf }: ApplyContext,
): Promise<{ inserted: number; matched: number }> {
  const ownerOf = (r: StatementRow) => {
    const who = whoOf(r)
    return who === SHARED ? null : who
  }
  const inserts = statementInsertRows(householdId, rows, { categoryKindOf, whoOf })
  if (inserts.length) {
    const { data, error } = await supabase
      .from('transactions')
      .upsert(inserts, { onConflict: 'household_id,source_key', ignoreDuplicates: true })
      .select('id, source_key')
    if (error) throw error
    // Splits for the rows that actually went in (a skipped duplicate returns nothing).
    const byKey = new Map(rows.map((r) => [r.sourceKey, r]))
    const shares = (data ?? []).flatMap(({ id, source_key }) => {
      const r = byKey.get(source_key)!
      return computeShareRows({
        kind: r.kind,
        ownerId: ownerOf(r),
        frontingMemberId: instrumentOwnerOf(r.fromAccountId, r.fromCardId),
        amount: r.amount,
        memberIds,
      }).map((s) => ({ household_id: householdId, transaction_id: id, ...s }))
    })
    if (shares.length) {
      const { error: shareError } = await supabase.from('transaction_shares').insert(shares)
      if (shareError) throw shareError
    }
  }
  const matches = rows.filter((r) => r.matchId)
  for (const r of matches) {
    if (r.override) {
      await applyPeriodOverride(householdId, r.matchId!, r.override.principal, r.override.wasPrincipal, r.postedDate)
      if (r.override.interestId) await applyPeriodOverride(householdId, r.override.interestId, r.override.interest, r.override.wasInterest, r.postedDate)
      continue
    }
    // Keeps the household's category, note and shares; the statement is right about money and dates.
    const { error } = await supabase
      .from('transactions')
      .update({ source_key: r.sourceKey, amount: r.amount, date: r.date, posted_date: r.postedDate })
      .eq('id', r.matchId!)
    if (error) throw error
  }
  return { inserted: inserts.length, matched: matches.length }
}

export interface UnknownName {
  /** The key it is remembered under (normalised). */
  key: string
  /** The name as first printed. */
  name: string
  count: number
  total: number
}

/**
 * The names on this import's lines the app has no answer for yet, most lines
 * first, so a household can settle the common ones in one go. Lines already in
 * the database don't count: asking about them changes nothing.
 */
export function unknownNames(rows: Pick<StatementRow, 'counterparty' | 'status' | 'amount'>[], known: ReadonlyMap<string, unknown>): UnknownName[] {
  const byKey = new Map<string, UnknownName>()
  for (const r of rows) {
    if (!r.counterparty || r.status === 'imported') continue
    const key = normalizeStatementText(r.counterparty)
    if (known.has(key)) continue
    const entry = byKey.get(key) ?? { key, name: r.counterparty, count: 0, total: 0 }
    entry.count += 1
    entry.total += r.amount
    byKey.set(key, entry)
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count || b.total - a.total)
}

/** What the household has said about a name on a transfer line. */
export type CounterpartyRule =
  | { role: 'own_account'; target: string }
  | { role: 'member'; memberName: string }
  | { role: 'merchant'; category: string }

/**
 * Applies what the app has been told about names to the staged records, before
 * rows are built, so a transfer to the household's own other account is a
 * transfer and not an expense, and the line keys never see the difference.
 * Same length and order as the input: nothing is added or removed.
 */
export function applyCounterparties(records: Record<string, string>[], memory: ReadonlyMap<string, CounterpartyRule>): Record<string, string>[] {
  return records.map((r) => {
    const name = (r['Counterparty'] ?? '').trim()
    const rule = name && r['Kind'] !== 'transfer' ? memory.get(normalizeStatementText(name)) : undefined
    if (!rule) return r
    if (rule.role === 'own_account') {
      const mine = r['Account or card']
      return r['Kind'] === 'income'
        ? { ...r, Kind: 'transfer', Category: '', 'Account or card': rule.target, 'To account or card': mine }
        : { ...r, Kind: 'transfer', Category: '', 'To account or card': rule.target }
    }
    if (rule.role === 'member') return r['Kind'] === 'expense' ? { ...r, Owner: rule.memberName } : r
    // The category chosen for a shop is a spending category: money coming back from it keeps its own.
    return r['Kind'] === 'expense' ? { ...r, Category: rule.category } : r
  })
}

export interface FileTotalsSummary {
  count: number
  expense: number
  installment: number
  income: number
  transfer: number
  /** expense + installment - income: matches New Charges on page 1 of a card statement. */
  netCharges: number
  reviewCount: number
}

/** Per-file totals so the household can verify against page 1 of each PDF before pressing Apply. */
export function summarizeStatementFiles(
  rows: Pick<StatementRow, 'file' | 'kind' | 'amount' | 'needsPlan' | 'periodInterest' | 'status'>[],
): Map<string, FileTotalsSummary> {
  const byFile = new Map<string, FileTotalsSummary>()
  for (const r of rows) {
    const key = r.file || ''
    const agg = byFile.get(key) ?? {
      count: 0,
      expense: 0,
      installment: 0,
      income: 0,
      transfer: 0,
      netCharges: 0,
      reviewCount: 0,
    }
    agg.count += 1
    if (r.status === 'review') agg.reviewCount += 1
    if (r.needsPlan) agg.installment += r.amount + (r.periodInterest ?? 0)
    else if (r.kind === 'expense') agg.expense += r.amount
    else if (r.kind === 'income') agg.income += r.amount
    else if (r.kind === 'transfer') agg.transfer += r.amount
    byFile.set(key, agg)
  }
  for (const agg of byFile.values()) {
    agg.expense = Math.round(agg.expense * 100) / 100
    agg.installment = Math.round(agg.installment * 100) / 100
    agg.income = Math.round(agg.income * 100) / 100
    agg.transfer = Math.round(agg.transfer * 100) / 100
    agg.netCharges = Math.round((agg.expense + agg.installment - agg.income) * 100) / 100
  }
  return byFile
}

/** Finds all editable rows in the batch that share the same kind and normalised description. */
export function linesMatchingDescription<T extends Pick<StatementRow, 'line' | 'kind' | 'description'>>(
  rows: T[],
  line: number,
  editable: (r: T) => boolean,
): number[] {
  const source = rows.find((r) => r.line === line)
  if (!source) return [line]
  const key = normalizeStatementText(source.description)
  if (!key) return [line]
  const matched = rows
    .filter((r) => editable(r) && r.kind === source.kind && normalizeStatementText(r.description) === key)
    .map((r) => r.line)
  return matched.includes(line) ? matched : [line, ...matched]
}

/**
 * The other lines with the same name as `line` that a category change there
 * could also go to: offered, never applied by themselves, because one name
 * can stand for different things (one shop billing two subscriptions). Lines
 * already in that category are left out.
 */
export function sameNameLinesToOffer<T extends Pick<StatementRow, 'line' | 'kind' | 'description'>>(
  rows: T[],
  line: number,
  categoryId: string,
  categoryOf: (r: T) => string | null,
  editable: (r: T) => boolean,
): number[] {
  const byLine = new Map(rows.map((r) => [r.line, r]))
  return linesMatchingDescription(rows, line, editable).filter((l) => {
    const r = byLine.get(l)
    return l !== line && r != null && categoryOf(r) !== categoryId
  })
}

/**
 * Matches a JSON category map (`{ "expense:merchant": "Category" }` or `{ "merchant": "Category" }`)
 * against editable rows, validating every target category against live household categories.
 */
export function applyCategoryMapJson<T extends Pick<StatementRow, 'line' | 'kind' | 'description' | 'status'>>(
  rows: T[],
  rawMap: Record<string, unknown>,
  categories: Pick<Category, 'id' | 'name' | 'kind' | 'archived' | 'system'>[],
  editable: (r: T) => boolean,
): [number, string][] {
  const lookup = new Map<string, string>()
  for (const [k, v] of Object.entries(rawMap)) {
    if (typeof v === 'string' && v.trim()) lookup.set(k.trim().toLowerCase(), v.trim())
  }
  if (lookup.size === 0) return []

  const live = categories.filter((c) => !c.archived && !c.system)
  const updates: [number, string][] = []
  for (const r of rows) {
    if (!editable(r) || r.kind === 'transfer') continue
    const norm = normalizeStatementText(r.description)
    if (!norm) continue
    const targetName = lookup.get(`${r.kind}:${norm}`) ?? lookup.get(norm)
    if (!targetName) continue
    const match = live.find((c) => c.kind === r.kind && c.name === targetName)
    if (match) updates.push([r.line, match.id])
  }
  return updates
}
