// Reads real PDF statements locally (100% offline — zero Supabase imports) using
// Cloversky's own parsers (`src/lib/statements/`), verifies completeness & missing
// transfers on REAL numbers locally (Approach #3), maps real account/card aliases
// to pseudonymous IDs (`ACCT_1`, `CARD_1`) for AI, groups counterparties into
// `P01..Pn` (`statements/raw/people_aliases.csv`), replaces amounts with coarse
// buckets (zero reversible multipliers), strips dates to `YYYY-MM`, runs a
// zero-leak audit, and writes:
//   - statements/staging/safe_summary.json  (safe for AI categorization & gap analysis)
//   - statements/staging/safe_preview.txt   (short human-readable audit preview)
//
// Usage:
//   npm run statements:extract-safe
//   npm run statements:extract-safe path/to/a.pdf ...
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { extractPdfLines, PasswordCancelled, type PdfJs } from '../src/lib/statements/lines.ts'
import { parseStatement } from '../src/lib/statements/detect.ts'
import { stageStatements, type StageInput } from '../src/lib/statements/stage.ts'
import { shapeText } from '../src/lib/statements/shape.ts'
import { normalizeStatementText } from '../src/lib/statements/normalize.ts'
import {
  aliasesForLayout,
  allInstrumentAliases,
  amountBucket,
  auditSafeOutput,
  auditSafeOutputDetailed,
  createSanitizer,
  deriveAliasAuditTerms,
  findInstrumentIdByAlias,
  findOrAssignInstrumentId,
  findUnmatchedTransfers,
  formatPeopleAliasesCsv,
  isUnextractedTransferText,
  missingIntegersInRange,
  parseInstrumentMap,
  parseSimpleCsv,
  resolveInstrumentAlias,
  syncPeopleAliases,
  type AmountBucket,
  type PersonAliasRow,
  type RawStatementWindow,
  type TransferObservation,
} from '../src/lib/statements/safeExtract.ts'
import {
  ALIASES_CSV,
  askHidden,
  askInstrumentAlias,
  FILE_INSTRUMENTS_JSON,
  INSTRUMENT_MAP_JSON,
  LAYOUT_DEFAULTS,
  MASK_TERMS_TXT,
  monthsBetween,
  OWNER_NAME_TXT,
  RAW_DIR,
  RAW_PDF_DIR,
  readGitSensitiveTerms,
  readJson,
  readLines,
  SAFE_PREVIEW_TXT,
  SAFE_SUMMARY_JSON,
  STAGING_DIR,
  todayBangkok,
} from './statement-cli.ts'

async function main() {
  mkdirSync(RAW_DIR, { recursive: true })
  mkdirSync(STAGING_DIR, { recursive: true })

  const cliFiles = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const partialRun = cliFiles.length > 0
  const pdfPaths = partialRun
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
  const fileInstruments = readJson<Record<string, string>>(FILE_INSTRUMENTS_JSON, {})
  const instrumentMap = parseInstrumentMap(readJson<unknown>(INSTRUMENT_MAP_JSON, {}))
  const today = todayBangkok()

  const passwords = {
    known: [] as string[],
    ask: async (wrong: boolean) =>
      (await askHidden(
        wrong
          ? 'รหัสผ่านไม่ถูกต้อง ลองใหม่ (Enter ว่าง = ข้าม): '
          : 'PDF มีรหัสผ่าน (ไม่แสดงบนจอ, Enter ว่าง = ข้าม): ',
      )) || null,
  }

  const seenHashes = new Set<string>()
  const stageInputs: StageInput[] = []
  const rawWindows: RawStatementWindow[] = []
  const unsupportedFiles: { index: number; sample_shapes: string[] }[] = []
  const skippedFiles: { index: number; reason: string }[] = []
  const instrumentMonths = new Map<string, Set<string>>()
  const instrumentMeta = new Map<
    string,
    {
      kind: 'account' | 'card'
      rowCount: number
      balanceMismatchCount: number
      orphanConversionCount: number
      unreadableShapes: string[]
    }
  >()

  console.error(`กำลังอ่าน PDF ${pdfPaths.length} ไฟล์บนเครื่องของคุณ (offline 100%)...\n`)

  for (let idx = 0; idx < pdfPaths.length; idx++) {
    const filePath = pdfPaths[idx]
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
        skippedFiles.push({ index: idx + 1, reason: 'password_cancelled' })
        continue
      }
      console.error(`✗  อ่านไฟล์ไม่ได้: ${basename(filePath)} (${e instanceof Error ? e.message : 'error'})`)
      skippedFiles.push({ index: idx + 1, reason: 'read_error' })
      continue
    }

    const parsed = parseStatement(lines, today)
    if (!parsed) {
      console.error(`?  ยังไม่รองรับ layout ของไฟล์: ${basename(filePath)}`)
      unsupportedFiles.push({
        index: idx + 1,
        sample_shapes: lines.slice(0, 25).map((l) => shapeText(l)),
      })
      continue
    }

    const spec = LAYOUT_DEFAULTS[parsed.layout]
    let savedRef = fileInstruments[sha256]
    let alias: string
    if (savedRef) {
      alias = resolveInstrumentAlias(instrumentMap, savedRef)
    } else {
      const savedForLayout = aliasesForLayout(instrumentMap, parsed.layout)
      const candidates = [...new Set([...savedForLayout, ...spec.suggestions])]
      alias = await askInstrumentAlias(
        `ไฟล์ "${basename(filePath)}" (layout: ${parsed.layout}) เป็นของบัญชี/บัตรไหน?`,
        candidates,
      )
    }

    const instId = findOrAssignInstrumentId(instrumentMap, alias, spec.kind, parsed.layout)
    if (fileInstruments[sha256] !== instId) {
      fileInstruments[sha256] = instId
      writeFileSync(FILE_INSTRUMENTS_JSON, JSON.stringify(fileInstruments, null, 2) + '\n', 'utf8')
    }
    writeFileSync(INSTRUMENT_MAP_JSON, JSON.stringify(instrumentMap, null, 2) + '\n', 'utf8')

    // Pass real alias to stageStatements (so card/bank rules work locally); outputs use instId only.
    stageInputs.push({ instrument: alias, result: parsed, fileName: `file_${idx + 1}` })
    rawWindows.push({
      instrumentId: instId,
      periodStart: parsed.periodStart,
      periodEnd: parsed.periodEnd,
      lines: parsed.lines.map((l) => ({ date: l.date, amount: l.amount, direction: l.direction })),
    })

    const mSet = instrumentMonths.get(instId) ?? new Set<string>()
    for (const l of parsed.lines) mSet.add(l.date.slice(0, 7))
    if (parsed.periodStart) mSet.add(parsed.periodStart.slice(0, 7))
    if (parsed.periodEnd) mSet.add(parsed.periodEnd.slice(0, 7))
    instrumentMonths.set(instId, mSet)

    const prevMeta = instrumentMeta.get(instId) ?? {
      kind: spec.kind,
      rowCount: 0,
      balanceMismatchCount: 0,
      orphanConversionCount: 0,
      unreadableShapes: [],
    }
    prevMeta.rowCount += parsed.lines.length
    for (const u of parsed.unreadable) {
      if (/balance/i.test(u.reason)) prevMeta.balanceMismatchCount += 1
      prevMeta.unreadableShapes.push(`${u.reason}: ${shapeText(u.text)}`)
    }
    instrumentMeta.set(instId, prevMeta)

    // User sees real alias on local terminal; AI will only ever see `instId`.
    console.error(
      `✓  ${basename(filePath)} → ${instId} (${alias}) | ${parsed.lines.length} แถว | อ่านไม่ได้ ${parsed.unreadable.length}`,
    )
  }

  const { rows, issues } = stageStatements(stageInputs, { plans: [], hints: new Map() })

  const inferKind = (name: string): 'account' | 'card' =>
    /cardx|ktc|uob\s*(premier|cash)|speedycash|บัตร/i.test(name) ? 'card' : 'account'

  const instIdOf = (realOrId: string, preferredKind?: 'account' | 'card'): string => {
    const trimmed = realOrId.trim()
    if (!trimmed) return ''
    const existing = findInstrumentIdByAlias(instrumentMap, trimmed)
    if (existing) return existing
    return findOrAssignInstrumentId(instrumentMap, trimmed, preferredKind ?? inferKind(trimmed))
  }

  // Track orphan installment conversions per instrument (Approach #3 completeness check).
  for (const issue of issues) {
    if (issue.code === 'orphan_conversion') {
      const id = instIdOf(issue.instrument)
      const meta = instrumentMeta.get(id)
      if (meta) meta.orphanConversionCount += 1
    }
  }

  const observedCounts = new Map<string, { rawName: string; count: number }>()
  for (const r of rows) {
    if (!r.counterparty) continue
    const norm = normalizeStatementText(r.counterparty)
    const prev = observedCounts.get(norm)
    if (prev) prev.count += 1
    else observedCounts.set(norm, { rawName: r.counterparty, count: 1 })
  }

  const existingAliases: PersonAliasRow[] = existsSync(ALIASES_CSV)
    ? parseSimpleCsv(readFileSync(ALIASES_CSV, 'utf8')).map((r) => ({
        person_key: r.person_key ?? '',
        raw_name: r.raw_name ?? '',
        count: Number(r.count) || 0,
        role: r.role ?? '',
        target: r.target ?? '',
      }))
    : []

  const syncedAliases = syncPeopleAliases(existingAliases, observedCounts, { partialRun })
  writeFileSync(ALIASES_CSV, formatPeopleAliasesCsv(syncedAliases), 'utf8')

  const normToPersonKey = new Map<string, string>()
  const personKeyInfo = new Map<string, { aliasCount: number; role: string; target: string }>()
  for (const a of syncedAliases) {
    normToPersonKey.set(normalizeStatementText(a.raw_name), a.person_key)
    const info = personKeyInfo.get(a.person_key) ?? { aliasCount: 0, role: a.role, target: a.target }
    info.aliasCount += 1
    if (!info.role && a.role) info.role = a.role
    if (!info.target && a.target) info.target = a.target
    personKeyInfo.set(a.person_key, info)
  }

  // Register any own_account target aliases BEFORE saving instrument_map.json and building sanitizer.
  for (const info of personKeyInfo.values()) {
    if (info.role === 'own_account' && info.target.trim()) {
      instIdOf(info.target)
    }
  }
  for (const r of rows) {
    if (r.from) instIdOf(r.from)
    if (r.to) instIdOf(r.to)
    if (r.statement) instIdOf(r.statement)
  }
  writeFileSync(INSTRUMENT_MAP_JSON, JSON.stringify(instrumentMap, null, 2) + '\n', 'utf8')

  const ownerTerms = readLines(OWNER_NAME_TXT).flatMap((name) => [
    name,
    ...name.split(/\s+/).filter((t) => t.length >= 3),
  ])
  const maskTerms = readLines(MASK_TERMS_TXT)
  const gitSensitiveTerms = readGitSensitiveTerms()
  if (ownerTerms.length === 0 && maskTerms.length === 0 && gitSensitiveTerms.length === 0) {
    console.error(
      `⚠️  คำเตือน: ยังไม่พบคำต้องห้ามใน ${OWNER_NAME_TXT}, ${MASK_TERMS_TXT} หรือ .git/sensitive-terms — แนะนำให้ใส่ชื่อจริงเจ้าของบัญชีไว้กันหลุด`,
    )
  }

  const instrumentAliases = allInstrumentAliases(instrumentMap)
  const extraRedactTerms = [...ownerTerms, ...maskTerms, ...gitSensitiveTerms]
  const aliasPairs = syncedAliases.map((a) => ({ rawName: a.raw_name, personKey: a.person_key }))
  const sanitize = createSanitizer({
    aliases: aliasPairs,
    extraRedactTerms,
    instrumentNames: instrumentAliases,
  })

  const merchantsMap = new Map<
    string,
    {
      text: string
      kind: 'income' | 'expense'
      current_category: string
      count: number
      months: Set<string>
      instruments: Set<string>
      realTotal: number
    }
  >()
  const peopleMap = new Map<
    string,
    {
      person_key: string
      debit_count: number
      credit_count: number
      months: Set<string>
      instruments: Set<string>
      realDebitTotal: number
      realCreditTotal: number
    }
  >()
  const installmentsMap = new Map<
    string,
    {
      instrument_id: string
      text: string
      total_periods: number
      periods_seen: Set<number>
      months: Set<string>
      realAmounts: number[]
      has_interest_line: boolean
    }
  >()
  const transfersMap = new Map<
    string,
    { from_id: string; to_id: string; month: string; count: number; realTotal: number }
  >()
  const transferObservations: TransferObservation[] = []
  const unextractedBankTransfers: { instrument_id: string; month: string; kind: string; amount_bucket: AmountBucket; shape: string }[] = []

  for (const r of rows) {
    const month = r.date.slice(0, 7)
    const fromId = instIdOf(r.from)
    const toId = instIdOf(r.to)
    const stmtId = instIdOf(r.statement)
    const cleanText = sanitize(r.text)

    if (r.kind === 'transfer') {
      transferObservations.push({ fromId, toId, sourceInstrumentId: stmtId, date: r.date, amount: r.amount })
      const tk = `${fromId}>${toId}:${month}`
      const t = transfersMap.get(tk) ?? { from_id: fromId, to_id: toId, month, count: 0, realTotal: 0 }
      t.count += 1
      t.realTotal += r.amount
      transfersMap.set(tk, t)
      continue
    }

    if (r.installment) {
      const ik = `${fromId}:${cleanText}:${r.installment.total}`
      const ins = installmentsMap.get(ik) ?? {
        instrument_id: fromId,
        text: cleanText,
        total_periods: r.installment.total,
        periods_seen: new Set<number>(),
        months: new Set<string>(),
        realAmounts: [],
        has_interest_line: Boolean(r.periodInterest),
      }
      ins.periods_seen.add(r.installment.k)
      ins.months.add(month)
      ins.realAmounts.push(r.amount)
      if (r.periodInterest) ins.has_interest_line = true
      installmentsMap.set(ik, ins)
    }

    if (r.counterparty) {
      const pKey = normToPersonKey.get(normalizeStatementText(r.counterparty)) ?? 'P00'
      const info = personKeyInfo.get(pKey)
      // If user already marked this counterparty as own_account, include it in local transfer reconciliation!
      if (info?.role === 'own_account' && info.target.trim()) {
        const targetId = instIdOf(info.target)
        transferObservations.push({
          fromId: r.kind === 'income' ? targetId : fromId,
          toId: r.kind === 'income' ? fromId : targetId,
          sourceInstrumentId: stmtId,
          date: r.date,
          amount: r.amount,
        })
      }

      const p = peopleMap.get(pKey) ?? {
        person_key: pKey,
        debit_count: 0,
        credit_count: 0,
        months: new Set<string>(),
        instruments: new Set<string>(),
        realDebitTotal: 0,
        realCreditTotal: 0,
      }
      if (r.kind === 'expense') {
        p.debit_count += 1
        p.realDebitTotal += r.amount
      } else {
        p.credit_count += 1
        p.realCreditTotal += r.amount
      }
      p.months.add(month)
      p.instruments.add(fromId)
      peopleMap.set(pKey, p)
      continue
    }

    // Never dump an unextracted bank transfer (e.g. PromptPay / Kept line without masked account)
    // into `merchants`, because it may contain an unprefixed personal name; emit allowlist shape only.
    if (instrumentMap[fromId]?.kind === 'account' && isUnextractedTransferText(r.text)) {
      unextractedBankTransfers.push({
        instrument_id: fromId,
        month,
        kind: r.kind,
        amount_bucket: amountBucket(r.amount),
        shape: shapeText(r.text),
      })
      continue
    }

    const mk = `${r.kind}:${cleanText.toLowerCase()}`
    const m = merchantsMap.get(mk) ?? {
      text: cleanText,
      kind: r.kind,
      current_category: r.category,
      count: 0,
      months: new Set<string>(),
      instruments: new Set<string>(),
      realTotal: 0,
    }
    m.count += 1
    m.months.add(month)
    m.instruments.add(fromId)
    m.realTotal += r.amount
    merchantsMap.set(mk, m)
  }

  const unmatchedTransfers = findUnmatchedTransfers(rawWindows, transferObservations)

  const instrumentsSummary = [...instrumentMeta.entries()]
    .map(([id, meta]) => {
      const covered = [...(instrumentMonths.get(id) ?? [])].sort()
      const missing =
        covered.length >= 2
          ? monthsBetween(covered[0], covered[covered.length - 1]).filter((m) => !covered.includes(m))
          : []
      return {
        id,
        kind: meta.kind,
        months_covered: covered,
        missing_months_in_range: missing,
        row_count: meta.rowCount,
        balance_chain_ok: meta.balanceMismatchCount === 0,
        balance_mismatch_count: meta.balanceMismatchCount,
        orphan_conversion_count: meta.orphanConversionCount,
        unreadable_count: meta.unreadableShapes.length,
        unreadable_shapes: meta.unreadableShapes.slice(0, 20),
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id))

  const merchantsSummary = [...merchantsMap.values()]
    .map((m) => ({
      key: `${m.kind}:${m.text.toLowerCase()}`,
      text: m.text,
      kind: m.kind,
      current_category: m.current_category,
      count: m.count,
      months: [...m.months].sort(),
      instruments: [...m.instruments].sort(),
      avg_bucket: amountBucket(m.realTotal / Math.max(1, m.count)),
      total_bucket: amountBucket(m.realTotal),
    }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))

  const peopleSummary = [...peopleMap.values()]
    .map((p) => {
      const info = personKeyInfo.get(p.person_key)
      const totalCount = p.debit_count + p.credit_count
      const avgReal = (p.realDebitTotal + p.realCreditTotal) / Math.max(1, totalCount)
      const role = info?.role ?? ''
      const safeTarget =
        role === 'own_account'
          ? instIdOf(info?.target ?? '')
          : role === 'member'
            ? 'MEMBER'
            : role === 'merchant'
              ? (info?.target ?? '')
              : ''
      return {
        person_key: p.person_key,
        alias_count: info?.aliasCount ?? 1,
        user_role: role,
        user_target: safeTarget,
        debit_count: p.debit_count,
        credit_count: p.credit_count,
        months: [...p.months].sort(),
        instruments: [...p.instruments].sort(),
        avg_bucket: amountBucket(avgReal),
        debit_total_bucket: p.debit_count > 0 ? amountBucket(p.realDebitTotal) : null,
        credit_total_bucket: p.credit_count > 0 ? amountBucket(p.realCreditTotal) : null,
      }
    })
    .sort((a, b) => b.debit_count + b.credit_count - (a.debit_count + a.credit_count))

  const installmentsSummary = [...installmentsMap.values()]
    .map((ins) => {
      const sortedPeriods = [...ins.periods_seen].sort((a, b) => a - b)
      const firstAmt = ins.realAmounts[0] ?? 0
      const amountVaries = ins.realAmounts.some((a) => Math.abs(a - firstAmt) >= 0.01)
      return {
        instrument_id: ins.instrument_id,
        text: ins.text,
        total_periods: ins.total_periods,
        periods_seen: sortedPeriods,
        missing_periods_in_range: missingIntegersInRange(sortedPeriods),
        months: [...ins.months].sort(),
        monthly_bucket: amountBucket(firstAmt),
        amount_varies: amountVaries,
        has_interest_line: ins.has_interest_line,
      }
    })
    .sort((a, b) => a.instrument_id.localeCompare(b.instrument_id) || a.text.localeCompare(b.text))

  const transfersSummary = [...transfersMap.values()]
    .map((t) => ({
      from_id: t.from_id,
      to_id: t.to_id,
      month: t.month,
      count: t.count,
      total_bucket: amountBucket(t.realTotal),
    }))
    .sort((a, b) => a.month.localeCompare(b.month) || a.from_id.localeCompare(b.from_id))

  const summary = {
    generated_at: today,
    privacy_guarantees: {
      dates: 'YYYY-MM only (day stripped)',
      amounts: 'coarse buckets only (zero exact or linearly-scaled baht; completeness verified locally on real numbers)',
      instruments: 'pseudonymous IDs only (ACCT_n / CARD_n); real aliases stay in statements/raw/instrument_map.json',
      counterparties: 'canonical person keys only (P01..Pn)',
    },
    totals: {
      pdfs_parsed: stageInputs.length,
      pdfs_unsupported: unsupportedFiles.length,
      pdfs_skipped: skippedFiles.length,
      staged_rows: rows.length,
      unique_merchants: merchantsSummary.length,
      unique_people_keys: peopleSummary.length,
      installment_groups: installmentsSummary.length,
      unmatched_transfer_groups: unmatchedTransfers.length,
      unextracted_bank_transfers: unextractedBankTransfers.length,
    },
    completeness: {
      all_balance_chains_ok: instrumentsSummary.every((i) => i.balance_chain_ok),
      total_unreadable_lines: instrumentsSummary.reduce((s, i) => s + i.unreadable_count, 0),
      total_orphan_conversions: instrumentsSummary.reduce((s, i) => s + i.orphan_conversion_count, 0),
      instruments_with_missing_months: instrumentsSummary
        .filter((i) => i.missing_months_in_range.length > 0)
        .map((i) => ({ id: i.id, missing_months: i.missing_months_in_range })),
      installments_with_missing_periods: installmentsSummary
        .filter((i) => i.missing_periods_in_range.length > 0)
        .map((i) => ({
          instrument_id: i.instrument_id,
          text: i.text,
          missing_periods: i.missing_periods_in_range,
        })),
      unmatched_transfers: unmatchedTransfers,
      unextracted_bank_transfer_samples: unextractedBankTransfers.slice(0, 20),
    },
    instruments: instrumentsSummary,
    unsupported_files: unsupportedFiles,
    skipped_files: skippedFiles,
    people: peopleSummary,
    merchants: merchantsSummary,
    installments_detected: installmentsSummary,
    transfers_summary: transfersSummary,
  }

  const serializedJson = JSON.stringify(summary, null, 2) + '\n'

  const previewLines = [
    '=== SAFE PREVIEW (ตรวจไฟล์นี้ 10 วินาทีก่อนให้ AI อ่าน safe_summary.json — ใช้ ID แทนชื่อจริงทั้งหมด) ===',
    `PDF ที่อ่านได้: ${stageInputs.length} | ยังไม่รองรับ: ${unsupportedFiles.length} | ข้าม: ${skippedFiles.length}`,
    `จำนวนแถวรวม: ${rows.length} | ร้านค้าไม่ซ้ำ: ${merchantsSummary.length} | คู่โอน (Pxx): ${peopleSummary.length}`,
    `เช็คความครบถ้วนบนเครื่อง: balance_ok=${summary.completeness.all_balance_chains_ok} | อ่านไม่ได้=${summary.completeness.total_unreadable_lines} | โอนไม่พบคู่=${unmatchedTransfers.length} | แปลงผ่อนค้าง=${summary.completeness.total_orphan_conversions}`,
    '',
    '--- บัญชี/บัตร (ID สำหรับ AI) ---',
    ...instrumentsSummary.map(
      (i) =>
        `  ${i.id} (${i.kind}): ${i.row_count} แถว | เดือน: ${i.months_covered[0] ?? '-'}..${i.months_covered[i.months_covered.length - 1] ?? '-'} (${i.months_covered.length} เดือน)` +
        (i.missing_months_in_range.length ? ` | ขาดช่วงกลาง: ${i.missing_months_in_range.join(', ')}` : '') +
        (i.unreadable_count > 0 ? ` | อ่านไม่ได้: ${i.unreadable_count}` : ''),
    ),
    ...(unmatchedTransfers.length > 0
      ? [
          '',
          '--- รายการโอนที่ยังไม่พบคู่ฝั่งตรงข้าม (ตรวจบนยอดจริงแล้ว) ---',
          ...unmatchedTransfers.map(
            (u) => `  [${u.month}] ${u.from_id} → ${u.to_id} (${u.count}x, ${u.amount_bucket}) — ${u.reason}`,
          ),
        ]
      : []),
    '',
    '--- คู่โอน Top 30 (Pxx — ไม่มีชื่อจริง) ---',
    ...peopleSummary
      .slice(0, 30)
      .map(
        (p) =>
          `  ${p.person_key} (${p.alias_count} aliases) | ออก ${p.debit_count} / เข้า ${p.credit_count} | เดือน ${p.months.length} | เฉลี่ย ${p.avg_bucket}` +
          (p.user_role ? ` | [${p.user_role}: ${p.user_target}]` : ''),
      ),
    '',
    '--- ร้านค้า Top 40 ที่ยังเป็น Other (เช็คว่าไม่มีชื่อคน/เลขบัญชีหลุด) ---',
    ...merchantsSummary
      .filter((m) => m.current_category === 'Other')
      .slice(0, 40)
      .map((m) => `  [${m.kind}] (${m.count}x, ${m.avg_bucket}) ${m.text}`),
    '',
  ]
  const previewText = previewLines.join('\n')

  const { strippedAliases, nameTokens } = deriveAliasAuditTerms(aliasPairs)
  const forbidden = [
    ...syncedAliases.map((a) => a.raw_name),
    ...strippedAliases.map((a) => a.rawName),
    ...nameTokens,
    ...extraRedactTerms,
    ...instrumentAliases,
  ]
  const leaks = [...auditSafeOutput(serializedJson, forbidden), ...auditSafeOutput(previewText, forbidden)]
  if (leaks.length > 0) {
    const jsonDetails = auditSafeOutputDetailed(serializedJson, forbidden, 50).map((d) => ({ file: 'safe_summary.json', ...d }))
    const previewDetails = auditSafeOutputDetailed(previewText, forbidden, 50).map((d) => ({ file: 'safe_preview.txt', ...d }))
    const allDetails = [...jsonDetails, ...previewDetails]
    const leakReportPath = join(RAW_DIR, 'leak_report.txt')
    const reportLines = [
      '=== LOCAL LEAK REPORT (เก็บเฉพาะใน statements/raw/ เท่านั้น ห้ามส่งให้ AI) ===',
      `พบ ${allDetails.length} จุด:`,
      '',
      ...allDetails.map(
        (d, idx) =>
          `${idx + 1}. [${d.kind}] (${d.file}:${d.lineNumber}) คำ/รูปแบบที่ติด: "${d.matched}"\n   บรรทัด: ${d.linePreview}`,
      ),
      '',
    ]
    writeFileSync(leakReportPath, reportLines.join('\n'), 'utf8')

    console.error('\n❌ ZERO-LEAK AUDIT ไม่ผ่าน — ยกเลิกการเขียน safe_summary.json:')
    for (const d of allDetails.slice(0, 15)) {
      console.error(`  - [${d.kind}] (${d.file}:${d.lineNumber}) ติดคำว่า "${d.matched}"`)
      console.error(`    → ${d.linePreview}`)
    }
    if (allDetails.length > 15) {
      console.error(`  ... และอีก ${allDetails.length - 15} จุด (ดูทั้งหมดใน ${leakReportPath})`)
    }
    console.error(`\n📄 รายงานเต็ม (เฉพาะในเครื่องคุณ): ${leakReportPath}`)
    console.error(`→ ถ้าเป็นคำส่วนตัวที่หลุดจริง: เพิ่มลง ${MASK_TERMS_TXT} แล้วรันใหม่`)
    console.error(`→ ถ้าเป็นชื่อร้านปกติที่บังเอิญซ้ำคำสั้นๆ (false positive): แจ้งผมได้โดยไม่ต้องส่งชื่อจริง (บอกแค่ชนิด rule หรือความยาวคำ)`)
    process.exit(1)
  }

  writeFileSync(SAFE_SUMMARY_JSON, serializedJson, 'utf8')
  writeFileSync(SAFE_PREVIEW_TXT, previewText, 'utf8')

  console.error('\n✅ ZERO-LEAK AUDIT ผ่าน (0 leaks)')
  console.error('--- แผนที่ ID ↔ ชื่อบัญชีจริง (แสดงเฉพาะหน้าจอคุณ) ---')
  for (const entry of Object.values(instrumentMap).sort((a, b) => a.id.localeCompare(b.id))) {
    console.error(`  ${entry.id} (${entry.kind}) = ${entry.alias}`)
  }
  console.error(`\n   1) รีวิว/รวมชื่อไทย-อังกฤษ ที่: ${ALIASES_CSV} (เก็บเฉพาะในเครื่องคุณ)`)
  console.error(`   2) กวาดตาเช็คไฟล์พรีวิว ที่:   ${SAFE_PREVIEW_TXT}`)
  console.error(`   3) ไฟล์สำหรับให้ AI อ่าน:      ${SAFE_SUMMARY_JSON}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
