import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { parsePeriodSourceKey, periodDescription, periodSourceKey, periodSourceKeyPrefix } from './installmentMaterialiser'
import { removePendingPlan } from './pendingPlans'
import { supabase } from './supabase'
import type { LabelledPlan } from './installmentLabel'
import { applyRatioSplit, computeShareRows, type RatioSplit } from './transactionShares'

export type InstallmentStatus = 'active' | 'done' | 'cancelled'

// Ticking a period twice (two devices, double tap) is a no-op, not an error.
const UNIQUE_VIOLATION = '23505'

export interface Installment {
  id: string
  household_id: string
  name: string
  category_id: string | null
  start_date: string
  total_periods: number
  monthly_amount: number
  final_amount: number | null
  card_id: string | null
  account_id: string | null
  annual_interest_rate: number
  /** The card's interest line each period, posted as its own row (0036); null = monthly_amount is everything. */
  period_interest: number | null
  owner_id: string | null
  note: string | null
  status: InstallmentStatus
  // A Custom split (0026), ratios summing to 1; null keeps the plan on the
  // owner_id heuristic (D13's other three cases) unchanged.
  split: RatioSplit[] | null
  /** Original purchase transaction this plan was converted from (0037), kept even after that purchase is soft-deleted. */
  source_transaction_id: string | null
  /**
   * Where the plan came from: a CSV import row, or the statement line it was
   * made from. Unique per household, so one statement line makes one plan.
   */
  source_key: string | null
  /**
   * What the card statement calls the purchase (0040). Statements are matched
   * to the plan on this, never on `name`, so the plan can be renamed freely.
   */
  statement_ref: string | null
}

export interface InstallmentPayment {
  id: string
  installment_id: string
  period_no: number
  paid_date: string
  transaction_id: string | null
}

const INSTALLMENT_COLUMNS =
  'id, household_id, name, category_id, start_date, total_periods, monthly_amount, final_amount, card_id, account_id, annual_interest_rate, owner_id, note, status, split, period_interest, source_transaction_id, source_key, statement_ref'

export function useInstallments(householdId: string) {
  return useQuery({
    queryKey: ['installments', householdId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('v_installments')
        .select(INSTALLMENT_COLUMNS)
        .eq('household_id', householdId)
        .order('start_date', { ascending: false })
      if (error) throw error
      return data as Installment[]
    },
  })
}

export function useInstallmentPayments(householdId: string) {
  return useQuery({
    queryKey: ['installment_payments', householdId],
    queryFn: async () => {
      // installment_payments has no household_id filter needed at the app
      // layer since RLS already scopes it, but we still join through
      // installments to keep the query shape simple for the client.
      const { data, error } = await supabase
        .from('installment_payments')
        .select('id, installment_id, period_no, paid_date, transaction_id')
      if (error) throw error
      return data as InstallmentPayment[]
    },
  })
}

/**
 * What the query stores: a plain object, because query data is persisted to
 * localStorage as JSON (see queryClient.ts) and `JSON.stringify(new Set())`
 * is `{}` — the rehydrated value would have no `.has`.
 * **Everything a queryFn returns must survive a JSON round-trip.**
 */
export type PostedPeriodsData = Record<string, string>

/** What callers get — Set/Map rebuilt per observer by `select`, never persisted. */
export interface PostedPeriods {
  /** "<installmentId>:<periodNo>" keys — `cycleBill`'s double-count guard. */
  keys: ReadonlySet<string>
  /** Same keys → the id of the transaction that posted that period. */
  transactionIdByKey: ReadonlyMap<string, string>
}

// Module scope so the identity is stable across renders; React Query skips
// re-running select when neither the data nor the function changed.
export function toPostedPeriods(data: PostedPeriodsData): PostedPeriods {
  return {
    keys: new Set(Object.keys(data)),
    transactionIdByKey: new Map(Object.entries(data)),
  }
}

/**
 * Which periods already exist as transactions.
 *
 * Derived from the transactions themselves, not from `installment_payments`:
 * since D11 every period is posted up front but only *settled* periods have
 * a payment row, so the two sets are no longer the same thing.
 */
export function usePostedPeriods(householdId: string) {
  return useQuery({
    queryKey: ['installment_posted_periods', householdId],
    select: toPostedPeriods,
    queryFn: async (): Promise<PostedPeriodsData> => {
      const { data, error } = await supabase
        .from('v_transactions')
        .select('id, source_key')
        .eq('household_id', householdId)
        .eq('source', 'installment')
      if (error) throw error
      const transactionIdByKey: PostedPeriodsData = {}
      for (const row of data ?? []) {
        const parsed = parsePeriodSourceKey(row.source_key as string | null)
        // The interest row posts with its period, so the period's key stands for both.
        if (!parsed || parsed.interest) continue
        transactionIdByKey[`${parsed.installmentId}:${parsed.periodNo}`] = row.id as string
      }
      return transactionIdByKey
    },
    // initialData keeps callers from having to handle undefined (they call
    // .has on every render). initialDataUpdatedAt: 0 is what stops it being
    // treated as fresh for staleTime — without it the empty set stands for
    // 30s after load, and cycleBill projects every period on top of the real
    // transactions it should have suppressed, inflating every card bill.
    initialData: {},
    initialDataUpdatedAt: 0,
  })
}

/**
 * Plan names and period counts, for labelling posted periods (ADR-0016).
 *
 * Reads the **base table, not `v_installments`**, so soft-deleted plans are
 * included. D15 leaves a plan's settled periods in the ledger when the plan
 * itself is deleted; the view filters `deleted_at`, so labelling from it would
 * blank the name on exactly those rows — history losing its description
 * because the plan that explains it was tidied away.
 */
export type InstallmentLabelsData = Record<string, LabelledPlan>

export function toPlanMap(data: InstallmentLabelsData): ReadonlyMap<string, LabelledPlan> {
  return new Map(Object.entries(data))
}

export function useInstallmentLabels(householdId: string) {
  return useQuery({
    queryKey: ['installment_labels', householdId],
    select: toPlanMap,
    queryFn: async (): Promise<InstallmentLabelsData> => {
      const { data, error } = await supabase
        .from('installments')
        .select('id, name, total_periods')
        .eq('household_id', householdId)
      if (error) throw error
      const byId: InstallmentLabelsData = {}
      for (const row of data ?? []) {
        byId[row.id as string] = { name: row.name as string, total_periods: row.total_periods as number }
      }
      return byId
    },
    // Same trap as usePostedPeriods: a Map does not survive the JSON
    // round-trip localStorage persistence puts query data through, so the
    // queryFn returns a plain object and `select` rebuilds the Map per
    // observer. initialData keeps callers off `undefined` while it loads.
    initialData: {},
    initialDataUpdatedAt: 0,
  })
}

export type InstallmentInput = Omit<Installment, 'id' | 'household_id'>

export function useCreateInstallment(householdId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: InstallmentInput) => {
      const { error } = await supabase.from('installments').insert({ household_id: householdId, ...input })
      if (error) throw error
      // A plan made from a statement line that was waiting (0041) settles it.
      // Best effort: a line left behind is also hidden by its key, and can be dismissed.
      if (input.source_key) await removePendingPlan(householdId, input.source_key).catch(() => {})
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['installments', householdId] })
      queryClient.invalidateQueries({ queryKey: ['installment_labels', householdId] })
      queryClient.invalidateQueries({ queryKey: ['pending_plans', householdId] })
    },
  })
}

export interface InstallmentPropagateOptions {
  categoryChanged: boolean
  /** The plan's Details (`note`) changed: rewrite `description` on every posted period, interest lines included. */
  detailsChanged: boolean
  splitChanged: boolean
  /** When false (default), settled/cleared periods keep their original Split so old debts do not drift. */
  includeCleared: boolean
  frontingMemberId: string | null
  memberIds: string[]
}

/**
 * Saves an edit to the plan row and optionally propagates Category (to all posted
 * principal periods), Details (to every posted period's description) and
 * Responsible/Split (to open/future periods, or all periods when `includeCleared`
 * is checked).
 */
export function useUpdateInstallment(householdId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({
      id,
      input,
      propagate,
    }: {
      id: string
      input: Partial<InstallmentInput>
      propagate?: InstallmentPropagateOptions
    }): Promise<{ categoryUpdated: number; detailsUpdated: number; splitUpdated: number; skippedCleared: number }> => {
      const { error } = await supabase.from('installments').update(input).eq('id', id)
      if (error) throw error

      let categoryUpdated = 0
      let detailsUpdated = 0
      let splitUpdated = 0
      let skippedCleared = 0

      if (!propagate || (!propagate.categoryChanged && !propagate.detailsChanged && !propagate.splitChanged)) {
        return { categoryUpdated, detailsUpdated, splitUpdated, skippedCleared }
      }

      const { data: postedRows, error: fetchErr } = await supabase
        .from('v_transactions')
        .select('id, amount, source_key')
        .eq('household_id', householdId)
        .like('source_key', `installment:${id}:%`)
      if (fetchErr) throw fetchErr

      const periods = (postedRows ?? []) as { id: string; amount: number; source_key: string | null }[]
      if (periods.length === 0) return { categoryUpdated, detailsUpdated, splitUpdated, skippedCleared }

      // 1. Category propagates safely to all posted principal periods (interest rows stay Card interest).
      if (propagate.categoryChanged && input.category_id) {
        const principalIds = periods
          .filter((r) => {
            const p = parsePeriodSourceKey(r.source_key)
            return p && !p.interest
          })
          .map((r) => r.id)
        if (principalIds.length > 0) {
          const { error: catErr } = await supabase
            .from('transactions')
            .update({ category_id: input.category_id, category_kind: 'expense' })
            .in('id', principalIds)
          if (catErr) throw catErr
          categoryUpdated = principalIds.length
        }
      }

      // 2. Details are a label, not money: every posted row follows, settled or
      //    not, interest lines included — the same text the materialiser writes.
      if (propagate.detailsChanged) {
        const { error: descErr } = await supabase
          .from('transactions')
          .update({ description: periodDescription(input.note ?? null) })
          .in('id', periods.map((r) => r.id))
        if (descErr) throw descErr
        detailsUpdated = periods.length
      }

      // 3. Responsible / Split propagates to open/future periods by default (or all when includeCleared is true).
      if (propagate.splitChanged) {
        const allIds = periods.map((r) => r.id)
        const { data: existingShares, error: shareFetchErr } = await supabase
          .from('transaction_shares')
          .select('transaction_id, settled_by_transaction_id')
          .in('transaction_id', allIds)
        if (shareFetchErr) throw shareFetchErr

        const clearedTxIds = new Set(
          (existingShares ?? [])
            .filter((s) => s.settled_by_transaction_id != null)
            .map((s) => s.transaction_id as string),
        )

        const targets = propagate.includeCleared
          ? periods
          : periods.filter((r) => !clearedTxIds.has(r.id))
        skippedCleared = periods.length - targets.length

        if (targets.length > 0) {
          const targetIds = targets.map((r) => r.id)
          const ownerId = input.owner_id ?? null
          const { error: ownerErr } = await supabase
            .from('transactions')
            .update({ owner_id: ownerId })
            .in('id', targetIds)
          if (ownerErr) throw ownerErr

          const { error: delErr } = await supabase
            .from('transaction_shares')
            .delete()
            .in('transaction_id', targetIds)
          if (delErr) throw delErr

          const newShares = targets.flatMap((r) =>
            computeShareRows({
              kind: 'expense',
              ownerId,
              frontingMemberId: propagate.frontingMemberId,
              amount: Number(r.amount),
              memberIds: propagate.memberIds,
              custom: input.split ? applyRatioSplit(input.split, Number(r.amount)) : undefined,
            }).map((s) => ({
              household_id: householdId,
              transaction_id: r.id,
              ...s,
            })),
          )
          if (newShares.length > 0) {
            const { error: insErr } = await supabase.from('transaction_shares').insert(newShares)
            if (insErr) throw insErr
          }
          splitUpdated = targets.length
        }
      }

      return { categoryUpdated, detailsUpdated, splitUpdated, skippedCleared }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['installments', householdId] })
      queryClient.invalidateQueries({ queryKey: ['installment_labels', householdId] })
      queryClient.invalidateQueries({ queryKey: ['transactions', householdId] })
      queryClient.invalidateQueries({ queryKey: ['transaction_shares', householdId] })
      queryClient.invalidateQueries({ queryKey: ['unsettled_shares', householdId] })
      queryClient.invalidateQueries({ queryKey: ['settlements', householdId] })
    },
  })
}

/**
 * The posted rows a deleted plan takes with it (D15): every period that is not
 * Cleared, with its interest line. A period is Cleared when it is ticked as
 * paid, or when a Debt on either of its rows has been repaid (CONTEXT.md) —
 * removing that row would pull it out from under the Settlement that cleared it.
 */
export function unclearedPeriodRowIds(
  rows: { id: string; source_key: string | null }[],
  paidPeriodNos: ReadonlySet<number>,
  settledRowIds: ReadonlySet<string>,
): string[] {
  const periodOf = new Map(rows.map((r) => [r.id, parsePeriodSourceKey(r.source_key)?.periodNo ?? null]))
  const cleared = new Set(paidPeriodNos)
  for (const id of settledRowIds) {
    const n = periodOf.get(id)
    if (n != null) cleared.add(n)
  }
  return rows.flatMap((r) => {
    const n = periodOf.get(r.id)
    return n != null && !cleared.has(n) ? [r.id] : []
  })
}

/**
 * Deletes a plan and the periods it posted that are not Cleared yet (soft
 * deletes, like every other row). The periods go first: if removing the plan
 * then fails, it is still there to delete again, and the materialiser never
 * re-posts a removed period because its source_key is still taken.
 */
export function useDeleteInstallment(householdId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (id: string): Promise<{ removedPeriods: number }> => {
      const [{ data: posted, error: postedErr }, { data: paid, error: paidErr }] = await Promise.all([
        supabase.from('v_transactions').select('id, source_key').eq('household_id', householdId).like('source_key', `${periodSourceKeyPrefix(id)}%`),
        supabase.from('installment_payments').select('period_no').eq('installment_id', id),
      ])
      if (postedErr) throw postedErr
      if (paidErr) throw paidErr
      const rows = (posted ?? []) as { id: string; source_key: string | null }[]
      let settledRowIds = new Set<string>()
      if (rows.length > 0) {
        const { data: settled, error: settledErr } = await supabase
          .from('transaction_shares')
          .select('transaction_id')
          .in('transaction_id', rows.map((r) => r.id))
          .not('settled_by_transaction_id', 'is', null)
        if (settledErr) throw settledErr
        settledRowIds = new Set((settled ?? []).map((s) => s.transaction_id as string))
      }
      const now = new Date().toISOString()
      const unpaid = unclearedPeriodRowIds(rows, new Set((paid ?? []).map((p) => p.period_no as number)), settledRowIds)
      if (unpaid.length > 0) {
        const { error: txErr } = await supabase.from('transactions').update({ deleted_at: now }).in('id', unpaid)
        if (txErr) throw txErr
      }
      const { error } = await supabase.from('installments').update({ deleted_at: now }).eq('id', id)
      if (error) throw error
      const removedIds = new Set(unpaid)
      const removedPeriods = new Set(rows.filter((r) => removedIds.has(r.id)).map((r) => parsePeriodSourceKey(r.source_key)?.periodNo)).size
      return { removedPeriods }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['installments', householdId] })
      queryClient.invalidateQueries({ queryKey: ['installment_labels', householdId] })
      queryClient.invalidateQueries({ queryKey: ['installment_posted_periods', householdId] })
      queryClient.invalidateQueries({ queryKey: ['transactions', householdId] })
      queryClient.invalidateQueries({ queryKey: ['transaction_shares', householdId] })
      queryClient.invalidateQueries({ queryKey: ['unsettled_shares', householdId] })
      queryClient.invalidateQueries({ queryKey: ['settlements', householdId] })
    },
  })
}

/**
 * Toggles whether an installment period has been **settled** (DESIGN §4.5
 * D2: a payment is an event, not a counter).
 *
 * Posting and settling are separate: the materialiser already wrote every
 * period's transaction when the plan was created, so this never creates or
 * deletes a transaction — it only records that the money for that period
 * actually went out, linked to the transaction that represents the charge.
 * For card-billed plans that is the ledger checkbox (the charge is settled
 * when the statement carrying it is paid); for account-billed plans it is
 * the "mark period paid" button.
 */
export function useSetPeriodPaid(householdId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({
      installmentId,
      periodNo,
      transactionId,
      paidDate,
      paid,
    }: {
      installmentId: string
      periodNo: number
      transactionId: string | null
      paidDate: string
      paid: boolean
    }) => {
      if (paid) {
        // The caller's id comes from a client-side map that can legitimately
        // be empty — the period's charge may not have been posted yet when
        // the box is ticked. Resolve it here rather than storing null, or the
        // payment loses the link that §4.5 calls the source of truth for
        // whether the money actually moved.
        let linkedTransactionId = transactionId
        if (!linkedTransactionId) {
          const { data } = await supabase
            .from('v_transactions')
            .select('id')
            .eq('household_id', householdId)
            .eq('source_key', periodSourceKey(installmentId, periodNo))
            .maybeSingle()
          linkedTransactionId = data?.id ?? null
        }

        const { error } = await supabase.from('installment_payments').insert({
          household_id: householdId,
          installment_id: installmentId,
          period_no: periodNo,
          paid_date: paidDate,
          transaction_id: linkedTransactionId,
        })
        if (error && error.code !== UNIQUE_VIOLATION) throw error
      } else {
        const { error } = await supabase
          .from('installment_payments')
          .delete()
          .eq('installment_id', installmentId)
          .eq('period_no', periodNo)
        if (error) throw error
      }

      // A plan is done once every period is settled, and un-ticking the last
      // one has to reopen it — otherwise a mis-tap permanently retires a plan
      // that still owes money.
      const { data: inst } = await supabase
        .from('installments')
        .select('total_periods, status')
        .eq('id', installmentId)
        .single()
      if (!inst) return

      const { count } = await supabase
        .from('installment_payments')
        .select('id', { count: 'exact', head: true })
        .eq('installment_id', installmentId)

      const settled = (count ?? 0) >= inst.total_periods
      if (settled && inst.status === 'active') {
        await supabase.from('installments').update({ status: 'done' }).eq('id', installmentId)
      } else if (!settled && inst.status === 'done') {
        await supabase.from('installments').update({ status: 'active' }).eq('id', installmentId)
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['installments', householdId] })
      queryClient.invalidateQueries({ queryKey: ['installment_payments', householdId] })
      queryClient.invalidateQueries({ queryKey: ['transactions', householdId] })
    },
  })
}
