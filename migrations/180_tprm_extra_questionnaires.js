'use strict';

const SCHEMA = `
ALTER TABLE tp_questionnaires ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'primary';
ALTER TABLE tp_questionnaires DROP CONSTRAINT IF EXISTS tp_questionnaires_kind_check;
ALTER TABLE tp_questionnaires ADD CONSTRAINT tp_questionnaires_kind_check CHECK (kind IN ('primary', 'extra'));
ALTER TABLE tp_questionnaires DROP CONSTRAINT IF EXISTS tp_questionnaires_one_per_assessment;
CREATE UNIQUE INDEX IF NOT EXISTS tp_questionnaires_one_primary ON tp_questionnaires (workspace_id, assessment_id) WHERE kind = 'primary';
CREATE INDEX IF NOT EXISTS idx_tp_questionnaires_assessment ON tp_questionnaires (workspace_id, assessment_id, id);

CREATE OR REPLACE FUNCTION tp_questionnaire_kind_stage_ok(p_workspace_id bigint, p_assessment_id bigint, p_kind text) RETURNS boolean
LANGUAGE sql STABLE
AS $fn$
  SELECT CASE WHEN p_kind = 'extra'
    THEN EXISTS (SELECT 1 FROM tp_assessments
      WHERE workspace_id = p_workspace_id AND id = p_assessment_id AND confirmed_at IS NOT NULL AND status <> 'cancelled')
    ELSE tp_questionnaire_stage_ok(p_workspace_id, p_assessment_id) END
$fn$;

CREATE OR REPLACE FUNCTION tp_questionnaire_open_ok(p_workspace_id bigint, p_assessment_id bigint, p_questionnaire_id bigint) RETURNS boolean
LANGUAGE sql STABLE
AS $fn$
  SELECT tp_questionnaire_kind_stage_ok(p_workspace_id, p_assessment_id,
    (SELECT kind FROM tp_questionnaires WHERE workspace_id = p_workspace_id AND id = p_questionnaire_id))
$fn$;

CREATE OR REPLACE FUNCTION tp_questionnaires_kind_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_questionnaires: whether a questionnaire is the main one or an added one never changes';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.kind = 'extra' AND (NEW.template IS NULL OR NEW.rulebooks <> '[]'::jsonb) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_questionnaires: an added questionnaire is one of the firm''s questionnaires, without rulebooks';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS tp_questionnaires_kind ON tp_questionnaires;
CREATE TRIGGER tp_questionnaires_kind BEFORE INSERT OR UPDATE ON tp_questionnaires
  FOR EACH ROW EXECUTE FUNCTION tp_questionnaires_kind_fn();

CREATE OR REPLACE FUNCTION tp_assessments_review_questionnaire_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM tp_questionnaires q
     WHERE q.workspace_id = NEW.workspace_id AND q.assessment_id = NEW.id AND q.kind = 'primary'
       AND q.status IN ('sent', 'in_progress', 'submitted', 'under_review')) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_assessments: close the questionnaire review (or close the questionnaire as not returned) before the recommendation is submitted for review';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION tp_assessments_complete_links_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM tp_vendor_requests r
     JOIN tp_questionnaires q ON q.workspace_id = r.workspace_id AND q.id = r.questionnaire_id
     WHERE r.workspace_id = NEW.workspace_id AND r.assessment_id = NEW.id AND r.status = 'active' AND q.kind = 'primary') THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_assessments: revoke the third party''s questionnaire link before completing the assessment';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION tp_exit_plan_required(p_workspace_id bigint, p_assessment_id bigint) RETURNS boolean
LANGUAGE sql STABLE
AS $fn$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM tp_questionnaires q WHERE q.workspace_id = p_workspace_id AND q.assessment_id = p_assessment_id AND q.kind = 'primary')
    THEN EXISTS (
      SELECT 1 FROM tp_questionnaires q CROSS JOIN LATERAL jsonb_array_elements(q.rulebooks) AS e
       WHERE q.workspace_id = p_workspace_id AND q.assessment_id = p_assessment_id AND q.kind = 'primary'
         AND jsonb_typeof(e) = 'object' AND COALESCE((e->>'exit_plan_required')::boolean, false))
    ELSE EXISTS (
      SELECT 1 FROM tp_client_rulebooks c JOIN tp_rulebooks r ON r.firm_id = c.firm_id AND r.id = c.rulebook_id
       WHERE c.workspace_id = p_workspace_id AND r.status = 'active' AND r.enabled AND r.exit_plan_required)
  END
$fn$;

CREATE OR REPLACE FUNCTION tp_extra_vendor_file(p_workspace_id bigint, p_request_id bigint) RETURNS boolean
LANGUAGE sql STABLE
AS $fn$
  SELECT p_request_id IS NOT NULL AND EXISTS (SELECT 1 FROM tp_vendor_requests r
    JOIN tp_questionnaires q ON q.workspace_id = r.workspace_id AND q.id = r.questionnaire_id
    WHERE r.workspace_id = p_workspace_id AND r.id = p_request_id AND q.kind = 'extra')
$fn$;

CREATE OR REPLACE FUNCTION tp_evidence_findings_freeze_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  ws bigint;
  aid bigint;
  st text;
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

CREATE OR REPLACE FUNCTION tp_vendor_file_of(p_workspace_id bigint, p_questionnaire_id bigint, p_evidence_id bigint) RETURNS boolean
LANGUAGE sql STABLE
AS $fn$
  SELECT p_evidence_id IS NULL OR EXISTS (SELECT 1 FROM tp_evidence e
    JOIN tp_vendor_requests r ON r.workspace_id = e.workspace_id AND r.id = e.vendor_request_id
    JOIN tp_questionnaires q ON q.workspace_id = e.workspace_id AND q.id = p_questionnaire_id AND q.assessment_id = r.assessment_id
    WHERE e.workspace_id = p_workspace_id AND e.id = p_evidence_id AND e.source = 'vendor')
$fn$;

ALTER TABLE tp_vendor_assignments ADD COLUMN IF NOT EXISTS questionnaire_id bigint;
UPDATE tp_vendor_assignments v SET questionnaire_id = q.id FROM tp_questionnaires q
  WHERE v.questionnaire_id IS NULL AND q.workspace_id = v.workspace_id AND q.assessment_id = v.assessment_id AND q.kind = 'primary';
ALTER TABLE tp_vendor_assignments DROP CONSTRAINT IF EXISTS tp_vendor_assignments_one;
CREATE UNIQUE INDEX IF NOT EXISTS tp_vendor_assignments_one_per_questionnaire
  ON tp_vendor_assignments (workspace_id, assessment_id, COALESCE(questionnaire_id, 0), section_title);

DROP INDEX IF EXISTS tp_ai_reviews_one_active;
CREATE UNIQUE INDEX IF NOT EXISTS tp_ai_reviews_one_active_per_questionnaire
  ON tp_ai_reviews (workspace_id, assessment_id, COALESCE(questionnaire_id, 0)) WHERE status IN ('queued', 'running');
`;

const STAGE_CALLS = Object.freeze([
  { fn: 'tp_questionnaires_guard_fn', count: 2, to: r => `tp_questionnaire_kind_stage_ok(${r}.workspace_id, ${r}.assessment_id, ${r}.kind)` },
  { fn: 'tp_vendor_requests_guard_fn', count: 1 },
  { fn: 'tp_answers_guard_fn', count: 3 },
  { fn: 'tp_clarifications_guard_fn', count: 2 },
  { fn: 'tp_assurance_reports_guard_fn', count: 4 },
]);

const CALL = /tp_questionnaire_stage_ok\((NEW|OLD|r)\.workspace_id, \1\.assessment_id\)/g;

async function up(db) {
  await db.exec(SCHEMA);
  for (const item of STAGE_CALLS) {
    const row = await db.prepare(`SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p
      WHERE p.proname = ? AND p.pronamespace = 'public'::regnamespace`).get(item.fn);
    if (!row) throw new Error(`${item.fn} is missing`);
    const found = (row.def.match(CALL) || []).length;
    if (found !== item.count) throw new Error(`${item.fn} has ${found} stage checks, expected ${item.count}`);
    const to = item.to || (r => `tp_questionnaire_open_ok(${r}.workspace_id, ${r}.assessment_id, ${r}.questionnaire_id)`);
    const def = row.def.replace(CALL, (m, r) => to(r));
    if (/tp_questionnaire_stage_ok\(/.test(def)) throw new Error(`${item.fn} still has a stage check`);
    await db.exec(def);
  }
}

module.exports = { up };
