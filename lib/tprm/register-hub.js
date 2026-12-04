'use strict';

async function extras(db, workspaceId) {
  const rows = await db.prepare(`SELECT t.id, ou.name AS owner_name,
      (SELECT r.residual_rating FROM tp_recommendations r JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
        WHERE r.workspace_id = t.workspace_id AND a.third_party_id = t.id AND r.status = 'issued' AND a.status <> 'cancelled'
        ORDER BY r.issued_at DESC, r.id DESC LIMIT 1) AS residual,
      (SELECT COUNT(*)::int FROM tp_findings f JOIN tp_assessments a ON a.workspace_id = f.workspace_id AND a.id = f.assessment_id
        WHERE f.workspace_id = t.workspace_id AND a.third_party_id = t.id AND a.status <> 'cancelled' AND f.status = 'open') AS open_findings,
      (SELECT lu.name FROM tp_assessments a JOIN users lu ON lu.id = a.lead_consultant_id
        WHERE a.workspace_id = t.workspace_id AND a.third_party_id = t.id AND a.status <> 'cancelled'
        ORDER BY CASE WHEN a.status = 'completed' THEN 1 ELSE 0 END, a.created_at DESC LIMIT 1) AS lead_name
    FROM tp_third_parties t LEFT JOIN users ou ON ou.id = t.client_owner_user_id WHERE t.workspace_id = ?`).all(workspaceId);
  return new Map(rows.map(r => [Number(r.id), r]));
}

module.exports = { extras };
