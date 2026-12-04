ALTER TABLE tp_assessments DROP CONSTRAINT IF EXISTS tp_assessments_maker_checker;
ALTER TABLE tp_recommendations DROP CONSTRAINT IF EXISTS tp_recommendations_maker_checker;

CREATE OR REPLACE FUNCTION tp_recommendations_check_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  a record;
  n_conditions integer;
  n_incomplete integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT status, confirmed_at INTO a FROM tp_assessments
     WHERE workspace_id = NEW.workspace_id AND id = NEW.assessment_id;
    IF NOT FOUND OR a.confirmed_at IS NULL
       OR a.status NOT IN ('tier_confirmed', 'recommendation_draft', 'recommendation_in_review', 'recommendation_issued',
                           'information_requested') THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_recommendations: a recommendation needs an open assessment with a confirmed tier';
    END IF;
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_recommendations: a recommendation starts as a draft';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'withdrawn' THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_recommendations: a withdrawn recommendation cannot be changed';
  END IF;
  IF ROW(NEW.workspace_id, NEW.assessment_id, NEW.version, NEW.created_at)
     IS DISTINCT FROM ROW(OLD.workspace_id, OLD.assessment_id, OLD.version, OLD.created_at) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_recommendations: the assessment and version of a recommendation never change';
  END IF;
  IF NEW.author_id IS DISTINCT FROM OLD.author_id
     AND (OLD.status NOT IN ('draft', 'changes_requested', 'in_review')
          OR NEW.status NOT IN ('draft', 'changes_requested', 'in_review')) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_recommendations: the author changes only before issue (' || OLD.status || ' rejected)';
  END IF;
  IF OLD.status NOT IN ('draft', 'changes_requested')
     AND ROW(NEW.outcome, NEW.residual_rating, NEW.rationale, NEW.valid_until)
         IS DISTINCT FROM ROW(OLD.outcome, OLD.residual_rating, OLD.rationale, OLD.valid_until) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_recommendations: only a draft can be edited (' || OLD.status || ' rejected)';
  END IF;
  IF OLD.status = 'issued' THEN
    IF NEW.status <> 'withdrawn' OR NEW.superseded_by_id IS NULL
       OR ROW(NEW.submitted_at, NEW.reviewer_id, NEW.reviewed_at, NEW.review_comment, NEW.issued_at, NEW.withdrawn_by, NEW.withdraw_reason)
          IS DISTINCT FROM ROW(OLD.submitted_at, OLD.reviewer_id, OLD.reviewed_at, OLD.review_comment, OLD.issued_at, NULL::bigint, NULL::text) THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_recommendations: an issued recommendation is immutable';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM tp_recommendations r
       WHERE r.workspace_id = NEW.workspace_id AND r.id = NEW.superseded_by_id
         AND r.assessment_id = NEW.assessment_id AND r.version > NEW.version) THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_recommendations: an issued recommendation is only superseded by a later version of the same assessment';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'draft' AND NEW.status IN ('issued', 'withdrawn'))
    OR (OLD.status = 'changes_requested' AND NEW.status IN ('withdrawn', 'draft'))
    OR (OLD.status = 'in_review' AND NEW.status IN ('issued', 'withdrawn', 'draft'))) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_recommendations: ' || OLD.status || ' cannot become ' || NEW.status;
  END IF;

  IF NEW.status = 'issued' THEN
    SELECT count(*), count(*) FILTER (WHERE owner IS NULL OR due_date IS NULL)
      INTO n_conditions, n_incomplete
      FROM tp_conditions WHERE workspace_id = NEW.workspace_id AND recommendation_id = NEW.id;
    IF NEW.outcome = 'approve_with_conditions' AND n_conditions = 0 THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_recommendations: approve_with_conditions needs at least one condition';
    END IF;
    IF NEW.outcome <> 'approve_with_conditions' AND n_conditions > 0 THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_recommendations: only approve_with_conditions carries conditions';
    END IF;
    IF n_incomplete > 0 THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_recommendations: every condition needs an owner and a due date at issue';
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION tp_recommendations_issue_questionnaire_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM tp_questionnaires q
     WHERE q.workspace_id = NEW.workspace_id AND q.assessment_id = NEW.assessment_id AND q.kind = 'primary'
       AND q.status IN ('sent', 'in_progress', 'submitted', 'under_review')) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_recommendations: close the questionnaire review (or close the questionnaire as not returned) before the recommendation is issued';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS tp_recommendations_issue_questionnaire ON tp_recommendations;
CREATE TRIGGER tp_recommendations_issue_questionnaire BEFORE UPDATE OF status ON tp_recommendations
  FOR EACH ROW WHEN (NEW.status = 'issued' AND OLD.status IS DISTINCT FROM 'issued')
  EXECUTE FUNCTION tp_recommendations_issue_questionnaire_fn();

CREATE TEMP TABLE tp_185_tiers ON COMMIT DROP AS
  SELECT workspace_id, id, third_party_id, proposed_by, proposed_at, final_tier, lead_consultant_id
    FROM tp_assessments WHERE status = 'tier_proposed';

UPDATE tp_assessments a SET status = 'scoping', proposed_by = NULL, proposed_at = NULL,
    updated_at = now(), row_version = a.row_version + 1
  FROM tp_185_tiers t WHERE a.workspace_id = t.workspace_id AND a.id = t.id;

INSERT INTO tp_events (workspace_id, chain_type, chain_id, third_party_id, assessment_id, actor_user_id, action, before_state, after_state, prev_hash)
SELECT t.workspace_id, 'assessment', t.id, t.third_party_id, t.id, NULL, 'assessment.tier_returned_to_lead',
    jsonb_build_object('status', 'tier_proposed', 'proposed_by', t.proposed_by, 'proposed_at', t.proposed_at, 'final_tier', t.final_tier),
    jsonb_build_object('status', 'scoping', 'final_tier', t.final_tier, 'lead_consultant_id', t.lead_consultant_id),
    COALESCE((SELECT e.hash FROM tp_events e WHERE e.workspace_id = t.workspace_id AND e.chain_type = 'assessment' AND e.chain_id = t.id
      ORDER BY e.chain_seq DESC LIMIT 1), repeat('0', 64))
  FROM tp_185_tiers t ORDER BY t.workspace_id, t.id;

CREATE TEMP TABLE tp_185_recs ON COMMIT DROP AS
  SELECT r.workspace_id, r.id, r.assessment_id, r.version, r.status, r.author_id, r.reviewer_id, a.third_party_id, a.status AS assessment_status
    FROM tp_recommendations r JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
   WHERE r.status IN ('in_review', 'changes_requested');

UPDATE tp_recommendations r SET status = 'draft', submitted_at = NULL, updated_at = now(), row_version = r.row_version + 1
  FROM tp_185_recs x WHERE r.workspace_id = x.workspace_id AND r.id = x.id;

UPDATE tp_assessments a SET status = 'recommendation_draft', updated_at = now(), row_version = a.row_version + 1
  FROM tp_185_recs x WHERE a.workspace_id = x.workspace_id AND a.id = x.assessment_id AND a.status = 'recommendation_in_review';

INSERT INTO tp_events (workspace_id, chain_type, chain_id, third_party_id, assessment_id, actor_user_id, action, before_state, after_state, prev_hash)
SELECT x.workspace_id, 'assessment', x.assessment_id, x.third_party_id, x.assessment_id, NULL, 'recommendation.returned_to_draft',
    jsonb_build_object('recommendation_id', x.id, 'version', x.version, 'status', x.status, 'assessment_status', x.assessment_status),
    jsonb_build_object('recommendation_id', x.id, 'version', x.version, 'status', 'draft', 'author_id', x.author_id,
      'assessment_status', CASE WHEN x.assessment_status = 'recommendation_in_review' THEN 'recommendation_draft' ELSE x.assessment_status END),
    COALESCE((SELECT e.hash FROM tp_events e WHERE e.workspace_id = x.workspace_id AND e.chain_type = 'assessment' AND e.chain_id = x.assessment_id
      ORDER BY e.chain_seq DESC LIMIT 1), repeat('0', 64))
  FROM tp_185_recs x ORDER BY x.workspace_id, x.assessment_id;
