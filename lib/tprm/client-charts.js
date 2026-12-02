'use strict';

const CRITICALITY = Object.freeze(['critical', 'high', 'medium', 'low']);
const CRITICALITY_LABELS = Object.freeze({ critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', none: 'Not set' });
const COLOURS = Object.freeze({ critical: '#c62828', high: '#ef6c00', medium: '#f2b200', low: '#2e9d4e', none: '#b8bec5' });
const RANK = Object.freeze({ low: 1, medium: 2, high: 3, critical: 4 });
const zoneOf = (tier, remains) => { const v = (RANK[tier] || 0) + (RANK[remains] || 0); return v >= 6 ? 'act' : v >= 5 ? 'watch' : 'acceptable'; };
const ZONE_LABELS = Object.freeze({ acceptable: 'Acceptable', watch: 'Watch', act: 'Act' });
const ZONE_COLOURS = Object.freeze({ acceptable: '#e3efdc', watch: '#fde9c4', act: '#f7d4d1' });
const INK = '#1b1e22';
const GREY = '#6c7279';
const MID = '#4b5158';

const esc = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const n2 = v => Math.round(v * 100) / 100;

function donut(parts, { total = null, centre = '', sub = '', size = 200, label = '' } = {}) {
  const sum = total == null ? parts.reduce((s, p) => s + (Number(p.count) || 0), 0) : total;
  const r = 77;
  const c = 2 * Math.PI * r;
  let out = `<svg class="cv-chart" width="${size}" height="${size}" viewBox="0 0 200 200" role="img" aria-label="${esc(label || `${centre} ${sub}`)}">`;
  out += `<circle cx="100" cy="100" r="${r}" fill="none" stroke="#eceef0" stroke-width="30"/>`;
  let at = 0;
  if (sum > 0) {
    for (const p of parts) {
      const count = Number(p.count) || 0;
      if (!count) continue;
      const len = c * count / sum;
      const gap = parts.filter(x => Number(x.count) > 0).length > 1 ? Math.min(2, len / 2) : 0;
      out += `<circle cx="100" cy="100" r="${r}" fill="none" stroke="${esc(p.colour)}" stroke-width="30" stroke-dasharray="${n2(len - gap)} ${n2(c - len + gap)}" stroke-dashoffset="${n2(-at)}" transform="rotate(-90 100 100)"><title>${esc(p.label)}: ${count}</title></circle>`;
      at += len;
    }
  }
  out += `<text x="100" y="106" font-size="30" font-weight="600" fill="${INK}" text-anchor="middle">${esc(centre)}</text>`;
  if (sub) out += `<text x="100" y="128" font-size="12" fill="${GREY}" text-anchor="middle">${esc(sub)}</text>`;
  return out + '</svg>';
}

function hbars(rows, { labelWidth = 80, width = 400, barMax = 140, href = null, label = '' } = {}) {
  const max = Math.max(1, ...rows.map(r => Number(r.count) || 0));
  const h = rows.length * 30 + 6;
  let out = `<svg class="cv-chart" width="${width}" viewBox="0 0 ${width} ${h}" role="img" aria-label="${esc(label)}">`;
  rows.forEach((r, i) => {
    const y = 6 + i * 30;
    const count = Number(r.count) || 0;
    const w = count ? Math.max(4, Math.round(barMax * count / max)) : 0;
    let row = `<text x="${labelWidth - 10}" y="${y + 12}" font-size="13" fill="${MID}" text-anchor="end">${esc(r.label)}</text>`;
    row += count ? `<rect x="${labelWidth}" y="${y}" width="${w}" height="16" rx="3" fill="${esc(r.colour)}"/>` : `<rect x="${labelWidth}" y="${y}" width="2" height="16" fill="#c9ced3"/>`;
    row += `<text x="${labelWidth + (count ? w : 2) + 8}" y="${y + 12}" font-size="13" font-weight="500" fill="${count ? INK : GREY}">${count}</text>`;
    const link = r.href || (href ? href(r) : null);
    out += link ? `<a href="${esc(link)}" data-tprm-cv-bar="${esc(r.key || '')}"><title>${esc(r.label)}: ${count}</title>${row}</a>` : `<g><title>${esc(r.label)}: ${count}</title>${row}</g>`;
  });
  return out + '</svg>';
}

function riskMap(cells, { href = null } = {}) {
  const cw = 113;
  const ch = 81;
  const x0 = 77.5;
  const y0 = 41.5;
  const cols = ['low', 'medium', 'high', 'critical'];
  const rows = ['critical', 'high', 'medium', 'low'];
  const max = Math.max(1, ...Object.values(cells).map(c => c.count || 0));
  let out = '<svg class="cv-chart" width="540" viewBox="0 0 540 380" role="img" aria-label="Risk map: criticality down, risk that remains across">';
  out += `<text x="308" y="12" font-size="12" fill="${GREY}" text-anchor="middle">Risk that remains</text>`;
  cols.forEach((c, i) => { out += `<text x="${x0 + cw / 2 + i * 116}" y="32" font-size="12" fill="${MID}" text-anchor="middle">${CRITICALITY_LABELS[c]}</text>`; });
  out += `<text x="10" y="208" font-size="12" fill="${GREY}" text-anchor="middle" transform="rotate(-90 10 208)">Criticality</text>`;
  rows.forEach((tier, ri) => {
    const y = y0 + ri * 84;
    out += `<text x="66" y="${y + 45}" font-size="12" fill="${MID}" text-anchor="end">${CRITICALITY_LABELS[tier]}</text>`;
    cols.forEach((res, ci) => {
      const x = x0 + ci * 116;
      out += `<rect x="${x}" y="${y}" width="${cw}" height="${ch}" rx="4" fill="${ZONE_COLOURS[zoneOf(tier, res)]}"/>`;
    });
  });
  rows.forEach((tier, ri) => {
    cols.forEach((res, ci) => {
      const cell = cells[`${tier}:${res}`];
      if (!cell || !cell.count) return;
      const cx = x0 + ci * 116 + cw / 2;
      const cy = y0 + ri * 84 + ch / 2;
      const radius = Math.round(12 + 24 * Math.sqrt(cell.count / max));
      const names = cell.names.slice(0, 8).join(', ') + (cell.names.length > 8 ? `, and ${cell.names.length - 8} more` : '');
      const bubble = `<title>${esc(CRITICALITY_LABELS[tier])} criticality, ${esc(CRITICALITY_LABELS[res].toLowerCase())} risk that remains: ${esc(names)}</title><circle cx="${n2(cx)}" cy="${n2(cy)}" r="${radius}" fill="${INK}" opacity="0.85"/><text x="${n2(cx)}" y="${n2(cy + 5)}" font-size="14" font-weight="600" fill="#fff" text-anchor="middle">${cell.count}</text>`;
      const link = href ? href(tier, res) : null;
      out += link ? `<a href="${esc(link)}" data-tprm-cv-risk-cell="${tier}:${res}">${bubble}</a>` : `<g data-tprm-cv-risk-cell="${tier}:${res}">${bubble}</g>`;
    });
  });
  return out + '</svg>';
}

function riskScale(tier, remains, { width = 680, remainsLabel = 'Risk that remains', label = null } = {}) {
  const seg = (width - 20) / 4;
  const x0 = 10;
  const xs = k => x0 + seg * CRITICALITY.slice().reverse().indexOf(k) + seg / 2;
  let out = `<svg class="cv-chart" width="${width}" viewBox="0 0 ${width} 80" role="img" aria-label="${esc(label || `Criticality ${tier ? CRITICALITY_LABELS[tier] : 'not set'}, risk that remains ${remains ? CRITICALITY_LABELS[remains] : 'not rated yet'}`)}">`;
  ['low', 'medium', 'high', 'critical'].forEach((k, i) => {
    const light = { low: '#b9dfc3', medium: '#f2b200', high: '#ef6c00', critical: '#e8b4b4' }[k];
    out += `<rect x="${n2(x0 + i * seg + 1)}" y="22" width="${n2(seg - 2)}" height="12" rx="3" fill="${light}"/>`;
    out += `<text x="${n2(x0 + i * seg + seg / 2)}" y="52" font-size="12" fill="${MID}" text-anchor="middle">${CRITICALITY_LABELS[k]}</text>`;
  });
  if (tier && remains && tier !== remains) {
    const a = xs(tier);
    const b = xs(remains);
    out += `<line x1="${n2(a + (b < a ? -9 : 9))}" y1="28" x2="${n2(b + (b < a ? 20 : -20))}" y2="28" stroke="${INK}" stroke-width="2"/>`;
    out += b < a ? `<path d="M${n2(b + 11)} 28 l10 -5 v10 z" fill="${INK}"/>` : `<path d="M${n2(b - 11)} 28 l-10 -5 v10 z" fill="${INK}"/>`;
  }
  if (tier) {
    out += `<circle cx="${n2(xs(tier))}" cy="28" r="7" fill="#fff" stroke="${INK}" stroke-width="2"/>`;
    out += `<text x="${n2(xs(tier))}" y="12" font-size="12" fill="${MID}" text-anchor="middle">Criticality</text>`;
  }
  if (remains) {
    out += `<circle cx="${n2(xs(remains))}" cy="28" r="7" fill="${INK}" stroke="#fff" stroke-width="2"/>`;
    out += `<text x="${n2(xs(remains))}" y="70" font-size="12" font-weight="600" fill="${INK}" text-anchor="middle">${esc(remainsLabel)}</text>`;
  }
  return out + '</svg>';
}

function timeline(groups, { today, days = 90, width = 1040, monthLabel, maxLabels = 8 } = {}) {
  const start = Date.parse(`${today}T00:00:00Z`);
  const span = days * 86400000;
  const x0 = 20;
  const x1 = width - 20;
  const xOf = ymd => x0 + (x1 - x0) * Math.min(1, Math.max(0, (Date.parse(`${ymd}T00:00:00Z`) - start) / span));
  let out = `<svg class="cv-chart" width="${width}" viewBox="0 0 ${width} 150" role="img" aria-label="Dates in the next ${days} days">`;
  out += `<line x1="${x0}" x2="${x1}" y1="70" y2="70" stroke="#c9ced3" stroke-width="2"/>`;
  out += `<line x1="${x0}" x2="${x0}" y1="64" y2="76" stroke="#9aa1a8"/><text x="${x0}" y="94" font-size="12" fill="${GREY}" text-anchor="start">Today</text>`;
  const d = new Date(start);
  d.setUTCDate(1);
  for (let i = 1; i <= Math.ceil(days / 28) + 1; i += 1) {
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + i, 1)).toISOString().slice(0, 10);
    if (Date.parse(`${m}T00:00:00Z`) - start > span) break;
    const x = xOf(m);
    out += `<line x1="${n2(x)}" x2="${n2(x)}" y1="64" y2="76" stroke="#9aa1a8"/><text x="${n2(x)}" y="94" font-size="12" fill="${GREY}" text-anchor="middle">${esc(monthLabel ? monthLabel(m) : m)}</text>`;
  }
  const lastEnd = { up: -Infinity, down: -Infinity };
  let shown = 0;
  groups.forEach((g, i) => {
    const x = xOf(g.date);
    const labelW = Math.max(String(g.title).length, String(g.sub).length) * 6.6;
    let anchor = 'middle';
    let lx = x;
    if (x - labelW / 2 < x0) { anchor = 'start'; lx = x - 6; }
    if (x + labelW / 2 > x1) { anchor = 'end'; lx = x + 6; }
    const left = anchor === 'start' ? lx : anchor === 'end' ? lx - labelW : lx - labelW / 2;
    const first = i % 2 === 0 ? 'up' : 'down';
    const other = first === 'up' ? 'down' : 'up';
    const side = left > lastEnd[first] + 12 ? first : other;
    const labelled = shown < maxLabels && left > lastEnd[side] + 12;
    const dash = g.dashed ? '3 3' : '0';
    if (labelled) {
      out += side === 'up'
        ? `<line x1="${n2(x)}" x2="${n2(x)}" y1="34" y2="70" stroke="${esc(g.colour)}" stroke-dasharray="${dash}"/>`
        : `<line x1="${n2(x)}" x2="${n2(x)}" y1="70" y2="104" stroke="${esc(g.colour)}" stroke-dasharray="${dash}"/>`;
    }
    out += `<circle cx="${n2(x)}" cy="70" r="6" fill="${esc(g.colour)}" stroke="#fff" stroke-width="2"><title>${esc(`${g.title}: ${g.sub}`)}</title></circle>`;
    if (labelled) {
      const ty = side === 'up' ? 18 : 120;
      out += `<text x="${n2(lx)}" y="${ty}" font-size="12.5" font-weight="500" fill="${INK}" text-anchor="${anchor}">${esc(g.title)}</text>`;
      out += `<text x="${n2(lx)}" y="${ty + 15}" font-size="12" fill="${GREY}" text-anchor="${anchor}">${esc(g.sub)}</text>`;
      lastEnd[side] = left + labelW;
      shown += 1;
    }
  });
  return { svg: out + '</svg>', labelled: shown, total: groups.length };
}

function monthBars(months, types, { href = null, selected = null, width = 1110 } = {}) {
  const max = Math.max(1, ...months.map(m => m.total));
  const step = max <= 6 ? 2 : Math.ceil(max / 3);
  const top = Math.ceil(max / step) * step;
  const h = 210;
  const plotTop = 20;
  const plotBottom = 170;
  const x0 = 40;
  const colW = (width - x0) / months.length;
  const yOf = v => plotBottom - (plotBottom - plotTop) * v / top;
  let out = `<svg class="cv-chart" width="${width}" viewBox="0 0 ${width} ${h}" role="img" aria-label="Dates by month">`;
  for (let v = 0; v <= top; v += step) {
    out += `<line x1="${x0}" x2="${width}" y1="${n2(yOf(v))}" y2="${n2(yOf(v))}" stroke="#eceef0"/><text x="${x0 - 10}" y="${n2(yOf(v) + 4)}" font-size="11" fill="${GREY}" text-anchor="end">${v}</text>`;
  }
  months.forEach((m, i) => {
    const cx = x0 + colW * i + colW / 2;
    const bw = Math.min(76, colW * 0.5);
    let g = '';
    if (selected === m.key) g += `<rect x="${n2(cx - colW / 2 + 6)}" y="0" width="${n2(colW - 12)}" height="${h - 2}" rx="6" fill="#fff8f0"/>`;
    let y = plotBottom;
    for (const t of types) {
      const n = m.parts[t.key] || 0;
      if (!n) continue;
      const hh = (plotBottom - plotTop) * n / top;
      g += `<rect x="${n2(cx - bw / 2)}" y="${n2(y - hh + 1)}" width="${n2(bw)}" height="${n2(Math.max(1, hh - 2))}" rx="2" fill="${t.colour}"><title>${esc(`${m.label}: ${n} ${t.label.toLowerCase()}`)}</title></rect>`;
      y -= hh;
    }
    if (m.total) g += `<text x="${n2(cx)}" y="${n2(y - 6)}" font-size="12" font-weight="600" fill="${INK}" text-anchor="middle">${m.total}</text>`;
    g += `<text x="${n2(cx)}" y="${plotBottom + 22}" font-size="12" fill="${selected === m.key ? INK : MID}" font-weight="${selected === m.key ? 600 : 400}" text-anchor="middle">${esc(m.label)}</text>`;
    const link = href ? href(m) : null;
    out += link ? `<a href="${esc(link)}" data-tprm-cv-month="${esc(m.key)}"><title>${esc(`${m.label}: ${m.total}`)}</title><rect x="${n2(cx - colW / 2)}" y="0" width="${n2(colW)}" height="${h}" fill="transparent"/>${g}</a>` : g;
  });
  return out + '</svg>';
}

function segments(parts, { total = null } = {}) {
  const sum = total == null ? parts.reduce((s, p) => s + (Number(p.count) || 0), 0) : total;
  if (!sum) return '<div class="cv-seg cv-seg-empty"></div>';
  return '<div class="cv-seg">' + parts.filter(p => Number(p.count) > 0).map(p => {
    const pct = (100 * Number(p.count) / sum).toFixed(2);
    return `<span style="width:${pct}%;background:${esc(p.colour)}" title="${esc(`${p.label}: ${p.count}`)}"${p.ink ? ` class="cv-seg-ink"` : ''}>${p.text ? esc(p.text) : ''}</span>`;
  }).join('') + '</div>';
}

module.exports = {
  CRITICALITY, CRITICALITY_LABELS, COLOURS, zoneOf, ZONE_LABELS, ZONE_COLOURS,
  esc, donut, hbars, riskMap, riskScale, timeline, monthBars, segments,
};
