'use strict';
const assert = require('assert');
const { createAccess, lockForecast } = require('../lib/access');
const { createStore } = require('../lib/store');

(async () => {
  const store = createStore({});
  const APP = 'Mozilla/5.0 TurbulenceGuideApp/1.0';
  const dev = 'ABCDEF01-2345-6789-ABCD-EF0123456789';
  const req = (cookie, ua = APP) => ({ headers: { 'user-agent': ua, cookie } });
  const a = createAccess({ mode: 'app', secret: 's3cret', compDevices: ['COMPCOMP-0000-0000-0000-000000000000'], store, freeFirstFlight: true });
  // Default: no free flight at all.
  assert.strictEqual((await createAccess({ mode: 'app', secret: 'x', store }).check(req(`tgdev=${dev}`), 'plan:A>B@2026-12-10')).level, 'locked');

  // The website in a normal browser stays free in 'app' mode.
  assert.strictEqual((await a.check(req('', 'Safari'), 'plan:JFK>LAX@2026-12-10')).level, 'full');
  // In the app with no phone ID: locked.
  assert.strictEqual((await a.check(req(''), 'plan:JFK>LAX@2026-12-10')).level, 'locked');

  // First flight is free, but only counts once it's actually used.
  let g = await a.check(req(`tgdev=${dev}`), 'plan:JFK>LAX@2026-12-10');
  assert.strictEqual(g.level, 'free');
  assert.strictEqual((await a.check(req(`tgdev=${dev}`), '*')).level, 'locked', 'nothing used yet');
  await g.consume();
  assert.strictEqual((await a.check(req(`tgdev=${dev}`), 'plan:JFK>LAX@2026-12-10')).level, 'free', 'same trip stays open');
  assert.strictEqual((await a.check(req(`tgdev=${dev}`), '*')).level, 'free', 'extras for the free flight');
  assert.strictEqual((await a.check(req(`tgdev=${dev}`), 'plan:SFO>JFK@2026-12-11')).level, 'locked', 'a second trip is locked');

  // A pass from the server unlocks; a forged or other-phone pass doesn't; an expired one doesn't.
  const pass = a.issuePass(dev, Date.now() + 60000);
  assert.strictEqual((await a.check(req(`tgdev=${dev}; tgpro=${pass}`), 'x')).level, 'pro');
  assert.strictEqual((await a.check(req(`tgdev=${dev}; tgpro=${pass.slice(0, -2)}xx`), 'x')).level, 'locked');
  const other = 'FFFFFFFF-2345-6789-ABCD-EF0123456789';
  assert.strictEqual((await a.check(req(`tgdev=${other}; tgpro=${pass}`), 'x')).level, 'free', 'pass is tied to one phone (other gets its own free flight)');
  const old = a.issuePass(dev, Date.now() - 1000);
  assert.strictEqual((await a.check(req(`tgdev=${dev}; tgpro=${old}`), 'plan:SFO>JFK@2026-12-11')).level, 'locked');
  const forged = createAccess({ mode: 'app', secret: 'other', store }).issuePass(dev, Date.now() + 60000);
  assert.strictEqual((await a.check(req(`tgdev=${dev}; tgpro=${forged}`), 'plan:SFO>JFK@2026-12-11')).level, 'locked');
  // Comp phones are Pro.
  assert.strictEqual((await a.check(req('tgdev=COMPCOMP-0000-0000-0000-000000000000'), 'x')).level, 'pro');
  // Mode off: everyone full.
  assert.strictEqual((await createAccess({ mode: 'off', store }).check(req(''), 'x')).level, 'full');

  // A locked forecast keeps the rating and the count, and nothing that says when or where.
  const full = {
    origin: { iata: 'JFK' }, dest: { iata: 'LAX' }, departUtc: 1, arriveUtc: 2, durationMin: 330,
    rating: { score: 3, label: 'Moderate bumps', color: '#ff9500', headline: 'Moderate bumps 2 h in', advice: 'x' },
    segments: [{ level: { key: 'light' }, startT: 15, reasons: ['Jet stream'] }, { level: { key: 'moderate' }, startT: 120 }, { level: { key: 'smooth' } }],
    points: [{ t: 1, lat: 1, lon: 1 }], line: [[1, 1, '#f00', 0]], phases: [{ text: 'x' }], confidence: { label: 'Good', score: 4, text: 'y' },
  };
  const l = lockForecast(full);
  assert.strictEqual(l.bumpy, true);
  assert.ok(!('bumpCount' in l), 'no count for free users');
  assert.strictEqual(l.rating.label, 'Moderate bumps');
  assert.ok(!('headline' in l.rating) && !('advice' in l.rating));
  assert.deepStrictEqual([l.segments.length, l.points.length, l.line.length, l.phases.length], [0, 0, 0, 0]);
  assert.ok(!JSON.stringify(l).includes('Jet stream') && !JSON.stringify(l).includes('2 h in'));
  console.log('Access tests passed ✔');
})().catch((e) => { console.error(e); process.exit(1); });
