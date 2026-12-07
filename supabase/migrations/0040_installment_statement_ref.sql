-- What the card statement calls a plan's purchase, kept apart from the plan's
-- name. Statements are matched to plans on this (with the card, the number of
-- periods and the dates), so the household can rename a plan freely without a
-- later statement failing to find it and importing its periods a second time.
--
-- Not unique: one shop can sell two things on the same card, each its own plan;
-- the dates tell them apart, as they already do.
--
-- Existing plans take their current name, which is how statements are matched
-- to them today. A plan renamed before this keeps the new name as its
-- reference; it can be corrected on the plan.

alter table installments add column statement_ref text;

update installments set statement_ref = name where statement_ref is null;

-- Same columns as 0038, statement_ref appended (create or replace may add
-- columns at the end, never drop or reorder them).
create or replace view v_installments with (security_invoker = true) as
  select id, household_id, name, category_id, start_date, total_periods, monthly_amount, final_amount,
         card_id, account_id, annual_interest_rate, owner_id, note, status,
         created_at, updated_at, updated_by, deleted_at, source_key, split, period_interest,
         source_transaction_id, statement_ref
  from installments
  where deleted_at is null;
