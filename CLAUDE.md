# Cloversky — notes for AI agents

Read [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) before changing code; the
domain vocabulary is in [CONTEXT.md](./CONTEXT.md).

## Use what exists; ask before building new UI infrastructure

Reuse in this order: an existing component in `src/components/` → a shadcn/ui
component (`src/components/ui/`, or add one with the shadcn CLI) → the library
primitive underneath it (`radix-ui`, `vaul`, `sonner`, `react-day-picker`).

If none of those fits and you would have to write it yourself — an overlay,
scroll lock, focus management, a gesture, a dropdown — or add a new
dependency, **stop and ask the user first**: say what exists, why it doesn't
fit, and what the new code will have to maintain. Details and the example
this came from: "UI building blocks" in docs/ARCHITECTURE.md.

## Privacy & AI boundaries

- **Never read personal files or secrets**: do not read `statements/raw/**`,
  `.env*`, `.git/sensitive-terms`, or any real statement PDF/CSV.
- **Never query production DB rows that contain real household data**: do not
  run `SELECT` queries against live Supabase tables/views (`accounts`, `cards`,
  `household_members`, `counterparties`, `transactions`, `installments`,
  `statement_files`, `v_*`) via Supabase MCP, CLI, or scripts. For schema/DB
  testing, use the local mock Supabase stack (`supabase/seed.sql`) instead.
- **Always use pseudonymous IDs when talking to the user about statements**:
  only read `statements/staging/safe_summary.json` and refer to accounts/cards
  by ID (`ACCT_1`, `CARD_1`, …) and counterparties by key (`P01`, `P02`, …).
  Real account/card aliases stay strictly on the user's machine in
  `statements/raw/instrument_map.json` and are resolved locally by
  `scripts/extract-safe.ts` and `scripts/import-local.ts`.

## Checks

`npm run typecheck && npm test && npm run lint`
