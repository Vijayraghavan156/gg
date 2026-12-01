'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { Resvg } = require('@resvg/resvg-js');

try {
  const options = { font: { loadSystemFonts: false }, background: 'rgba(0,0,0,0)' };
  const probe = new Resvg(workerData.svg, options);
  if (probe.imagesToResolve().length) throw new Error('external image');
  const scale = Math.min(workerData.maxWidth / probe.width, workerData.maxHeight / probe.height);
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('no size');
  const width = Math.max(1, Math.floor(probe.width * scale));
  const image = new Resvg(workerData.svg, { ...options, fitTo: { mode: 'width', value: width } }).render();
  if (image.width > workerData.maxWidth || image.height > workerData.maxHeight + 1) throw new Error('too large');
  parentPort.postMessage({ ok: true, png: image.asPng(), width: image.width, height: image.height });
} catch (err) {
  parentPort.postMessage({ ok: false });
}
