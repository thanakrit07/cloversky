// Pure privacy-preserving helpers for `scripts/extract-safe.ts` and
// `scripts/import-local.ts`. Zero Supabase imports; tested directly with Vitest.
import { normalizeStatementText } from './normalize'

export interface PersonAliasRow {
  person_key: string
  raw_name: string
  count: number
  role: string // '', 'own_account', 'member', 'merchant'
  target: string // account/card alias or ID, member name, or category name
}

export interface InstrumentEntry {
  id: string // Pseudonymous ID shown to AI: 'ACCT_1', 'CARD_1', ...
  kind: 'account' | 'card'
  alias: string // User's real account/card name in Cloversky (local only)
  layout?: string
}

export type InstrumentMap = Record<string, InstrumentEntry>

export type AmountBucket = '<100' | '100-500' | '500-2k' | '2k-10k' | '10k-50k' | '50k+'

const THAI_MARK_CHAR = /[\u0e47-\u0e4e]/
const THAI_MARKS_GLOBAL = /[\u0e47-\u0e4e]/g
const HONORIFIC_PREFIX =
  /^(?:ว่าที่\s*ร\.ต\.\s*หญิง|ว่าที่\s*ร\.ต\.|นางสาว|น\.ส\.|ด\.ช\.|ด\.ญ\.|นาย|นาง|คุณ|ดร\.|นพ\.|พญ\.|ผศ\.|รศ\.|ศ\.|mr\.?|mrs\.?|ms\.?|miss)\s*/i

/** Strips honorifics, Thai tone marks, trailing ++, and collapses spaces for auto-grouping. */
export function aliasSignature(raw: string): string {
  return raw
    .replace(/\u0e4d\u0e32/g, '\u0e33')
    .replace(THAI_MARKS_GLOBAL, '')
    .replace(/\++\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(HONORIFIC_PREFIX, '')
    .trim()
    .toLowerCase()
}

const ASCII_WORD_RE = /^[a-z0-9 .'-]+$/

function signaturesLikelySame(a: string, b: string): boolean {
  if (!a || !b) return false
  if (a === b) return true
  // Banks often truncate long English full names (e.g. "somchai jai" vs "somchai jaidee").
  // Require a space so two unrelated people sharing only a first name don't merge.
  if (ASCII_WORD_RE.test(a) && ASCII_WORD_RE.test(b)) {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a]
    if (short.length >= 6 && short.includes(' ') && long.startsWith(short)) return true
  }
  return false
}

function nextPersonKey(used: Set<string>): string {
  let n = 1
  while (true) {
    const key = `P${String(n).padStart(2, '0')}`
    if (!used.has(key)) {
      used.add(key)
      return key
    }
    n++
  }
}

export interface SyncAliasesOptions {
  /** When true (single-file CLI run), preserve existing counts for rows not in this batch. */
  partialRun?: boolean
}

/**
 * Merges newly observed counterparty counts into existing `people_aliases.csv` rows.
 * Preserves all user edits (`person_key`, `role`, `target`), auto-groups similar
 * spellings of new names, and propagates `role`/`target` across aliases sharing a `person_key`.
 */
export function syncPeopleAliases(
  existing: PersonAliasRow[],
  observedCounts: ReadonlyMap<string, { rawName: string; count: number }>,
  opts: SyncAliasesOptions = {},
): PersonAliasRow[] {
  const usedKeys = new Set(existing.map((r) => r.person_key).filter(Boolean))
  const byNorm = new Map<string, PersonAliasRow>()
  const sigToKey = new Map<string, string>()

  for (const row of existing) {
    const norm = normalizeStatementText(row.raw_name)
    if (!norm) continue
    byNorm.set(norm, { ...row, count: opts.partialRun ? row.count : 0 })
    const sig = aliasSignature(row.raw_name)
    if (sig && row.person_key) sigToKey.set(sig, row.person_key)
  }

  // Sort new names longest-first so full names establish keys before truncated prefixes.
  const entries = [...observedCounts.entries()].sort((a, b) => b[1].rawName.length - a[1].rawName.length)
  for (const [norm, { rawName, count }] of entries) {
    const prev = byNorm.get(norm)
    if (prev) {
      prev.count = opts.partialRun ? prev.count + count : count
      continue
    }
    const sig = aliasSignature(rawName)
    let matchedKey: string | undefined = sigToKey.get(sig)
    if (!matchedKey && sig) {
      for (const [existingSig, key] of sigToKey.entries()) {
        if (signaturesLikelySame(sig, existingSig)) {
          matchedKey = key
          break
        }
      }
    }
    const person_key = matchedKey ?? nextPersonKey(usedKeys)
    if (sig) sigToKey.set(sig, person_key)
    byNorm.set(norm, { person_key, raw_name: rawName, count, role: '', target: '' })
  }

  // Propagate role/target within each person_key if filled on at least one alias.
  const roleByKey = new Map<string, { role: string; target: string }>()
  for (const r of byNorm.values()) {
    if (r.role.trim() && !roleByKey.has(r.person_key)) {
      roleByKey.set(r.person_key, { role: r.role.trim(), target: r.target.trim() })
    }
  }
  const rows = [...byNorm.values()].map((r) => {
    const inherited = roleByKey.get(r.person_key)
    return inherited && !r.role.trim() ? { ...r, role: inherited.role, target: inherited.target } : r
  })

  // Sort by group total count desc, then person_key asc, then row count desc.
  const groupTotal = new Map<string, number>()
  for (const r of rows) groupTotal.set(r.person_key, (groupTotal.get(r.person_key) ?? 0) + r.count)
  return rows.sort(
    (a, b) =>
      (groupTotal.get(b.person_key) ?? 0) - (groupTotal.get(a.person_key) ?? 0) ||
      a.person_key.localeCompare(b.person_key) ||
      b.count - a.count,
  )
}

// ---- Instrument ID <-> Real Alias Registry ---------------------------------

/**
 * Parses `statements/raw/instrument_map.json`, transparently upgrading the legacy
 * `{ "<realName>": { id, kind } }` shape into ID-keyed `{ "ACCT_1": { id, kind, alias, layout? } }`.
 */
export function parseInstrumentMap(raw: unknown): InstrumentMap {
  const out: InstrumentMap = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue
    const v = val as Record<string, unknown>
    const kind: 'account' | 'card' = v.kind === 'card' ? 'card' : 'account'
    if (typeof v.alias === 'string' && v.alias.trim()) {
      const id = typeof v.id === 'string' && v.id.trim() ? v.id.trim() : key
      out[id] = {
        id,
        kind,
        alias: v.alias.trim(),
        ...(typeof v.layout === 'string' && v.layout.trim() ? { layout: v.layout.trim() } : {}),
      }
    } else if (typeof v.id === 'string' && v.id.trim()) {
      // Legacy format: key was the real alias name.
      out[v.id.trim()] = { id: v.id.trim(), kind, alias: key.trim() }
    }
  }
  return out
}

export function findInstrumentIdByAlias(map: InstrumentMap, alias: string): string | undefined {
  const trimmed = alias.trim()
  if (!trimmed) return undefined
  if (map[trimmed]) return map[trimmed].id
  return Object.values(map).find((e) => e.alias === trimmed)?.id
}

export function findOrAssignInstrumentId(
  map: InstrumentMap,
  aliasOrId: string,
  kind: 'account' | 'card',
  layout?: string,
): string {
  const trimmed = aliasOrId.trim()
  if (!trimmed) return ''
  if (map[trimmed]) {
    if (layout && !map[trimmed].layout) map[trimmed].layout = layout
    return map[trimmed].id
  }
  const existing = Object.values(map).find((e) => e.alias === trimmed)
  if (existing) {
    if (layout && !existing.layout) existing.layout = layout
    return existing.id
  }
  const prefix = kind === 'account' ? 'ACCT_' : 'CARD_'
  const used = new Set(Object.keys(map))
  let n = 1
  while (used.has(`${prefix}${n}`)) n++
  const id = `${prefix}${n}`
  map[id] = { id, kind, alias: trimmed, ...(layout ? { layout } : {}) }
  return id
}

/** Resolves an AI ID (`ACCT_1`, `CARD_1`) to its real alias, or returns a real alias unchanged. */
export function resolveInstrumentAlias(map: InstrumentMap, idOrAlias: string): string {
  const trimmed = idOrAlias.trim()
  if (!trimmed) return ''
  return map[trimmed]?.alias ?? trimmed
}

export function allInstrumentAliases(map: InstrumentMap): string[] {
  return [...new Set(Object.values(map).map((e) => e.alias).filter(Boolean))]
}

export function aliasesForLayout(map: InstrumentMap, layout: string): string[] {
  return Object.values(map)
    .filter((e) => e.layout === layout)
    .map((e) => e.alias)
}

// ---- Coarse Amount Buckets (Approach #3: zero exact/reversible amounts) ----

export function amountBucket(amount: number): AmountBucket {
  const abs = Math.abs(amount)
  if (abs < 100) return '<100'
  if (abs < 500) return '100-500'
  if (abs < 2000) return '500-2k'
  if (abs < 10000) return '2k-10k'
  if (abs < 50000) return '10k-50k'
  return '50k+'
}

// ---- Local Integrity & Missing-Money Verification (Approach #3) ------------

export interface RawStatementWindow {
  instrumentId: string
  periodStart: string | null
  periodEnd: string | null
  lines: { date: string; amount: number; direction: 'debit' | 'credit' }[]
}

export interface TransferObservation {
  fromId: string
  toId: string
  /** Which side's statement printed this transfer line. */
  sourceInstrumentId: string
  date: string
  amount: number
}

export type UnmatchedTransferReason =
  | 'unknown_counterpart_instrument'
  | 'counterpart_statement_missing'
  | 'counterpart_line_not_found'

export interface UnmatchedTransferSummary {
  month: string
  from_id: string
  to_id: string
  amount_bucket: AmountBucket
  reason: UnmatchedTransferReason
  count: number
}

const TRANSFER_MATCH_WINDOW_DAYS = 3

function daysBetweenIso(a: string, b: string): number {
  return Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000
}

/**
 * Checks every observed inter-instrument transfer locally against real dates & amounts
 * in the counterpart instrument's parsed statements, returning only leak-free gap summaries
 * (IDs, YYYY-MM, coarse bucket, reason, count — never exact baht or day).
 */
export function findUnmatchedTransfers(
  windows: RawStatementWindow[],
  transfers: TransferObservation[],
): UnmatchedTransferSummary[] {
  const byInstrument = new Map<string, RawStatementWindow[]>()
  for (const w of windows) {
    const list = byInstrument.get(w.instrumentId) ?? []
    list.push(w)
    byInstrument.set(w.instrumentId, list)
  }

  // Track claimed counterpart lines (instrumentId:windowIndex:lineIndex) so 2 identical transfers need 2 lines.
  const claimed = new Set<string>()
  const counts = new Map<string, UnmatchedTransferSummary>()
  const record = (t: TransferObservation, reason: UnmatchedTransferReason) => {
    const month = t.date.slice(0, 7)
    const from_id = t.fromId || 'UNKNOWN'
    const to_id = t.toId || 'UNKNOWN'
    const bucket = amountBucket(t.amount)
    const key = `${month}|${from_id}|${to_id}|${bucket}|${reason}`
    const prev = counts.get(key)
    if (prev) prev.count += 1
    else counts.set(key, { month, from_id, to_id, amount_bucket: bucket, reason, count: 1 })
  }

  for (const t of transfers) {
    if (!t.fromId || !t.toId || t.fromId === t.toId) {
      record(t, 'unknown_counterpart_instrument')
      continue
    }
    const fromSource = t.sourceInstrumentId === t.fromId
    const counterpartId = fromSource ? t.toId : t.fromId
    const expectedDir: 'debit' | 'credit' = fromSource ? 'credit' : 'debit'
    const counterpartWindows = byInstrument.get(counterpartId) ?? []
    const coversDate = counterpartWindows.some(
      (w) => w.periodStart !== null && w.periodEnd !== null && t.date >= w.periodStart && t.date <= w.periodEnd,
    )
    if (!coversDate) {
      record(t, 'counterpart_statement_missing')
      continue
    }
    let matched = false
    for (let wi = 0; wi < counterpartWindows.length && !matched; wi++) {
      const lines = counterpartWindows[wi].lines
      for (let li = 0; li < lines.length; li++) {
        const claimKey = `${counterpartId}:${wi}:${li}`
        if (claimed.has(claimKey)) continue
        const l = lines[li]
        if (
          l.direction === expectedDir &&
          Math.abs(l.amount - t.amount) < 0.01 &&
          daysBetweenIso(l.date, t.date) <= TRANSFER_MATCH_WINDOW_DAYS
        ) {
          claimed.add(claimKey)
          matched = true
          break
        }
      }
    }
    if (!matched) record(t, 'counterpart_line_not_found')
  }

  return [...counts.values()].sort(
    (a, b) => a.month.localeCompare(b.month) || a.from_id.localeCompare(b.from_id) || a.to_id.localeCompare(b.to_id),
  )
}

export function missingIntegersInRange(sortedUnique: number[]): number[] {
  if (sortedUnique.length < 2) return []
  const seen = new Set(sortedUnique)
  const out: number[] = []
  for (let n = sortedUnique[0]; n <= sortedUnique[sortedUnique.length - 1]; n++) {
    if (!seen.has(n)) out.push(n)
  }
  return out
}

// ---- Hardened Sanitizer & Zero-Leak Audit ----------------------------------

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function flexThaiPattern(s: string): string {
  let out = ''
  for (const ch of s) {
    if (THAI_MARK_CHAR.test(ch)) {
      out += escapeRegExp(ch) + '?'
    } else if (ch === '\u0e33') {
      out += '(?:\u0e33|\u0e4d\u0e32)'
    } else {
      out += escapeRegExp(ch)
    }
  }
  return out
}

const BANK_TERMS = [
  'CardX/SCB WEALTH/FLEX',
  'CardX/SCB WEALTH',
  'KRUNGTHAI CARD',
  'บัตรเครดิต KTC',
  'UOB Cash Plus',
  'UOB Premier',
  'SpeedyCash',
  'XpressCash',
  'Easy App',
  'UOB TMRW',
  'K-Cash Connect Plus',
  'K PLUS',
  'CardX',
  'KBANK',
  'กสิกร',
  'UOBT',
  'TMRW',
  'Kept',
  'KTC',
  'SCB',
  'UOB',
  'BAY',
  'KTB',
  'TTB',
  'BBL',
  'GSB',
  'CIMB',
]

// Tokens that frequently appear in counterparty strings or shop names and must not be
// treated as personal-name tokens on their own.
const TOKEN_STOPWORDS = new Set([
  'shop', 'cafe', 'coffee', 'store', 'market', 'mart', 'bank', 'card', 'cash', 'plus',
  'thai', 'thailand', 'bangkok', 'corp', 'company', 'limited', 'payment', 'transfer',
  'promptpay', 'mobile', 'internet', 'online', 'service', 'services', 'group', 'center',
  'auto', 'food', 'express', 'direct', 'refund', 'credit', 'debit', 'deposit', 'withdrawal',
  'บริษัท', 'จำกัด', 'มหาชน', 'ห้างหุ้นส่วน', 'ร้านค้า', 'พร้อมเพย์', 'โอนเงิน', 'รับโอน',
  'ชำระเงิน', 'ธนาคาร', 'บัญชี', 'บัตรเครดิต', 'เพื่อชำระ',
])

// Covers Thai bank masked accounts (1xx-2-xxx45-6), masked phones (08x-xxx-1234 / 08x-xxx-xxxx),
// masked card numbers (4123-XXXX-XXXX-5678, XXXX-XXXX-XXXX-1234, ****1234), and KBank X1234
// (requiring at least one digit so English words like XBOX / XERO aren't mangled).
const MASKED_ACCT_RE =
  /(?<![A-Za-z0-9])(?:[0-9xX*]{3}-[0-9xX*]-[0-9xX*]{5}-[0-9xX*]|[0-9xX*]{3}-[0-9xX*]{3}-[0-9xX*]{4}|[0-9xX*]{4}[- ]?[xX*]{4}[- ]?[xX*]{4}[- ]?[0-9xX*]{4}|\*{4}\d{4}|[xX](?=[0-9A-Za-z]*\d)[0-9A-Za-z]{3,4})(?![A-Za-z0-9])/g

// Catches 8+ digit runs even when attached to a letter prefix like REF1234567890 or PP0812345678,
// while leaving dates (dd/mm/yyyy, dd-mm-yyyy, yyyy-mm-dd) untouched.
const LONG_DIGITS_RE =
  /(?<!\d)(?!\d{1,2}[-/]\d{1,2}[-/]\d{2,4}(?!\d))(?!\d{4}[-/]\d{1,2}[-/]\d{1,2}(?!\d))\d(?:[\s-]?\d){7,}(?!\d)/g

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const DECIMAL_AMOUNT_RE = /\b\d+(?:,\d{3})*\.\d{2}\b/g

// Negative lookbehind (?<![ก-๙]) prevents matching Thai words containing นาย/นาง inside them
// (e.g. ร้านนายอินทร์) while still catching นาย/นาง/คุณ/ดร./นพ./พญ. at word start.
// English honorifics require a dot or whitespace after them so "missing" / "mission" never match "MISS".
const HONORIFIC_NAME_RE =
  /(?:(?<![ก-๙])(?:ว่าที่\s*ร\.ต\.\s*หญิง|ว่าที่\s*ร\.ต\.|นางสาว|น\.ส\.|ด\.ช\.|ด\.ญ\.|นาย|นาง|คุณ|ดร\.|นพ\.|พญ\.|ผศ\.|รศ\.|ศ\.)\s*|(?<![A-Za-z])(?:MR|MRS|MS|MISS)(?:\.\s*|\s+))[ก-๙A-Za-z.]+(?:\s+[ก-๙A-Za-z.]+){0,3}/gi

const UNEXTRACTED_TRANSFER_RE =
  /(?:โอนไป|รับโอน|โอนเงิน.*(?:จาก|ไป)|transfer\s+(?:to|from)|promptpay|พร้อมเพย์)/i

/** True when a bank line still looks like a person-to-person transfer even though counterpartyOf returned null. */
export function isUnextractedTransferText(text: string): boolean {
  return UNEXTRACTED_TRANSFER_RE.test(text)
}

/**
 * Derives honorific-stripped forms and individual personal-name tokens from counterparty aliases
 * so partial/unprefixed mentions of a known person are also redacted and audited.
 */
export function deriveAliasAuditTerms(aliases: { rawName: string; personKey: string }[]): {
  strippedAliases: { rawName: string; personKey: string }[]
  nameTokens: string[]
} {
  const strippedAliases: { rawName: string; personKey: string }[] = []
  const tokens = new Set<string>()

  for (const { rawName, personKey } of aliases) {
    const trimmed = rawName.trim()
    if (!trimmed) continue
    // Skip masked-account-only counterparties (Kept) from name-token expansion.
    MASKED_ACCT_RE.lastIndex = 0
    if (MASKED_ACCT_RE.test(trimmed)) {
      MASKED_ACCT_RE.lastIndex = 0
      continue
    }
    const stripped = trimmed.replace(/\++\s*$/, '').replace(HONORIFIC_PREFIX, '').trim()
    if (stripped && stripped.toLowerCase() !== trimmed.toLowerCase() && stripped.length >= 3) {
      strippedAliases.push({ rawName: stripped, personKey })
    }
    for (const rawTok of stripped.split(/[\s,./()]+/)) {
      const tok = rawTok.trim()
      if (tok.length < 4) continue
      if (/^\d+$/.test(tok)) continue
      if (TOKEN_STOPWORDS.has(tok.toLowerCase())) continue
      tokens.add(tok)
    }
  }
  return { strippedAliases, nameTokens: [...tokens] }
}

export interface SanitizeConfig {
  aliases: { rawName: string; personKey: string }[]
  extraRedactTerms: string[]
  instrumentNames: string[]
}

function buildPattern(term: string, requireAsciiBoundary: boolean): RegExp {
  const body = term.trim().split(/\s+/).map(flexThaiPattern).join('\\s+')
  const isAscii = /^[A-Za-z0-9 .'-]+$/.test(term.trim())
  const wrapped = isAscii && requireAsciiBoundary ? `(?<![A-Za-z])${body}(?![A-Za-z])` : body
  return new RegExp(wrapped, 'gi')
}

/** Precompiles all redaction regexes once for fast, consistent sanitization across thousands of rows. */
export function createSanitizer(cfg: SanitizeConfig): (text: string) => string {
  const { strippedAliases, nameTokens } = deriveAliasAuditTerms(cfg.aliases)
  const combinedAliases = [...cfg.aliases, ...strippedAliases]
    .filter((a) => a.rawName.trim().length >= 2)
    .sort((a, b) => b.rawName.length - a.rawName.length)

  const aliasRules = combinedAliases.map((a) => ({
    re: buildPattern(a.rawName, a.rawName.trim().length < 5),
    replacement: `[${a.personKey}]`,
  }))

  const redactTerms = [...new Set([...cfg.extraRedactTerms, ...cfg.instrumentNames, ...nameTokens])]
    .map((t) => t.trim())
    .filter((t) => t.length >= 3)
    .sort((a, b) => b.length - a.length)

  const redactRules = redactTerms.map((t) => buildPattern(t, true))

  const bankRules = BANK_TERMS.map((bank) => {
    const isAscii = /^[A-Za-z0-9 /.-]+$/.test(bank)
    const pat = isAscii ? `(?<![A-Za-z])${escapeRegExp(bank)}(?![A-Za-z])` : escapeRegExp(bank)
    return new RegExp(pat, 'gi')
  })

  return (text: string): string => {
    let out = text
    for (const { re, replacement } of aliasRules) out = out.replace(re, replacement)
    for (const re of redactRules) out = out.replace(re, '[REDACTED]')
    for (const re of bankRules) out = out.replace(re, '[BANK]')
    out = out.replace(EMAIL_RE, '[EMAIL]')
    out = out.replace(MASKED_ACCT_RE, '[REF]')
    out = out.replace(LONG_DIGITS_RE, '[REF]')
    out = out.replace(DECIMAL_AMOUNT_RE, '[AMT]')
    out = out.replace(HONORIFIC_NAME_RE, '[PERSON]')
    return out.replace(/\s+/g, ' ').trim()
  }
}

/**
 * Strips all PII, counterparty names, bank/card names, account/ref numbers, and emails
 * from a statement line's text so only merchant/structural signals remain.
 */
export function sanitizeDescription(text: string, cfg: SanitizeConfig): string {
  return createSanitizer(cfg)(text)
}

function normalizeForAudit(s: string): string {
  return s
    .replace(/\u0e4d\u0e32/g, '\u0e33')
    .replace(THAI_MARKS_GLOBAL, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

export interface LeakDetail {
  kind: 'forbidden_term' | 'email' | 'masked_account' | 'long_digits' | 'honorific_name'
  matched: string
  lineNumber: number
  linePreview: string
}

/**
 * Detailed local-only leak audit for the user's own terminal / `statements/raw/leak_report.txt`.
 * Returns exact matched terms and line snippets so the user can tell a real leak from a
 * false positive immediately. Never write its output into `statements/staging/` or share with AI.
 */
export function auditSafeOutputDetailed(
  serialized: string,
  forbiddenTerms: string[],
  maxPerKind = 15,
): LeakDetail[] {
  const details: LeakDetail[] = []
  const lines = serialized.split('\n')
  const loweredLines = lines.map((l) => l.toLowerCase())
  const normLines = lines.map((l) => normalizeForAudit(l))

  const seenTerms = new Set<string>()
  let termHits = 0
  for (const raw of forbiddenTerms) {
    if (termHits >= maxPerKind) break
    const term = raw.trim()
    if (term.length < 3) continue
    const lowerTerm = term.toLowerCase()
    if (seenTerms.has(lowerTerm)) continue
    seenTerms.add(lowerTerm)

    const normTerm = normalizeForAudit(term)
    const isAscii = /^[a-z0-9 .'-]+$/.test(lowerTerm)
    const asciiRe = isAscii && lowerTerm.length < 6 ? new RegExp(`(?<![a-z])${escapeRegExp(lowerTerm)}(?![a-z])`) : null

    for (let i = 0; i < lines.length; i++) {
      const hit = asciiRe
        ? asciiRe.test(loweredLines[i])
        : loweredLines[i].includes(lowerTerm) || (normTerm.length >= 3 && normLines[i].includes(normTerm))
      if (hit) {
        details.push({
          kind: 'forbidden_term',
          matched: term,
          lineNumber: i + 1,
          linePreview: lines[i].trim().slice(0, 140),
        })
        termHits++
        break
      }
    }
  }

  const patternChecks: { kind: LeakDetail['kind']; re: RegExp }[] = [
    { kind: 'email', re: new RegExp(EMAIL_RE.source, EMAIL_RE.flags) },
    { kind: 'masked_account', re: new RegExp(MASKED_ACCT_RE.source, MASKED_ACCT_RE.flags) },
    { kind: 'long_digits', re: new RegExp(LONG_DIGITS_RE.source, LONG_DIGITS_RE.flags) },
    { kind: 'honorific_name', re: new RegExp(HONORIFIC_NAME_RE.source, HONORIFIC_NAME_RE.flags) },
  ]

  for (const { kind, re } of patternChecks) {
    let hits = 0
    for (let i = 0; i < lines.length && hits < maxPerKind; i++) {
      re.lastIndex = 0
      const m = re.exec(lines[i])
      if (m) {
        details.push({
          kind,
          matched: m[0],
          lineNumber: i + 1,
          linePreview: lines[i].trim().slice(0, 140),
        })
        hits++
      }
    }
  }

  return details
}

/**
 * Zero-leak audit: verifies no known personal name, sensitive term, real instrument alias,
 * masked account, 8+ digit number, email, or honorific name survived in the serialized output.
 * Never returns the matched secret value itself.
 */
export function auditSafeOutput(serialized: string, forbiddenTerms: string[]): string[] {
  const leaks: string[] = []
  const lowered = serialized.toLowerCase()
  const normalized = normalizeForAudit(serialized)

  const seenTerms = new Set<string>()
  for (const raw of forbiddenTerms) {
    const term = raw.trim()
    if (term.length < 3) continue
    const lowerTerm = term.toLowerCase()
    if (seenTerms.has(lowerTerm)) continue
    seenTerms.add(lowerTerm)

    const normTerm = normalizeForAudit(term)
    const isAscii = /^[a-z0-9 .'-]+$/.test(lowerTerm)
    let hit = false
    if (isAscii && lowerTerm.length < 6) {
      const re = new RegExp(`(?<![a-z])${escapeRegExp(lowerTerm)}(?![a-z])`)
      hit = re.test(lowered)
    } else {
      hit = lowered.includes(lowerTerm) || (normTerm.length >= 3 && normalized.includes(normTerm))
    }
    if (hit) {
      leaks.push(`forbidden term leaked (length=${term.length})`)
      if (leaks.length >= 10) break
    }
  }

  EMAIL_RE.lastIndex = 0
  if (EMAIL_RE.test(serialized)) leaks.push('email address pattern detected')
  EMAIL_RE.lastIndex = 0

  MASKED_ACCT_RE.lastIndex = 0
  if (MASKED_ACCT_RE.test(serialized)) leaks.push('masked account/card pattern detected')
  MASKED_ACCT_RE.lastIndex = 0

  LONG_DIGITS_RE.lastIndex = 0
  if (LONG_DIGITS_RE.test(serialized)) leaks.push('8+ digit number detected')
  LONG_DIGITS_RE.lastIndex = 0

  HONORIFIC_NAME_RE.lastIndex = 0
  if (HONORIFIC_NAME_RE.test(serialized)) leaks.push('honorific + name pattern detected')
  HONORIFIC_NAME_RE.lastIndex = 0

  return leaks
}

/** Simple RFC-4180 CSV parser/writer for `people_aliases.csv`. */
export function parseSimpleCsv(text: string): Record<string, string>[] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        cell += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r') {
      // ignore
    } else if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  if (rows.length < 2) return []
  const headers = rows[0].map((h) => h.trim())
  return rows
    .slice(1)
    .filter((r) => r.some((c) => c.trim() !== ''))
    .map((r) => Object.fromEntries(headers.map((h, idx) => [h, (r[idx] ?? '').trim()])))
}

function csvCell(v: string | number): string {
  const s = String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function formatPeopleAliasesCsv(rows: PersonAliasRow[]): string {
  const header = 'person_key,raw_name,count,role,target'
  const body = rows.map((r) =>
    [r.person_key, r.raw_name, r.count, r.role, r.target].map(csvCell).join(','),
  )
  return [header, ...body].join('\n') + '\n'
}
