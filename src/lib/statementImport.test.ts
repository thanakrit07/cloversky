import { describe, expect, it } from 'vitest'
import { applyCounterparties, buildStatementRows, NEEDS_PLAN, normalizeStatementText, unknownNames, type CounterpartyRule, type StatementContext } from './statementImport'

const ctx = (existing: StatementContext['existing'] = []): StatementContext => ({
  accounts: [{ id: 'acc-kbank', name: 'กสิกร' }],
  cards: [{ id: 'card-ktc', name: 'KTC' }],
  categories: [
    { id: 'cat-food', name: 'Food', kind: 'expense', archived: false, system: false },
    { id: 'cat-food-old', name: 'Food', kind: 'expense', archived: true, system: false },
    { id: 'cat-other', name: 'Other', kind: 'expense', archived: false, system: false },
    { id: 'cat-refund', name: 'Refund', kind: 'income', archived: false, system: false },
  ],
  existing,
})

const row = (o: Record<string, string> = {}) => ({
  Date: '05/09/2026',
  Kind: 'expense',
  Amount: '120.00',
  Category: 'Food',
  'Account or card': 'KTC',
  'To account or card': '',
  Description: 'CAFE AMAZON',
  Details: '',
  Owner: '',
  ...o,
})

describe('buildStatementRows', () => {
  it('gives the same line the same key, and a second identical line its own', () => {
    const a = buildStatementRows([row(), row()], ctx())
    const b = buildStatementRows([row()], ctx())
    expect(a[0].sourceKey).toBe(b[0].sourceKey)
    expect(a[1].sourceKey).not.toBe(a[0].sourceKey)
    expect(a.map((r) => r.status)).toEqual(['new', 'new'])
  })

  it('marks a line already in the database as imported, whatever file it came from', () => {
    const [first] = buildStatementRows([row()], ctx())
    const existing = [{ id: 't1', date: '2026-09-05', amount: 120, source: 'import' as const, source_key: first.sourceKey, from_account_id: null, from_card_id: 'card-ktc' }]
    expect(buildStatementRows([row()], ctx(existing))[0].status).toBe('imported')
  })

  it('suggests a hand-entered row on the same card, same amount, within three days — once', () => {
    const manual = { id: 'm1', date: '2026-09-03', amount: 120, source: 'manual' as const, source_key: null, from_account_id: null, from_card_id: 'card-ktc' }
    const rows = buildStatementRows([row(), row()], ctx([manual]))
    expect(rows[0]).toMatchObject({ status: 'match', matchId: 'm1' })
    expect(rows[1].status).toBe('new')
    const far = { ...manual, date: '2026-09-01' }
    expect(buildStatementRows([row()], ctx([far]))[0].status).toBe('new')
  })

  it('sends "Other" to review, and refuses what it can’t import', () => {
    const rows = buildStatementRows(
      [row({ Category: 'Other' }), row({ Amount: '-74.45' }), row({ Details: NEEDS_PLAN }), row({ 'Account or card': 'SCB' })],
      ctx(),
    )
    expect(rows.map((r) => r.status)).toEqual(['review', 'error', 'error', 'error'])
    expect(rows[2].issue).toContain('create the plan')
  })

  it('ignores archived categories of the same name and reads the posting date', () => {
    const [r] = buildStatementRows([row({ 'Posted date': '06/09/2026' })], ctx())
    expect(r).toMatchObject({ categoryId: 'cat-food', date: '2026-09-05', postedDate: '2026-09-06' })
  })

  it('keys a transfer by both ends and needs no category', () => {
    const [r] = buildStatementRows([row({ Kind: 'transfer', Category: '', 'Account or card': 'กสิกร', 'To account or card': 'KTC' })], ctx())
    expect(r).toMatchObject({ status: 'new', fromAccountId: 'acc-kbank', toCardId: 'card-ktc', categoryId: null })
    expect(r.sourceKey).toContain('acc-kbank>card-ktc')
  })
})

describe('a period a plan posted at another amount', () => {
  const period = (o: Partial<StatementContext['existing'][number]> = {}) => ({ id: 'p3', date: '2026-09-04', amount: 210, source: 'installment' as const, source_key: 'installment:plan-1:3', from_account_id: null, from_card_id: 'card-ktc', ...o })
  const interest = period({ id: 'p3i', amount: 20, source_key: 'installment:plan-1:3:interest' })
  const line = row({ Amount: '200.00', Category: 'Installments', Installment: '3/6', Interest: '26.13', Plan: 'plan-1' })

  it('is a match on the period row, carrying what its two rows become', () => {
    const [r] = buildStatementRows([line], ctx([period(), interest]))
    expect(r).toMatchObject({ status: 'match', matchId: 'p3', issue: null })
    expect(r.override).toEqual({ interestId: 'p3i', principal: 200, interest: 26.13, wasPrincipal: 210, wasInterest: 20 })
  })
  it('folds the interest into the period when the plan posts none of its own', () => {
    const [r] = buildStatementRows([line], ctx([period()]))
    expect(r.override).toEqual({ interestId: null, principal: 226.13, interest: 0, wasPrincipal: 210, wasInterest: 0 })
  })
  it('keeps the interest row when the line bundles it into one charge', () => {
    const [r] = buildStatementRows([{ ...line, Interest: '' }], ctx([period(), interest]))
    expect(r.override).toEqual({ interestId: 'p3i', principal: 180, interest: 20, wasPrincipal: 210, wasInterest: 20 })
  })
  it('is imported once the period already says what the card charged', () => {
    expect(buildStatementRows([line], ctx([period({ amount: 200 }), { ...interest, amount: 26.13 }]))[0].status).toBe('imported')
  })
  it('cannot be applied before the plan has posted that period', () => {
    expect(buildStatementRows([line], ctx())[0]).toMatchObject({ status: 'error', issue: expect.stringContaining('not posted') })
  })
})

describe('the file a line came from', () => {
  it('is read from the File column and empty for a CSV without one', () => {
    expect(buildStatementRows([row({ File: 'demo.pdf' })], ctx())[0].file).toBe('demo.pdf')
    expect(buildStatementRows([row()], ctx())[0].file).toBe('')
  })
})

describe('normalizeStatementText', () => {
  it('collapses whitespace, trims and lower-cases, the same as v_category_hints', () => {
    expect(normalizeStatementText('  DEMO  Cafe\tBANGKOK \n')).toBe('demo cafe bangkok')
    expect(normalizeStatementText('ร้าน   ทดสอบ')).toBe('ร้าน ทดสอบ')
  })
})

describe('line keys stay put when the app learns something', () => {
  it('keys a line by the statement it came from, so reclassifying it does not change the key', () => {
    const asExpense = buildStatementRows([row({ Statement: 'KTC' })], ctx())[0]
    const asRefunded = buildStatementRows([row({ Statement: 'KTC', Kind: 'income', Category: 'Refund' })], ctx())[0]
    expect(asExpense.sourceKey.split(':').slice(0, 3)).toEqual(asRefunded.sourceKey.split(':').slice(0, 3))
    // ...and a card payment recorded from a bank's side or the card's is one line of that card's statement
    const viaBank = buildStatementRows([row({ Statement: 'KTC', 'Account or card': 'กสิกร' })], ctx())[0]
    const viaCard = buildStatementRows([row({ Statement: 'KTC', 'Account or card': 'KTC' })], ctx())[0]
    expect(viaBank.sourceKey).toBe(viaCard.sourceKey)
  })

  it('keys a transfer by its two ends and day, so both statements describing it make one', () => {
    const fromBank = buildStatementRows([row({ Kind: 'transfer', Category: '', Statement: 'กสิกร', 'Account or card': 'กสิกร', 'To account or card': 'KTC', Note: 'โอนเงิน K PLUS ชำระ' })], ctx())[0]
    const fromCard = buildStatementRows([row({ Kind: 'transfer', Category: '', Statement: 'KTC', 'Account or card': 'กสิกร', 'To account or card': 'KTC', Note: 'Payment-KBANK Mobile' })], ctx())[0]
    expect(fromBank.sourceKey).toBe(fromCard.sourceKey)
  })
})

describe('applyCounterparties', () => {
  const memory = new Map<string, CounterpartyRule>([
    ['demo person a', { role: 'own_account', target: 'KTC' }],
    ['demo person b', { role: 'member', memberName: 'Demo Partner' }],
    ['demo shop', { role: 'merchant', category: 'Food' }],
  ])
  const rec = (over: Record<string, string>) => ({ Kind: 'expense', Category: 'Other', 'Account or card': 'กสิกร', 'To account or card': '', Owner: '', Counterparty: '', ...over })

  it('turns money sent to or received from the household\'s own account into a transfer', () => {
    const [out, inn] = applyCounterparties([rec({ Counterparty: 'DEMO  Person A' }), rec({ Kind: 'income', Counterparty: 'demo person a' })], memory)
    expect(out).toMatchObject({ Kind: 'transfer', Category: '', 'Account or card': 'กสิกร', 'To account or card': 'KTC' })
    expect(inn).toMatchObject({ Kind: 'transfer', 'Account or card': 'KTC', 'To account or card': 'กสิกร' })
  })

  it('sets who bears a family member\'s expense, and a merchant\'s category', () => {
    const [member, merchant, unknown] = applyCounterparties([rec({ Counterparty: 'Demo Person B' }), rec({ Counterparty: 'Demo Shop' }), rec({ Counterparty: 'Nobody Known' })], memory)
    expect(member.Owner).toBe('Demo Partner')
    expect(merchant.Category).toBe('Food')
    expect(unknown).toEqual(rec({ Counterparty: 'Nobody Known' }))
  })

  it('gives a shop\'s category to what is spent there, not to money coming back from it', () => {
    const [spent, back] = applyCounterparties([rec({ Counterparty: 'Demo Shop' }), rec({ Kind: 'income', Category: 'Other', Counterparty: 'Demo Shop' })], memory)
    expect(spent.Category).toBe('Food')
    expect(back.Category).toBe('Other')
  })

  it('keeps the same rows in the same order, and leaves transfers alone', () => {
    const input = [rec({ Kind: 'transfer', Counterparty: 'demo person a' }), rec({ Counterparty: '' })]
    expect(applyCounterparties(input, memory)).toEqual(input)
  })
})

describe('unknownNames', () => {
  const line = (counterparty: string, amount: number, status: 'new' | 'imported' | 'review' = 'new') => ({ counterparty, amount, status })
  const rows = [line('Demo Person A', 100), line('demo  person a', 50), line('Demo Person B', 900), line('Demo Person C', 10), line('Demo Person C', 10), line('', 5), line('Demo Person D', 1, 'imported')]

  it('lists each name once with its lines and total, the commonest first', () => {
    expect(unknownNames(rows, new Map()).map((u) => [u.name, u.count, u.total])).toEqual([
      ['Demo Person A', 2, 150],
      ['Demo Person C', 2, 20],
      ['Demo Person B', 1, 900],
    ])
  })

  it('leaves out names already answered, lines without a name, and lines already imported', () => {
    const known = new Map([['demo person b', {}]])
    expect(unknownNames(rows, known).map((u) => u.name)).toEqual(['Demo Person A', 'Demo Person C'])
  })
})

describe('review screen helpers', () => {
  it('summarises per-file totals and net charges (expense + installments - income)', async () => {
    const { summarizeStatementFiles } = await import('./statementImport')
    const map = summarizeStatementFiles([
      { file: 'nov.pdf', kind: 'expense', amount: 1000, needsPlan: false, periodInterest: null, status: 'new' },
      { file: 'nov.pdf', kind: 'expense', amount: 500, needsPlan: true, periodInterest: 25, status: 'error' },
      { file: 'nov.pdf', kind: 'income', amount: 100, needsPlan: false, periodInterest: null, status: 'new' },
      { file: 'nov.pdf', kind: 'transfer', amount: 2000, needsPlan: false, periodInterest: null, status: 'new' },
    ])
    expect(map.get('nov.pdf')).toEqual({
      count: 4,
      expense: 1000,
      installment: 525,
      income: 100,
      transfer: 2000,
      netCharges: 1425,
      reviewCount: 0,
    })
  })

  it('expands a single category change to all editable rows with the same normalised description', async () => {
    const { linesMatchingDescription } = await import('./statementImport')
    const rows = [
      { line: 2, kind: 'expense' as const, description: 'PATREON* MEMBERSHIP' },
      { line: 5, kind: 'expense' as const, description: 'patreon*  membership ' },
      { line: 8, kind: 'income' as const, description: 'PATREON* MEMBERSHIP' },
      { line: 9, kind: 'expense' as const, description: 'OTHER SHOP' },
    ]
    expect(linesMatchingDescription(rows, 2, () => true)).toEqual([2, 5])
  })

  it('offers, rather than changes, the other lines with the same name, leaving out those already in the category', async () => {
    const { sameNameLinesToOffer } = await import('./statementImport')
    const rows = [
      { line: 2, kind: 'expense' as const, description: 'DEMO.COM/BILL', categoryId: 'c-sub' },
      { line: 5, kind: 'expense' as const, description: 'demo.com/bill', categoryId: 'c-other' },
      { line: 6, kind: 'expense' as const, description: 'DEMO.COM/BILL', categoryId: 'c-cloud' },
      { line: 9, kind: 'expense' as const, description: 'OTHER SHOP', categoryId: 'c-other' },
    ]
    const offer = (categoryId: string) => sameNameLinesToOffer(rows, 2, categoryId, (r) => r.categoryId, () => true)
    expect(offer('c-cloud')).toEqual([5])
    expect(offer('c-games')).toEqual([5, 6])
  })

  it('applies a JSON category map only to valid live categories matching the row kind', async () => {
    const { applyCategoryMapJson } = await import('./statementImport')
    const cats = [
      { id: 'c-sub', name: 'Subscriptions', kind: 'expense' as const, archived: false, system: false },
      { id: 'c-tr', name: 'Transport', kind: 'expense' as const, archived: false, system: false },
    ]
    const rows = [
      { line: 2, kind: 'expense' as const, description: 'Patreon* Membership', status: 'review' as const },
      { line: 3, kind: 'expense' as const, description: 'B-QUIK', status: 'review' as const },
      { line: 4, kind: 'expense' as const, description: 'UNKNOWN', status: 'review' as const },
    ]
    const updates = applyCategoryMapJson(
      rows,
      { 'expense:patreon* membership': 'Subscriptions', 'b-quik': 'Transport', unknown: 'NonExistent' },
      cats,
      () => true,
    )
    expect(updates).toEqual([
      [2, 'c-sub'],
      [3, 'c-tr'],
    ])
  })
})

describe('statementInsertRows', () => {
  it('saves a typed name as the Name, keeping the statement text and its key', async () => {
    const { statementInsertRows } = await import('./statementImport')
    const [line] = buildStatementRows([row({ Description: 'DEMO.COM/BILL' })], ctx())
    const opts = { categoryKindOf: () => 'expense' as const, whoOf: () => 'member-1' }
    const [named] = statementInsertRows('hh-1', [{ ...line, name: '  Cloud storage ' }], opts)
    const [plain] = statementInsertRows('hh-1', [line], opts)
    expect(named).toMatchObject({ note: 'Cloud storage', description: 'DEMO.COM/BILL' })
    expect(plain.note).toBeNull()
    // The key the next import checks against does not move with the name.
    expect(named.source_key).toBe(plain.source_key)
  })

  it('adds nothing for a line matched to a row already in the ledger', async () => {
    const { statementInsertRows } = await import('./statementImport')
    const [line] = buildStatementRows([row()], ctx())
    expect(statementInsertRows('hh-1', [{ ...line, matchId: 'tx-1', name: 'Coffee' }], { categoryKindOf: () => 'expense', whoOf: () => 'member-1' })).toEqual([])
  })
})
