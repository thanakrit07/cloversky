import { useMemo, useState, type ReactNode } from 'react'
import { Check, ChevronRight, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { CategoryIcon } from '@/lib/categoryIcons'
import { CategoryPickerPanel } from '@/components/CategoryPickerPanel'
import { DatePickerPanel } from '@/components/DatePickerPanel'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { EntryPage } from '@/components/EntryPage'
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
import { periodCharge, periodDate } from '@/lib/finance/billingCycle'
import { estimateInstallmentInterest, splitBundledInterest } from '@/lib/finance/debt'
import { useHousehold } from '@/lib/HouseholdContext'
import { toBuddhistYear } from '@/lib/month'
import { useDeleteTransaction } from '@/lib/transactions'
import { isValidSplit } from '@/lib/transactionShares'
import {
  useCreateInstallment,
  useDeleteInstallment,
  useInstallmentPayments,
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

const PERIOD_PRESETS = [3, 4, 6, 10, 12, 24]
const UNIQUE_VIOLATION = '23505'

type AmountMode = 'total' | 'per-period'
type PanelKey = 'amount' | 'category' | 'instrument' | 'start'

// One group of the form (2026-12 redesign). On a new plan the groups are
// numbered and tick themselves off as they fill, so the form reads as four
// short steps rather than one long list; on an edit nothing is being filled
// in from scratch, so the numbers go and only the titles stay.
function Step({
  number,
  title,
  done,
  optional,
  right,
  children,
}: {
  number: number | null
  title: string
  done?: boolean
  optional?: boolean
  right?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="space-y-2">
      <div className="flex min-h-6 items-center justify-between gap-2 px-1">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          {number != null &&
            (done && !optional ? (
              <span className="flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground" aria-label="Done">
                <Check className="size-3" strokeWidth={3} />
              </span>
            ) : (
              <span
                className={cn(
                  'flex size-5 items-center justify-center rounded-full text-[11px] tabular-nums',
                  optional ? 'border text-muted-foreground' : 'border-2 border-primary font-semibold text-primary',
                )}
              >
                {number}
              </span>
            ))}
          {title}
          {optional && <span className="text-xs font-normal text-muted-foreground">optional</span>}
        </h3>
        {right}
      </div>
      {children}
    </section>
  )
}

function GroupCard({ children }: { children: ReactNode }) {
  return <div className="divide-y overflow-hidden rounded-2xl border bg-card">{children}</div>
}

// A row inside a GroupCard: label on the left, value on the right. With
// `onClick` it opens the shared bottom panel, like EntryRow does on its own.
function GroupRow({
  label,
  htmlFor,
  active,
  onClick,
  children,
}: {
  label: string
  htmlFor?: string
  active?: boolean
  onClick?: () => void
  children: ReactNode
}) {
  const labelEl = htmlFor ? (
    <label htmlFor={htmlFor} className="w-28 shrink-0 text-sm text-muted-foreground">
      {label}
    </label>
  ) : (
    <span className="w-28 shrink-0 text-sm text-muted-foreground">{label}</span>
  )
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={cn(
          'flex min-h-11 w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors',
          active ? 'bg-primary/10' : 'active:bg-accent',
        )}
      >
        {labelEl}
        <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5 text-sm">
          {children}
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
        </span>
      </button>
    )
  }
  return (
    <div className="flex min-h-11 items-center gap-3 px-3.5 py-2">
      {labelEl}
      <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 text-sm">{children}</div>
    </div>
  )
}

const rowInput = 'w-full min-w-0 bg-transparent text-right text-sm outline-none placeholder:text-muted-foreground'
const boxedInput = 'h-8 rounded-lg border border-input bg-background px-2 text-right text-sm tabular-nums outline-none focus-visible:border-ring'

interface Props {
  installment: Installment | null
  onClose: () => void
  // Set only when opened from Rep/Inst on the transaction form (D9) — what
  // was already typed there, carried over rather than retyped.
  prefill?: EntryPrefill
  // The expense this plan stands in for, when it was opened from a row already
  // saved: the plan posts every period itself, so keeping the original would
  // count the purchase twice. Removed (soft-deleted) once the plan is saved,
  // and kept on the plan as source_transaction_id (0037).
  supersedes?: string
}

export function InstallmentSheet({ installment, onClose, prefill, supersedes }: Props) {
  const { householdId, self, members } = useHousehold()
  const { data: categories } = useCategories(householdId)
  const { data: accounts } = useAccounts(householdId)
  const { data: cards } = useCards(householdId)
  const { data: payments } = useInstallmentPayments(householdId)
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
  const [whoBears, setWhoBears] = useState<PlanWhoBearsValue>({
    ownerId: installment ? installment.owner_id : (prefill?.ownerId ?? self.id),
    split: installment?.split ?? null,
  })
  const [includeCleared, setIncludeCleared] = useState(false)
  // Details: the plan's `note`, written as the description of every period it
  // posts (installmentMaterialiser), and rewritten on them when edited here.
  const [details, setDetails] = useState(installment?.note ?? prefill?.note ?? '')
  // What the card statement calls this purchase (0040): later statements find
  // the plan by it, so the name above can be anything. A new plan takes it
  // from the statement line it was made from, or from its own name.
  const [statementRef, setStatementRef] = useState(installment?.statement_ref ?? '')
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  // The interest banner and the shortfall warning only make sense on a plan made
  // from a converted purchase: that is the one case with a cash price to compare to.
  const originalPrincipal = installment ? null : (prefill?.originalPrincipal ?? null)
  const totalWithInterest = previewTotal + periodInterest * periodsNum
  const estimated =
    originalPrincipal && periodsNum > 0
      ? estimateInstallmentInterest(originalPrincipal, totalWithInterest, periodsNum)
      : null
  // The statement pinned the card's rate down (a plan on the falling balance): say that rate,
  // not one worked back from equal payments the card does not charge.
  const interestEstimate =
    estimated && prefill?.monthlyRate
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
    !separateInterest && originalPrincipal ? splitBundledInterest(originalPrincipal, previewMonthly, periodsNum) : null
  const split = splitInterest ? splittable : null

  // Edit's progress card, from the settlement events (D2) — the same source
  // the Installments screen counts from.
  const progress = useMemo(() => {
    if (!installment) return null
    const paidPeriods = new Set((payments ?? []).filter((p) => p.installment_id === installment.id).map((p) => p.period_no))
    let paidAmount = 0
    let leftAmount = 0
    let nextPeriod: number | null = null
    for (let n = 1; n <= installment.total_periods; n++) {
      if (paidPeriods.has(n)) paidAmount += periodCharge(installment, n)
      else {
        leftAmount += periodCharge(installment, n)
        if (nextPeriod === null) nextPeriod = n
      }
    }
    return { paidPeriods, paidAmount, leftAmount, nextDate: nextPeriod ? periodDate(installment.start_date, nextPeriod) : null }
  }, [installment, payments])

  const categoryChanged = Boolean(installment && categoryId !== installment.category_id)
  const detailsChanged = Boolean(installment && (details.trim() || null) !== (installment.note?.trim() || null))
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

  const hasInstrument = Boolean(instrument.accountId || instrument.cardId)
  const whatDone = name.trim().length > 0 && categoryId != null
  const scheduleDone = amount.value > 0 && periodsNum > 0 && hasInstrument
  // Category is required, not a nicety: every period posts as an expense, and
  // transactions' category_iff_not_transfer check rejects an expense with no
  // category — so a plan saved without one silently never posts.
  const missing = [
    !name.trim() && 'Name',
    categoryId == null && 'Category',
    !installment && !(amount.value > 0) && 'Amount',
    !installment && !(periodsNum > 0) && 'Months',
    !installment && !hasInstrument && 'Billed to',
    !isValidSplit(whoBears.split) && 'Who pays',
  ].filter((m): m is string => Boolean(m))
  const canSave = missing.length === 0

  async function handleSave() {
    const rate = Math.round((Number(monthlyRate) || 0) * 12 * 10000) / 10000
    const note = details.trim() || null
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
          annual_interest_rate: rate,
          period_interest: installment.period_interest,
          owner_id: whoBears.ownerId,
          split: whoBears.split,
          note,
          status: installment.status,
          source_transaction_id: installment.source_transaction_id,
          source_key: installment.source_key,
          statement_ref: statementRef.trim() || installment.statement_ref,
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
          annual_interest_rate: rate,
          period_interest: split ? split.interest : separateInterest && periodInterest > 0 ? periodInterest : null,
          owner_id: whoBears.ownerId,
          split: whoBears.split,
          note,
          status: 'active',
          source_transaction_id: supersedes ?? null,
          source_key: prefill?.sourceKey ?? null,
          statement_ref: prefill?.statementRef?.trim() || name.trim(),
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
          detailsChanged,
          splitChanged,
          includeCleared,
          frontingMemberId,
          memberIds: members.map((m) => m.id),
        },
      })
      const updatedCount = Math.max(res.categoryUpdated, res.detailsUpdated, res.splitUpdated)
      if (updatedCount > 0) {
        toast.success(
          res.skippedCleared > 0
            ? `Updated ${updatedCount} posted periods (${res.skippedCleared} already-settled kept as is)`
            : `Updated ${updatedCount} posted periods`,
        )
      }
    } else {
      try {
        await create.mutateAsync(input)
      } catch (e) {
        // installments.source_key is unique per household: the statement line
        // this was opened from already made a plan (another tap, or the other phone).
        if ((e as { code?: string } | null)?.code === UNIQUE_VIOLATION) {
          toast.error('A plan was already made from this statement line. Edit that plan instead.')
          onClose()
          return
        }
        throw e
      }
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
    const { removedPeriods } = await remove.mutateAsync(installment.id)
    toast.success(
      removedPeriods > 0
        ? `Plan deleted, with ${removedPeriods} unpaid ${removedPeriods === 1 ? 'period' : 'periods'}`
        : 'Plan deleted',
    )
    onClose()
  }

  // D15: deleting takes the periods not yet paid; the paid ones stay. The button
  // carries the count, because a partial delete is not something to guess at.
  const unpaidCount = installment && progress ? installment.total_periods - progress.paidPeriods.size : 0

  const step = (n: number) => (installment ? null : n)
  const yearlyPct = Math.round((Number(monthlyRate) || 0) * 12 * 100) / 100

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
          <div className="space-y-2">
            {!canSave && <p className="text-center text-xs text-muted-foreground">Still needed: {missing.join(', ')}</p>}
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
                <label htmlFor="inst-split-interest" className="text-xs font-medium">
                  Post principal and interest separately
                </label>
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

      {installment && progress && (
        <div className="space-y-3 rounded-2xl bg-muted p-4">
          <div className="flex items-end justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">Per period</div>
              <div className="text-2xl font-semibold tracking-[-0.03em] tabular-nums">
                {formatBaht(installment.monthly_amount)}
              </div>
            </div>
            <div className="text-right">
              <div className="text-2xl font-semibold tabular-nums">
                {progress.paidPeriods.size}
                <span className="text-base font-normal text-muted-foreground">/{installment.total_periods}</span>
              </div>
              <div className="text-xs text-muted-foreground">periods paid</div>
            </div>
          </div>
          <div className="flex gap-1" aria-hidden="true">
            {Array.from({ length: installment.total_periods }, (_, i) => (
              <span key={i} className={cn('h-1.5 flex-1 rounded-full', progress.paidPeriods.has(i + 1) ? 'bg-primary' : 'bg-background')} />
            ))}
          </div>
          <div className="flex justify-between text-xs tabular-nums">
            <span>
              <span className="text-muted-foreground">Paid</span> {formatBaht(progress.paidAmount)}
            </span>
            <span>
              <span className="text-muted-foreground">Left</span> {formatBaht(progress.leftAmount)}
            </span>
          </div>
          <p className="border-t border-background pt-2 text-xs text-muted-foreground">
            {progress.nextDate ? `Next ${dateRowLabel(progress.nextDate)}` : 'All periods paid'} · {instrumentLabel(instrument)}
            {installment.final_amount != null && installment.final_amount !== installment.monthly_amount
              ? ` · last ${formatBaht(installment.final_amount)}`
              : ''}
            {installment.period_interest ? ` · +${formatBaht(installment.period_interest)} interest/mo` : ''}
          </p>
        </div>
      )}

      <Step number={step(1)} title="What is it" done={whatDone}>
        <GroupCard>
          <GroupRow label="Name" htmlFor="inst-name">
            {/* No autoFocus: opening the system keyboard the instant the sheet
                mounts is what shoved the whole sheet off-screen on iOS
                (DESIGN §7.2 D9 — same bug the amount keypad exists to avoid).
                Tapping the field remains a deliberate, expected keyboard open. */}
            <input
              id="inst-name"
              value={name}
              placeholder="e.g. Headphones"
              onChange={(e) => setName(e.target.value)}
              onFocus={panel.close}
              className={rowInput}
            />
          </GroupRow>
          <GroupRow label="Category" active={panel.active === 'category'} onClick={() => panel.toggle('category')}>
            {selectedCategory ? (
              <span className="flex min-w-0 items-center gap-1.5">
                <CategoryIcon icon={selectedCategory.icon} color={selectedCategory.color} className="size-4 shrink-0" />
                <span className="truncate">{categoryPath(selectedCategory, categories ?? [])}</span>
              </span>
            ) : (
              <span className="text-muted-foreground">Choose</span>
            )}
          </GroupRow>
        </GroupCard>
      </Step>

      {!installment && (
        <Step
          number={2}
          title="Amount and schedule"
          done={scheduleDone}
          right={
            <div role="radiogroup" aria-label="Amount is" className="inline-flex rounded-full bg-muted p-0.5 text-[11px]">
              {(['total', 'per-period'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={amountMode === m}
                  onClick={() => setAmountMode(m)}
                  className={cn(
                    'rounded-full px-2.5 py-0.5 transition-colors',
                    amountMode === m ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground',
                  )}
                >
                  {m === 'total' ? 'Total' : 'Per period'}
                </button>
              ))}
            </div>
          }
        >
          <GroupCard>
            <button
              type="button"
              onClick={() => panel.toggle('amount')}
              className={cn(
                'flex w-full items-baseline justify-between gap-3 px-3.5 py-3 text-left transition-colors',
                panel.active === 'amount' ? 'bg-primary/10' : 'active:bg-accent',
              )}
            >
              <span className="text-sm text-muted-foreground">{amountMode === 'total' ? 'Total price' : 'Per period'}</span>
              <span className={cn('truncate text-2xl font-semibold tabular-nums', !amount.expr && 'text-muted-foreground/50')}>
                {amount.expr || '0.00'}
              </span>
            </button>
            <div className="space-y-2 px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="inst-periods" className="text-sm text-muted-foreground">
                  Months
                </label>
                <input
                  id="inst-periods"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  value={totalPeriods}
                  onChange={(e) => setTotalPeriods(e.target.value)}
                  onFocus={panel.close}
                  className={cn(boxedInput, 'w-16')}
                />
              </div>
              <div className="flex flex-wrap gap-1.5">
                {PERIOD_PRESETS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setTotalPeriods(String(n))}
                    aria-pressed={periodsNum === n}
                    className={cn(
                      'h-8 min-w-9 rounded-full px-2.5 text-sm tabular-nums transition-colors',
                      periodsNum === n ? 'bg-primary/15 font-medium ring-1 ring-primary' : 'bg-muted text-muted-foreground',
                    )}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
            <GroupRow label="Billed to" active={panel.active === 'instrument'} onClick={() => panel.toggle('instrument')}>
              {hasInstrument ? <span className="truncate">{instrumentLabel(instrument)}</span> : <span className="text-muted-foreground">Choose</span>}
            </GroupRow>
            <GroupRow label="Starts" active={panel.active === 'start'} onClick={() => panel.toggle('start')}>
              {dateRowLabel(startDate)}
            </GroupRow>
          </GroupCard>
          {amount.value > 0 && periodsNum > 0 && (
            <p className="px-1 text-xs text-muted-foreground tabular-nums">
              ={' '}
              {amountMode === 'total'
                ? previewFinal === previewMonthly
                  ? `${formatBaht(previewMonthly)} × ${periodsNum}`
                  : `${formatBaht(previewMonthly)} × ${periodsNum - 1}, last period ${formatBaht(previewFinal)}`
                : `${formatBaht(previewTotal)} total`}
            </p>
          )}
        </Step>
      )}

      <Step number={step(3)} title="Who pays" done>
        <PlanWhoBears members={members} selfId={self.id} value={whoBears} onChange={setWhoBears} referenceAmount={previewMonthly} />
        {splitChanged && (
          <div className="flex items-center justify-between rounded-lg border bg-muted/30 p-3">
            <div className="pr-3">
              <label htmlFor="inst-include-cleared" className="text-xs font-medium">
                Also update already-settled periods
              </label>
              <p className="text-[11px] text-muted-foreground">
                Open &amp; future periods update automatically. Turn this on only if you want to rewrite past settled debts too.
              </p>
            </div>
            <Switch id="inst-include-cleared" checked={includeCleared} onCheckedChange={setIncludeCleared} />
          </div>
        )}
      </Step>

      <Step number={step(4)} title="Extras" optional>
        <GroupCard>
          <GroupRow label="Details" htmlFor="inst-details">
            <input
              id="inst-details"
              value={details}
              placeholder="Shown on every period"
              onChange={(e) => setDetails(e.target.value)}
              onFocus={panel.close}
              className={rowInput}
            />
          </GroupRow>
          {installment && (
            <GroupRow label="On statement" htmlFor="inst-statement-ref">
              <input
                id="inst-statement-ref"
                value={statementRef}
                placeholder="As the card prints it"
                onChange={(e) => setStatementRef(e.target.value)}
                onFocus={panel.close}
                className={rowInput}
              />
            </GroupRow>
          )}
          <GroupRow label="Interest %/mo" htmlFor="inst-rate">
            <span className="text-[11px] text-muted-foreground tabular-nums">{yearlyPct}%/yr</span>
            <input
              id="inst-rate"
              type="number"
              inputMode="decimal"
              value={monthlyRate}
              onChange={(e) => setMonthlyRate(e.target.value)}
              onFocus={panel.close}
              className={cn(boxedInput, 'w-20')}
            />
          </GroupRow>
          {!installment && !split && (
            <div className="flex min-h-11 items-center justify-between gap-3 px-3.5 py-2">
              <div>
                <label htmlFor="inst-sep-interest" className="text-sm">
                  Billed as a separate interest line
                </label>
                <p className="text-[11px] text-muted-foreground">Leave off if it is bundled in the monthly amount</p>
              </div>
              <Switch id="inst-sep-interest" checked={separateInterest} onCheckedChange={setSeparateInterest} />
            </div>
          )}
          {!installment && !split && separateInterest && (
            <GroupRow label="Interest per period (฿)" htmlFor="inst-interest">
              <input
                id="inst-interest"
                type="number"
                inputMode="decimal"
                placeholder="0.00"
                value={interestTyped ?? (rateInterest > 0 ? String(rateInterest) : '')}
                onChange={(e) => setInterestTyped(e.target.value)}
                onFocus={panel.close}
                className={cn(boxedInput, 'w-24')}
              />
            </GroupRow>
          )}
        </GroupCard>
        <p className="px-1 text-[11px] text-muted-foreground">
          {installment ? 'Statements find this plan by what the card prints, so the name can be anything. ' : ''}
          Interest ranks the plan on the Debt page.
          {!installment && separateInterest && periodInterest > 0 && periodsNum > 0
            ? ` ${formatBaht(periodInterest * periodsNum)} interest in all · ${formatBaht(previewTotal + periodInterest * periodsNum)} with principal.`
            : ''}
        </p>
      </Step>
    </EntryPage>
    {confirmingDelete && (
      <ConfirmDialog
        title="Delete this installment plan?"
        description={
          unpaidCount > 0
            ? `The ${unpaidCount} ${unpaidCount === 1 ? 'period' : 'periods'} not yet paid go with it, interest lines included. Periods already paid, or whose debt between you is settled, stay in the ledger.`
            : 'Every period is paid, so they all stay in the ledger. Only the plan itself goes.'
        }
        confirmLabel={unpaidCount > 0 ? `Delete ${unpaidCount}` : 'Delete'}
        onConfirm={handleDelete}
        onClose={() => setConfirmingDelete(false)}
      />
    )}
    </>
  )
}
