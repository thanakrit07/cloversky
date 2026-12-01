# A statement sets a period to what the card charged; the plan stays as it is

When a statement line belongs to a plan that already posted that period at
another amount, review offers it as a match: confirming sets the period's row,
and its interest row (0036), to what the card charged, and keeps each row's
Split in proportion. The plan row is not touched. The period keeps its date,
`source_key`, category and derived label; only `amount` and `posted_date` move,
because the statement is right about money and the day the card posted it (D25).
A plan that posts no interest row of its own takes the line's interest inside
the period, so the ledger still holds the card's total.

This amends D15, which said a period's amount is the plan's to decide. Plans
stay immutable and the entry form still refuses to edit a period's amount; the
only thing that changes one is a confirmed statement line.

## Why

Some cards' plan charges interest on the falling balance: principal and interest
differ every month. The plan model (§6.4) is flat — one `monthly_amount`, one
`period_interest` — so the plan disagreed with the card every month, and the
old advice, "delete the plan and make it again at the card's amounts", could
never make it agree. The ledger is meant to read line for line like the
statement (D11), and periods are already rows (ADR-0001), so correcting the row
is the smallest change that gets there.

## Considered Options

- **Model reducing-balance interest on the plan** (a rate and a method, the
  materialiser computing each period's split). Rejected for now: it needs a
  migration, the bank's rounding still drifts by satang, and it only replaces
  estimates that this correction fixes anyway once each statement arrives.
- **Keep warning.** Leaves the ledger and the card bill wrong every month.

## Consequences

Future periods stay the plan's estimates until their statement arrives, so Debt
and the card forecast are approximate for a reducing-balance plan. Re-importing
the same statement finds the period already at the card's amount and shows it
as imported. A share already settled blocks the Split from being rescaled, as
for any other amount edit.
