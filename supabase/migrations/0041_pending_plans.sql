-- An installment line from a statement that the app had no plan for when the
-- statement was applied. Such a line is never imported (the plan posts its
-- periods), so before this it vanished with the review. Kept here instead, with
-- everything the line said about the plan, until the household makes the plan
-- or dismisses it.
--
-- Not ledger data: a row is deleted outright once its plan is made or it is
-- dismissed, never soft-deleted.

create table pending_plans (
  id               uuid primary key default gen_random_uuid(),
  household_id     uuid not null references households(id) on delete cascade,
  -- The statement line's key: the same line saved twice (two applies, two
  -- phones) stays one row, and the plan made from it carries the same key
  -- as its own source_key.
  source_key       text not null,
  -- What the statement printed, for the list: the line's text, its date and
  -- the period it was.
  description      text not null,
  statement_date   date not null,
  amount           numeric(14,2) not null check (amount > 0),
  period_no        int not null check (period_no > 0),
  total_periods    int not null check (total_periods >= period_no),
  account_id       uuid references accounts(id) on delete cascade,
  card_id          uuid references cards(id) on delete cascade,
  -- The plan form's starting values (src/lib/entryPrefill.ts), as review
  -- worked them out: name, category, price, interest, rate, who bears it.
  prefill          jsonb not null check (jsonb_typeof(prefill) = 'object'),
  created_at       timestamptz not null default now(),
  constraint one_instrument check (num_nonnulls(account_id, card_id) = 1),
  unique (household_id, source_key)
);

alter table pending_plans enable row level security;
create policy member_all on pending_plans
  for all using (household_id = current_household_id())
  with check (household_id = current_household_id());
