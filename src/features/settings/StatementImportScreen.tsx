import { useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Checkbox } from '@/components/ui/checkbox'
import { Drawer, DrawerContent, DrawerTitle } from '@/components/ui/drawer'
import { useIsDesktop } from '@/hooks/useIsDesktop'
import { useAccounts } from '@/lib/accounts'
import { useCards } from '@/lib/cards'
import { useCategories } from '@/lib/categories'
import { addDays } from '@/lib/finance/billingCycle'
import { reducingBalanceFit } from '@/lib/finance/debt'
import { formatBaht } from '@/lib/format'
import { useHousehold } from '@/lib/HouseholdContext'
import type { EntryPrefill } from '@/lib/entryPrefill'
import { useInstallments } from '@/lib/installments'
import { savePendingPlans } from '@/lib/pendingPlans'
import { InstallmentSheet } from '@/features/installments/InstallmentSheet'
import { planByName, planStartFor, plansFor, withoutPeriodMarker, type PlanRef } from '@/lib/statements/stage'
import {
  applyCategoryMapJson,
  applyCounterparties,
  applyStatementRows,
  buildStatementRows,
  sameNameLinesToOffer,
  normalizeStatementText,
  SHARED,
  summarizeStatementFiles,
  unknownNames,
  type StatementRow,
} from '@/lib/statementImport'
import {
  hintMap,
  recordStatementFiles,
  rulesFromRows,
  useCategoryHints,
  useCounterparties,
  useSaveCounterparties,
  useStatementFiles,
  type NewStatementFile,
} from '@/lib/statementMemory'
import { useTransactions } from '@/lib/transactions'
import { StatementPdfSource, type StatementWarning } from './StatementPdfSource'
import { StatementReviewDesktop } from './StatementReviewDesktop'
import { StatementReviewMobile } from './StatementReviewMobile'
import { UnknownNames } from './UnknownNames'
import { WhoIsThis } from './WhoIsThis'
import { hasPlanNear, periodLineFor, removeSuperseded, useSupersededCandidates, type OrphanConversion, type SupersededCandidate } from '@/lib/superseded'

// Work in progress survives a reload but not the browser tab: sessionStorage,
// never localStorage — this is the unmasked statement.
const DRAFT_KEY = 'statement-import-draft-v2'
interface Draft {
  csvRows: Record<string, string>[]
  accepted: number[]
  categoryOverride: [number, string][]
  whoOverride: [number, string][]
  /** Names typed for lines, by line. */
  names?: [number, string][]
  warnings?: StatementWarning[]
  files?: NewStatementFile[]
  orphans?: OrphanConversion[]
  supersede?: string[]
}
function loadDraft(): Draft | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY)
    return raw ? (JSON.parse(raw) as Draft) : null
  } catch {
    return null
  }
}
function clearDraft() {
  try {
    sessionStorage.removeItem(DRAFT_KEY)
  } catch {
    // nothing to clear
  }
}

// ADR-0019: statements are read here in the browser and written
// only on Apply. Nothing is accepted by default — "Accept all" is one tap.
export function StatementImportScreen({ onClose }: { onClose: () => void }) {
  const { householdId, self, members } = useHousehold()
  const isDesktop = useIsDesktop()
  const queryClient = useQueryClient()
  const { data: accounts } = useAccounts(householdId)
  const { data: cards } = useCards(householdId)
  const { data: categories } = useCategories(householdId)
  const { data: installments } = useInstallments(householdId)
  const { data: seenFiles } = useStatementFiles(householdId)
  const { data: counterpartyRows } = useCounterparties(householdId)
  const { data: hintRows } = useCategoryHints(householdId)
  const saveCounterparties = useSaveCounterparties(householdId, self.id)
  const [draft] = useState(loadDraft)
  // Credits that turn a purchase into an installment, whose purchase is not in this
  // import: the expense already in the ledger is offered for removal, never ticked for you.
  const [orphans, setOrphans] = useState<OrphanConversion[]>(draft?.orphans ?? [])
  const [supersede, setSupersede] = useState<Set<string>>(new Set(draft?.supersede))
  const idsOf = (name: string) => ({
    accountId: (accounts ?? []).find((a) => a.name === name)?.id ?? null,
    cardId: (cards ?? []).find((c) => c.name === name)?.id ?? null,
  })
  const { data: supersededFound } = useSupersededCandidates(householdId, orphans, idsOf)
  const [csvRows, setCsvRows] = useState<Record<string, string>[] | null>(draft?.csvRows ?? null)
  const [accepted, setAccepted] = useState<Set<number>>(new Set(draft?.accepted))
  const [categoryOverride, setCategoryOverride] = useState<Map<number, string>>(new Map(draft?.categoryOverride))
  const [whoOverride, setWhoOverride] = useState<Map<number, string>>(new Map(draft?.whoOverride))
  const [names, setNames] = useState<Map<number, string>>(new Map(draft?.names))
  // Lines the reader could not read, and rows it could not place: shown, never dropped quietly.
  const [warnings, setWarnings] = useState<StatementWarning[]>(draft?.warnings ?? [])
  // The files this review was built from, recorded when Apply succeeds.
  const [fileMeta, setFileMeta] = useState<NewStatementFile[]>(draft?.files ?? [])
  // A name the household is being asked about ("who is this?").
  const [asking, setAsking] = useState<string[] | null>(null)
  // Names ticked in the "Who are these?" list, answered together.
  const [pickedNames, setPickedNames] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!csvRows) return
    const next: Draft = { csvRows, accepted: [...accepted], categoryOverride: [...categoryOverride], whoOverride: [...whoOverride], names: [...names], warnings, files: fileMeta, orphans, supersede: [...supersede] }
    try {
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify(next))
    } catch {
      // storage full or blocked: the screen still works, it just won't survive a reload
    }
  }, [csvRows, accepted, categoryOverride, whoOverride, names, warnings, fileMeta, orphans, supersede])
  const [applying, setApplying] = useState(false)
  const [confirmStartOver, setConfirmStartOver] = useState(false)
  // The installment plan being made from this review, and the expense it replaces.
  const [planFrom, setPlanFrom] = useState<{ prefill: EntryPrefill; supersedes?: string } | null>(null)

  // What the household has said about names, applied before rows are built so a
  // transfer to its own other account is a transfer, and keys never notice.
  const rules = useMemo(
    () => rulesFromRows(counterpartyRows ?? [], { accounts: accounts ?? [], cards: cards ?? [], members, categories: categories ?? [] }),
    [counterpartyRows, accounts, cards, members, categories],
  )
  const hints = useMemo(() => {
    const names = new Map((categories ?? []).map((c) => [c.id, c.name]))
    return hintMap(hintRows ?? [], (id) => names.get(id))
  }, [hintRows, categories])
  const records = useMemo(() => (csvRows ? applyCounterparties(csvRows, rules) : null), [csvRows, rules])

  // Existing rows around the file's dates, for keys already imported and hand-entered matches.
  const range = useMemo(() => {
    const dates = (records ?? []).map((r) => r['Date']?.split('/').reverse().join('-')).filter(Boolean).sort()
    // Wide enough for a plan's period row too, which may sit up to PLAN_WINDOW_DAYS from its line.
    return dates.length ? { start: addDays(dates[0], -21), end: addDays(dates[dates.length - 1], 21) } : { start: '', end: '' }
  }, [records])
  const { data: existing } = useTransactions(householdId, range)

  // The plans the app already has, by the name of the card or account they sit on.
  const plans = useMemo<PlanRef[]>(
    () =>
      (installments ?? []).flatMap((i) => {
        const instrument = (cards ?? []).find((c) => c.id === i.card_id)?.name ?? (accounts ?? []).find((a) => a.id === i.account_id)?.name
        return instrument ? [{ id: i.id, instrument, total: i.total_periods, startDate: i.start_date, monthly: i.monthly_amount, final: i.final_amount, interest: i.period_interest, rate: i.annual_interest_rate, name: i.name, sourceKey: i.source_key, statementRef: i.statement_ref }] : []
      }),
    [installments, cards, accounts],
  )

  const rows = useMemo(() => {
    if (!records || !accounts || !cards || !categories || !existing) return null
    const nameOf = (r: StatementRow) => accounts.find((a) => a.id === r.fromAccountId)?.name ?? cards.find((c) => c.id === r.fromCardId)?.name ?? ''
    // A plan made since the files were read posts these periods itself, so they leave the review —
    // only the line it was made from (its amount or name agrees), never a neighbour at the same period.
    // ponytail: a plan that predates the files can still claim a waiting line at its exact amount;
    // exclude plans older than the read if two same-priced plans on one card ever collide.
    const all = buildStatementRows(records, { accounts, cards, categories, existing })
    const waiting = all.filter((r) => r.needsPlan && r.installment)
    const made = plansFor(
      plans,
      waiting.map((r) => ({
        instrument: nameOf(r),
        installment: r.installment!,
        when: r.postedDate ?? r.date,
        charged: r.amount + (r.periodInterest ?? 0),
        name: r.description,
        sourceKey: r.sourceKey,
        alsoNamed: r.convertedFrom?.text,
      })),
      false,
    )
    const covered = new Set(waiting.filter((_, i) => made[i]))
    for (const r of all) {
      if (!r.installment && r.kind === 'expense' && r.status !== 'imported' && !r.override) {
        if (planByName(plans, nameOf(r), r.description, r.postedDate ?? r.date)) covered.add(r)
      }
    }
    return all.filter((r) => !covered.has(r))
  }, [records, accounts, cards, categories, existing, plans])

  const liveCategories = useMemo(() => (categories ?? []).filter((c) => !c.archived && !c.system), [categories])
  const categoryById = useMemo(() => new Map((categories ?? []).map((c) => [c.id, c])), [categories])
  const instrumentOwnerOf = (accountId: string | null, cardId: string | null) =>
    (accounts ?? []).find((a) => a.id === accountId)?.owner_id ?? (cards ?? []).find((c) => c.id === cardId)?.owner_id ?? null
  // Who bears it: an explicit choice on screen, else the CSV's Owner column, else whoever owns the card or account.
  const whoOf = (r: StatementRow): string => {
    const chosen = whoOverride.get(r.line)
    if (chosen) return chosen
    const hint = r.ownerHint.toLowerCase()
    if (hint === 'shared' || hint === 'แชร์') return SHARED
    const named = members.find((m) => m.display_name.toLowerCase() === hint)
    if (named) return named.id
    return instrumentOwnerOf(r.fromAccountId, r.fromCardId) ?? self.id
  }
  const instrumentName = (accountId: string | null, cardId: string | null) =>
    (accounts ?? []).find((a) => a.id === accountId)?.name ?? (cards ?? []).find((c) => c.id === cardId)?.name ?? '—'

  const startOf = (r: StatementRow) => (r.installment ? planStartFor(r.postedDate ?? r.date, r.installment.k) : (r.postedDate ?? r.date))
  const totalOf = (r: StatementRow) => (r.installment ? Math.round(r.amount * r.installment.total * 100) / 100 : r.amount)
  // Everything the statement line already says about the plan: card, periods (if printed), amount, start.
  const prefillFromLine = (r: StatementRow): EntryPrefill => {
    const who = whoOf(r)
    const convertedCatId = r.convertedFrom?.category
      ? (liveCategories.find((c) => c.kind === 'expense' && c.name === r.convertedFrom!.category)?.id ?? null)
      : null
    const statementName = withoutPeriodMarker(r.description)
    // Period 1 of a purchase charged on the falling balance: the price is the principal, and the
    // plan carries the interest the card will charge, spread evenly; each statement then sets its
    // period to the card's figures (DESIGN §6.4, ADR-0024).
    const reducing =
      r.convertedFrom && r.installment?.k === 1 && r.periodInterest
        ? reducingBalanceFit(r.convertedFrom.amount, r.amount, r.periodInterest, r.installment.total)
        : null
    return {
      name: r.convertedFrom ? r.convertedFrom.text : statementName,
      kind: 'expense',
      categoryId: categoryOverride.get(r.line) ?? convertedCatId ?? r.categoryId,
      amount: reducing ? Math.round((r.convertedFrom!.amount + reducing.totalInterest) * 100) / 100 : totalOf(r),
      ownerId: who === SHARED ? null : who,
      from: { accountId: r.fromAccountId, cardId: r.fromCardId },
      date: startOf(r),
      periods: r.installment?.total,
      periodInterest: reducing ? undefined : (r.periodInterest ?? undefined),
      monthlyRate: reducing?.monthlyPct,
      originalPrincipal: r.convertedFrom && r.convertedFrom.amount > 0 ? r.convertedFrom.amount : undefined,
      sourceKey: r.sourceKey,
      statementRef: statementName,
      note: r.convertedFrom
        ? [
            `From ${statementName}`,
            `Original: ${[r.convertedFrom.date, r.convertedFrom.amount > 0 ? formatBaht(r.convertedFrom.amount) : ''].filter(Boolean).join(' ')}`,
            r.convertedFrom.creditText
              ? `CR: ${r.convertedFrom.creditText}${r.convertedFrom.creditDate ? ` (${r.convertedFrom.creditDate})` : ''}`
              : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : undefined,
    }
  }
  // The purchase already in the ledger keeps its name, category and who bears it;
  // the period line it became, when it is in this import, says how long and from when.
  const prefillFromPurchase = (orphan: OrphanConversion, c: SupersededCandidate): EntryPrefill => {
    const from = idsOf(orphan.instrument)
    const sameCard = (rows ?? []).filter((r) => r.needsPlan && r.fromAccountId === from.accountId && r.fromCardId === from.cardId)
    const line = periodLineFor(orphan, sameCard, startOf)
    return {
      name: c.description || c.note || (line ? withoutPeriodMarker(line.description) : ''),
      kind: 'expense',
      categoryId: c.category_id,
      amount: line ? totalOf(line) : orphan.amount,
      ownerId: c.owner_id,
      from,
      date: line ? startOf(line) : orphan.date,
      periods: line?.installment?.total,
      sourceKey: line?.sourceKey,
      statementRef: line ? withoutPeriodMarker(line.description) : undefined,
    }
  }

  if (!csvRows) {
    return (
      <div>
        <StatementPdfSource
          accounts={accounts ?? []}
          cards={cards ?? []}
          plans={plans}
          hints={hints}
          seen={seenFiles ?? []}
          onReady={(staged, found, files, converted) => {
            setWarnings(found)
            setFileMeta(files)
            setOrphans(converted)
            setSupersede(new Set())
            setCsvRows(staged)
          }}
        />
      </div>
    )
  }
  if (!rows) return <p className="p-4 text-sm text-muted-foreground">Loading…</p>

  // A file column only helps when there is more than one file to tell apart.
  const showFile = new Set(rows.map((r) => r.file).filter(Boolean)).size > 1
  const unknown = unknownNames(rows, rules)
  const actionable = (r: StatementRow) => r.status !== 'error' && r.status !== 'imported'
  const effective = (r: StatementRow): StatementRow => {
    const categoryId = categoryOverride.get(r.line)
    const name = names.get(r.line)
    return { ...r, ...(categoryId ? { categoryId } : {}), ...(name ? { name } : {}) }
  }
  // A name goes on a row the import adds; a line matched to a row already in
  // the ledger keeps that row's own name.
  const nameable = (r: StatementRow) => actionable(r) && !r.matchId && !r.needsPlan
  const setName = (line: number, name: string) =>
    setNames((prev) => {
      const next = new Map(prev)
      if (name.trim()) next.set(line, name)
      else next.delete(line)
      return next
    })
  const toApply = rows.filter((r) => actionable(r) && accepted.has(r.line)).map(effective)

  function update(lines: number[], accept: boolean) {
    setAccepted((prev) => {
      const next = new Set(prev)
      for (const l of lines) {
        if (accept) next.add(l)
        else next.delete(l)
      }
      return next
    })
  }
  const editable = (r: StatementRow) => actionable(r) && r.kind !== 'transfer' && r.status !== 'match'
  // Changes only the lines given. One name can stand for different things
  // (one shop billing two subscriptions), so a line with the same name
  // is offered, never changed for you.
  function setCategory(lines: number[], categoryId: string) {
    const apply = (targets: number[]) => setCategoryOverride((prev) => new Map([...prev, ...targets.map((l) => [l, categoryId] as const)]))
    apply(lines)
    if (lines.length !== 1) return
    const others = sameNameLinesToOffer(rows!, lines[0], categoryId, (r) => categoryOverride.get(r.line) ?? r.categoryId, editable)
    if (others.length === 0) return
    toast(`${others.length} other ${others.length === 1 ? 'line has' : 'lines have'} the same name`, {
      action: { label: `Set ${others.length === 1 ? 'it' : `all ${others.length}`} too`, onClick: () => apply(others) },
    })
  }
  async function loadCategoryMapFile(file: File) {
    try {
      const parsed = JSON.parse(await file.text()) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        toast.error('Category map must be a JSON object')
        return
      }
      const updates = applyCategoryMapJson(rows!, parsed, categories ?? [], editable)
      if (updates.length === 0) {
        toast.info('No matching lines found in this category map')
        return
      }
      setCategoryOverride((prev) => new Map([...prev, ...updates]))
      toast.success(`Applied categories to ${updates.length} ${updates.length === 1 ? 'line' : 'lines'}`)
    } catch (err) {
      toast.error(`Couldn't read JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const fileTotals = summarizeStatementFiles(rows)
  const unknownName = (r: StatementRow) =>
    r.counterparty && actionable(r) && !rules.has(normalizeStatementText(r.counterparty)) ? r.counterparty : null
  const onPlan = (r: StatementRow) => setPlanFrom({ prefill: prefillFromLine(r) })

  async function apply() {
    setApplying(true)
    try {
      const result = await applyStatementRows(householdId, toApply, {
        categoryKindOf: (id) => categoryById.get(id)?.kind ?? null,
        instrumentOwnerOf,
        memberIds: members.map((m) => m.id),
        whoOf,
      })
      await recordStatementFiles(householdId, self.id, fileMeta)
      // Installment lines still without a plan were not imported; keep them,
      // with the plan form's values, to make the plan later (0041).
      const waitingPlans = rows!.filter((r) => r.needsPlan && r.installment)
      await savePendingPlans(
        householdId,
        waitingPlans.map((r) => ({
          source_key: r.sourceKey,
          description: r.description,
          statement_date: r.postedDate ?? r.date,
          amount: Math.round((r.amount + (r.periodInterest ?? 0)) * 100) / 100,
          period_no: r.installment!.k,
          total_periods: r.installment!.total,
          account_id: r.fromAccountId,
          card_id: r.fromCardId,
          prefill: prefillFromLine(r),
        })),
      )
      // Only where a plan already stands in for the expense: a tick left in an older draft is not enough.
      const removable = new Set((supersededFound ?? []).filter((f) => hasPlanNear(f.orphan, plans)).flatMap((f) => f.candidates.map((c) => c.id)))
      await removeSuperseded([...supersede].filter((id) => removable.has(id)))
      await queryClient.invalidateQueries({ queryKey: ['transactions', householdId] })
      await queryClient.invalidateQueries({ queryKey: ['statement_files', householdId] })
      await queryClient.invalidateQueries({ queryKey: ['category_hints', householdId] })
      await queryClient.invalidateQueries({ queryKey: ['pending_plans', householdId] })
      clearDraft()
      toast.success(
        `Imported ${result.inserted}, confirmed ${result.matched} matches` +
          (waitingPlans.length ? ` · ${waitingPlans.length} ${waitingPlans.length === 1 ? 'plan' : 'plans'} to make, in Installment plans` : ''),
      )
      onClose()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Import failed')
    } finally {
      setApplying(false)
    }
  }

  const notices = (
    <>
      {fileMeta.length > 0 && (
        <details open className="border-b p-2 text-xs">
          <summary className="cursor-pointer font-medium">Reviewing {fileMeta.length === 1 ? '1 file' : `${fileMeta.length} files`}</summary>
          <ul className="mt-1.5 space-y-1.5 text-muted-foreground">
            {fileMeta.map((f) => {
              const t = fileTotals.get(f.fileName)
              const instName =
                (accounts ?? []).find((a) => a.id === f.accountId)?.name ??
                (cards ?? []).find((c) => c.id === f.cardId)?.name ??
                ''
              return (
                <li key={f.sha256} className="space-y-0.5">
                  <div className="flex flex-wrap gap-x-2">
                    <span className="break-all font-medium text-foreground">{f.fileName}</span>
                    <span>
                      {instName} · {f.rowCount} lines read
                    </span>
                  </div>
                  {t && (
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px]">
                      <span>Expense {formatBaht(t.expense)}</span>
                      {t.installment > 0 && <span>Installments {formatBaht(t.installment)}</span>}
                      {t.income > 0 && <span>Refund/In {formatBaht(t.income)}</span>}
                      {t.transfer > 0 && <span>Transfer {formatBaht(t.transfer)}</span>}
                      <span className="font-medium text-foreground">Net charges {formatBaht(t.netCharges)}</span>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
          <div className="mt-2 flex items-center gap-2 border-t pt-2">
            <label className="inline-flex cursor-pointer items-center rounded border px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted">
              Load category map (.json)
              <input
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={async (e) => {
                  const file = e.target.files?.[0]
                  if (file) await loadCategoryMapFile(file)
                  e.target.value = ''
                }}
              />
            </label>
            <span className="text-[11px] text-muted-foreground">Optional: apply merchant_categories.json</span>
          </div>
        </details>
      )}
      {rows.some((r) => r.convertedFrom) && (
        <details open className="border-b border-amber-500/30 bg-amber-500/5 p-2 text-xs">
          <summary className="cursor-pointer font-medium">
            {rows.filter((r) => r.convertedFrom).length} purchase converted to installment (CR canceled automatically)
          </summary>
          <ul className="mt-1.5 space-y-1 text-muted-foreground">
            {rows
              .filter((r) => r.convertedFrom)
              .map((r) => (
                <li key={r.line} className="space-y-0.5">
                  <div className="break-all text-foreground">
                    <span className="font-medium">{r.convertedFrom!.text}</span> ({formatBaht(r.convertedFrom!.amount)}) →{' '}
                    <span>{r.description}</span>
                  </div>
                  {r.convertedFrom!.creditText && (
                    <div className="break-all text-[11px]">
                      CR canceled: {r.convertedFrom!.creditText}
                    </div>
                  )}
                </li>
              ))}
          </ul>
        </details>
      )}
      {warnings.length > 0 && (
        <details className="border-b border-destructive/40 bg-destructive/5 p-2 text-xs">
          <summary className="cursor-pointer font-medium text-destructive">
            {warnings.length} {warnings.length === 1 ? 'line was' : 'lines were'} not imported: they could not be read or placed
          </summary>
          <ul className="mt-2 max-h-40 space-y-1 overflow-auto">
            {warnings.slice(0, 100).map((w, i) => (
              <li key={i}>
                <span className="text-muted-foreground">{w.source}:</span> {w.reason} — <span className="break-all">{w.text}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {(supersededFound ?? []).some((f) => f.candidates.length > 0) && (
        <div className="space-y-2 border-b border-amber-500/40 bg-amber-500/5 p-2 text-xs">
          <p className="font-medium">Purchases that became installments</p>
          <p className="text-muted-foreground">
            A credit below turns an earlier purchase into an installment. That purchase is already in your records as an ordinary expense. Make it a plan and the plan replaces it, so it is not counted twice.
          </p>
          {(supersededFound ?? []).filter((f) => f.candidates.length > 0).map((f, i) => (
            <div key={i} className="space-y-1">
              <p>
                Credit of {formatBaht(f.orphan.amount)} on {f.orphan.date} ({f.orphan.instrument}):
              </p>
              {f.candidates.map((c) => (
                <div key={c.id} className="space-y-1 pl-3">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate">
                      Expense of {c.date}: {c.description || c.note || 'no description'} ({formatBaht(c.amount)})
                    </span>
                    <Button size="sm" variant="outline" onClick={() => setPlanFrom({ prefill: prefillFromPurchase(f.orphan, c), supersedes: c.id })}>
                      Make it a plan
                    </Button>
                  </div>
                  {/* Removing the expense alone is only safe when a plan already stands in for it. */}
                  {hasPlanNear(f.orphan, plans) && (
                    <label className="flex items-center gap-2 text-muted-foreground">
                      <Checkbox
                        checked={supersede.has(c.id)}
                        onCheckedChange={(v) =>
                          setSupersede((prev) => {
                            const next = new Set(prev)
                            if (v) next.add(c.id)
                            else next.delete(c.id)
                            return next
                          })
                        }
                      />
                      The plan is already in the app: remove this expense on Apply
                    </label>
                  )}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
      {!asking && unknown.length > 0 && (
        <UnknownNames
          names={unknown}
          selected={pickedNames}
          onChange={setPickedNames}
          onAnswer={() => setAsking(unknown.filter((n) => pickedNames.has(n.key)).map((n) => n.name))}
        />
      )}
    </>
  )
  const supersededCount = (supersededFound ?? []).filter((f) => f.candidates.length > 0).length
  const noticeCount = (warnings.length ? 1 : 0) + supersededCount + (unknown.length ? 1 : 0)

  const askForm = asking && (
    <WhoIsThis
      names={asking}
      accounts={accounts ?? []}
      cards={cards ?? []}
      members={members}
      categories={liveCategories}
      saving={saveCounterparties.isPending}
      onCancel={() => setAsking(null)}
      onSave={async (answer) => {
        try {
          await saveCounterparties.mutateAsync({ names: asking, answer })
          setPickedNames(new Set())
          setAsking(null)
        } catch (e) {
          toast.error(e instanceof Error ? e.message : 'Could not save')
        }
      }}
    />
  )
  const instrumentLabel = (r: StatementRow) =>
    instrumentName(r.fromAccountId, r.fromCardId) + (r.kind === 'transfer' ? ` → ${instrumentName(r.toAccountId, r.toCardId)}` : '')
  const dialogs = (
    <>
        {confirmStartOver && (
          <ConfirmDialog
            title="Start over?"
            description="This review is thrown away, with everything you accepted or changed in it. Nothing has been imported yet."
            confirmLabel="Start over"
            onClose={() => setConfirmStartOver(false)}
            onConfirm={() => {
              clearDraft()
              setCsvRows(null)
              setWarnings([])
              setFileMeta([])
              setOrphans([])
              setSupersede(new Set())
              setAccepted(new Set())
              setCategoryOverride(new Map())
              setWhoOverride(new Map())
            }}
          />
        )}
        {planFrom && (
          <InstallmentSheet
            installment={null}
            prefill={planFrom.prefill}
            supersedes={planFrom.supersedes}
            onClose={() => {
              setPlanFrom(null)
              void queryClient.invalidateQueries({ queryKey: ['superseded', householdId] })
            }}
          />
        )}
    </>
  )

  if (isDesktop) {
    return (
      <div className="h-full">
        <StatementReviewDesktop
          rows={rows.map(effective)}
          accepted={accepted}
          onAccept={update}
          actionable={actionable}
          editable={editable}
          instrumentName={instrumentLabel}
          showFile={showFile}
          categories={liveCategories}
          categoryById={categoryById}
          members={members}
          whoOf={whoOf}
          onWho={(lines, who) => setWhoOverride((prev) => new Map([...prev, ...lines.map((l) => [l, who] as const)]))}
          onCategory={setCategory}
          nameable={nameable}
          onName={setName}
          unknownName={unknownName}
          onAsk={(name) => setAsking([name])}
          onPlan={onPlan}
          notices={notices}
          noticeCount={noticeCount}
          askForm={askForm}
          fileCount={fileMeta.length}
          toApply={toApply}
          applying={applying}
          onApply={apply}
          onStartOver={() => setConfirmStartOver(true)}
        />
        {dialogs}
      </div>
    )
  }

  if (!isDesktop) {
    return (
      <>
        <StatementReviewMobile
          rows={rows.map(effective)}
          accepted={accepted}
          onAccept={update}
          onCategory={(line, categoryId) => setCategory([line], categoryId)}
          nameable={nameable}
          onName={setName}
          whoOf={whoOf}
          onWho={(line, who) => setWhoOverride((prev) => new Map(prev).set(line, who))}
          members={members}
          categories={categories ?? []}
          instrumentName={instrumentName}
          unknownName={unknownName}
          onAsk={(name) => setAsking([name])}
          onPlan={onPlan}
          notices={notices}
          toApply={toApply}
          applying={applying}
          onApply={apply}
          onStartOver={() => setConfirmStartOver(true)}
        />
        <Drawer open={asking != null} onOpenChange={(open) => !open && setAsking(null)}>
          <DrawerContent>
            <DrawerTitle className="sr-only">Who is this?</DrawerTitle>
            <div className="pb-4">{askForm}</div>
          </DrawerContent>
        </Drawer>
        {dialogs}
      </>
    )
  }
}
