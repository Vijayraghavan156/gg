ALTER TABLE tp_answers DROP CONSTRAINT IF EXISTS tp_answers_detail;
ALTER TABLE tp_answers ADD CONSTRAINT tp_answers_detail
  CHECK (submitted_at IS NULL OR response IS NULL OR response = ANY (ARRAY['yes', 'no', 'na']) OR length(btrim(COALESCE(detail, ''))) > 0);

CREATE OR REPLACE FUNCTION tp_answers_types_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  question jsonb;
  answer_type text;
  explain_on jsonb;
  has_detail boolean;
BEGIN
  IF NEW.response IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND ROW(NEW.response, NEW.detail, NEW.submitted_at) IS NOT DISTINCT FROM ROW(OLD.response, OLD.detail, OLD.submitted_at) THEN
    RETURN NEW;
  END IF;
  question := tp_q_question(NEW.workspace_id, NEW.questionnaire_id, NEW.question_id);
  answer_type := question->>'answer_type';
  has_detail := length(btrim(COALESCE(NEW.detail, ''))) > 0;
  IF answer_type IS NULL THEN
    IF NEW.response IN ('partial', 'no', 'na') AND NOT has_detail AND NEW.submitted_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'tp_answers_detail: ' || NEW.question_id || ' needs supporting detail for Partially, No and Not applicable';
    END IF;
    IF NEW.response IN ('text', 'value') THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_answers: ' || NEW.question_id || ' is answered Yes, Partially, No or Not applicable (this questionnaire''s bank has no written answers)';
    END IF;
  ELSIF answer_type = 'yes_no_na' THEN
    IF NEW.response NOT IN ('yes', 'no', 'na') THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_answers: ' || NEW.question_id || ' is answered Yes, No or Not applicable (no Partially on this question bank)';
    END IF;
  ELSIF answer_type = 'free_text' THEN
    IF NEW.response NOT IN ('text', 'na') THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_answers: ' || NEW.question_id || ' takes a written answer or Not applicable';
    END IF;
  ELSIF answer_type IN ('single_choice', 'multiple_choice', 'date', 'number', 'url', 'file') THEN
    IF NOT (NEW.response = 'value' OR (NEW.response = 'na' AND COALESCE((question->>'allow_na')::boolean, false))) THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_answers: ' || NEW.question_id || ' takes an answer of its own type' || CASE WHEN COALESCE((question->>'allow_na')::boolean, false) THEN ' or Not applicable' ELSE '' END;
    END IF;
  ELSE
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_answers: ' || NEW.question_id || ' has an unknown answer type in its question bank';
  END IF;
  IF answer_type IN ('yes_no_na', 'free_text') AND NEW.response <> 'text' THEN
    explain_on := CASE WHEN answer_type = 'free_text' THEN '["na"]'::jsonb
      WHEN jsonb_typeof(question->'explain_on') = 'array' THEN question->'explain_on' ELSE '["no", "na"]'::jsonb END;
    IF explain_on @> jsonb_build_array(NEW.response) AND NOT has_detail AND NEW.submitted_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation',
        MESSAGE = 'tp_answers_detail: ' || NEW.question_id || ' needs an explanation for this answer';
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;
