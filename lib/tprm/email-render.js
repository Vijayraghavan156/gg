'use strict';

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif";
const PARA = `margin:0 0 14px;font-size:14px;line-height:1.6;color:#1b1f24;font-family:${FONT};`;
const QUOTE = `margin:0 0 14px;padding-left:12px;border-left:2px solid #dcdad2;font-size:14px;line-height:1.6;color:#3a3d42;font-family:${FONT};`;
const LIST = `margin:0 0 14px;padding-left:20px;font-size:14px;line-height:1.6;color:#1b1f24;font-family:${FONT};`;
const LINK_STYLE = 'color:#1f3a5f;';
const SAFE_HREF = /^(https?:\/\/[^\s<>"'\\]+|mailto:[^\s<>"'@\\]+@[^\s<>"'\\]+)$/i;
const OWN_LINK = '{link}';
const NAMED_LINK = /^\{link:([a-z_]{1,30})\}$/;
const HTTPS_HREF = /^https:\/\/[^\s<>"'\\]+$/i;
const EMPTY = '\u0001';
const FIELD_RE = /^\{([a-z][a-z -]{0,40}?)(?:,\s*or\s*'([^'{}\n]{0,80})')?\}/i;

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const escText = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fieldKey = raw => String(raw || '').trim().toLowerCase().replace(/\s+/g, ' ');

function tokens(line) {
  const out = [];
  let buf = '';
  const flush = () => { if (buf) { out.push({ t: 'text', v: buf }); buf = ''; } };
  for (let i = 0; i < line.length;) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length && /[\\*[\]{}()-]/.test(line[i + 1])) { buf += line[i + 1]; i += 2; continue; }
    if (c === '{') {
      const m = FIELD_RE.exec(line.slice(i));
      if (m) { flush(); out.push({ t: 'field', v: fieldKey(m[1]), or: m[2] == null ? null : m[2], raw: m[0] }); i += m[0].length; continue; }
    }
    if (c === '[') {
      const m = /^\[([^\]\n]+)\]\(([^)\s]*)\)/.exec(line.slice(i));
      if (m) { flush(); out.push({ t: 'link', label: tokens(m[1]), href: m[2] }); i += m[0].length; continue; }
    }
    if (c === '*' && line[i + 1] === '*') {
      const end = line.indexOf('**', i + 2);
      if (end > i + 2) { flush(); out.push({ t: 'bold', kids: tokens(line.slice(i + 2, end)) }); i = end + 2; continue; }
    }
    if (c === '*' && line[i + 1] !== '*') {
      let end = -1;
      for (let j = i + 2; j < line.length; j += 1) {
        if (line[j] === '\\') { j += 1; continue; }
        if (line[j] === '*' && line[j - 1] !== '*' && line[j + 1] !== '*') { end = j; break; }
      }
      if (end > i + 1) { flush(); out.push({ t: 'italic', kids: tokens(line.slice(i + 1, end)) }); i = end + 1; continue; }
    }
    buf += c;
    i += 1;
  }
  flush();
  return out;
}

function lineTokens(line) {
  const out = [];
  let buf = '';
  for (let i = 0; i < line.length;) {
    if (line[i] === '{') {
      const m = FIELD_RE.exec(line.slice(i));
      if (m) { if (buf) out.push({ t: 'text', v: buf }); buf = ''; out.push({ t: 'field', v: fieldKey(m[1]), or: m[2] == null ? null : m[2], raw: m[0] }); i += m[0].length; continue; }
    }
    buf += line[i];
    i += 1;
  }
  if (buf) out.push({ t: 'text', v: buf });
  return out;
}

function chunks(src) {
  const text = String(src == null ? '' : src).replace(/\r\n?/g, '\n').trim();
  if (!text) return [];
  return text.split(/\n[ \t]*\n+/).map(b => b.replace(/^\n+|\n+$/g, '')).filter(b => b.trim()).map(b => {
    const lines = b.split('\n');
    if (lines.every(l => /^\s*- /.test(l))) return { type: 'list', items: lines.map(l => l.replace(/^\s*- /, '')) };
    return { type: 'para', lines };
  });
}

function walk(list, fn) {
  for (const tk of list) {
    fn(tk);
    if (tk.kids) walk(tk.kids, fn);
    if (tk.label) walk(tk.label, fn);
  }
}

function usedFields(src, line = false) {
  const out = [];
  const take = list => walk(list, tk => { if (tk.t === 'field') out.push(tk); });
  if (line) take(lineTokens(String(src || '')));
  else for (const b of chunks(src)) for (const l of (b.type === 'list' ? b.items : b.lines)) take(tokens(l));
  return out;
}

function usedLinks(src) {
  const out = [];
  for (const b of chunks(src)) for (const l of (b.type === 'list' ? b.items : b.lines)) walk(tokens(l), tk => { if (tk.t === 'link') out.push(tk); });
  return out;
}

function makeCtx(def, d, opts = {}) {
  return { def, d, fields: def.fields || {}, conds: def.conds || {}, empty: new Set(), copy: !!opts.copy };
}

function fieldValue(ctx, key) {
  const f = ctx.fields[key];
  if (!f) return null;
  const v = f.value(ctx.d);
  if (v == null || v === '') return { html: '', text: '', empty: true, joins: !!f.joins };
  if (typeof v === 'object') return { html: v.html, text: v.text, empty: !v.text, joins: !!f.joins };
  return { html: esc(v), text: String(v), empty: false, joins: !!f.joins };
}

function fieldHtml(ctx, tk) {
  const v = fieldValue(ctx, tk.v);
  if (!v) return escText(tk.raw);
  if (!v.empty) return v.html;
  if (tk.or != null) return escText(tk.or);
  ctx.empty.add(tk.v);
  return v.joins ? EMPTY : '';
}

function fieldText(ctx, tk) {
  const v = fieldValue(ctx, tk.v);
  if (!v) return tk.raw;
  if (!v.empty) return v.text;
  if (tk.or != null) return tk.or;
  ctx.empty.add(tk.v);
  return v.joins ? EMPTY : '';
}

const tidy = s => String(s).replace(/ ?\u0001 ?/g, (m) => (m.length === 3 ? ' ' : '')).replace(/\u0001/g, '');

function ownLink(ctx) {
  const u = ctx.d && ctx.d.url;
  return u && SAFE_HREF.test(String(u)) ? String(u) : '';
}

function namedLink(ctx, href) {
  const m = NAMED_LINK.exec(href);
  if (!m) return null;
  const u = ctx.d && ctx.d.links && ctx.d.links[m[1]];
  return u && SAFE_HREF.test(String(u)) ? String(u) : '';
}

function inlineHtml(ctx, list, inLink = false) {
  return list.map(tk => {
    if (tk.t === 'text') return escText(tk.v);
    if (tk.t === 'field') {
      if (inLink && tk.v === 'contact') return esc(fieldText(ctx, tk));
      return fieldHtml(ctx, tk);
    }
    if (tk.t === 'bold') return `<strong>${inlineHtml(ctx, tk.kids, inLink)}</strong>`;
    if (tk.t === 'italic') return `<em>${inlineHtml(ctx, tk.kids, inLink)}</em>`;
    if (tk.t === 'link') {
      const label = inlineHtml(ctx, tk.label, true);
      const named = namedLink(ctx, tk.href);
      const href = tk.href === OWN_LINK ? ownLink(ctx) : named != null ? named : tk.href;
      if (!href || !SAFE_HREF.test(href) || inLink) return label;
      return `<a href="${esc(href)}" style="${LINK_STYLE}">${label}</a>`;
    }
    return '';
  }).join('');
}

function inlineText(ctx, list) {
  return list.map(tk => {
    if (tk.t === 'text') return tk.v;
    if (tk.t === 'field') return fieldText(ctx, tk);
    if (tk.t === 'bold' || tk.t === 'italic') return inlineText(ctx, tk.kids);
    if (tk.t === 'link') return inlineText(ctx, tk.label);
    return '';
  }).join('');
}

function holds(ctx, key) {
  if (!key) return true;
  const c = ctx.conds[key];
  return !!(c && c.test(ctx.d));
}

function pick(ctx, variants) {
  const out = [];
  let shownInChain = false;
  for (const v of variants || []) {
    if (!v.otherwise) shownInChain = false;
    if (v.otherwise && shownInChain) continue;
    if (holds(ctx, v.when)) { out.push(v); shownInChain = true; }
  }
  return out;
}

function lineOut(ctx, variants) {
  const [v] = pick(ctx, variants);
  if (!v) return '';
  return tidy(lineTokens(String(v.text || '')).map(tk => (tk.t === 'field' ? fieldText(ctx, tk) : tk.v)).join(''));
}

function paraHtml(ctx, b) {
  const style = b.type === 'quote' ? QUOTE : PARA;
  const parts = chunks(b.text);
  if (!parts.length) return [];
  return parts.map(p => {
    if (p.type === 'list') return `<ul style="${LIST}">${p.items.map(i => `<li style="margin:0 0 6px;">${tidy(inlineHtml(ctx, tokens(i)))}</li>`).join('')}</ul>`;
    return `<p style="${style}">${tidy(p.lines.map(l => inlineHtml(ctx, tokens(l))).join('<br>'))}</p>`;
  });
}

function blockHtml(ctx, b, autos) {
  if (b.type === 'auto') {
    const a = autos[b.auto];
    if (!a) return [];
    const html = a.html(ctx.d);
    return (Array.isArray(html) ? html : [html]).filter(Boolean);
  }
  return paraHtml(ctx, b);
}

function smallPrintHtml(ctx, variants, notes) {
  const [v] = pick(ctx, variants);
  if (!v) return { html: '', note: null };
  const own = String(v.text || '').trim() ? tidy(chunks(v.text).map(p => (p.type === 'list' ? p.items : p.lines).map(l => inlineHtml(ctx, tokens(l))).join(' ')).join(' ')) : '';
  const note = v.note && notes[v.note] ? tidy(lineHtml(ctx, notes[v.note])) : '';
  return { html: [own, note].filter(Boolean).join(' '), note: v.note || null };
}

function lineHtml(ctx, src) {
  return tokens(String(src || '')).length ? inlineHtml(ctx, tokens(String(src || ''))) : '';
}

function render(def, wording, d, opts = {}) {
  const email = require('../email');
  const ctx = makeCtx(def, d, opts);
  const autos = def.autos || {};
  const w = wording;
  const subject = lineOut(ctx, w.subject);
  const headline = lineOut(ctx, w.heading);
  const body = [];
  let shownInChain = false;
  for (const b of w.blocks || []) {
    if (!b.otherwise) shownInChain = false;
    if (b.otherwise && shownInChain) continue;
    if (!holds(ctx, b.when)) continue;
    shownInChain = true;
    body.push(...blockHtml(ctx, b, autos));
  }
  if (Array.isArray(d.files) && d.files.length) body.push(...filesHtml(d.files, d.filesUntil));
  if (d.signature) body.push(...[require('./signatures').html(d.signature)].filter(Boolean));
  if (opts.copy && opts.copyNote) body.unshift(`<p style="${PARA}">${esc(opts.copyNote)}</p>`);
  const link = ownLink(ctx);
  const buttonText = w.buttonOn === false ? '' : lineOut(ctx, w.button);
  const small = smallPrintHtml(ctx, w.smallPrint, def.notes || {});
  let footnote = small.html;
  const lock = def.personalNote && (link || def.noteWithoutButton) && def.carriesPersonalLink && def.carriesPersonalLink(d) ? def.notes[def.personalNote(d)] : null;
  if (lock) {
    const noteHtml = tidy(lineHtml(ctx, lock));
    if (!footnote.includes(noteHtml)) footnote = footnote ? `${footnote} ${noteHtml}` : noteHtml;
  }
  const html = email.renderEmailLayout({
    headline, bodyHtml: body.join('\n'), ctaText: buttonText && link ? buttonText : null, ctaUrl: buttonText && link ? link : null,
    footnote: footnote || undefined, fromName: d.firmName || d.clientName, plain: w.letterhead === false,
  });
  return { subject, html, text: email.htmlToText(html), empty: [...ctx.empty] };
}

function filesHtml(files, until) {
  const items = files.filter(f => f && SAFE_HREF.test(String(f.url || ''))).map(f => `<li style="margin:0 0 6px;"><a href="${esc(f.url)}" style="${LINK_STYLE}">${esc(f.name)}</a>${f.size ? ` (${esc(f.size)})` : ''}</li>`);
  if (!items.length) return [];
  return [`<p style="${PARA}">${items.length === 1 ? 'A file comes with this email. Download it with the link below' : 'Files come with this email. Download them with the links below'}${until ? `, which work until ${esc(until)}` : ''}.</p>`, `<ul style="${LIST}">${items.join('')}</ul>`];
}

function problems(src, { fields, line = false, where, ownLinkAllowed = true, links = null, named = [] }) {
  const errors = [];
  const ok = new Set(Object.keys(fields || {}));
  const seen = new Set();
  for (const tk of usedFields(src, line)) {
    if (!ok.has(tk.v) && !seen.has(tk.v)) {
      seen.add(tk.v);
      errors.push(`${where}: ${tk.raw} is not something this email can fill in.`);
    }
  }
  if (!line) {
    for (const tk of usedLinks(src)) {
      if (tk.href === OWN_LINK) { if (!ownLinkAllowed) errors.push(`${where}: this email has no link of its own to insert.`); continue; }
      const nm = NAMED_LINK.exec(tk.href);
      if (nm && (named || []).includes(nm[1])) continue;
      if (links) {
        const m = NAMED_LINK.exec(tk.href);
        if (m && links.includes(m[1])) continue;
        if (m) errors.push(`${where}: the link "${tk.href}" is not one this email can fill in.`);
        else if (!HTTPS_HREF.test(tk.href)) errors.push(`${where}: the link "${tk.href || '(empty)'}" must be one from the list or a web address that starts with https://.`);
        continue;
      }
      if (!SAFE_HREF.test(tk.href)) errors.push(`${where}: the link "${tk.href || '(empty)'}" must start with https:// or http://, or be mailto: followed by an email address.`);
    }
  }
  return errors;
}

function editorHtml(src) {
  return chunks(src).map(b => {
    const plain = list => list.map(tk => {
      if (tk.t === 'text') return esc(tk.v);
      if (tk.t === 'field') return esc(tk.raw);
      if (tk.t === 'bold') return `<b>${plain(tk.kids)}</b>`;
      if (tk.t === 'italic') return `<i>${plain(tk.kids)}</i>`;
      if (tk.t === 'link') return (tk.href === OWN_LINK || NAMED_LINK.test(tk.href) || SAFE_HREF.test(tk.href)) ? `<a href="${esc(tk.href)}">${plain(tk.label)}</a>` : `[${plain(tk.label)}](${esc(tk.href)})`;
      return '';
    }).join('');
    if (b.type === 'list') return `<ul>${b.items.map(i => `<li>${plain(tokens(i))}</li>`).join('')}</ul>`;
    return `<p>${b.lines.map(l => plain(tokens(l))).join('<br>')}</p>`;
  }).join('');
}

module.exports = { FONT, PARA, QUOTE, LIST, SAFE_HREF, OWN_LINK, NAMED_LINK, HTTPS_HREF, esc, escText, tokens, lineTokens, chunks, usedFields, usedLinks, render, problems, editorHtml, fieldKey };
