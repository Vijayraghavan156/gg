'use strict';

const access = require('./access');
const { TprmError } = require('./errors');

const SETTINGS_PERMISSION = 'tp.settings';
const LABEL = 'Only the lead or a manager confirms the criticality and issues the recommendation';
const FORBIDDEN = 'Only a manager can change who confirms the criticality and issues recommendations.';
const STALE = 'Someone else changed this setting after you opened the page. Nothing was saved: reload the page and try again.';

const str = value => (Array.isArray(value) ? String(value[0] ?? '') : value == null ? '' : String(value)).trim();

async function setting(db, firmId) {
  if (!firmId) return { enabled: false, rowVersion: 0 };
  const row = await db.prepare('SELECT lead_or_manager_decides, row_version FROM tp_firm_settings WHERE firm_id = ?').get(Number(firmId));
  return { enabled: !!(row && row.lead_or_manager_decides), rowVersion: row ? Number(row.row_version) : 0 };
}

function isManager(user) {
  return access.firmCan(user, SETTINGS_PERMISSION);
}

const ACTS = {
  tier: 'confirm the criticality',
  issue: 'issue this recommendation',
};

async function rule(db, actor, { leadId = null, leadName = null } = {}) {
  const user = actor.user;
  const restricted = (await setting(db, actor.ws && actor.ws.firm_id)).enabled;
  const lead = leadId == null ? null : Number(leadId);
  let name = leadName;
  if (restricted && lead && !name) {
    const row = await db.prepare('SELECT name, email FROM users WHERE id = ?').get(lead);
    name = row ? (row.name || row.email) : null;
  }
  const allowed = !restricted || isManager(user) || (!!lead && lead === Number(user.id));
  const message = act => (lead
    ? `Only the review lead${name ? `, ${name},` : ''} or a manager can ${ACTS[act]}.`
    : `No review lead is set for this assessment, so only a manager can ${ACTS[act]}.`);
  return { restricted, allowed, leadId: lead, leadName: name, message };
}

async function check(db, actor, people, act) {
  const r = await rule(db, actor, people);
  if (!r.allowed) throw new TprmError(403, r.message(act));
  return r;
}

async function set(db, user, input = {}) {
  if (!access.isFirmUser(user) || !user.firm_id || !isManager(user)) throw new TprmError(403, FORBIDDEN);
  const enabled = str(input.lead_or_manager_decides) === '1';
  return await db.transaction(async () => {
    await db.prepare('INSERT INTO tp_firm_settings (firm_id) VALUES (?) ON CONFLICT (firm_id) DO NOTHING').run(Number(user.firm_id));
    const row = await db.prepare('SELECT lead_or_manager_decides, row_version FROM tp_firm_settings WHERE firm_id = ? FOR UPDATE').get(Number(user.firm_id));
    const expected = Number(input.row_version);
    if (!(expected === Number(row.row_version) || (expected === 0 && Number(row.row_version) === 1))) throw new TprmError(409, STALE);
    if (!!row.lead_or_manager_decides === enabled) return { changed: false, enabled };
    await db.prepare(`UPDATE tp_firm_settings SET lead_or_manager_decides = ?, updated_by = ?, updated_at = now(), row_version = row_version + 1
      WHERE firm_id = ?`).run(enabled, user.id, Number(user.firm_id));
    return { changed: true, enabled };
  })();
}

module.exports = { SETTINGS_PERMISSION, LABEL, FORBIDDEN, setting, isManager, rule, check, set };
