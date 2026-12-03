-- Executed by the transactional migrator after its verified observation preflight.
LOCK TABLE courses IN ACCESS EXCLUSIVE MODE;

DO $credit_preflight$
BEGIN
  IF current_setting('extra_float_digits') <> '1' THEN
    RAISE EXCEPTION 'P5_CREDIT_PROFILE_INCOMPATIBLE: shortest-precise output is required';
  END IF;
  IF EXISTS (SELECT 1 FROM courses WHERE credit_hours IS NULL OR NOT (credit_hours > 0 AND credit_hours <= 12)) THEN
    RAISE EXCEPTION 'P5_CREDIT_LEGACY_INVALID: owner reconciliation required';
  END IF;
  IF EXISTS (SELECT 1 FROM courses) AND to_regclass('pg_temp.studypilot_credit_profile') IS NULL THEN
    RAISE EXCEPTION 'P5_CREDIT_HISTORY_UNVERIFIED: run the verified observation preflight';
  END IF;
END
$credit_preflight$;

CREATE TEMP TABLE studypilot_credit_baseline ON COMMIT DROP AS
SELECT id, user_id, semester_label, course_name,
       credit_hours::text::double precision AS credit_hours, grade
FROM courses;

ALTER TABLE courses
ALTER COLUMN credit_hours TYPE DOUBLE PRECISION
USING credit_hours::text::double precision;

-- P5 preservation verification: compare both directions, including all identities,
-- ownership and non-credit fields; the primary key prevents duplicate identities.
DO $credit_preservation$
BEGIN
  IF (SELECT count(*) FROM courses) <> (SELECT count(*) FROM studypilot_credit_baseline)
     OR EXISTS (
       (SELECT id, user_id, semester_label, course_name, credit_hours, grade FROM courses
        EXCEPT ALL SELECT * FROM studypilot_credit_baseline)
       UNION ALL
       (SELECT * FROM studypilot_credit_baseline
        EXCEPT ALL SELECT id, user_id, semester_label, course_name, credit_hours, grade FROM courses)
     ) THEN
    RAISE EXCEPTION 'P5_CREDIT_PRESERVATION_FAILED: schema, records and ledger must roll back';
  END IF;
END
$credit_preservation$;

ALTER TABLE courses ADD CONSTRAINT courses_credit_hours_range
CHECK (credit_hours > 0 AND credit_hours <= 12);
