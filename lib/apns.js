// Sends iPhone notifications through Apple Push Notification service (APNs), token-based auth.
// No extra packages: Node's built-in http2 and crypto.
'use strict';
const http2 = require('http2');
const crypto = require('crypto');

const HOSTS = { production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' };
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

function createApns({ keyId, teamId, key, bundleId, log = console.log, transport } = {}) {
  const enabled = Boolean(keyId && teamId && key && bundleId);
  let jwt = null, jwtAt = 0;
  const sessions = {};

  function token() {
    // Apple wants a fresh token at most every 20 minutes and at least every 60.
    if (jwt && Date.now() - jwtAt < 40 * 60000) return jwt;
    const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
    const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(Date.now() / 1000) }));
    const sig = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
    jwt = `${header}.${claims}.${b64url(sig)}`;
    jwtAt = Date.now();
    return jwt;
  }

  function session(env) {
    const s = sessions[env];
    if (s && !s.closed && !s.destroyed) return s;
    const ns = http2.connect(HOSTS[env]);
    ns.on('error', () => {});
    ns.on('goaway', () => ns.close());
    ns.setTimeout(10 * 60000, () => ns.close());
    sessions[env] = ns;
    return ns;
  }

  function http2Transport(env, deviceToken, headers, body) {
    return new Promise((resolve) => {
      let req;
      try {
        req = session(env).request({ ':method': 'POST', ':path': `/3/device/${deviceToken}`, ...headers });
      } catch (e) { return resolve({ status: 0, reason: e.message }); }
      let status = 0, data = '';
      req.setEncoding('utf8');
      req.on('response', (h) => { status = h[':status']; });
      req.on('data', (c) => { data += c; });
      req.on('end', () => { let reason = ''; try { reason = JSON.parse(data).reason || ''; } catch { /* empty body on success */ } resolve({ status, reason }); });
      req.on('error', (e) => resolve({ status: 0, reason: e.message }));
      req.setTimeout(15000, () => { req.close(); resolve({ status: 0, reason: 'timeout' }); });
      req.end(body);
    });
  }

  // alert: { title, body }, opts: { env, timeSensitive, collapseId, expiresInSec, data }
  // → { ok, status, reason, gone } — gone = this phone no longer accepts notifications (remove its sign-ups).
  async function send(deviceToken, alert, opts = {}) {
    const env = opts.env === 'sandbox' ? 'sandbox' : 'production';
    const payload = {
      aps: {
        alert, sound: 'default',
        'thread-id': opts.threadId || undefined,
        'interruption-level': opts.timeSensitive ? 'time-sensitive' : 'active',
      },
      ...(opts.data || {}),
    };
    if (!enabled && !transport) {
      log(`[push:dry-run] ${deviceToken.slice(0, 8)}… ${alert.title} — ${alert.body}`);
      return { ok: true, status: 200, dryRun: true };
    }
    const headers = {
      authorization: `bearer ${token()}`,
      'apns-topic': bundleId,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      ...(opts.collapseId ? { 'apns-collapse-id': String(opts.collapseId).slice(0, 64) } : {}),
      ...(opts.expiresInSec ? { 'apns-expiration': String(Math.floor(Date.now() / 1000) + opts.expiresInSec) } : {}),
    };
    const r = await (transport || http2Transport)(env, deviceToken, headers, JSON.stringify(payload));
    const gone = r.status === 410 || (r.status === 400 && /BadDeviceToken|DeviceTokenNotForTopic/.test(r.reason));
    if (r.status !== 200) log(`[push] ${r.status} ${r.reason} for ${deviceToken.slice(0, 8)}…`);
    return { ok: r.status === 200, status: r.status, reason: r.reason, gone };
  }

  return { enabled, send };
}

module.exports = { createApns };
