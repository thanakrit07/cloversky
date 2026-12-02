-- From d09b4b2 on, a plan's Details (installments.note) are written as the
-- description of every period it posts, interest lines included, and editing
-- them rewrites the posted rows. Periods posted before that carry an empty
-- description, so a plan that already had a note shows it on new periods only.
-- This copies the note onto those older rows once.
--
-- Only rows whose description is still empty: anything typed into a period's
-- own Details stays. Soft-deleted rows and periods of deleted plans are
-- included, so history reads the same as the plan that made it (D15).
-- The match is on the source_key's plan id ("installment:<id>:<n>[:interest]")
-- and the household, never on the name.

update transactions t
   set description = btrim(i.note)
  from installments i
 where t.source = 'installment'
   and t.household_id = i.household_id
   and split_part(t.source_key, ':', 1) = 'installment'
   and split_part(t.source_key, ':', 2) = i.id::text
   and t.description = ''
   and i.note is not null
   and btrim(i.note) <> '';
