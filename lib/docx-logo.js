'use strict';

const path = require('path');
const { Worker } = require('node:worker_threads');
const JSZip = require('jszip');
const { contentOk } = require('./client-logo');

const MARKER = 'CSDOCXCOVERLOGOPLACEHOLDER';
const EMU_PER_PT = 12700;
const REL_ID = 'rIdCoverLogo';

function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.slice(12, 16).toString('ascii') !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const length = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + length;
  }
  return null;
}

const RASTER = Object.freeze({ maxWidth: 1200, maxHeight: 600, timeoutMs: 5000, maxBytes: 2 * 1024 * 1024 });
const LOCAL_REF = /^#[A-Za-z_][\w.:-]*$/;
const EMBEDDED_IMAGE = /^data:image\/(?:png|jpeg|gif);base64,[A-Za-z0-9+/=\s]*$/;

function selfContained(text) {
  if (/<!ENTITY|<\s*text[\s>]|<\s*textPath[\s>]/i.test(text)) return false;
  for (const m of text.matchAll(/(?:^|[\s"'])((?:[\w.-]+:)?href)\s*=\s*(["'])([\s\S]*?)\2/gi)) {
    const value = m[3].trim();
    if (!LOCAL_REF.test(value) && !EMBEDDED_IMAGE.test(value)) return false;
  }
  for (const m of text.matchAll(/url\s*\(\s*(["']?)\s*([^"')\s]*)/gi)) {
    if (!LOCAL_REF.test(m[2])) return false;
  }
  return true;
}

function rasterise(svg) {
  return new Promise(resolve => {
    let done = false;
    const finish = value => { if (!done) { done = true; resolve(value); } };
    let worker;
    try {
      worker = new Worker(path.join(__dirname, 'svg-raster-worker.js'), {
        workerData: { svg, maxWidth: RASTER.maxWidth, maxHeight: RASTER.maxHeight },
        resourceLimits: { maxOldGenerationSizeMb: 64 },
      });
    } catch (_) {
      return finish(null);
    }
    const timer = setTimeout(() => { finish(null); worker.terminate().catch(() => {}); }, RASTER.timeoutMs);
    worker.once('message', msg => {
      clearTimeout(timer);
      finish(msg && msg.ok ? { png: Buffer.from(msg.png), width: msg.width, height: msg.height } : null);
      worker.terminate().catch(() => {});
    });
    worker.once('error', () => { clearTimeout(timer); finish(null); });
    worker.once('exit', () => { clearTimeout(timer); finish(null); });
  });
}

async function svgPicture(bytes) {
  if (bytes.length > RASTER.maxBytes || !contentOk('image/svg+xml', bytes)) return null;
  const text = bytes.toString('utf8');
  if (!selfContained(text)) return null;
  const out = await rasterise(text);
  if (!out) return null;
  const size = pngSize(out.png);
  if (!size) return null;
  return { mime: 'image/png', ext: 'png', bytes: out.png, ...size };
}

async function fromDataUri(uri) {
  const m = /^data:(image\/(?:png|jpeg|svg\+xml));base64,([A-Za-z0-9+/=]+)$/.exec(String(uri || ''));
  if (!m) return null;
  const bytes = Buffer.from(m[2], 'base64');
  if (m[1] === 'image/svg+xml') return await svgPicture(bytes);
  const size = m[1] === 'image/png' ? pngSize(bytes) : jpegSize(bytes);
  if (!size || !size.width || !size.height) return null;
  return { mime: m[1], ext: m[1] === 'image/png' ? 'png' : 'jpeg', bytes, ...size };
}

function fit(picture, maxWidthPt, maxHeightPt) {
  const scale = Math.min(maxWidthPt / picture.width, maxHeightPt / picture.height);
  return { cx: Math.max(1, Math.round(picture.width * scale * EMU_PER_PT)), cy: Math.max(1, Math.round(picture.height * scale * EMU_PER_PT)) };
}

function drawingRun(picture, name, { maxWidthPt, maxHeightPt }) {
  const { cx, cy } = fit(picture, maxWidthPt, maxHeightPt);
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/>`
    + '<wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="9001" name="Client logo" descr="Client logo"/>'
    + '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
    + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>'
    + `<pic:nvPicPr><pic:cNvPr id="9001" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr>`
    + `<pic:blipFill><a:blip r:embed="${REL_ID}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
    + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>`
    + '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
}

const RUN_WITH_MARKER = new RegExp(`<w:r>(?:(?!</w:r>)[\\s\\S])*?${MARKER}(?:(?!</w:r>)[\\s\\S])*?</w:r>`, 'g');

async function embed(docx, picture, { maxWidthPt = 144, maxHeightPt = 64 } = {}) {
  const zip = await JSZip.loadAsync(docx);
  const docFile = zip.file('word/document.xml');
  const relsFile = zip.file('word/_rels/document.xml.rels');
  if (!docFile || !relsFile) return docx;
  const name = `cover-logo.${picture.ext}`;
  const xml = await docFile.async('string');
  if (!xml.includes(MARKER)) return docx;
  zip.file('word/document.xml', xml.replace(RUN_WITH_MARKER, () => drawingRun(picture, name, { maxWidthPt, maxHeightPt })).split(MARKER).join(''));
  zip.file(`word/media/${name}`, picture.bytes);
  const rels = await relsFile.async('string');
  zip.file('word/_rels/document.xml.rels', rels.replace('</Relationships>',
    `<Relationship Id="${REL_ID}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/></Relationships>`));
  const types = await zip.file('[Content_Types].xml').async('string');
  if (!new RegExp(`Extension="${picture.ext}"`).test(types)) {
    zip.file('[Content_Types].xml', types.replace('</Types>', `<Default Extension="${picture.ext}" ContentType="${picture.mime}"/></Types>`));
  }
  return await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

module.exports = { MARKER, RASTER, selfContained, svgPicture, fromDataUri, embed };
