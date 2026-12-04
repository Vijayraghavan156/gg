CREATE OR REPLACE FUNCTION tp_vendor_requests_guard_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
DECLARE
  q_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM workspaces WHERE id = OLD.workspace_id) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_vendor_requests: a link is never deleted (it is revoked instead)';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active' OR NEW.last_opened_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_vendor_requests: a link starts active and unopened';
    END IF;
    SELECT status INTO q_status FROM tp_questionnaires WHERE workspace_id = NEW.workspace_id AND id = NEW.questionnaire_id;
    IF q_status IS NULL OR q_status = 'closed' OR NOT tp_questionnaire_open_ok(NEW.workspace_id, NEW.assessment_id, NEW.questionnaire_id) THEN
      RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
        MESSAGE = 'tp_vendor_requests: a link needs an open questionnaire on an assessment that is not frozen';
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(NEW.id, NEW.workspace_id, NEW.assessment_id, NEW.questionnaire_id, NEW.token_hash, NEW.recipient_name,
         NEW.recipient_email, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM ROW(OLD.id, OLD.workspace_id, OLD.assessment_id, OLD.questionnaire_id, OLD.token_hash, OLD.recipient_name,
         OLD.recipient_email, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_vendor_requests: the token and recipient of a link never change';
  END IF;
  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at
     AND NOT (OLD.status = 'active' AND NEW.status = 'active' AND OLD.expires_at > now()
              AND NEW.expires_at > OLD.expires_at AND NEW.expires_at <= now() + interval '90 days') THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_vendor_requests: the expiry of a link never changes, except to extend an open link to at most 90 days from now';
  END IF;
  IF OLD.status <> 'active' AND ROW(NEW.status, NEW.revoked_by, NEW.revoked_at, NEW.revoke_reason, NEW.last_opened_at)
     IS DISTINCT FROM ROW(OLD.status, OLD.revoked_by, OLD.revoked_at, OLD.revoke_reason, OLD.last_opened_at) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_vendor_requests: a ' || OLD.status || ' link cannot be changed';
  END IF;
  RETURN NEW;
END;
$fn$;
