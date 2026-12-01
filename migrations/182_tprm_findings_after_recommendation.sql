ALTER TABLE tp_findings ADD COLUMN IF NOT EXISTS source_answer_id bigint;
ALTER TABLE tp_findings ADD COLUMN IF NOT EXISTS after_recommendation_id bigint;
ALTER TABLE tp_findings DROP CONSTRAINT IF EXISTS tp_findings_source_answer_fk;
ALTER TABLE tp_findings ADD CONSTRAINT tp_findings_source_answer_fk FOREIGN KEY (workspace_id, assessment_id, source_answer_id)
  REFERENCES tp_answers (workspace_id, assessment_id, id);
ALTER TABLE tp_findings DROP CONSTRAINT IF EXISTS tp_findings_after_recommendation_fk;
ALTER TABLE tp_findings ADD CONSTRAINT tp_findings_after_recommendation_fk FOREIGN KEY (workspace_id, assessment_id, after_recommendation_id)
  REFERENCES tp_recommendations (workspace_id, assessment_id, id);
ALTER TABLE tp_findings DROP CONSTRAINT IF EXISTS tp_findings_after_needs_answer;
ALTER TABLE tp_findings ADD CONSTRAINT tp_findings_after_needs_answer CHECK (after_recommendation_id IS NULL OR source_answer_id IS NOT NULL);

CREATE OR REPLACE FUNCTION tp_extra_answer(p_workspace_id bigint, p_assessment_id bigint, p_answer_id bigint) RETURNS boolean
LANGUAGE sql STABLE
AS $fn$
  SELECT p_answer_id IS NOT NULL AND EXISTS (SELECT 1 FROM tp_answers a
    JOIN tp_questionnaires q ON q.workspace_id = a.workspace_id AND q.id = a.questionnaire_id
    WHERE a.workspace_id = p_workspace_id AND a.assessment_id = p_assessment_id AND a.id = p_answer_id AND q.kind = 'extra')
$fn$;

CREATE OR REPLACE FUNCTION tp_findings_source_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND ROW(NEW.source_answer_id, NEW.after_recommendation_id) IS DISTINCT FROM ROW(OLD.source_answer_id, OLD.after_recommendation_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_findings: the answer a finding was raised from, and the recommendation it came after, never change';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.after_recommendation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tp_recommendations r
     WHERE r.workspace_id = NEW.workspace_id AND r.id = NEW.after_recommendation_id AND r.status = 'issued') THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_findings: a finding is found after the live issued recommendation only';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS tp_findings_source ON tp_findings;
CREATE TRIGGER tp_findings_source BEFORE INSERT OR UPDATE ON tp_findings FOR EACH ROW EXECUTE FUNCTION tp_findings_source_fn();

CREATE OR REPLACE FUNCTION tp_evidence_findings_freeze_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  ws bigint;
  aid bigint;
  st text;
  fid bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    ws := OLD.workspace_id; aid := OLD.assessment_id;
    IF NOT EXISTS (SELECT 1 FROM workspaces WHERE id = ws) THEN
      RETURN OLD;
    END IF;
  ELSE
    ws := NEW.workspace_id; aid := NEW.assessment_id;
  END IF;
  st := tp_assessment_status_of(ws, aid);
  IF TG_TABLE_NAME = 'tp_evidence' AND TG_OP = 'UPDATE' THEN
    IF st = 'cancelled' AND NEW.released_to_client AND NOT OLD.released_to_client THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_evidence: files of a cancelled assessment are not released to the client';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'tp_evidence' AND st IS DISTINCT FROM 'cancelled' THEN
    IF TG_OP = 'INSERT' AND NEW.source = 'vendor' AND tp_extra_vendor_file(ws, NEW.vendor_request_id) THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'DELETE' AND OLD.source = 'vendor' AND tp_extra_vendor_file(ws, OLD.vendor_request_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'tp_findings' AND st IS DISTINCT FROM 'cancelled' THEN
    IF TG_OP = 'INSERT' AND tp_extra_answer(ws, aid, (to_jsonb(NEW)->>'source_answer_id')::bigint) THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND tp_extra_answer(ws, aid, (to_jsonb(OLD)->>'source_answer_id')::bigint) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'tp_finding_evidence' AND st IS DISTINCT FROM 'cancelled' THEN
    fid := CASE WHEN TG_OP = 'DELETE' THEN (to_jsonb(OLD)->>'finding_id')::bigint ELSE (to_jsonb(NEW)->>'finding_id')::bigint END;
    IF EXISTS (SELECT 1 FROM tp_findings f WHERE f.workspace_id = ws AND f.id = fid AND tp_extra_answer(ws, aid, f.source_answer_id)) THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'tp_findings' AND TG_OP = 'UPDATE' AND st = 'completed' THEN
    IF to_jsonb(OLD)->>'status' = 'open' AND to_jsonb(NEW)->>'status' = 'closed'
      AND length(btrim(coalesce(to_jsonb(NEW)->>'close_reason', ''))) > 0
      AND (to_jsonb(NEW) - ARRAY['status', 'close_reason', 'closed_by', 'closed_at', 'updated_by', 'updated_at', 'row_version'])
        = (to_jsonb(OLD) - ARRAY['status', 'close_reason', 'closed_by', 'closed_at', 'updated_by', 'updated_at', 'row_version']) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF st IN ('recommendation_in_review', 'recommendation_issued', 'information_requested', 'completed', 'cancelled') THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = TG_TABLE_NAME || ': evidence and findings are frozen while the assessment is ' || st
        || ' (' || lower(TG_OP) || ' rejected)';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$fn$;
