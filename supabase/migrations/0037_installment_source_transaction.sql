-- Links an installment plan back to the original purchase transaction it was
-- converted from (when a full purchase is turned into an installment plan and
-- soft-deleted so it is not counted twice). Keeps the original shop name,
-- date and amount traceable from the plan even after the purchase is removed.

alter table installments
  add column source_transaction_id uuid references transactions(id) on delete set null;

create index idx_installments_source_transaction_id
  on installments (source_transaction_id)
  where source_transaction_id is not null;

create or replace view v_installments with (security_invoker = true) as
  select id, household_id, name, category_id, start_date, total_periods, monthly_amount, final_amount,
         card_id, account_id, annual_interest_rate, is_cash_advance, owner_id, note, status,
         created_at, updated_at, updated_by, deleted_at, source_key, split, period_interest,
         source_transaction_id
  from installments
  where deleted_at is null;
