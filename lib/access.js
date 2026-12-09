'use strict';
// Who gets the full forecast. Pro subscribers (proved by a pass the server signs after checking
// Apple's receipt), test phones on the comp list, and everyone's first flight. Everyone else gets
// the overall rating and how many bumpy patches there are; the details are never sent to them.
const crypto = require('crypto');

const devOk = (d) => typeof d === 'string' && /^[A-Za-z0-9-]{16,64}$/.test(d);

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function createAccess({ mode = 'app', secret, compDevices = [], store, now = () => Date.now() } = {}) {
  const key = secret || crypto.randomBytes(32).toString('hex'); // without PRO_SECRET, passes reset on restart (the app asks again)
  const sign = (s) => crypto.createHmac('sha256', key).update(s).digest('base64url');

  function issuePass(device, until) {
    const body = Buffer.from(JSON.stringify({ d: device, u: until })).toString('base64url');
    return `${body}.${sign(body)}`;
  }

  function passUntil(token, device) {
    if (typeof token !== 'string') return 0;
    const [body, mac] = token.split('.');
    if (!body || !mac) return 0;
    const want = Buffer.from(sign(body)), got = Buffer.from(mac);
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return 0;
    try {
      const { d, u } = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return d === device && Number(u) > now() ? Number(u) : 0;
    } catch { return 0; }
  }

  /**
   * level: 'full' (no paywall here), 'pro', 'free' (this is the device's free flight), or 'locked'.
   * freeKey names the flight; '*' means "any free flight already started" (for the extras around it).
   * consume() records the free flight; call it only once the answer worked, so a typo doesn't use it up.
   */
  async function check(req, freeKey) {
    const none = { level: 'full', device: null, consume: async () => {} };
    if (mode === 'off') return none;
    const isApp = /TurbulenceGuideApp/.test(String(req.headers['user-agent'] || ''));
    if (mode === 'app' && !isApp) return none;
    const c = parseCookies(req.headers.cookie);
    const device = devOk(c.tgdev) ? c.tgdev : null;
    const result = (level, consume = async () => {}) => ({ level, device, consume });
    if (device && compDevices.includes(device)) return result('pro');
    if (device && passUntil(c.tgpro, device)) return result('pro');
    if (!device || !freeKey) return result('locked');
    const k = `free:${device}`;
    const used = await store.get(k);
    if (freeKey === '*') return result(used ? 'free' : 'locked');
    if (used === freeKey) return result('free');
    if (used) return result('locked');
    return result('free', async () => { await store.set(k, freeKey, { nx: true }); });
  }

  return { check, issuePass, passUntil, mode };
}

// What a locked forecast keeps: the overall rating and how many bumpy patches. No times, map or reasons.
function lockForecast(o) {
  const bumps = (o.segments || []).filter((s) => s.level && s.level.key !== 'smooth').length;
  const up = o.upcoming;
  return {
    locked: true, access: 'locked',
    live: Boolean(o.live), airborne: o.airborne, ident: o.ident,
    origin: o.origin, dest: o.dest,
    departUtc: o.departUtc, arriveUtc: o.arriveUtc, durationMin: o.durationMin, distanceMi: o.distanceMi, cruiseText: o.cruiseText,
    rating: o.rating ? { score: o.rating.score, label: o.rating.label, color: o.rating.color } : null,
    confidence: o.confidence ? { label: o.confidence.label, score: o.confidence.score } : null,
    bumpCount: bumps,
    upcoming: up ? { ident: up.ident, identIata: up.identIata, airline: up.airline, aircraft: up.aircraft, takeoffMs: up.takeoffMs, scheduledOut: up.scheduledOut, status: up.status, cancelled: up.cancelled } : undefined,
    segments: [], points: [], line: [], phases: [], warnings: [],
  };
}

module.exports = { createAccess, lockForecast, parseCookies, devOk };
