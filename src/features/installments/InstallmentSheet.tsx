import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { AmountField } from '@/components/AmountField'
import { CategoryIcon } from '@/lib/categoryIcons'
import { CategoryPickerPanel } from '@/components/CategoryPickerPanel'
import { DatePickerPanel } from '@/components/DatePickerPanel'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { EntryPage } from '@/components/EntryPage'
import { EntryRow } from '@/components/EntryRow'
import { InstrumentPickerPanel } from '@/components/InstrumentPickerPanel'
import { type Instrument } from '@/components/InstrumentSelect'
import { Keypad } from '@/components/Keypad'
import { PlanWhoBears, type PlanWhoBearsValue } from '@/components/PlanWhoBears'
import { useAmountEntry } from '@/hooks/useAmountEntry'
import { useEntryPanel } from '@/hooks/useEntryPanel'
import { useAccounts } from '@/lib/accounts'
import { useCards } from '@/lib/cards'
import { categoryPath, useCategories, type Category } from '@/lib/categories'
import type { EntryPrefill } from '@/lib/entryPrefill'
import { formatBaht } from '@/lib/format'
import { estimateInstallmentInterest, splitBundledInterest } from '@/lib/finance/debt'
import { useHousehold } from '@/lib/HouseholdContext'
import { toBuddhistYear } from '@/lib/month'
import { useDeleteTransaction } from '@/lib/transactions'
import { isValidSplit } from '@/lib/transactionShares'
import {
  useCreateInstallment,
  useDeleteInstallment,
  useLinkablePurchases,
  useSourceTransaction,
  useUpdateInstallment,
  type Installment,
  type InstallmentInput,
} from '@/lib/installments'
import { cn } from '@/lib/utils'

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

function dateRowLabel(value: string): string {
  if (value === today()) return 'Today'
  const d = new Date(`${value}T00:00:00`)
  return `${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'short' })} ${toBuddhistYear(d.getFullYear())}`
}

// The whole point of totalling is not doing this division by hand. The last
// period absorbs whatever the split doesn't divide evenly — same rounding
// rule as an even Split (computeShareRows) — so every period's amount sums
// back to exactly the total, in satang, not just in the common case.
function splitTotal(total: number, periods: number): { monthly: number; final: number } {
  if (periods <= 0) return { monthly: 0, final: 0 }
  const totalCents = Math.round(total * 100)
  const monthlyCents = Math.floor(totalCents / periods)
  const finalCents = totalCents - monthlyCents * (periods - 1)
  return { monthly: monthlyCents / 100, final: finalCents / 100 }
}

type AmountMode = 'total' | 'per-period'
type PanelKey = 'amount' | 'category' | 'instrument' | 'start'

interface Props {
  installment: Installment | null
  onClose: () => void
  // Set only when opened from Rep/Inst on the transaction form (D9) — what
  // was already typed there, carried over rather than retyped.
  prefill?: EntryPrefill
  // The expense this plan stands in for, when it was opened from a row already
  // saved: the plan posts every period itself, so keeping the original would
  // count the purchase twice. Removed (soft-deleted) once the plan is saved.
  supersedes?: string
}

export function InstallmentSheet({ installment, onClose, prefill, supersedes }: Props) {
  const { householdId, self, members } = useHousehold()
  const { data: categories } = useCategories(householdId)
  const { data: accounts } = useAccounts(householdId)
  const { data: cards } = useCards(householdId)
  const create = useCreateInstallment(householdId)
  const update = useUpdateInstallment(householdId)
  const remove = useDeleteInstallment(householdId)
  const removeExpense = useDeleteTransaction(householdId)
  const panel = useEntryPanel<PanelKey>()

  const [name, setName] = useState(installment?.name ?? prefill?.name ?? '')
  const [categoryId, setCategoryId] = useState<string | null>(installment?.category_id ?? prefill?.categoryId ?? null)
  const [startDate, setStartDate] = useState(installment?.start_date ?? prefill?.date ?? today())
  const [totalPeriods, setTotalPeriods] = useState(String(installment?.total_periods ?? prefill?.periods ?? 12))
  // Total is the primary way in (whatever the price tag said); typing a
  // known per-period figure instead — the bank's own wording — works too,
  // and whichever one wasn't typed is only ever a computed preview, never
  // stored separately (§7.2, "enter it either way round").
  const [amountMode, setAmountMode] = useState<AmountMode>('total')
  const periodsNum = Number(totalPeriods) || 0
  const initialAmount = installment
    ? installment.monthly_amount * installment.total_periods -
      installment.monthly_amount +
      (installment.final_amount ?? installment.monthly_amount)
    : prefill
      ? prefill.amount
      : 0
  const amount = useAmountEntry(installment || prefill ? String(initialAmount) : '')
  const { monthly: previewMonthly, final: previewFinal } =
    amountMode === 'total' ? splitTotal(amount.value, periodsNum) : { monthly: amount.value, final: amount.value }
  const previewTotal = amountMode === 'total' ? amount.value : amount.value * periodsNum
  const [instrument, setInstrument] = useState<Instrument>({
    accountId: installment?.account_id ?? prefill?.from.accountId ?? null,
    cardId: installment?.card_id ?? prefill?.from.cardId ?? null,
  })
  // Interest the way a Thai card plan quotes it: a flat % of the price per
  // month, billed as its own line every period. The baht figure follows the
  // rate until typed over (to match a statement to the satang); the stored
  // annual rate is the same % × 12, for the payoff ranking (DESIGN §6.4).
  const [monthlyRate, setMonthlyRate] = useState(() => {
    if (installment) return String(Math.round((installment.annual_interest_rate / 12) * 10000) / 10000)
    if (prefill?.monthlyRate) return String(prefill.monthlyRate)
    if (prefill?.periodInterest && prefill.amount > 0) return String(Math.round((prefill.periodInterest / prefill.amount) * 1000000) / 10000)
    if (prefill?.originalPrincipal && prefill.amount > prefill.originalPrincipal && prefill.periods) {
      const est = estimateInstallmentInterest(prefill.originalPrincipal, prefill.amount, prefill.periods)
      if (est && est.flatMonthlyPct > 0) return String(est.flatMonthlyPct)
    }
    return '0'
  })
  const [separateInterest, setSeparateInterest] = useState(() =>
    installment ? Boolean(installment.period_interest && installment.period_interest > 0) : Boolean(prefill?.periodInterest && prefill.periodInterest > 0),
  )
  const [interestTyped, setInterestTyped] = useState<string | null>(() => {
    if (installment) return installment.period_interest == null ? '' : String(installment.period_interest)
    return prefill?.periodInterest != null ? String(prefill.periodInterest) : null
  })
  const rateInterest = Math.round(previewTotal * (Number(monthlyRate) || 0)) / 100
  // Only post a separate interest line when `separateInterest` is enabled — bundled-interest plans
  // (like EFR plans) can still record `annual_interest_rate` for Debt ranking without double-posting interest.
  const periodInterest = !separateInterest
    ? 0
    : interestTyped === null
      ? rateInterest
      : interestTyped === ''
        ? 0
        : Number(interestTyped) || 0
  // A converted purchase whose card bundles the interest into each period: the
  // cash price says how much of the charge is principal.
  const [splitInterest, setSplitInterest] = useState(() => Boolean(prefill?.originalPrincipal && !prefill.periodInterest))
  const [isCashAdvance, setIsCashAdvance] = useState(installment?.is_cash_advance ?? false)
  const [whoBears, setWhoBears] = useState<PlanWhoBearsValue>({
    ownerId: installment ? installment.owner_id : (prefill?.ownerId ?? self.id),
    split: installment?.split ?? null,
  })
  const [includeCleared, setIncludeCleared] = useState(false)
  const [note, setNote] = useState(installment?.note ?? prefill?.note ?? '')
  const [sourceTransactionId, setSourceTransactionId] = useState<string | null>(
    installment?.source_transaction_id ?? supersedes ?? null,
  )
  const [pickingLink, setPickingLink] = useState(false)
  const [removeLinkedOnSave, setRemoveLinkedOnSave] = useState(true)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const hasSecondaryValues = Boolean(
    (installment ? installment.annual_interest_rate > 0 : Boolean(prefill?.periodInterest && prefill.periodInterest > 0)) ||
      installment?.is_cash_advance ||
      (installment?.note ?? prefill?.note) ||
      (installment?.source_transaction_id ?? supersedes),
  )

  const { data: sourceTx } = useSourceTransaction(householdId, sourceTransactionId)
  const { data: linkCandidates } = useLinkablePurchases(householdId, instrument, startDate, pickingLink)
  const originalPrincipal = prefill?.originalPrincipal ?? sourceTx?.amount ?? null
  const totalWithInterest =
    (installment ? initialAmount : previewTotal) +
    (installment ? (installment.period_interest ?? 0) * installment.total_periods : periodInterest * periodsNum)
  const estimated =
    originalPrincipal && periodsNum > 0
      ? estimateInstallmentInterest(originalPrincipal, totalWithInterest, periodsNum)
      : null
  // The statement pinned the card's rate down (a plan on the falling balance): say that rate,
  // not one worked back from equal payments the card does not charge.
  const interestEstimate =
    estimated && prefill?.monthlyRate && !installment
      ? (() => {
          const eirAnnualPct = Math.round(prefill.monthlyRate * 12 * 100) / 100
          return { ...estimated, eirAnnualPct, level: eirAnnualPct <= 10 ? ('low' as const) : eirAnnualPct <= 18 ? ('medium' as const) : ('high' as const) }
        })()
      : estimated
  // The periods adding up to less than the price means the amount is principal only, or the
  // statement line was paired with the wrong purchase: say so instead of estimating.
  const shortfall = originalPrincipal && periodsNum > 0 && totalWithInterest > 0 ? originalPrincipal - totalWithInterest : 0
  // Only where the amount still holds the interest: a separate interest line means it is principal already.
  const splittable =
    !installment && !separateInterest && originalPrincipal ? splitBundledInterest(originalPrincipal, previewMonthly, periodsNum) : null
  const split = splitInterest ? splittable : null

  const categoryChanged = Boolean(installment && categoryId !== installment.category_id)
  const splitChanged = Boolean(
    installment &&
      (whoBears.ownerId !== installment.owner_id ||
        JSON.stringify(whoBears.split ?? null) !== JSON.stringify(installment.split ?? null)),
  )

  const relevantCategories = (categories ?? []).filter((c) => !c.archived && !c.system && c.kind === 'expense')
  const selectedCategory: Category | null = categoryId ? (relevantCategories.find((c) => c.id === categoryId) ?? null) : null

  function instrumentLabel(i: Instrument): string {
    if (i.accountId) return accounts?.find((a) => a.id === i.accountId)?.name ?? '…'
    if (i.cardId) return cards?.find((c) => c.id === i.cardId)?.name ?? '…'
    return ''
  }

  // Category is required, not a nicety: every period posts as an expense, and
  // transactions' category_iff_not_transfer check rejects an expense with no
  // category — so a plan saved without one silently never posts.
  const canSave =
    name.trim().length > 0 &&
    periodsNum > 0 &&
    amount.value > 0 &&
    categoryId != null &&
    Boolean(instrument.accountId || instrument.cardId) &&
    isValidSplit(whoBears.split)

  async function handleSave() {
    // The final period only ever differs from the rest by however the total
    // failed to divide evenly (splitTotal) — never a separately typed figure
    // (§7.2 v3.5: one amount field, entered either way round). null when the
    // two happen to match, matching the column's existing "null = same" rule.
    const input: InstallmentInput = installment
      ? {
          name: name.trim(),
          category_id: categoryId,
          start_date: installment.start_date,
          total_periods: installment.total_periods,
          monthly_amount: installment.monthly_amount,
          final_amount: installment.final_amount,
          card_id: installment.card_id,
          account_id: installment.account_id,
          annual_interest_rate: Math.round((Number(monthlyRate) || 0) * 12 * 10000) / 10000,
          period_interest: installment.period_interest,
          is_cash_advance: isCashAdvance,
          owner_id: whoBears.ownerId,
          split: whoBears.split,
          note: note || null,
          status: installment.status,
          source_transaction_id: sourceTransactionId,
        }
      : {
          name: name.trim(),
          category_id: categoryId,
          start_date: startDate,
          total_periods: periodsNum,
          monthly_amount: split ? split.monthly : previewMonthly,
          final_amount: split
            ? split.final !== split.monthly ? split.final : null
            : previewFinal !== previewMonthly ? previewFinal : null,
          card_id: instrument.cardId,
          account_id: instrument.accountId,
          annual_interest_rate: Math.round((Number(monthlyRate) || 0) * 12 * 10000) / 10000,
          period_interest: split ? split.interest : separateInterest && periodInterest > 0 ? periodInterest : null,
          is_cash_advance: isCashAdvance,
          owner_id: whoBears.ownerId,
          split: whoBears.split,
          note: note || null,
          status: 'active',
          source_transaction_id: sourceTransactionId,
        }
    if (installment) {
      const frontingMemberId = instrument.cardId
        ? (cards?.find((c) => c.id === instrument.cardId)?.owner_id ?? null)
        : instrument.accountId
          ? (accounts?.find((a) => a.id === instrument.accountId)?.owner_id ?? null)
          : null
      const res = await update.mutateAsync({
        id: installment.id,
        input,
        propagate: {
          categoryChanged,
          splitChanged,
          includeCleared,
          frontingMemberId,
          memberIds: members.map((m) => m.id),
        },
      })
      // If the user just linked a live expense to this plan, remove it if checked so it isn't double-counted.
      if (
        sourceTransactionId &&
        sourceTransactionId !== installment.source_transaction_id &&
        removeLinkedOnSave &&
        sourceTx &&
        !sourceTx.deleted_at
      ) {
        try {
          await removeExpense.mutateAsync(sourceTransactionId)
        } catch (e) {
          toast.error(`Plan saved, but could not remove linked purchase: ${e instanceof Error ? e.message : 'unknown error'}`)
        }
      }
      const updatedCount = Math.max(res.categoryUpdated, res.splitUpdated)
      if (updatedCount > 0) {
        toast.success(
          res.skippedCleared > 0
            ? `Updated ${updatedCount} posted periods (${res.skippedCleared} already-settled kept as is)`
            : `Updated ${updatedCount} posted periods`,
        )
      }
    } else {
      await create.mutateAsync(input)
      if (supersedes) {
        try {
          await removeExpense.mutateAsync(supersedes)
        } catch (e) {
          // The plan exists; only the original is left to remove by hand.
          toast.error(`The plan was saved, but the original expense could not be removed: ${e instanceof Error ? e.message : 'unknown error'}`)
        }
      }
    }
    onClose()
  }

  async function handleDelete() {
    if (!installment) return
    await remove.mutateAsync(installment.id)
    onClose()
  }

  return (
    <>
    <EntryPage
      title={installment ? 'Edit installment' : 'New installment'}
      onClose={onClose}
      panelOpen={panel.active !== null}
      footer={
        panel.active === 'amount' ? (
          <Keypad onKey={amount.press} onEquals={amount.pressEquals} onDone={panel.close} />
        ) : panel.active === 'category' ? (
          <CategoryPickerPanel
            categories={categories ?? []}
            kind="expense"
            selectedId={categoryId}
            onSelect={(c, hasSubs) => {
              setCategoryId(c.id)
              if (!hasSubs) panel.close()
            }}
          />
        ) : panel.active === 'instrument' ? (
          <InstrumentPickerPanel
            value={instrument}
            onChange={(next) => {
              setInstrument(next)
              panel.close()
            }}
          />
        ) : panel.active === 'start' ? (
          <DatePickerPanel
            value={startDate}
            onChange={(d) => {
              setStartDate(d)
              panel.close()
            }}
          />
        ) : (
          <div className="flex gap-2">
            {installment && (
              <Button variant="outline" size="icon" onClick={() => setConfirmingDelete(true)} aria-label="Delete installment">
                <Trash2 className="size-4" />
              </Button>
            )}
            <Button className="flex-1" onClick={handleSave} disabled={!canSave || create.isPending || update.isPending}>
              Save
            </Button>
          </div>
        )
      }
    >
      {supersedes && (
        <p className="rounded-lg border bg-muted/40 p-3 text-xs text-muted-foreground">
          This plan replaces the expense you were editing: once it is saved, that expense is removed, because the plan posts every period itself.
        </p>
      )}

      {originalPrincipal && shortfall >= 1 && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-2.5 text-xs">
          <p className="font-medium">The periods add up to {formatBaht(shortfall)} less than the purchase</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Original {formatBaht(originalPrincipal)} → Total {formatBaht(totalWithInterest)}. Check the statement: the amount may
            be principal only (interest on its own line), or it belongs to another purchase.
          </p>
        </div>
      )}

      {interestEstimate && originalPrincipal && (
        <div
          className={cn(
            'rounded-lg border p-2.5 text-xs',
            interestEstimate.level === 'high'
              ? 'border-destructive/40 bg-destructive/5 text-destructive'
              : interestEstimate.level === 'medium'
                ? 'border-amber-500/40 bg-amber-500/5 text-foreground'
                : 'border-emerald-500/30 bg-emerald-500/5 text-foreground',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 font-medium">
            <span>
              {interestEstimate.level === 'zero'
                ? '0% interest (no extra cost)'
                : interestEstimate.level === 'low'
                  ? `Low interest (~${interestEstimate.eirAnnualPct}%/yr EIR)`
                  : interestEstimate.level === 'medium'
                    ? `Medium interest (~${interestEstimate.eirAnnualPct}%/yr EIR)`
                    : `High interest (~${interestEstimate.eirAnnualPct}%/yr EIR)`}
            </span>
            {interestEstimate.totalInterest > 0 && (
              <span className="font-mono">+{formatBaht(interestEstimate.totalInterest)}</span>
            )}
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Original {formatBaht(originalPrincipal)} → Total {formatBaht(totalWithInterest)}
            {interestEstimate.flatMonthlyPct > 0 ? ` · ${interestEstimate.flatMonthlyPct}%/mo flat` : ''}
          </p>
          {splittable && (
            <div className="mt-2 flex items-center justify-between gap-2 border-t pt-2 text-foreground">
              <div>
                <Label htmlFor="inst-split-interest" className="text-xs font-medium">
                  Post principal and interest separately
                </Label>
                <p className="text-[11px] text-muted-foreground">
                  Each period: {formatBaht(splittable.monthly)} principal + {formatBaht(splittable.interest)} interest
                  {splittable.final !== splittable.monthly ? ` (last principal ${formatBaht(splittable.final)})` : ''}
                </p>
              </div>
              <Switch id="inst-split-interest" checked={splitInterest} onCheckedChange={setSplitInterest} />
            </div>
          )}
        </div>
      )}

      <div className="space-y-1.5">
        <Label htmlFor="inst-name">Name</Label>
        {/* No autoFocus: opening the system keyboard the instant the sheet
            mounts is what shoved the whole sheet off-screen on iOS
            (DESIGN §7.2 D9 — same bug the amount keypad exists to avoid).
            Tapping the field remains a deliberate, expected keyboard open. */}
        <Input id="inst-name" value={name} onChange={(e) => setName(e.target.value)} onFocus={panel.close} />
      </div>

      <EntryRow
        label="Category"
        placeholder={!selectedCategory}
        active={panel.active === 'category'}
        onClick={() => panel.toggle('category')}
        value={
          selectedCategory ? (
            <span className="flex items-center gap-1.5">
              <CategoryIcon icon={selectedCategory.icon} color={selectedCategory.color} className="size-4" />
              {categoryPath(selectedCategory, categories ?? [])}
            </span>
          ) : (
            'Choose a category'
          )
        }
      />

      {installment ? (
        <div className="space-y-1 rounded-lg border bg-muted/30 p-3 text-xs">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-medium text-foreground">
              {installment.final_amount && installment.final_amount !== installment.monthly_amount
                ? `${formatBaht(installment.monthly_amount)} × ${installment.total_periods - 1} + ${formatBaht(installment.final_amount)}`
                : `${formatBaht(installment.monthly_amount)} × ${installment.total_periods} periods`}
            </span>
            <span className="font-mono text-muted-foreground">{formatBaht(initialAmount)} total</span>
          </div>
          <p className="text-muted-foreground">
            Starts {dateRowLabel(installment.start_date)} · {instrumentLabel(instrument)}
            {installment.period_interest ? ` · +${formatBaht(installment.period_interest)}/mo separate interest` : ''}
          </p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            <EntryRow label="Start date" active={panel.active === 'start'} onClick={() => panel.toggle('start')} value={dateRowLabel(startDate)} />
            <div className="space-y-1.5">
              <Label htmlFor="inst-periods">Total periods</Label>
              <Input id="inst-periods" type="number" min={1} value={totalPeriods} onChange={(e) => setTotalPeriods(e.target.value)} onFocus={panel.close} />
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label>{amountMode === 'total' ? 'Total amount' : 'Amount per period'}</Label>
              <div className="flex gap-1 rounded-lg border p-0.5 text-xs">
                {(['total', 'per-period'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setAmountMode(m)}
                    className={cn(
                      'rounded-md px-2 py-1 transition-colors',
                      amountMode === m ? 'bg-primary text-primary-foreground' : 'text-muted-foreground',
                    )}
                  >
                    {m === 'total' ? 'Total' : 'Per period'}
                  </button>
                ))}
              </div>
            </div>
            <AmountField expr={amount.expr} active={panel.active === 'amount'} onActivate={() => panel.toggle('amount')} size="lg" />
            {amount.value > 0 && periodsNum > 0 && (
              <p className="text-xs text-muted-foreground">
                {amountMode === 'total'
                  ? previewFinal === previewMonthly
                    ? `${formatBaht(previewMonthly)} × ${periodsNum}`
                    : `${formatBaht(previewMonthly)} × ${periodsNum - 1}, last period ${formatBaht(previewFinal)}`
                  : `${formatBaht(previewTotal)} total`}
              </p>
            )}
          </div>

          <EntryRow
            label="Billed to"
            placeholder={!instrument.accountId && !instrument.cardId}
            active={panel.active === 'instrument'}
            onClick={() => panel.toggle('instrument')}
            value={instrument.accountId || instrument.cardId ? instrumentLabel(instrument) : 'Select account or card'}
          />
        </>
      )}

      <div className="space-y-1.5">
        <Label>Responsible</Label>
        <PlanWhoBears members={members} selfId={self.id} value={whoBears} onChange={setWhoBears} referenceAmount={previewMonthly} />
        {splitChanged && (
          <div className="flex items-center justify-between rounded-lg border bg-muted/30 p-3">
            <div className="pr-3">
              <Label htmlFor="inst-include-cleared" className="text-xs font-medium">
                Also update already-settled periods
              </Label>
              <p className="text-[11px] text-muted-foreground">
                Open &amp; future periods update automatically. Turn this on only if you want to rewrite past settled debts too.
              </p>
            </div>
            <Switch id="inst-include-cleared" checked={includeCleared} onCheckedChange={setIncludeCleared} />
          </div>
        )}
      </div>

      <details open={hasSecondaryValues} className="space-y-3 rounded-lg border p-3">
        <summary className="cursor-pointer text-xs font-medium text-muted-foreground select-none">
          More options (interest, cash advance, note, purchase link)
        </summary>
        <div className="space-y-3 pt-2">
          <div className="space-y-1.5">
            <Label htmlFor="inst-rate">Interest (% per month · for Debt ranking)</Label>
            <Input id="inst-rate" type="number" inputMode="decimal" value={monthlyRate} onChange={(e) => setMonthlyRate(e.target.value)} onFocus={panel.close} />
          </div>

          {!installment && !split && (
            <div className="space-y-2 rounded-lg border bg-muted/20 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <Label htmlFor="inst-sep-interest" className="text-xs font-medium">
                    Billed as a separate interest line
                  </Label>
                  <p className="text-[11px] text-muted-foreground">
                    Turn on if the card prints interest on its own line. Leave off if bundled in the monthly amount.
                  </p>
                </div>
                <Switch id="inst-sep-interest" checked={separateInterest} onCheckedChange={setSeparateInterest} />
              </div>
              {separateInterest && (
                <div className="space-y-1">
                  <Label htmlFor="inst-interest" className="text-xs">Interest per period (฿)</Label>
                  <Input
                    id="inst-interest"
                    type="number"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={interestTyped ?? (rateInterest > 0 ? String(rateInterest) : '')}
                    onChange={(e) => setInterestTyped(e.target.value)}
                    onFocus={panel.close}
                  />
                  {periodInterest > 0 && periodsNum > 0 && (
                    <p className="text-[11px] text-muted-foreground">
                      {(Math.round((Number(monthlyRate) || 0) * 12 * 100) / 100).toString()}%/yr · {formatBaht(periodInterest * periodsNum)} total interest ·{' '}
                      {formatBaht(previewTotal + periodInterest * periodsNum)} with principal
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="flex items-center justify-between rounded-lg border p-2.5">
            <div>
              <Label htmlFor="inst-cash-advance" className="text-xs font-medium">Cash advance</Label>
              <p className="text-[11px] text-muted-foreground">Floats to the top of the payoff ranking</p>
            </div>
            <Switch id="inst-cash-advance" checked={isCashAdvance} onCheckedChange={setIsCashAdvance} />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="inst-note">Note (optional)</Label>
            <Input id="inst-note" value={note} onChange={(e) => setNote(e.target.value)} onFocus={panel.close} />
          </div>

          <div className="space-y-2 rounded-lg border p-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <Label className="text-xs font-medium">Original purchase link</Label>
              {sourceTransactionId ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-xs text-muted-foreground"
                  onClick={() => {
                    setSourceTransactionId(null)
                    setPickingLink(false)
                  }}
                >
                  Unlink
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-xs"
                  onClick={() => setPickingLink((v) => !v)}
                  disabled={!instrument.accountId && !instrument.cardId}
                >
                  {pickingLink ? 'Close' : 'Link purchase'}
                </Button>
              )}
            </div>
            {sourceTx ? (
              <div className="space-y-1.5 rounded bg-muted/40 p-2">
                <p className="font-medium text-foreground break-all">{sourceTx.description || sourceTx.note || '(no description)'}</p>
                <p className="text-muted-foreground">
                  {dateRowLabel(sourceTx.date)} · {formatBaht(sourceTx.amount)}
                  {sourceTx.deleted_at ? ' · replaced by this plan' : ' · still active in Records'}
                </p>
                {(sourceTx.description || sourceTx.note) && name !== (sourceTx.description || sourceTx.note) && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => setName((sourceTx.description || sourceTx.note || '').trim())}
                  >
                    Use original name
                  </Button>
                )}
                {installment && sourceTransactionId !== installment.source_transaction_id && !sourceTx.deleted_at && (
                  <div className="flex items-center justify-between border-t pt-1.5">
                    <span className="text-[11px] text-muted-foreground">Remove original purchase from Records on save</span>
                    <Switch checked={removeLinkedOnSave} onCheckedChange={setRemoveLinkedOnSave} />
                  </div>
                )}
              </div>
            ) : sourceTransactionId ? (
              <p className="text-muted-foreground">Loading linked purchase…</p>
            ) : pickingLink ? (
              <div className="max-h-40 space-y-1 overflow-auto">
                {(linkCandidates ?? []).length === 0 ? (
                  <p className="text-muted-foreground">No recent expenses found on this card/account around {dateRowLabel(startDate)}.</p>
                ) : (
                  (linkCandidates ?? []).map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="flex w-full items-center justify-between gap-2 rounded border px-2 py-1.5 text-left hover:bg-muted/50"
                      onClick={() => {
                        setSourceTransactionId(c.id)
                        setPickingLink(false)
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate text-foreground">{c.description || c.note || '(no description)'}</span>
                      <span className="shrink-0 font-mono text-muted-foreground">
                        {dateRowLabel(c.date)} · {formatBaht(c.amount)}
                      </span>
                    </button>
                  ))
                )}
              </div>
            ) : (
              <p className="text-muted-foreground">Link to the original purchase if this plan was converted from a full charge.</p>
            )}
          </div>
        </div>
      </details>
    </EntryPage>
    {confirmingDelete && (
      <ConfirmDialog
        title="Delete this installment plan?"
        description="Its periods stay in the ledger as ordinary transactions — this only removes the plan itself."
        onConfirm={handleDelete}
        onClose={() => setConfirmingDelete(false)}
      />
    )}
    </>
  )
}
