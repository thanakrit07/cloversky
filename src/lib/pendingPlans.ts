import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { EntryPrefill } from './entryPrefill'
import { supabase } from './supabase'

/**
 * An installment line from an applied statement that had no plan yet (0041).
 * It was never imported — the plan posts its periods — so it waits here, with
 * what review worked out for the plan form, until the plan is made or it is
 * dismissed.
 */
export interface PendingPlan {
  id: string
  source_key: string
  description: string
  statement_date: string
  amount: number
  period_no: number
  total_periods: number
  account_id: string | null
  card_id: string | null
  prefill: EntryPrefill
  created_at: string
}

export type NewPendingPlan = Omit<PendingPlan, 'id' | 'created_at'>

const COLUMNS = 'id, source_key, description, statement_date, amount, period_no, total_periods, account_id, card_id, prefill, created_at'

export function usePendingPlans(householdId: string) {
  return useQuery({
    queryKey: ['pending_plans', householdId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('pending_plans')
        .select(COLUMNS)
        .eq('household_id', householdId)
        .order('statement_date', { ascending: false })
      if (error) throw error
      return (data ?? []) as PendingPlan[]
    },
  })
}

/**
 * The ones still waiting: a plan made from the same statement line carries
 * its key as source_key, and the line is then done whichever way it was made.
 */
export function outstandingPendingPlans(pending: PendingPlan[], plans: { source_key: string | null }[]): PendingPlan[] {
  const made = new Set(plans.map((p) => p.source_key).filter(Boolean))
  return pending.filter((p) => !made.has(p.source_key))
}

/** Keeps the lines for later. A line already waiting stays as it was. */
export async function savePendingPlans(householdId: string, items: NewPendingPlan[]): Promise<void> {
  if (items.length === 0) return
  const { error } = await supabase
    .from('pending_plans')
    .upsert(
      items.map((p) => ({ household_id: householdId, ...p })),
      { onConflict: 'household_id,source_key', ignoreDuplicates: true },
    )
  if (error) throw error
}

/** Done with a line: its plan was made, or there will be none. */
export async function removePendingPlan(householdId: string, sourceKey: string): Promise<void> {
  const { error } = await supabase.from('pending_plans').delete().eq('household_id', householdId).eq('source_key', sourceKey)
  if (error) throw error
}

export function useDismissPendingPlan(householdId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (sourceKey: string) => removePendingPlan(householdId, sourceKey),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['pending_plans', householdId] }),
  })
}
