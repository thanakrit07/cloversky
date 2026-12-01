import { describe, expect, it } from 'vitest'
import {
  aliasSignature,
  allInstrumentAliases,
  amountBucket,
  auditSafeOutput,
  createSanitizer,
  deriveAliasAuditTerms,
  findOrAssignInstrumentId,
  findUnmatchedTransfers,
  formatPeopleAliasesCsv,
  isUnextractedTransferText,
  missingIntegersInRange,
  parseInstrumentMap,
  parseSimpleCsv,
  resolveInstrumentAlias,
  sanitizeDescription,
  syncPeopleAliases,
  type PersonAliasRow,
} from './safeExtract'

describe('aliasSignature & syncPeopleAliases', () => {
  it('auto-groups truncated English full names and honorific variants under one person_key', () => {
    const observed = new Map([
      ['mr. somchai jaidee', { rawName: 'Mr. SOMCHAI JAIDEE', count: 5 }],
      ['somchai jai', { rawName: 'SOMCHAI JAI', count: 3 }],
      ['นาย ทดสอบ ใจดี', { rawName: 'นาย ทดสอบ ใจดี', count: 4 }],
      ['ทดสอบ ใจดี', { rawName: 'ทดสอบ ใจดี', count: 2 }],
    ])
    const rows = syncPeopleAliases([], observed)
    const engKeys = new Set(rows.filter((r) => r.raw_name.includes('SOMCHAI')).map((r) => r.person_key))
    const thaiKeys = new Set(rows.filter((r) => r.raw_name.includes('ทดสอบ')).map((r) => r.person_key))
    expect(engKeys.size).toBe(1)
    expect(thaiKeys.size).toBe(1)
    expect([...engKeys][0]).not.toBe([...thaiKeys][0])
  })

  it('does not merge two unrelated people who only share a single-word first name', () => {
    const observed = new Map([
      ['somchai jaidee', { rawName: 'SOMCHAI JAIDEE', count: 4 }],
      ['somchai', { rawName: 'SOMCHAI', count: 2 }],
    ])
    const rows = syncPeopleAliases([], observed)
    expect(new Set(rows.map((r) => r.person_key)).size).toBe(2)
  })

  it('preserves user-merged Thai+English keys and propagates role/target across aliases', () => {
    const existing: PersonAliasRow[] = [
      { person_key: 'P01', raw_name: 'นาย ทดสอบ ใจดี', count: 4, role: 'own_account', target: 'ACCT_1' },
      { person_key: 'P01', raw_name: 'DEMO PERSON', count: 3, role: '', target: '' },
    ]
    const observed = new Map([
      ['นาย ทดสอบ ใจดี', { rawName: 'นาย ทดสอบ ใจดี', count: 10 }],
      ['demo person', { rawName: 'DEMO PERSON', count: 6 }],
    ])
    const rows = syncPeopleAliases(existing, observed)
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.person_key === 'P01')).toBe(true)
    expect(rows.every((r) => r.role === 'own_account' && r.target === 'ACCT_1')).toBe(true)
    expect(rows.find((r) => r.raw_name === 'DEMO PERSON')?.count).toBe(6)
  })

  it('keeps existing counts when partialRun is true', () => {
    const existing: PersonAliasRow[] = [
      { person_key: 'P01', raw_name: 'DEMO OLD', count: 7, role: '', target: '' },
    ]
    const observed = new Map([['demo new', { rawName: 'DEMO NEW', count: 2 }]])
    const rows = syncPeopleAliases(existing, observed, { partialRun: true })
    expect(rows.find((r) => r.raw_name === 'DEMO OLD')?.count).toBe(7)
    expect(rows.find((r) => r.raw_name === 'DEMO NEW')?.count).toBe(2)
  })

  it('strips Thai tone marks and คุณ/ดร. honorifics in aliasSignature', () => {
    expect(aliasSignature('นาย ใจดี์')).toBe(aliasSignature('ใจดี'))
    expect(aliasSignature('คุณ สมหญิง ใจดี')).toBe(aliasSignature('สมหญิง ใจดี'))
  })
})

describe('Instrument ID <-> Alias registry', () => {
  it('upgrades legacy alias-keyed map to ID-keyed map and resolves both ways', () => {
    const map = parseInstrumentMap({
      'Demo Bank Main': { id: 'ACCT_1', kind: 'account' },
      'Demo Card': { id: 'CARD_1', kind: 'card' },
    })
    expect(map['ACCT_1']).toEqual({ id: 'ACCT_1', kind: 'account', alias: 'Demo Bank Main' })
    expect(resolveInstrumentAlias(map, 'ACCT_1')).toBe('Demo Bank Main')
    expect(resolveInstrumentAlias(map, 'Demo Bank Main')).toBe('Demo Bank Main')
    expect(findOrAssignInstrumentId(map, 'Demo Bank Main', 'account', 'kbank')).toBe('ACCT_1')
    expect(map['ACCT_1'].layout).toBe('kbank')
    expect(findOrAssignInstrumentId(map, 'Demo Savings', 'account', 'kept')).toBe('ACCT_2')
    expect(allInstrumentAliases(map)).toEqual(['Demo Bank Main', 'Demo Card', 'Demo Savings'])
  })
})

describe('amountBucket & completeness verification (Approach #3)', () => {
  it('buckets amounts coarsely without exposing reversible figures', () => {
    expect(amountBucket(45)).toBe('<100')
    expect(amountBucket(419)).toBe('100-500')
    expect(amountBucket(1500)).toBe('500-2k')
    expect(amountBucket(8000)).toBe('2k-10k')
    expect(amountBucket(35000)).toBe('10k-50k')
    expect(amountBucket(120000)).toBe('50k+')
  })

  it('detects matched, missing-statement, and missing-line transfers on real numbers locally', () => {
    const windows = [
      {
        instrumentId: 'ACCT_1',
        periodStart: '2026-04-01',
        periodEnd: '2026-04-30',
        lines: [
          { date: '2026-04-05', amount: 1000, direction: 'debit' as const },
          { date: '2026-04-12', amount: 2500, direction: 'debit' as const },
          { date: '2026-04-20', amount: 3000, direction: 'debit' as const },
        ],
      },
      {
        instrumentId: 'CARD_1',
        periodStart: '2026-04-01',
        periodEnd: '2026-04-30',
        lines: [
          // Matches the 1,000 transfer within 1 day; the 2,500 transfer is genuinely missing!
          { date: '2026-04-06', amount: 1000, direction: 'credit' as const },
        ],
      },
    ]
    const transfers = [
      { fromId: 'ACCT_1', toId: 'CARD_1', sourceInstrumentId: 'ACCT_1', date: '2026-04-05', amount: 1000 },
      { fromId: 'ACCT_1', toId: 'CARD_1', sourceInstrumentId: 'ACCT_1', date: '2026-04-12', amount: 2500 },
      { fromId: 'ACCT_1', toId: 'CARD_2', sourceInstrumentId: 'ACCT_1', date: '2026-04-20', amount: 3000 },
    ]
    const unmatched = findUnmatchedTransfers(windows, transfers)
    expect(unmatched).toEqual([
      {
        month: '2026-04',
        from_id: 'ACCT_1',
        to_id: 'CARD_1',
        amount_bucket: '2k-10k',
        reason: 'counterpart_line_not_found',
        count: 1,
      },
      {
        month: '2026-04',
        from_id: 'ACCT_1',
        to_id: 'CARD_2',
        amount_bucket: '2k-10k',
        reason: 'counterpart_statement_missing',
        count: 1,
      },
    ])
  })

  it('finds missing periods in an installment range', () => {
    expect(missingIntegersInRange([1, 2, 4, 6])).toEqual([3, 5])
    expect(missingIntegersInRange([2, 3])).toEqual([])
  })
})

describe('sanitizeDescription & auditSafeOutput (Zero-Leak hardening)', () => {
  it('strips counterparty names, partial/unprefixed mentions, bank names, masked accounts, emails, and attached digit refs', () => {
    const out = sanitizeDescription(
      'โอนเงิน K PLUS โอนไป SCB X1234 DEMO PERSON REF9876543210 PP0812345678 test@example.com 4123-XXXX-XXXX-5678',
      {
        aliases: [{ rawName: 'นาย ทดสอบ ใจดี', personKey: 'P01' }, { rawName: 'DEMO PERSON', personKey: 'P02' }],
        extraRedactTerms: [],
        instrumentNames: ['Demo Bank'],
      },
    )
    expect(out).not.toContain('DEMO PERSON')
    expect(out).not.toContain('SCB')
    expect(out).not.toContain('K PLUS')
    expect(out).not.toContain('9876543210')
    expect(out).not.toContain('0812345678')
    expect(out).not.toContain('test@example.com')
    expect(out).not.toContain('4123-XXXX-XXXX-5678')
    expect(out).toContain('[P02]')
    expect(out).toContain('[BANK]')
  })

  it('redacts unprefixed or partial tokens of known counterparties while keeping normal merchant words', () => {
    const sanitize = createSanitizer({
      aliases: [{ rawName: 'นาย ธนกร ใจกว้าง', personKey: 'P01' }],
      extraRedactTerms: [],
      instrumentNames: [],
    })
    expect(sanitize('ชำระเงิน ธนกร ใจกว้าง')).toBe('ชำระเงิน [P01]')
    expect(sanitize('โอนให้ ธนกร')).toBe('โอนให้ [REDACTED]')
    // Merchant words like XBOX or ร้านนายอินทร์ must not be falsely mangled.
    expect(sanitize('XBOX GAME PASS')).toBe('XBOX GAME PASS')
    expect(sanitize('ร้านนายอินทร์')).toBe('ร้านนายอินทร์')
    expect(sanitize('คุณ สมหญิง ใจดี')).toBe('[PERSON]')
  })

  it('derives audit tokens from aliases while skipping masked-account-only Kept entries', () => {
    const { strippedAliases, nameTokens } = deriveAliasAuditTerms([
      { rawName: 'นาย สมชาย ใจดี', personKey: 'P01' },
      { rawName: 'KBANK 1xx-2-xxx45-6', personKey: 'P02' },
    ])
    expect(strippedAliases).toEqual([{ rawName: 'สมชาย ใจดี', personKey: 'P01' }])
    expect(nameTokens).toContain('สมชาย')
    expect(nameTokens).toContain('ใจดี')
  })

  it('flags forbidden terms (even with tone-mark/space differences), masked accounts, attached 8+ digits, and คุณ names without printing secrets', () => {
    const leaks1 = auditSafeOutput('{"text":"paid to Demo Secret Name"}', ['Demo Secret Name'])
    expect(leaks1.length).toBeGreaterThan(0)
    expect(leaks1.join(' ')).not.toContain('Demo Secret Name')

    const leaks2 = auditSafeOutput('{"text":"1xx-2-xxx45-6 REF9876543210 คุณ ทดสอบ"}', [])
    expect(leaks2).toContain('masked account/card pattern detected')
    expect(leaks2).toContain('8+ digit number detected')
    expect(leaks2).toContain('honorific + name pattern detected')

    expect(
      auditSafeOutput(
        '{"instruments_with_missing_months":[],"installments_with_missing_periods":[],"reason":"counterpart_statement_missing","text":"STARBUCKS COFFEE","month":"2026-08","bucket":"100-500"}',
        ['Demo Secret Name'],
      ),
    ).toEqual([])
    expect(auditSafeOutput('{"text":"MISS JANE DOE"}', [])).toContain('honorific + name pattern detected')
    expect(auditSafeOutput('{"text":"MR.JOHN DOE"}', [])).toContain('honorific + name pattern detected')
  })

  it('auditSafeOutputDetailed reports exact matched term and line snippet for local debugging', async () => {
    const { auditSafeOutputDetailed } = await import('./safeExtract')
    const sample = '{\n  "text": "paid to Demo Secret Name REF9876543210"\n}'
    const details = auditSafeOutputDetailed(sample, ['Demo Secret Name'])
    expect(details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'forbidden_term', matched: 'Demo Secret Name', lineNumber: 2 }),
        expect.objectContaining({ kind: 'long_digits', matched: '9876543210', lineNumber: 2 }),
      ]),
    )
  })

  it('detects unextracted bank transfer text so it never falls into merchants', () => {
    expect(isUnextractedTransferText('โอนเงิน PromptPay 081-xxx-1234')).toBe(true)
    expect(isUnextractedTransferText('STARBUCKS COFFEE BANGKOK')).toBe(false)
  })

  it('scrubs embedded decimal money amounts in descriptions (e.g. UOB IPP / FX amounts)', () => {
    const out = sanitizeDescription('IPP CONVERSION EFR 01/06 1,000.00 USD 1.00', {
      aliases: [],
      extraRedactTerms: [],
      instrumentNames: [],
    })
    expect(out).toBe('IPP CONVERSION EFR 01/06 [AMT] USD [AMT]')
  })
})

describe('CSV round-trip', () => {
  it('round-trips people_aliases.csv cleanly', () => {
    const rows: PersonAliasRow[] = [
      { person_key: 'P01', raw_name: 'DEMO, INC', count: 3, role: 'merchant', target: 'Food' },
    ]
    const csv = formatPeopleAliasesCsv(rows)
    const parsed = parseSimpleCsv(csv)
    expect(parsed[0]).toEqual({
      person_key: 'P01',
      raw_name: 'DEMO, INC',
      count: '3',
      role: 'merchant',
      target: 'Food',
    })
  })
})
