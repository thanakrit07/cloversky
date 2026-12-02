-- installments.is_cash_advance was only ever a switch on the plan form. Debt
-- ranking orders plans by annual_interest_rate (src/lib/finance/debt.ts), so a
-- cash advance already floats to the top by its rate; nothing read the flag.
-- The form drops the switch, and the column goes with it.
--
-- v_installments names its columns (0037), so it has to be rebuilt without
-- this one before the column can be dropped. Same list as 0037, less
-- is_cash_advance.

drop view if exists v_installments;
create view v_installments with (security_invoker = true) as
  select id, household_id, name, category_id, start_date, total_periods, monthly_amount, final_amount,
         card_id, account_id, annual_interest_rate, owner_id, note, status,
         created_at, updated_at, updated_by, deleted_at, source_key, split, period_interest,
         source_transaction_id
  from installments
  where deleted_at is null;

alter table installments drop column is_cash_advance;
