-- 90/10 point purchase allocation (owner decision, December 2026): 90% of a verified payment becomes purchased points,
-- 10% goes entirely to the Edir & Badge Account. The earlier 50/50 Reward / Edir split is cancelled.
-- The only schema change: the CHECK that forced the two shares to differ by at most 1 minor unit now also allows
-- reward_commission_minor = 0 (every new row). Existing rows are not touched and stay valid (history is kept).
-- Safe on an empty table and on one that already holds rows; nothing is dropped except that one constraint.
BEGIN;

DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'point_purchases'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%reward_commission_minor - edir_commission_minor%'
  LOOP
    EXECUTE format('ALTER TABLE point_purchases DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE point_purchases ADD CONSTRAINT point_purchases_commission_split_check
  CHECK (reward_commission_minor = 0 OR reward_commission_minor - edir_commission_minor IN (0, 1));

COMMIT;
