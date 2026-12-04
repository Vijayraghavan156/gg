'use strict';

const access = require('./access');
const events = require('./events');
const { TprmError } = require('./errors');

const ROLE_LABELS = Object.freeze({ owner: 'Owner' });

async function candidates(db, ws) {
  return await require('./assessments').leadCandidates(db, ws);
}

async function forThirdParty(db, workspaceId, thirdPartyId) {
  const row = await db.prepare(`SELECT t.team_owner_id, ou.name AS owner_name, ou.active AS owner_active
    FROM tp_third_parties t LEFT JOIN users ou ON ou.id = t.team_owner_id
    WHERE t.workspace_id = ? AND t.id = ?`).get(Number(workspaceId), Number(thirdPartyId));
  if (!row) return null;
  const person = (id, name, active) => (id ? { id: Number(id), name: name || 'Unknown', active: Number(active) === 1 } : null);
  return { owner: person(row.team_owner_id, row.owner_name, row.owner_active) };
}

async function defaultsFor(db, ws, thirdPartyId, fallbackLeadId) {
  const team = await forThirdParty(db, ws.id, thirdPartyId);
  const allowed = new Set((await candidates(db, ws)).map(c => Number(c.id)));
  const owner = team && team.owner;
  return { leadId: owner && owner.active && allowed.has(owner.id) ? owner.id : Number(fallbackLeadId) };
}

function pickId(raw, label, errors) {
  const s = raw == null ? '' : String(Array.isArray(raw) ? raw[0] : raw).trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1) { errors.push(`Choose the ${label} from the list.`); return null; }
  return n;
}

async function set(db, actor, thirdPartyId, input = {}) {
  if (!access.can(actor.user, actor.perms, 'tp.manage')) throw new TprmError(403, 'Your role does not allow changes to this third party.');
  const errors = [];
  const ownerId = pickId(input.team_owner_id, 'owner', errors);
  if (errors.length) throw new TprmError(400, errors.join(' '), { errors });
  return await db.transaction(async () => {
    const tp = await db.prepare(`SELECT id, team_owner_id, row_version FROM tp_third_parties
      WHERE workspace_id = ? AND id = ? FOR UPDATE`).get(actor.ws.id, Number(thirdPartyId) || 0);
    if (!tp) throw new TprmError(404, 'This third party does not exist, or it is not available to your account.');
    const allowed = new Set((await candidates(db, actor.ws)).map(c => Number(c.id)));
    const before = tp.team_owner_id == null ? null : Number(tp.team_owner_id);
    if (ownerId && ownerId !== before && !allowed.has(ownerId)) {
      const m = 'Choose the owner from the people at your firm who work on this client.';
      throw new TprmError(400, m, { errors: [m] });
    }
    if (before === ownerId) return { unchanged: true };
    await db.prepare(`UPDATE tp_third_parties SET team_owner_id = ?, updated_at = now(), row_version = row_version + 1
      WHERE workspace_id = ? AND id = ?`).run(ownerId, actor.ws.id, tp.id);
    await events.appendEvent(db, {
      workspaceId: actor.ws.id, thirdPartyId: tp.id, actorId: actor.user.id, action: 'third_party.team_changed',
      before: { team_owner_id: before }, after: { team_owner_id: ownerId },
    });
    return { changed: true };
  })();
}

module.exports = { ROLE_LABELS, candidates, forThirdParty, defaultsFor, set };
