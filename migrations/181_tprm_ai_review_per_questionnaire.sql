CREATE OR REPLACE FUNCTION tp_ai_reviews_guard_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  a_status text;
  q_kind text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM workspaces WHERE id = OLD.workspace_id) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_ai_reviews: an AI review is never deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('queued', 'not_configured') THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_ai_reviews: a review starts queued, or is recorded as not configured';
    END IF;
    SELECT status INTO a_status FROM tp_assessments WHERE workspace_id = NEW.workspace_id AND id = NEW.assessment_id;
    SELECT kind INTO q_kind FROM tp_questionnaires WHERE workspace_id = NEW.workspace_id AND id = NEW.questionnaire_id;
    IF a_status IS NULL OR (a_status NOT IN ('tier_confirmed', 'recommendation_draft')
       AND NOT (COALESCE(q_kind, '') = 'extra' AND a_status <> 'cancelled')) THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_ai_reviews: an AI review runs only while the tier is confirmed and the evidence is not frozen';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.id, NEW.workspace_id, NEW.assessment_id, NEW.questionnaire_id, NEW.run_trigger, NEW.requested_by, NEW.created_at)
     IS DISTINCT FROM ROW(OLD.id, OLD.workspace_id, OLD.assessment_id, OLD.questionnaire_id, OLD.run_trigger, OLD.requested_by, OLD.created_at) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_ai_reviews: what a review is about cannot change';
  END IF;
  IF OLD.status IN ('succeeded', 'failed', 'not_configured') THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_ai_reviews: a finished review cannot change';
  END IF;
  IF NOT ((OLD.status = 'queued' AND NEW.status IN ('queued', 'running', 'failed'))
       OR (OLD.status = 'running' AND NEW.status IN ('running', 'succeeded', 'failed'))) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_ai_reviews: a review moves queued -> running -> succeeded or failed';
  END IF;
  IF OLD.input_sha256 IS NOT NULL AND NEW.input_sha256 IS DISTINCT FROM OLD.input_sha256 THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_ai_reviews: the input hash is set once';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION tp_ai_reviews_limit_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  recent integer;
  primary_id bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'queued' AND NEW.override_reason IS NULL THEN
      SELECT id INTO primary_id FROM tp_questionnaires
       WHERE workspace_id = NEW.workspace_id AND assessment_id = NEW.assessment_id AND kind = 'primary';
      SELECT COUNT(*) INTO recent FROM tp_ai_reviews
       WHERE workspace_id = NEW.workspace_id AND assessment_id = NEW.assessment_id
         AND COALESCE(questionnaire_id, primary_id) IS NOT DISTINCT FROM COALESCE(NEW.questionnaire_id, primary_id)
         AND status <> 'not_configured' AND created_at > now() - interval '24 hours';
      IF recent >= 3 THEN
        RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
          MESSAGE = 'tp_ai_reviews: at most 3 runs per questionnaire in 24 hours, unless a manager gives a reason';
      END IF;
    END IF;
    IF NEW.served_model IS NOT NULL OR NEW.retry_input_sha256 IS NOT NULL OR NEW.refusal_category IS NOT NULL OR NEW.conclusions IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_ai_reviews: what a run sent and got back is recorded by the run';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.override_reason IS DISTINCT FROM OLD.override_reason THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_ai_reviews: the reason for running past the limit cannot change';
  END IF;
  IF OLD.retry_input_sha256 IS NOT NULL AND NEW.retry_input_sha256 IS DISTINCT FROM OLD.retry_input_sha256 THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_ai_reviews: the retry hash is set once';
  END IF;
  RETURN NEW;
END;
$fn$;
