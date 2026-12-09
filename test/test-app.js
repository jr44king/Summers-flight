// Offline tests for the iPhone app's server side: subscriptions, notifications, pages, limits.
// Run with `node test/test-app.js`.
'use strict';
const assert = require('assert');
const crypto = require('crypto');
process.env.FLIGHTAWARE_API_KEY = 'test-key';
process.env.METEO_FAST_RETRY = '1';
process.env.COMMERCIAL = '1';
process.env.APP_NAME = 'Smooth <Test>';
process.env.SUPPORT_EMAIL = 'help@example.com';
process.env.APP_BUNDLE_ID = 'com.example.smooth';
process.env.ARCGIS_API_KEY = 'arc-key';
process.env.RATE_LIMIT_PER_MIN = '1000';
process.env.LOOKUP_LIMIT_PER_MIN = '1000';
const { installMockFetch } = require('./fixtures');
installMockFetch();

const certs = require('./test-certs');
const { verifySignedTransaction, proFromTransaction } = require('../lib/appstore');
const { createApns } = require('../lib/apns');
const { memoryStore } = require('../lib/store');
const { createNotifier, bumpyPatches } = require('../lib/notify');

const b64url = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(typeof v === 'string' ? v : JSON.stringify(v))).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const TEST_ROOT = new crypto.X509Certificate(Buffer.from(certs.x5c[2], 'base64')).fingerprint256;
function signTx(payload, { x5c = certs.x5c, key = certs.leafKey } = {}) {
  const head = b64url({ alg: 'ES256', x5c });
  const body = b64url(payload);
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${b64url(sig)}`;
}
const verifyTest = (jws, o) => verifySignedTransaction(jws, { ...o, rootFingerprint: TEST_ROOT });

(async () => {
  const now = Date.now();
  // ---------- App Store receipts ----------
  const good = { bundleId: 'com.example.smooth', productId: 'pro.monthly', expiresDate: now + 86400000, environment: 'Production' };
  assert.deepStrictEqual(verifyTest(signTx(good)).productId, 'pro.monthly', 'genuine chain + signature');
  // Tampered payload → signature fails
  const parts = signTx(good).split('.');
  assert.throws(() => verifyTest(`${parts[0]}.${b64url({ ...good, productId: 'pro.yearly' })}.${parts[2]}`), /Bad signature/);
  // Our test chain is NOT Apple's: the real check (pinned Apple root) must refuse it.
  assert.throws(() => verifySignedTransaction(signTx(good)), /Not signed by Apple/);
  // Signed by some other key with Apple's certs attached → refused
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  assert.throws(() => verifyTest(signTx(good, { key: other })), /Bad signature/);
  assert.throws(() => verifyTest('not.a.jws'), /./);
  const opts = { bundleId: 'com.example.smooth', productIds: ['pro.monthly', 'pro.yearly'], allowSandbox: false, verify: verifyTest };
  assert.strictEqual(proFromTransaction(signTx(good), opts).pro, true);
  assert.strictEqual(proFromTransaction(signTx({ ...good, expiresDate: now - 1000 }), opts).reason, 'Expired');
  assert.strictEqual(proFromTransaction(signTx({ ...good, bundleId: 'com.other' }), opts).reason, 'Different app');
  assert.strictEqual(proFromTransaction(signTx({ ...good, productId: 'tip' }), opts).reason, 'Not a Pro product');
  assert.strictEqual(proFromTransaction(signTx({ ...good, environment: 'Sandbox' }), opts).reason, 'Test purchase');
  assert.strictEqual(proFromTransaction(signTx({ ...good, environment: 'Sandbox' }), { ...opts, allowSandbox: true }).pro, true);
  assert.strictEqual(proFromTransaction(signTx({ ...good, revocationDate: now }), opts).reason, 'Refunded');

  // ---------- Apple push ----------
  const pushKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const calls = [];
  const apns = createApns({
    keyId: 'KEY123', teamId: 'TEAM45', key: pushKey.privateKey.export({ type: 'pkcs8', format: 'pem' }), bundleId: 'com.example.smooth', log: () => {},
    transport: async (env, token, headers, body) => { calls.push({ env, token, headers, body: JSON.parse(body) }); return token === 'dead' ? { status: 410, reason: 'Unregistered' } : { status: 200 }; },
  });
  let r = await apns.send('abc', { title: 'Hi', body: 'There' }, { env: 'sandbox', timeSensitive: true });
  assert.ok(r.ok);
  const c = calls[0];
  assert.strictEqual(c.env, 'sandbox');
  assert.strictEqual(c.headers['apns-topic'], 'com.example.smooth');
  assert.strictEqual(c.body.aps['interruption-level'], 'time-sensitive');
  const [h, p, s] = c.headers.authorization.replace('bearer ', '').split('.');
  assert.strictEqual(JSON.parse(Buffer.from(h, 'base64')).kid, 'KEY123');
  assert.strictEqual(JSON.parse(Buffer.from(p, 'base64')).iss, 'TEAM45');
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: pushKey.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')), 'push token signed correctly');
  r = await apns.send('dead', { title: 'x', body: 'y' });
  assert.ok(r.gone, 'uninstalled phone is recognised');
  const dry = createApns({ log: () => {} });
  assert.ok((await dry.send('abc', { title: 'a', body: 'b' })).dryRun, 'no keys → dry run');

  // ---------- store ----------
  const st = memoryStore(null);
  assert.strictEqual(await st.set('k', 1, { nx: true }), true);
  assert.strictEqual(await st.set('k', 2, { nx: true }), false);
  assert.strictEqual(await st.get('k'), 1);
  await st.set('t', 1, { ttlSec: -1 });
  assert.strictEqual(await st.get('t'), null, 'expired');

  // ---------- bumpy patches ----------
  const M = 60000;
  const segs = [{ startUtc: 0, endUtc: 10 * M, key: 'smooth' }, { startUtc: 10 * M, endUtc: 15 * M, key: 'light' }, { startUtc: 15 * M, endUtc: 25 * M, key: 'moderate' }, { startUtc: 25 * M, endUtc: 30 * M, key: 'light' }, { startUtc: 30 * M, endUtc: 90 * M, key: 'smooth' }];
  assert.deepStrictEqual(bumpyPatches(segs), [{ startUtc: 10 * M, endUtc: 30 * M, key: 'moderate' }], 'touching bumps = one patch, worst level');

  // ---------- the flight-alert loop ----------
  let t = now;
  const sent = [];
  const fakeApns = { send: async (token, alert, o) => { sent.push({ token, ...alert, o }); return token === 'gone' ? { ok: false, status: 410, gone: true } : { ok: true }; } };
  const depart = now + 3 * 3600e3, arrive = depart + 4 * 3600e3;
  let rating = { label: 'Mostly smooth', headline: 'Light bumps about 1 h in.', score: 2 };
  let pos = null, live = null;
  const deps = {
    lookup: async (q) => { if (q === 'ZZ1') { const e = new Error('nope'); e.status = 404; throw e; } return { ident: 'DL173', departUtc: depart, arriveUtc: arrive, originTz: 'America/Los_Angeles', destCode: 'JFK', destCity: 'New York', rating }; },
    upcoming: async () => ({ ident: 'DL173', departUtc: depart, arriveUtc: arrive, originTz: 'America/Los_Angeles', destCode: 'JFK', destCity: 'New York', rating }),
    position: async () => { if (!pos) { const e = new Error('not airborne'); e.status = 404; throw e; } return pos; },
    liveForecast: async () => live,
  };
  const store = memoryStore(null);
  const n = createNotifier({ store, apns: fakeApns, deps, log: () => {}, now: () => t });
  const T1 = 'a'.repeat(64), T2 = 'b'.repeat(64);
  await n.addWatch({ token: T1, env: 'production', q: 'DL173', proUntil: 0 }); // free
  await n.addWatch({ token: T2, env: 'sandbox', q: 'DL173', proUntil: now + 30 * 86400e3 }); // Pro
  await assert.rejects(n.addWatch({ token: T1, q: 'ZZ1' }), /nope/);
  assert.strictEqual((await n.listWatches(T1)).length, 1);
  assert.strictEqual((await n.listWatches(T2))[0].pro, true);

  const tick = async (minutes) => { t += minutes * M; await store.del('lock:notify'); return n.tick(); };
  await tick(0);
  assert.strictEqual(sent.length, 0, '3 h before takeoff: nothing yet');
  // The forecast gets bumpier → Pro hears about it, free doesn't.
  rating = { label: 'Some bumps', headline: 'Moderate bumps about 2 h in.', score: 3 };
  await tick(31);
  assert.deepStrictEqual(sent.map((x) => [x.token, x.title]), [[T2, 'Forecast update · DL173']]);
  sent.length = 0;
  // 2 hours before takeoff → everyone gets the forecast.
  await tick(40);
  assert.deepStrictEqual(sent.map((x) => x.token).sort(), [T1, T2]);
  assert.ok(sent.every((x) => /Some bumps/.test(x.title) && /Takes off around/.test(x.body)), sent.map((x) => x.title + ' ' + x.body).join(' | '));
  sent.length = 0;
  await tick(30);
  assert.strictEqual(sent.length, 0, 'no repeats');

  // Takeoff: airborne, bumps coming up in ~10 min.
  t = depart + 20 * M;
  pos = { lat: 40, lon: -100, altFt: 35000, onGround: false };
  live = { arriveUtc: arrive, segments: [{ startUtc: t, endUtc: t + 10 * M, key: 'smooth' }, { startUtc: t + 10 * M, endUtc: t + 25 * M, key: 'light' }, { startUtc: t + 25 * M, endUtc: t + 90 * M, key: 'smooth' }] };
  await tick(0);
  assert.deepStrictEqual(sent.map((x) => [x.token, x.title]), [[T2, 'Light bumps in about 10 min']], 'only Pro gets bump alerts');
  assert.ok(sent[0].o.timeSensitive);
  sent.length = 0;
  await tick(2);
  assert.strictEqual(sent.length, 0, 'same patch not repeated');
  // After the patch: smoother air ahead.
  t += 24 * M; await store.del('lock:notify'); await n.tick();
  assert.deepStrictEqual(sent.map((x) => x.title), ['Smoother air ahead']);
  sent.length = 0;

  // Landed → everyone, then the sign-ups are gone.
  pos = { lat: 40.6, lon: -73.8, altFt: 0, onGround: true };
  await tick(3);
  assert.deepStrictEqual(sent.map((x) => x.title).sort(), ['Welcome to New York', 'Welcome to New York']);
  assert.strictEqual((await n.listWatches(T1)).length, 0);
  assert.strictEqual((await store.smembers('watches')).length, 0);

  // A phone that uninstalled the app loses its sign-ups.
  sent.length = 0;
  t = now; pos = null; rating = { label: 'Smooth', headline: 'Smooth all the way.', score: 1 };
  await n.addWatch({ token: 'gone', q: 'DL173' });
  t = depart - 100 * M; await store.del('lock:notify'); await n.tick();
  assert.strictEqual(sent.length, 1);
  assert.strictEqual((await store.smembers('watches')).length, 0, 'removed after Apple said it is gone');

  // Limit per phone
  for (let i = 0; i < 10; i++) await n.addWatch({ token: T1, q: 'DL' + (100 + i) });
  await assert.rejects(n.addWatch({ token: T1, q: 'DL999' }), /up to 10 flights/);

  // ---------- server: pages, config, app endpoints ----------
  const { server } = require('../server');
  await new Promise((ok) => server.listen(0, ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  // Plain http (the fake fetch only answers the outside data services).
  const http = require('http');
  const call = (u, method = 'GET', raw = null) => new Promise((ok, bad) => {
    const req = http.request(base + u, { method, headers: raw ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {} }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => ok({ status: res.statusCode, body: d })); });
    req.on('error', (e) => (e.code === 'ECONNRESET' ? ok({ status: 400, body: '' }) : bad(e)));
    req.end(raw);
  });
  const get = (u) => call(u);
  const post = (u, body, method = 'POST') => call(u, method, JSON.stringify(body));
  r = await get('/healthz'); assert.strictEqual(r.status, 200);
  r = await get('/');
  assert.ok(r.body.includes('<title>Smooth &lt;Test&gt;</title>'), 'app name filled in, escaped');
  assert.ok(/window.APP_CONFIG = \{.*"commercial":true/.test(r.body));
  assert.ok(r.body.includes('static-map-tiles-api.arcgis.com'), 'commercial map with key');
  assert.ok(!/\{\{/.test(r.body), 'no blanks left');
  for (const page of ['/privacy', '/terms', '/support', '/about']) {
    r = await get(page);
    assert.strictEqual(r.status, 200, page);
    assert.ok(r.body.includes('Smooth &lt;Test&gt;') && !/\{\{/.test(r.body), page);
  }
  assert.ok((await get('/privacy')).body.includes('help@example.com'));
  r = await get('/manifest.json'); assert.strictEqual(JSON.parse(r.body).name, 'Smooth <Test>');
  r = JSON.parse((await get('/api/config')).body);
  assert.strictEqual(r.liveRadar, 'nexrad', 'commercial → NOAA radar, not RainViewer');
  const status = JSON.parse((await get('/api/status')).body);
  assert.strictEqual(status.commercial, true);
  assert.strictEqual(status.notifications, 'off (dry run)');

  const token = 'c'.repeat(64);
  r = await post('/api/watch', { deviceToken: token, flight: 'dl 173', env: 'sandbox' });
  assert.strictEqual(r.status, 200, r.body);
  let j = JSON.parse(r.body);
  assert.strictEqual(j.pro, false);
  assert.match(j.message, /about 2 hours before takeoff/);
  r = await post('/api/watch', { deviceToken: token, flight: 'DL173', transaction: signTx(good) });
  assert.strictEqual(JSON.parse(r.body).pro, false, 'a receipt not signed by Apple never unlocks Pro');
  r = await post('/api/watches', { deviceToken: token });
  j = JSON.parse(r.body);
  assert.strictEqual(j.flights.length, 1);
  assert.strictEqual(j.flights[0].flight, 'DL173');
  r = await post('/api/watch', { deviceToken: token, flight: 'ZZ999' });
  assert.strictEqual(r.status, 404, r.body);
  r = await post('/api/watch', { deviceToken: 'x', flight: 'DL173' });
  assert.strictEqual(r.status, 400);
  r = await post('/api/subscription', { deviceToken: token, transaction: 'garbage' });
  assert.strictEqual(JSON.parse(r.body).pro, false);
  r = await post('/api/watch', { deviceToken: token, flight: 'DL173' }, 'DELETE');
  assert.strictEqual(r.status, 200, r.body);
  assert.strictEqual(JSON.parse((await post('/api/watches', { deviceToken: token })).body).flights.length, 0);
  r = await call('/api/watch', 'POST', 'x'.repeat(20000));
  assert.strictEqual(r.status, 400, 'oversized body refused');

  server.close();
  console.log('App tests passed ✔');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
