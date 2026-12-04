DO $do$
DECLARE
  con_name text;
BEGIN
  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'tp_third_parties' AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE tp_third_parties DROP CONSTRAINT %I', con_name);
  END LOOP;
  ALTER TABLE tp_third_parties
    ADD CONSTRAINT tp_third_parties_status_check CHECK (status IN ('proposed', 'in_use', 'exiting', 'exited'));
END $do$;

ALTER TABLE tp_client_decisions ADD COLUMN IF NOT EXISTS planned_exit_date date;

CREATE OR REPLACE FUNCTION tp_condition_trackable(p_workspace_id bigint, p_recommendation_id bigint) RETURNS boolean
LANGUAGE sql STABLE
AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM tp_recommendations r
      JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
      JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id
      JOIN tp_client_decisions d ON d.workspace_id = r.workspace_id AND d.recommendation_id = r.id
     WHERE r.workspace_id = p_workspace_id AND r.id = p_recommendation_id
       AND r.status = 'issued'
       AND (d.outcome = 'approve_with_conditions'
         OR (d.outcome = 'reject' AND a.type = 'reassessment' AND t.status = 'exiting')))
$fn$;
