ALTER TABLE tp_client_decisions ADD COLUMN IF NOT EXISTS requested_changes text CHECK (requested_changes IS NULL OR length(requested_changes) <= 4000);

CREATE OR REPLACE FUNCTION tp_conditions_guard_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  ws bigint;
  rec_id bigint;
  rec_status text;
  content_changed boolean := true;
  tracking_changed boolean := false;
  amend_allowed boolean := false;
  latest record;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation', MESSAGE = 'tp_conditions: truncate rejected';
  END IF;
  IF TG_OP = 'DELETE' THEN
    ws := OLD.workspace_id; rec_id := OLD.recommendation_id;
    IF NOT EXISTS (SELECT 1 FROM workspaces WHERE id = ws) THEN
      RETURN OLD;
    END IF;
  ELSE
    ws := NEW.workspace_id; rec_id := NEW.recommendation_id;
    IF TG_OP = 'UPDATE' AND (NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.recommendation_id IS DISTINCT FROM OLD.recommendation_id) THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_conditions: a condition never moves to another recommendation';
    END IF;
    IF TG_OP = 'UPDATE' AND NOT EXISTS (SELECT 1 FROM workspaces WHERE id = ws) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.finding_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM tp_findings f JOIN tp_recommendations r ON r.workspace_id = f.workspace_id AND r.assessment_id = f.assessment_id
        WHERE f.workspace_id = NEW.workspace_id AND f.id = NEW.finding_id AND r.id = NEW.recommendation_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_conditions: a condition addresses a finding of the same assessment only';
  END IF;
  IF TG_OP = 'INSERT' AND (NEW.status <> 'open' OR NEW.verified_by IS NOT NULL OR NEW.waived_by IS NOT NULL)
    AND NOT tp_condition_carried_ok(NEW.workspace_id, NEW.recommendation_id, NEW.carried_from_condition_id, NEW.status, NEW.verified_by, NEW.verified_at, NEW.waived_by) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_conditions: a condition starts open';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    content_changed := ROW(NEW.position, NEW.description, NEW.owner, NEW.due_date, NEW.created_at, NEW.finding_id)
      IS DISTINCT FROM ROW(OLD.position, OLD.description, OLD.owner, OLD.due_date, OLD.created_at, OLD.finding_id);
    tracking_changed := ROW(NEW.status, NEW.verified_by, NEW.verified_at, NEW.waived_by, NEW.waived_at, NEW.waive_reason, NEW.waive_until)
      IS DISTINCT FROM ROW(OLD.status, OLD.verified_by, OLD.verified_at, OLD.waived_by, OLD.waived_at, OLD.waive_reason, OLD.waive_until);
  END IF;
  SELECT status INTO rec_status FROM tp_recommendations WHERE workspace_id = ws AND id = rec_id;
  amend_allowed := COALESCE(tp_condition_trackable(ws, rec_id) AND current_setting('tprm.allow_condition_amendment', true) = '1', false);
  IF content_changed AND rec_status IS NOT NULL AND rec_status NOT IN ('draft', 'changes_requested') AND NOT amend_allowed THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_conditions: conditions change only while their recommendation is a draft (' || rec_status || ')';
  END IF;
  IF tracking_changed THEN
    IF NOT tp_condition_trackable(ws, rec_id) THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_conditions: a condition is tracked only after the client decided on its recommendation with conditions';
    END IF;
    IF NOT (
         (OLD.status IN ('open', 'changes_requested') AND NEW.status IN ('proof_submitted', 'waived'))
      OR (OLD.status = 'proof_submitted' AND NEW.status IN ('verified', 'changes_requested'))
      OR (OLD.status = 'waived' AND OLD.waive_until IS NOT NULL AND NEW.status IN ('proof_submitted', 'waived'))) THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_conditions: ' || OLD.status || ' cannot become ' || NEW.status;
    END IF;
    SELECT p.id, p.submitted_by, p.review_status, p.reviewed_by INTO latest FROM tp_condition_proofs p
     WHERE p.workspace_id = ws AND p.condition_id = NEW.id ORDER BY p.id DESC LIMIT 1;
    IF NEW.status = 'proof_submitted' AND (latest.id IS NULL OR latest.review_status <> 'pending') THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_conditions: proof_submitted needs a submitted proof waiting for review';
    END IF;
    IF NEW.status IN ('verified', 'changes_requested')
       AND (latest.id IS NULL OR latest.review_status <> NEW.status) THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_conditions: the latest proof must be reviewed as ' || NEW.status;
    END IF;
    IF NEW.status = 'verified' AND (NEW.verified_by IS NOT DISTINCT FROM latest.submitted_by
       OR NEW.verified_by IS DISTINCT FROM latest.reviewed_by OR NOT tp_condition_firm_user(ws, NEW.verified_by, false)) THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_conditions: a condition is verified by a firm user who did not submit the proof';
    END IF;
    IF NEW.status = 'waived' AND NOT tp_condition_firm_user(ws, NEW.waived_by, true) THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_conditions: only a manager of the firm waives a condition';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$fn$;
