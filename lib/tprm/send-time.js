'use strict';

const { workspaceTimeZone, normalizeTimeZone, ymdInZone } = require('../dates');

const DAY = 24 * 3600 * 1000;
const HOURS = Object.freeze(Array.from({ length: 24 }, (_, h) => h));

const hourLabel = h => `${h}:00`;
const ymdPlus = (ymd, n) => new Date(Date.parse(`${String(ymd).slice(0, 10)}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${String(b).slice(0, 10)}T00:00:00Z`) - Date.parse(`${String(a).slice(0, 10)}T00:00:00Z`)) / DAY);
const weekday = ymd => new Date(`${String(ymd).slice(0, 10)}T00:00:00Z`).getUTCDay();

function clean(v) {
  if (!v || typeof v !== 'object') return null;
  const hour = Number.isInteger(v.hour) && v.hour >= 0 && v.hour <= 23 ? v.hour : null;
  const workdays = v.workdays === true;
  return hour == null && !workdays ? null : { hour, workdays };
}

function fromForm(body, errors) {
  const raw = String((body && body.send_hour) == null ? '' : body.send_hour).trim();
  let hour = null;
  if (raw !== '' && raw !== 'due') {
    if (!/^\d{1,2}$/.test(raw) || Number(raw) > 23) errors.push('Send at: choose an hour of the day, or within the hour it falls due.');
    else hour = Number(raw);
  }
  const w = body && body.workdays;
  const workdays = w === '1' || w === 'on' || (Array.isArray(w) && w.includes('1'));
  return clean({ hour, workdays });
}

function zoneOfRow(row) {
  return workspaceTimeZone({ timezone: row && row.ws_tz }, { timezone: row && row.firm_tz });
}

function offset(ms, zone) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

function at(ymd, hour, zone) {
  const tz = normalizeTimeZone(zone);
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, hour || 0);
  let t = wall - offset(wall, tz);
  t = wall - offset(t, tz);
  return new Date(t);
}

function goDay(ymd, workdays) {
  if (!workdays) return String(ymd).slice(0, 10);
  const w = weekday(ymd);
  return w === 6 ? ymdPlus(ymd, 2) : w === 0 ? ymdPlus(ymd, 1) : String(ymd).slice(0, 10);
}

function earliest(sendAt, due, zone) {
  const s = clean(sendAt);
  const tz = normalizeTimeZone(zone);
  const isDay = typeof due === 'string';
  const day = isDay ? due.slice(0, 10) : ymdInZone(due, tz);
  const start = isDay ? at(day, 0, tz) : new Date(due);
  if (!s) return start;
  const go = goDay(day, s.workdays);
  if (go !== day) return at(go, s.hour == null ? 0 : s.hour, tz);
  if (s.hour == null) return start;
  const h = at(day, s.hour, tz);
  return h > start ? h : start;
}

function ready(sendAt, due, now, zone) {
  if (!clean(sendAt)) return true;
  return now.getTime() >= earliest(sendAt, due, zone).getTime();
}

function slack(sendAt) {
  const s = clean(sendAt);
  if (!s) return 0;
  return s.workdays ? 3 : 1;
}

function localToday(now, zone) {
  return ymdInZone(now, normalizeTimeZone(zone));
}

function text(sendAt) {
  const s = clean(sendAt);
  if (!s) return 'Within the hour it falls due';
  const when = s.hour == null ? 'Within the hour it falls due' : `At ${hourLabel(s.hour)} in the client's time zone, or later that day if it falls due after then`;
  return s.workdays ? `${when}, on working days only` : when;
}

function differences(sendAt) {
  const s = clean(sendAt);
  const out = [];
  if (!s) return out;
  if (s.hour != null) out.push(`Sent at ${hourLabel(s.hour)} in the client's time zone (standard: within the hour it falls due).`);
  if (s.workdays) out.push('Sent on working days only: one that falls on a Saturday or Sunday goes on the Monday.');
  return out;
}

module.exports = { HOURS, hourLabel, clean, fromForm, zoneOfRow, at, goDay, earliest, ready, slack, localToday, text, differences, ymdPlus, daysBetween, weekday };
