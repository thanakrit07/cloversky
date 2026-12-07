import type { Instrument } from '@/components/InstrumentSelect'
import type { TransactionKind } from './transactions'

// Carries what was already typed on the transaction form into a new
// Recurring Rule or Installment Plan when Rep/Inst turns the entry being
// made into one (D9, §7.2) — so "coffee" and "new phone on 10-month plan"
// diverge only where they must, not by retyping everything from scratch.
export interface EntryPrefill {
  name: string
  kind: TransactionKind
  categoryId: string | null
  amount: number
  ownerId: string | null
  from: Instrument
  date: string
  /** How many periods, when the plan's length is already known (a statement prints it). */
  periods?: number
  /** The card's interest line for one period, when a statement printed it. */
  periodInterest?: number
  /** Optional note carried from a linked/converted statement line. */
  note?: string
  /** % a month the card charges, when the statement's figures pin it down (a plan on the falling balance). */
  monthlyRate?: number
  /** Original purchase cash price before installment conversion (used to estimate bundled interest / EIR). */
  originalPrincipal?: number
  /** The statement line a plan is made from; stored as the plan's source_key so that line makes one plan only. */
  sourceKey?: string
  /** What the statement calls the purchase, without the period marker; later statements find the plan by it. */
  statementRef?: string
}
