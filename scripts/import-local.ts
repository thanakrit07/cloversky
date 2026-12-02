// Imports real PDF statements directly from your machine into Supabase DB,
// combining:
//   1. Real PDFs in `statements/raw/statements/*.pdf` (parsed with `src/lib/statements/`)
//   2. Existing DB `counterparties` + `v_category_hints` + your `statements/raw/people_aliases.csv`
//   3. AI-classified `statements/staging/merchant_categories.json` (IDs resolved locally via `instrument_map.json`)
//
// Safe by default: runs in `--dry-run` mode unless `--apply` is passed.
//
// Usage:
//   npm run statements:import-local                       # dry-run (writes nothing)
//   npm run statements:import-local -- --apply            # writes to Supabase DB
//   npm run statements:import-local -- --apply --allow-errors
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { extractPdfLines, PasswordCancelled, type PdfJs } from '../src/lib/statements/lines.ts'
import { parseStatement } from '../src/lib/statements/detect.ts'
import { planStartFor, stageStatements, withoutPeriodMarker, type PlanRef, type StageInput } from '../src/lib/statements/stage.ts'
import { addDays } from '../src/lib/finance/billingCycle.ts'
import {
  applyCounterparties,
  buildStatementRows,
  NEEDS_PLAN,
  normalizeStatementText,
  SHARED,
  type CounterpartyRule,
  type StatementRow,
} from '../src/lib/statementImport.ts'
import {
  hintMap,
  rulesFromRows,
  safeFileName,
  type CounterpartyRow,
  type HintRow,
} from '../src/lib/statementMemory.ts'
import { computeShareRows } from '../src/lib/transactionShares.ts'
import {
  allInstrumentAliases,
  createSanitizer,
  findInstrumentIdByAlias,
  parseInstrumentMap,
  parseSimpleCsv,
  resolveInstrumentAlias,
} from '../src/lib/statements/safeExtract.ts'
import {
  ALIASES_CSV,
  askHidden,
  askLine,
  askYesNo,
  dmy,
  FILE_INSTRUMENTS_JSON,
  INSTRUMENT_MAP_JSON,
  MASK_TERMS_TXT,
  MERCHANT_CATEGORIES_JSON,
  OWNER_NAME_TXT,
  RAW_DIR,
  RAW_PDF_DIR,
  readGitSensitiveTerms,
  readJson,
  readLines,
  todayBangkok,
} from './statement-cli.ts'

const PAGE = 1000

function must<T>(label: string, res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw new Error(`โหลด ${label} ไม่สำเร็จ: ${res.error.message}`)
  return res.data as T
}

async function fetchAllCategoryHints(supabase: SupabaseClient, householdId: string): Promise<HintRow[]> {
  const all: HintRow[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('v_category_hints')
      .select('text_key, category_id, uses')
      .eq('household_id', householdId)
      .order('text_key')
      .order('category_id')
      .range(from, from + PAGE - 1)
    if (error) throw new Error(`โหลด v_category_hints ไม่สำเร็จ: ${error.message}`)
    const batch = (data ?? []) as HintRow[]
    all.push(...batch)
    if (batch.length < PAGE) return all
  }
}

interface ExistingTxRow {
  id: string
  date: string
  amount: number
  source: 'manual' | 'recurring' | 'installment' | 'import' | 'reconcile'
  source_key: string | null
  from_account_id: string | null
  from_card_id: string | null
}

async function fetchExistingTransactions(
  supabase: SupabaseClient,
  householdId: string,
  startDate: string,
  endDate: string,
): Promise<ExistingTxRow[]> {
  if (!startDate || !endDate) return []
  const all: ExistingTxRow[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('v_transactions')
      .select('id, date, amount, source, source_key, from_account_id, from_card_id')
      .eq('household_id', householdId)
      .gte('date', startDate)
      .lte('date', endDate)
      .order('id')
      .range(from, from + PAGE - 1)
    if (error) throw new Error(`โหลด v_transactions ไม่สำเร็จ: ${error.message}`)
    const batch = (data ?? []) as ExistingTxRow[]
    all.push(...batch)
    if (batch.length < PAGE) return all
  }
}

interface AccountRow {
  id: string
  name: string
  owner_id: string | null
}

interface CardRow {
  id: string
  name: string
  owner_id: string | null
}

interface CategoryRow {
  id: string
  name: string
  kind: 'income' | 'expense'
  archived: boolean
  system: boolean
}

interface MemberRow {
  id: string
  display_name: string
}

interface InstallmentRow {
  id: string
  name: string
  card_id: string | null
  account_id: string | null
  total_periods: number
  start_date: string
  monthly_amount: number
  final_amount: number | null
  period_interest: number | null
  annual_interest_rate: number
}

interface CounterpartyDbUpsert {
  household_id: string
  name_key: string
  role: 'own_account' | 'member' | 'merchant'
  account_id: string | null
  card_id: string | null
  member_id: string | null
  category_id: string | null
  created_by: string
}

async function main() {
  const apply = process.argv.includes('--apply')
  const allowErrors = process.argv.includes('--allow-errors')
  const cliFiles = process.argv.slice(2).filter((a) => !a.startsWith('--'))

  const url = process.env.VITE_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY
  if (!url || (!serviceKey && !anonKey)) {
    console.error('ไม่พบ VITE_SUPABASE_URL หรือ key (SUPABASE_SERVICE_ROLE_KEY / VITE_SUPABASE_ANON_KEY) ใน .env.local')
    process.exit(1)
  }

  let supabase
  let selfMember: { id: string; household_id: string; display_name: string }

  if (serviceKey) {
    // Automated local CLI mode: uses service/secret key from `.env.local` (never prefixed with VITE_).
    supabase = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
    const { data: allMembers, error: memErr } = await supabase
      .from('household_members')
      .select('id, household_id, display_name')
      .order('created_at', { ascending: true })
    if (memErr || !allMembers || allMembers.length === 0) {
      console.error('ไม่พบข้อมูล household_members:', memErr?.message ?? 'empty')
      process.exit(1)
    }
    const preferredName = process.env.CLOVERSKY_MEMBER_NAME?.trim()
    const picked =
      (preferredName ? allMembers.find((m) => m.display_name === preferredName) : undefined) ?? allMembers[0]
    selfMember = picked as { id: string; household_id: string; display_name: string }
    console.error('✓ เชื่อมต่อ Supabase ด้วย SUPABASE_SERVICE_ROLE_KEY (โหมดอัตโนมัติ ไม่ต้องล็อกอิน)')
  } else {
    supabase = createClient(url, anonKey!, { auth: { persistSession: false } })
    let authUserId = ''
    for (let attempt = 1; attempt <= 3; attempt++) {
      const email = process.env.CLOVERSKY_EMAIL || (await askLine('Cloversky Email (สำหรับล็อกอิน Supabase): '))
      const password = process.env.CLOVERSKY_PASSWORD || (await askHidden('Password (แสดงเป็น *): '))
      const { data: authData, error: authErr } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
      if (!authErr && authData.user) {
        authUserId = authData.user.id
        break
      }
      console.error(`ล็อกอินไม่สำเร็จ (ครั้งที่ ${attempt}/3): ${authErr?.message ?? 'unknown error'}`)
      if (process.env.CLOVERSKY_PASSWORD || attempt === 3) process.exit(1)
    }
    const { data: found, error: memErr } = await supabase
      .from('household_members')
      .select('id, household_id, display_name')
      .eq('user_id', authUserId)
      .single()
    if (memErr || !found) {
      console.error('ไม่พบข้อมูล household_members:', memErr?.message)
      process.exit(1)
    }
    selfMember = found as { id: string; household_id: string; display_name: string }
  }

  const householdId = selfMember.household_id
  const selfMemberId = selfMember.id

  const [accountsRes, cardsRes, categoriesRes, membersRes, plansRes, dbCounterpartiesRes, hintRows] =
    await Promise.all([
      supabase.from('v_accounts').select('id, name, owner_id').eq('household_id', householdId),
      supabase.from('v_cards').select('id, name, owner_id').eq('household_id', householdId),
      supabase.from('v_categories').select('id, name, kind, archived, system').eq('household_id', householdId),
      supabase.from('household_members').select('id, display_name').eq('household_id', householdId),
      supabase
        .from('v_installments')
        .select('id, name, card_id, account_id, total_periods, start_date, monthly_amount, final_amount, period_interest, annual_interest_rate')
        .eq('household_id', householdId)
        .eq('status', 'active'),
      supabase
        .from('counterparties')
        .select('id, name_key, role, account_id, card_id, member_id, category_id')
        .eq('household_id', householdId),
      fetchAllCategoryHints(supabase, householdId),
    ])

  const accounts = must<AccountRow[]>('v_accounts', accountsRes) ?? []
  const cards = must<CardRow[]>('v_cards', cardsRes) ?? []
  const categories = must<CategoryRow[]>('v_categories', categoriesRes) ?? []
  const members = must<MemberRow[]>('household_members', membersRes) ?? []
  const planRows = must<InstallmentRow[]>('v_installments', plansRes) ?? []
  const dbCounterpartyRows = must<CounterpartyRow[]>('counterparties', dbCounterpartiesRes) ?? []

  const nameOfInstrument = (accountId: string | null, cardId: string | null) =>
    accounts.find((a) => a.id === accountId)?.name ?? cards.find((c) => c.id === cardId)?.name ?? ''

  const plans: PlanRef[] = planRows
    .map((p) => ({
      id: p.id,
      name: p.name,
      instrument: nameOfInstrument(p.account_id, p.card_id),
      total: p.total_periods,
      startDate: p.start_date,
      monthly: Number(p.monthly_amount),
      final: p.final_amount != null ? Number(p.final_amount) : null,
      interest: p.period_interest != null ? Number(p.period_interest) : null,
      rate: Number(p.annual_interest_rate),
    }))
    .filter((p) => p.instrument !== '')

  const categoryNameById = new Map(categories.map((c) => [c.id, c.name]))
  const hints = hintMap(hintRows, (id) => categoryNameById.get(id))

  const instrumentMap = parseInstrumentMap(readJson<unknown>(INSTRUMENT_MAP_JSON, {}))
  const fileInstruments = readJson<Record<string, string>>(FILE_INSTRUMENTS_JSON, {})

  // Start with existing DB counterparty rules so rules taught via the app UI are preserved.
  const counterpartyMemory: Map<string, CounterpartyRule> = rulesFromRows(dbCounterpartyRows, {
    accounts,
    cards,
    members,
    categories,
  })
  const existingDbCpKeys = new Set(dbCounterpartyRows.map((r) => r.name_key))

  const aliasRows = existsSync(ALIASES_CSV)
    ? parseSimpleCsv(readFileSync(ALIASES_CSV, 'utf8')).map((r) => ({
        person_key: r.person_key ?? '',
        raw_name: r.raw_name ?? '',
        count: Number(r.count) || 0,
        role: r.role ?? '',
        target: r.target ?? '',
      }))
    : []

  const roleByKey = new Map<string, { role: string; target: string }>()
  for (const r of aliasRows) {
    if (r.role.trim() && r.target.trim() && !roleByKey.has(r.person_key)) {
      roleByKey.set(r.person_key, { role: r.role.trim(), target: r.target.trim() })
    }
  }

  const counterpartyDbRows: CounterpartyDbUpsert[] = []
  let cpNewCount = 0
  let cpUpdateCount = 0

  for (const r of aliasRows) {
    const resolved =
      r.role.trim() && r.target.trim()
        ? { role: r.role.trim(), target: r.target.trim() }
        : roleByKey.get(r.person_key)
    if (!resolved) continue
    const nameKey = normalizeStatementText(r.raw_name)
    if (!nameKey) continue

    if (resolved.role === 'own_account') {
      // Accept either AI ID (`ACCT_1`, `CARD_1`) or real alias name in people_aliases.csv!
      const targetAlias = resolveInstrumentAlias(instrumentMap, resolved.target)
      const acct = accounts.find((a) => a.name === targetAlias)
      const card = cards.find((c) => c.name === targetAlias)
      if (!acct && !card) {
        console.error(`⚠️  ข้าม ${r.person_key}: ไม่พบบัญชี/บัตร "${targetAlias}" ใน DB`)
        continue
      }
      if (acct && card) {
        console.error(`⚠️  ข้าม ${r.person_key}: ชื่อ "${targetAlias}" ซ้ำกันระหว่างบัญชีและบัตรใน DB`)
        continue
      }
      counterpartyMemory.set(nameKey, { role: 'own_account', target: targetAlias })
      if (existingDbCpKeys.has(nameKey)) cpUpdateCount += 1
      else cpNewCount += 1
      counterpartyDbRows.push({
        household_id: householdId,
        name_key: nameKey,
        role: 'own_account',
        account_id: acct?.id ?? null,
        card_id: card?.id ?? null,
        member_id: null,
        category_id: null,
        created_by: selfMemberId,
      })
    } else if (resolved.role === 'member') {
      const m = members.find((x) => x.display_name.toLowerCase() === resolved.target.toLowerCase())
      if (!m) {
        console.error(`⚠️  ข้าม ${r.person_key}: ไม่พบสมาชิก "${resolved.target}" ใน DB`)
        continue
      }
      counterpartyMemory.set(nameKey, { role: 'member', memberName: m.display_name })
      if (existingDbCpKeys.has(nameKey)) cpUpdateCount += 1
      else cpNewCount += 1
      counterpartyDbRows.push({
        household_id: householdId,
        name_key: nameKey,
        role: 'member',
        account_id: null,
        card_id: null,
        member_id: m.id,
        category_id: null,
        created_by: selfMemberId,
      })
    } else if (resolved.role === 'merchant') {
      const cat = categories.find((c) => !c.archived && !c.system && c.kind === 'expense' && c.name === resolved.target)
      if (!cat) {
        console.error(`⚠️  ข้าม ${r.person_key}: ไม่พบหมวดรายจ่าย "${resolved.target}" ใน DB`)
        continue
      }
      counterpartyMemory.set(nameKey, { role: 'merchant', category: cat.name })
      if (existingDbCpKeys.has(nameKey)) cpUpdateCount += 1
      else cpNewCount += 1
      counterpartyDbRows.push({
        household_id: householdId,
        name_key: nameKey,
        role: 'merchant',
        account_id: null,
        card_id: null,
        member_id: null,
        category_id: cat.id,
        created_by: selfMemberId,
      })
    } else {
      console.error(`⚠️  ข้าม ${r.person_key}: role ไม่รู้จัก "${resolved.role}"`)
    }
  }

  const pdfPaths =
    cliFiles.length > 0
      ? cliFiles
      : existsSync(RAW_PDF_DIR)
        ? readdirSync(RAW_PDF_DIR)
            .filter((f) => f.toLowerCase().endsWith('.pdf'))
            .sort()
            .map((f) => join(RAW_PDF_DIR, f))
        : []

  if (pdfPaths.length === 0) {
    console.error(`ไม่พบไฟล์ PDF ใน ${RAW_PDF_DIR}`)
    process.exit(1)
  }

  const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJs
  const today = todayBangkok()
  const passwords = {
    known: [] as string[],
    ask: async (wrong: boolean) =>
      (await askHidden(
        wrong
          ? 'รหัสผ่าน PDF ไม่ถูกต้อง ลองใหม่ (Enter ว่าง = ข้าม): '
          : 'PDF มีรหัสผ่าน (ไม่แสดงบนจอ, Enter ว่าง = ข้าม): ',
      )) || null,
  }

  const seenHashes = new Set<string>()
  const stageInputs: StageInput[] = []
  const statementFileRows: {
    household_id: string
    file_name: string
    sha256: string
    period_start: string | null
    period_end: string | null
    account_id: string | null
    card_id: string | null
    row_count: number
    uploaded_by: string
  }[] = []
  const skippedPdfs: string[] = []
  const unsupportedPdfs: string[] = []
  const unreadableLines: { file: string; reason: string }[] = []

  for (const filePath of pdfPaths) {
    const bytes = new Uint8Array(readFileSync(filePath))
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (seenHashes.has(sha256)) {
      console.error(`⏭  ข้ามไฟล์ซ้ำ (SHA-256 เดียวกัน): ${basename(filePath)}`)
      continue
    }
    seenHashes.add(sha256)

    let lines: string[]
    try {
      lines = await extractPdfLines(pdfjs, bytes, passwords)
    } catch (e) {
      if (e instanceof PasswordCancelled) {
        console.error(`⏭  ข้าม (ไม่ได้ใส่รหัสผ่าน): ${basename(filePath)}`)
        skippedPdfs.push(`${basename(filePath)} (no password)`)
        continue
      }
      const msg = e instanceof Error ? e.message : 'unknown error'
      console.error(`✗  อ่านไฟล์ไม่ได้: ${basename(filePath)} (${msg})`)
      skippedPdfs.push(`${basename(filePath)} (${msg})`)
      continue
    }

    const parsed = parseStatement(lines, today)
    if (!parsed) {
      console.error(`?  ยังไม่รองรับ layout: ${basename(filePath)}`)
      unsupportedPdfs.push(basename(filePath))
      continue
    }

    const mappedRef = fileInstruments[sha256]
    if (!mappedRef) {
      console.error(
        `⚠️  ข้าม ${basename(filePath)} — ยังไม่ได้ระบุบัญชีใน ${FILE_INSTRUMENTS_JSON} (รัน npm run statements:extract-safe ก่อน)`,
      )
      skippedPdfs.push(`${basename(filePath)} (unmapped instrument)`)
      continue
    }

    const instrumentAlias = resolveInstrumentAlias(instrumentMap, mappedRef)
    const instId = findInstrumentIdByAlias(instrumentMap, instrumentAlias) ?? mappedRef
    const acctMatch = accounts.find((a) => a.name === instrumentAlias)
    const cardMatch = cards.find((c) => c.name === instrumentAlias)
    if (!acctMatch && !cardMatch) {
      console.error(
        `⚠️  ข้าม ${basename(filePath)} — ชื่อ "${instrumentAlias}" (${instId}) ไม่มีใน DB (ตรวจสอบชื่อบัญชี/บัตรในแอปหรือแก้ alias ใน ${INSTRUMENT_MAP_JSON})`,
      )
      skippedPdfs.push(`${basename(filePath)} (unknown DB instrument "${instrumentAlias}")`)
      continue
    }

    const displayFile = safeFileName(basename(filePath))
    stageInputs.push({ instrument: instrumentAlias, result: parsed, fileName: displayFile })
    for (const u of parsed.unreadable) unreadableLines.push({ file: displayFile, reason: u.reason })
    statementFileRows.push({
      household_id: householdId,
      file_name: displayFile,
      sha256,
      period_start: parsed.periodStart,
      period_end: parsed.periodEnd,
      account_id: acctMatch?.id ?? null,
      card_id: acctMatch ? null : (cardMatch?.id ?? null),
      row_count: parsed.lines.length,
      uploaded_by: selfMemberId,
    })
    console.error(`✓  ${basename(filePath)} → ${instId} (${instrumentAlias}) | ${parsed.lines.length} แถว`)
  }

  const { rows: staged, issues: stageIssues } = stageStatements(stageInputs, { plans, hints })

  // Fetch existing transactions across the staged date window (±21 days for installment plans & manual matching),
  // properly paginated so households with >1,000 rows are never silently truncated.
  const sortedDates = staged.map((r) => r.date).filter(Boolean).sort()
  const existing =
    sortedDates.length > 0
      ? await fetchExistingTransactions(
          supabase,
          householdId,
          addDays(sortedDates[0], -21),
          addDays(sortedDates[sortedDates.length - 1], 21),
        )
      : []

  const merchantCategoriesRaw = readJson<Record<string, string>>(MERCHANT_CATEGORIES_JSON, {})
  const merchantCategories = new Map(
    Object.entries(merchantCategoriesRaw).map(([k, v]) => [k.trim().toLowerCase(), String(v).trim()]),
  )

  const ownerTerms = readLines(OWNER_NAME_TXT).flatMap((n) => [n, ...n.split(/\s+/).filter((t) => t.length >= 3)])
  const maskTerms = readLines(MASK_TERMS_TXT)
  const gitSensitiveTerms = readGitSensitiveTerms()
  const sanitize = createSanitizer({
    aliases: aliasRows.map((a) => ({ rawName: a.raw_name, personKey: a.person_key })),
    extraRedactTerms: [...ownerTerms, ...maskTerms, ...gitSensitiveTerms],
    instrumentNames: allInstrumentAliases(instrumentMap),
  })

  const liveCategories = categories.filter((c) => !c.archived && !c.system)
  const invalidMerchantMaps = new Set<string>()

  const rawRecords = staged.map((r) => {
    let category = r.category
    if (r.kind !== 'transfer' && !r.overridesPlan && (category === 'Other' || !category)) {
      const sanitizedKey = sanitize(r.text).toLowerCase()
      const rawKey = normalizeStatementText(r.text)
      // Prefer kind-qualified keys (`expense:...` / `income:...`), fall back to flat key.
      const mapped =
        merchantCategories.get(`${r.kind}:${sanitizedKey}`) ??
        merchantCategories.get(`${r.kind}:${rawKey}`) ??
        merchantCategories.get(sanitizedKey) ??
        merchantCategories.get(rawKey)
      if (mapped) {
        const valid = liveCategories.some((c) => c.kind === r.kind && c.name === mapped)
        if (valid) category = mapped
        else invalidMerchantMaps.add(`[${r.kind}] "${sanitizedKey}" → "${mapped}" (ไม่มีหมวด ${r.kind} นี้ใน DB)`)
      }
    }
    return {
      Date: dmy(r.date),
      'Posted date': r.postedDate ? dmy(r.postedDate) : '',
      Kind: r.kind,
      Amount: r.amount.toFixed(2),
      Category: category,
      'Account or card': r.from,
      'To account or card': r.to,
      Description: r.text,
      Details: r.needsPlan ? NEEDS_PLAN : '',
      Installment: r.installment ? `${r.installment.k}/${r.installment.total}` : '',
      Interest: r.periodInterest ? r.periodInterest.toFixed(2) : '',
      Plan: r.overridesPlan ?? '',
      Owner: '',
      Statement: r.statement,
      Counterparty: r.counterparty ?? '',
      File: r.file,
    }
  })

  const withCounterparties = applyCounterparties(rawRecords, counterpartyMemory)
  const built = buildStatementRows(withCounterparties, { accounts, cards, categories, existing })

  const byStatus = (s: StatementRow['status']) => built.filter((r) => r.status === s)
  const readyToInsert = built.filter((r) => r.status === 'new' || r.status === 'review')
  const manualMatches = built.filter((r) => r.status === 'match' && !r.override)
  const periodOverrides = built.filter((r) => r.status === 'match' && Boolean(r.override))
  const needsPlanRows = built.filter((r) => r.needsPlan)
  const otherErrors = built.filter((r) => r.status === 'error' && !r.needsPlan)

  console.error('\n=== IMPORT SUMMARY ===')
  console.error(`โหมด:                        ${apply ? 'APPLY (เขียนลง Supabase จริง)' : 'DRY-RUN (ยังไม่เขียนลง DB)'}`)
  console.error(`ไฟล์ PDF ที่อ่านได้:          ${stageInputs.length} ไฟล์ (ข้าม ${skippedPdfs.length} | ไม่รองรับ ${unsupportedPdfs.length})`)
  console.error(`แถวใน PDF ที่อ่านไม่ได้:       ${unreadableLines.length} แถว`)
  console.error(`คำเตือนจาก staging:          ${stageIssues.length} รายการ (เช่น แปลงผ่อนค้าง / ยอดงวดต่างจาก plan)`)
  console.error(`Counterparties (DB เดิม):     ${existingDbCpKeys.size} | เพิ่มใหม่จาก CSV: ${cpNewCount} | อัปเดตจาก CSV: ${cpUpdateCount}`)
  console.error(`พร้อมนำเข้าใหม่ (new):         ${byStatus('new').length} แถว`)
  console.error(`พร้อมนำเข้า (review/Other):   ${byStatus('review').length} แถว`)
  console.error(`มีอยู่แล้วใน DB (imported):   ${byStatus('imported').length} แถว`)
  console.error(`ตรงกับรายการคีย์เอง (match):   ${manualMatches.length} แถว (ข้ามใน script — ตรวจในแอปได้)`)
  console.error(`งวดผ่อนที่ยอดต่างจาก Plan:     ${periodOverrides.length} แถว (ข้ามใน script — ตรวจ/แก้ยอดในแอปได้)`)
  console.error(`งวดผ่อนที่ยังไม่มี Plan:        ${needsPlanRows.length} แถว (ข้ามจนกว่าจะสร้าง Plan)`)
  console.error(`Error อื่นๆ:                  ${otherErrors.length} แถว`)

  if (stageIssues.length > 0) {
    console.error('\n⚠️  คำเตือนจาก staging (ตรวจเพื่อกันนับซ้ำ):')
    for (const iss of stageIssues.slice(0, 10)) {
      console.error(`  - [${iss.date}] (${iss.instrument}) ${iss.code}: ${iss.reason}`)
    }
  }

  if (invalidMerchantMaps.size > 0) {
    console.error('\n⚠️  หมวดใน merchant_categories.json ที่ไม่ตรง DB (คงไว้เป็น Other):')
    for (const msg of [...invalidMerchantMaps].slice(0, 10)) console.error(`  - ${msg}`)
  }

  if (otherErrors.length > 0) {
    console.error('\nตัวอย่าง Error:')
    for (const e of otherErrors.slice(0, 10)) {
      console.error(`  - [${e.date}] ${e.issue} (${e.file})`)
    }
  }

  // Verification totals per file (compare Net Charges directly against page 1 of your PDF).
  const fmtBaht = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const byFile = new Map<
    string,
    { expense: number; installment: number; income: number; transfer: number; count: number }
  >()
  for (const r of built) {
    const key = r.file || '(unknown)'
    const agg = byFile.get(key) ?? { expense: 0, installment: 0, income: 0, transfer: 0, count: 0 }
    agg.count += 1
    if (r.needsPlan) agg.installment += r.amount + (r.periodInterest ?? 0)
    else if (r.kind === 'expense') agg.expense += r.amount
    else if (r.kind === 'income') agg.income += r.amount
    else if (r.kind === 'transfer') agg.transfer += r.amount
    byFile.set(key, agg)
  }
  console.error('\n--- สรุปยอดบาทแยกตามไฟล์ (เทียบกับยอดหน้าแรก PDF) ---')
  for (const [file, a] of byFile.entries()) {
    const netCharges = a.expense + a.installment - a.income
    console.error(
      `  ${file} (${a.count} แถว): รายจ่ายปกติ ${fmtBaht(a.expense)} | ผ่อน(needsPlan) ${fmtBaht(a.installment)} | คืนเงิน/รับเข้า ${fmtBaht(a.income)} | โอน ${fmtBaht(a.transfer)} | สุทธิ(รายจ่าย+ผ่อน-คืน) ${fmtBaht(netCharges)}`,
    )
  }

  // Category breakdown for rows ready to insert.
  const catNameById = new Map(categories.map((c) => [c.id, c.name]))
  const byCat = new Map<string, { count: number; total: number }>()
  for (const r of readyToInsert) {
    const label = r.kind === 'transfer' ? '(Transfer)' : (r.categoryId ? (catNameById.get(r.categoryId) ?? 'Other') : 'Other')
    const agg = byCat.get(label) ?? { count: 0, total: 0 }
    agg.count += 1
    agg.total += r.amount
    byCat.set(label, agg)
  }
  if (byCat.size > 0) {
    console.error('\n--- สรุปยอดที่จะนำเข้าแยกตาม Category ---')
    for (const [cat, a] of [...byCat.entries()].sort((x, y) => y[1].total - x[1].total)) {
      console.error(`  ${cat.padEnd(22)} ${String(a.count).padStart(4)} แถว | ${fmtBaht(a.total).padStart(12)} บาท`)
    }
  }

  // Installment plans that need to be created in Cloversky.
  if (needsPlanRows.length > 0) {
    console.error('\n--- แผนผ่อนที่ยังไม่มี Plan (ไปกด Create plan ในหน้า Import ของแอป) ---')
    for (const r of needsPlanRows) {
      const shop = withoutPeriodMarker(r.description)
      const inst = nameOfInstrument(r.fromAccountId, r.fromCardId)
      const start = r.installment ? planStartFor(r.postedDate ?? r.date, r.installment.k) : r.date
      const intStr = r.periodInterest ? ` + ดอกเบี้ย ${fmtBaht(r.periodInterest)}` : ''
      console.error(
        `  - ${shop} (${inst}) | งวด ${r.installment?.k ?? '?'}/${r.installment?.total ?? '?'} | เริ่มงวด 1: ${start} | งวดละ ${fmtBaht(r.amount)}${intStr}`,
      )
    }
  }

  // Write local-only CSV preview (UTF-8 BOM so Excel/Numbers reads Thai cleanly).
  const csvCell = (v: string | number) => {
    const s = String(v)
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const previewCsvPath = join(RAW_DIR, 'dry_run_preview.csv')
  const previewRows = [
    ['status', 'date', 'posted_date', 'kind', 'amount', 'category', 'from', 'to', 'installment', 'period_interest', 'description', 'issue', 'file'].join(','),
    ...built.map((r) =>
      [
        r.status,
        r.date,
        r.postedDate ?? '',
        r.kind,
        r.amount.toFixed(2),
        r.kind === 'transfer' ? '' : (r.categoryId ? (catNameById.get(r.categoryId) ?? '') : ''),
        nameOfInstrument(r.fromAccountId, r.fromCardId),
        nameOfInstrument(r.toAccountId, r.toCardId),
        r.installment ? `${r.installment.k}/${r.installment.total}` : '',
        r.periodInterest ? r.periodInterest.toFixed(2) : '',
        r.description,
        r.issue ?? '',
        r.file,
      ]
        .map(csvCell)
        .join(','),
    ),
  ]
  writeFileSync(previewCsvPath, '\uFEFF' + previewRows.join('\n') + '\n', 'utf8')
  console.error(`\n📄 เขียนไฟล์พรีวิวสำหรับเปิดเช็คใน Excel/Numbers แล้ว: ${previewCsvPath}`)

  if (!apply) {
    console.error('\n→ ถ้าตัวเลขดูโอเคแล้ว รันคำสั่งนี้เพื่อยิงเข้า Supabase จริง:')
    console.error('  npm run statements:import-local -- --apply')
    return
  }

  if (otherErrors.length > 0 && !allowErrors) {
    const proceed = await askYesNo(`พบ Error ${otherErrors.length} แถว — ต้องการนำเข้าเฉพาะแถวที่ผ่าน (${readyToInsert.length} แถว) ต่อหรือไม่?`)
    if (!proceed) {
      console.error('ยกเลิกการนำเข้า (แก้ error ก่อน หรือใส่ --allow-errors)')
      process.exit(1)
    }
  }

  const dedupedCp = [...new Map(counterpartyDbRows.map((c) => [c.name_key, c])).values()]
  if (dedupedCp.length > 0) {
    const { error } = await supabase.from('counterparties').upsert(dedupedCp, { onConflict: 'household_id,name_key' })
    if (error) throw new Error(`upsert counterparties ล้มเหลว: ${error.message}`)
    console.error(`✓ บันทึก counterparties ${dedupedCp.length} รายการ (รวมทุก alias)`)
  }

  const memberIds = members.map((m) => m.id)
  const categoryKindOf = (id: string) => categories.find((c) => c.id === id)?.kind ?? null
  const instrumentOwnerOf = (accountId: string | null, cardId: string | null) =>
    accounts.find((a) => a.id === accountId)?.owner_id ?? cards.find((c) => c.id === cardId)?.owner_id ?? null
  const whoOf = (r: StatementRow): string => {
    const hint = r.ownerHint.toLowerCase()
    if (hint === 'shared' || hint === 'แชร์') return SHARED
    if (hint) {
      const m = members.find((x) => x.display_name.toLowerCase() === hint)
      if (m) return m.id
    }
    return instrumentOwnerOf(r.fromAccountId, r.fromCardId) ?? selfMemberId
  }
  const ownerOf = (r: StatementRow): string | null => {
    if (r.kind === 'transfer') return null
    const who = whoOf(r)
    return who === SHARED ? null : who
  }

  let totalInserted = 0
  const CHUNK = 200
  for (let i = 0; i < readyToInsert.length; i += CHUNK) {
    const slice = readyToInsert.slice(i, i + CHUNK)
    const payload = slice.map((r) => ({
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
      note: null,
      source: 'import' as const,
      source_key: r.sourceKey,
    }))

    const { data, error } = await supabase
      .from('transactions')
      .upsert(payload, { onConflict: 'household_id,source_key', ignoreDuplicates: true })
      .select('id, source_key')
    if (error) throw new Error(`insert transactions ล้มเหลว: ${error.message}`)

    const inserted = (data ?? []) as { id: string; source_key: string }[]
    totalInserted += inserted.length
    const byKey = new Map(slice.map((r) => [r.sourceKey, r]))
    const shares = inserted.flatMap(({ id, source_key }) => {
      const r = byKey.get(source_key)
      if (!r) return []
      return computeShareRows({
        kind: r.kind,
        ownerId: ownerOf(r),
        frontingMemberId: instrumentOwnerOf(r.fromAccountId, r.fromCardId),
        amount: r.amount,
        memberIds,
      }).map((s) => ({ household_id: householdId, transaction_id: id, ...s }))
    })
    if (shares.length > 0) {
      const { error: shareErr } = await supabase.from('transaction_shares').insert(shares)
      if (shareErr) {
        throw new Error(
          `insert transaction_shares ล้มเหลว (inserted ${inserted.length} tx ใน chunk นี้แล้ว): ${shareErr.message}`,
        )
      }
    }
  }
  console.error(`✓ นำเข้า transactions ใหม่ ${totalInserted} แถว`)

  if (statementFileRows.length > 0) {
    const { error } = await supabase
      .from('statement_files')
      .upsert(statementFileRows, { onConflict: 'household_id,sha256', ignoreDuplicates: true })
    if (error) throw new Error(`record statement_files ล้มเหลว: ${error.message}`)
    console.error(`✓ บันทึก statement_files ${statementFileRows.length} ไฟล์`)
  }

  console.error('\n✅ Import เสร็จสมบูรณ์!')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
