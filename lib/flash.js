'use strict';

const { withoutAddresses } = require('./http-helpers');

function withFlash(req, url, message, kind) {
  if (req && req.session) req.session.flash = { message: withoutAddresses(message).slice(0, 600), kind: kind || 'success' };
  return url;
}

function takeFlash(req, res) {
  if (res && res.locals.flashTaken) return null;
  if (res) res.locals.flashTaken = true;
  const flash = req && req.session && req.session.flash;
  if (!flash) return null;
  delete req.session.flash;
  return { message: String(flash.message || ''), kind: flash.kind === 'error' || flash.kind === 'warn' ? flash.kind : 'success' };
}

function flashOnRender(req, res, next) {
  const render = res.render;
  res.render = function renderWithFlash(...args) {
    const flash = takeFlash(req, res);
    if (flash) res.locals.flash = flash;
    return render.apply(this, args);
  };
  next();
}

module.exports = { withFlash, takeFlash, flashOnRender };
