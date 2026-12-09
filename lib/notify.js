// Flight alerts for the iPhone app.
//
// Free:  • "Your forecast" about 2 hours before takeoff   • "Welcome to …" when the flight lands
// Pro:   • Forecast updates when the expected ride changes before takeoff
//        • "Light bumps in about 10 min" during the flight, and "Smoother air ahead" after a bumpy patch
//
// Every minute the server looks at each watched flight once (shared by everyone watching it),
// so 1,000 people on the same flight cost the same lookups as one.
'use strict';

const MIN = 60000, HOUR = 60 * MIN;
const ORDER = { smooth: 0, light: 1, moderate: 2, strong: 3, severe: 4 };
const MAX_WATCHES_PER_PHONE = 10;
const round5 = (m) => Math.max(5, Math.round(m / 5) * 5);

function fmtTime(ms, tz) {
  try { return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz || 'UTC' }); } catch { return new Date(ms).toISOString().slice(11, 16) + ' UTC'; }
}

// Join touching bumpy segments into one patch: { startUtc, endUtc, key (the worst) }.
function bumpyPatches(segments) {
  const out = [];
  for (const s of segments || []) {
    if (!s || s.key === 'smooth') continue;
    const last = out[out.length - 1];
    if (last && s.startUtc - last.endUtc <= 3 * MIN) {
      last.endUtc = Math.max(last.endUtc, s.endUtc);
      if (ORDER[s.key] > ORDER[last.key]) last.key = s.key;
    } else out.push({ startUtc: s.startUtc, endUtc: s.endUtc, key: s.key });
  }
  return out;
}

function bumpAlert(patch, now) {
  const inMin = round5((patch.startUtc - now) / MIN);
  const lasts = round5((patch.endUtc - patch.startUtc) / MIN);
  if (patch.key === 'light') {
    return { title: `Light bumps in about ${inMin} min`, body: `Expected to last about ${lasts} min. Just a gentle rocking — a good moment to fasten your seatbelt.` };
  }
  if (patch.key === 'moderate') {
    return { title: `Some bumps in about ${inMin} min`, body: `Firmer bumps for about ${lasts} min. Seatbelt on, and finish any hot drinks first. Routine for the crew.` };
  }
  return { title: `Bumpy patch in about ${inMin} min`, body: `Pilots have reported stronger bumps ahead, for about ${lasts} min. Keep your seatbelt fastened — the crew will be seated too, as a precaution.` };
}

function createNotifier({ store, apns, deps, log = console.log, now: clock = () => Date.now() }) {
  const isPro = (w) => Boolean(w.proUntil && w.proUntil > clock());
  const watchKey = (token, q) => `watch:${token}:${q}`;
  const flightKey = (q) => `flight:${q}`;
  const deviceKey = (token) => `device:${token}`;

  async function removeWatch(w) {
    await store.del(watchKey(w.token, w.q));
    await store.srem('watches', watchKey(w.token, w.q));
    await store.srem(deviceKey(w.token), w.q);
  }

  async function push(w, alert, opts = {}) {
    const r = await apns.send(w.token, alert, { env: w.env, threadId: w.q, data: { flight: w.q }, ...opts });
    if (r.gone) {
      // This phone uninstalled the app or turned notifications off for good.
      for (const q of await store.smembers(deviceKey(w.token))) {
        await removeWatch({ token: w.token, q });
      }
    }
    return r;
  }

  // ---- sign-ups ----
  async function addWatch({ token, env, q, proUntil }) {
    const mine = await store.smembers(deviceKey(token));
    if (!mine.includes(q) && mine.length >= MAX_WATCHES_PER_PHONE) {
      const e = new Error(`You can follow up to ${MAX_WATCHES_PER_PHONE} flights at once. Remove one first.`); e.status = 400; throw e;
    }
    // Find the flight now, so a typo gets a clear answer straight away.
    const info = await deps.lookup(q);
    const prev = await store.get(watchKey(token, q));
    const w = {
      ...(prev || { sent: {}, bumpAlerts: [], smoothAlerts: [] }),
      token, env: env === 'sandbox' ? 'sandbox' : 'production', q, createdAt: (prev && prev.createdAt) || clock(),
      proUntil: proUntil || (prev && prev.proUntil) || 0,
    };
    const fl = { ...((await store.get(flightKey(q))) || {}), ...info, q };
    if (w.lastRating == null && fl.rating) w.lastRating = fl.rating.score;
    await store.set(flightKey(q), fl, { ttlSec: 4 * 86400 });
    await store.set(watchKey(token, q), w, { ttlSec: 4 * 86400 });
    await store.sadd('watches', watchKey(token, q));
    await store.sadd(deviceKey(token), q);
    return { watch: w, flight: fl };
  }

  async function removeWatchFor(token, q) {
    await removeWatch({ token, q });
  }

  async function listWatches(token) {
    const out = [];
    for (const q of await store.smembers(deviceKey(token))) {
      const w = await store.get(watchKey(token, q));
      if (!w) { await store.srem(deviceKey(token), q); continue; }
      const fl = (await store.get(flightKey(q))) || {};
      out.push({ flight: q, ident: fl.ident || q, departUtc: fl.departUtc || null, arriveUtc: fl.arriveUtc || null, destCity: fl.destCity || null, rating: fl.rating || null, airborne: Boolean(fl.airborne), pro: isPro(w) });
    }
    return out;
  }

  // The app sends its latest App Store subscription whenever it opens or a purchase finishes.
  async function setPro(token, proUntil) {
    for (const q of await store.smembers(deviceKey(token))) {
      const w = await store.get(watchKey(token, q));
      if (w) { w.proUntil = proUntil; await store.set(watchKey(token, q), w, { ttlSec: 4 * 86400 }); }
    }
  }

  // ---- the minute-by-minute check ----
  let running = false;
  async function tick() {
    if (running) return { skipped: 'busy' };
    // With several servers, only one does the checking each minute.
    if (!(await store.set('lock:notify', String(process.pid), { ttlSec: 50, nx: true }))) return { skipped: 'locked' };
    running = true;
    const stats = { flights: 0, sent: 0 };
    try {
      const keys = await store.smembers('watches');
      const groups = new Map();
      for (const k of keys) {
        const w = await store.get(k);
        if (!w) { await store.srem('watches', k); continue; }
        if (!groups.has(w.q)) groups.set(w.q, []);
        groups.get(w.q).push(w);
      }
      for (const [q, watches] of groups) {
        stats.flights++;
        try {
          stats.sent += await checkFlight(q, watches);
        } catch (e) {
          log(`[notify] ${q}: ${e.message}`);
        }
      }
    } finally {
      running = false;
      await store.del('lock:notify');
    }
    return stats;
  }

  async function checkFlight(q, watches) {
    const now = clock();
    let sent = 0;
    const fl = (await store.get(flightKey(q))) || { q };
    const anyPro = watches.some(isPro);
    const done = async () => {
      for (const w of watches) await removeWatch(w);
      await store.del(flightKey(q));
    };

    // Old sign-ups: well after landing, or never found.
    if ((fl.arriveUtc && now > fl.arriveUtc + 3 * HOUR) || (!fl.departUtc && !fl.seenAirborne && watches.every((w) => now - w.createdAt > 2 * 86400000))) {
      await done();
      return 0;
    }

    // ---- before takeoff: keep the forecast fresh ----
    const toGo = fl.departUtc ? fl.departUtc - now : null;
    if (!fl.seenAirborne && (toGo == null || toGo > -20 * MIN)) {
      const every = toGo != null && toGo < 3 * HOUR ? 15 * MIN : 30 * MIN;
      const wantsForecast = anyPro || (toGo != null && toGo <= 2.2 * HOUR && watches.some((w) => !w.sent.forecast));
      if (wantsForecast && now - (fl.upcomingAt || 0) >= every) {
        try {
          Object.assign(fl, await deps.upcoming(q), { upcomingAt: now });
        } catch (e) {
          fl.upcomingAt = now - every + 5 * MIN; // try again in 5 minutes
          if (e.status !== 404) log(`[notify] upcoming ${q}: ${e.message}`);
        }
      }
      const left = fl.departUtc ? fl.departUtc - now : null;
      for (const w of watches) {
        if (!fl.rating || left == null) continue;
        if (!w.sent.forecast && left <= 2 * HOUR && left > -10 * MIN) {
          // Pro gets the details (when and how long); free gets only the overall answer, like the app shows.
          const smooth = fl.rating.score <= 1;
          const body = isPro(w)
            ? `${fl.rating.headline} Takes off around ${fmtTime(fl.departUtc, fl.originTz)}.`
            : `${smooth ? 'A smooth ride is expected.' : 'Some bumps are expected. Open the app to see when with Pro.'} Takes off around ${fmtTime(fl.departUtc, fl.originTz)}.`;
          await push(w, { title: `${fl.ident || q} · ${fl.rating.label}`, body }, { collapseId: `${q}-forecast` });
          w.sent.forecast = true; w.lastRating = fl.rating.score; sent++;
        } else if (isPro(w) && w.lastRating != null && Math.abs(fl.rating.score - w.lastRating) >= 1 && left > 20 * MIN) {
          const better = fl.rating.score < w.lastRating;
          await push(w, { title: `Forecast update · ${fl.ident || q}`, body: `${better ? 'Good news: now' : 'Now'} “${fl.rating.label}”. ${fl.rating.headline}` }, { collapseId: `${q}-forecast` });
          w.lastRating = fl.rating.score; sent++;
        } else if (w.lastRating == null) {
          w.lastRating = fl.rating.score;
        }
      }
    }

    // ---- around and after takeoff: where's the plane? ----
    if (fl.departUtc == null || now > fl.departUtc - 20 * MIN || fl.seenAirborne) {
      const every = anyPro ? 2 * MIN : 10 * MIN;
      if (now - (fl.posAt || 0) >= every) {
        fl.posAt = now;
        try {
          const st = await deps.position(q);
          if (st && !st.onGround && (st.altFt == null || st.altFt > 500)) {
            fl.seenAirborne = true; fl.airborne = true; fl.pos = st;
          } else if (st && st.onGround && fl.seenAirborne) {
            fl.landed = true; fl.airborne = false;
          }
        } catch (e) {
          // Lost from view: after the expected landing time, that usually means it has landed.
          if (fl.seenAirborne && fl.arriveUtc && now > fl.arriveUtc - 15 * MIN) { fl.landed = true; fl.airborne = false; }
          if (e.status !== 404) log(`[notify] position ${q}: ${e.message}`);
        }
      }

      // Pro: refresh the forecast for the rest of the flight every 5 minutes.
      if (fl.airborne && anyPro && fl.pos && now - (fl.liveAt || 0) >= 5 * MIN) {
        try {
          const fc = await deps.liveForecast(fl.pos, fl.destCode, q);
          fl.segments = (fc.segments || []).map((s) => ({ startUtc: s.startUtc, endUtc: s.endUtc, key: s.key }));
          if (fc.arriveUtc) fl.arriveUtc = fc.arriveUtc;
          fl.liveAt = now;
        } catch (e) {
          fl.liveAt = now - 3 * MIN; // try again in 2 minutes
          log(`[notify] live forecast ${q}: ${e.message}`);
        }
      }

      if (fl.airborne && fl.segments) {
        const patches = bumpyPatches(fl.segments);
        for (const w of watches.filter(isPro)) {
          // A bumpy patch starting in the next 5–15 minutes we haven't mentioned yet.
          const next = patches.find((p) => p.startUtc > now + 4 * MIN && p.startUtc <= now + 15 * MIN
            && !w.bumpAlerts.some((t) => Math.abs(t - p.startUtc) < 12 * MIN));
          if (next) {
            await push(w, bumpAlert(next, now), { timeSensitive: true, expiresInSec: 15 * 60, collapseId: `${q}-bumps` });
            w.bumpAlerts.push(next.startUtc); sent++;
            continue;
          }
          // We warned about a patch, it's over, and the next 25 minutes look smooth.
          const warned = patches.find((p) => w.bumpAlerts.some((t) => Math.abs(t - p.startUtc) < 12 * MIN) && p.endUtc <= now + 2 * MIN && p.endUtc > now - 15 * MIN);
          const calmAhead = !patches.some((p) => p.endUtc > now && p.startUtc < now + 25 * MIN);
          if (warned && calmAhead && !w.smoothAlerts.includes(warned.startUtc)) {
            await push(w, { title: 'Smoother air ahead', body: 'The bumpy stretch should be behind you. Smooth air expected for a while.' }, { expiresInSec: 15 * 60, collapseId: `${q}-bumps` });
            w.smoothAlerts.push(warned.startUtc); sent++;
          }
        }
      }

      if (fl.landed) {
        for (const w of watches) {
          if (!w.sent.landed) {
            await push(w, { title: `Welcome to ${fl.destCity || fl.destCode || 'your destination'}`, body: `${fl.ident || q} has landed. You made it!` }, { collapseId: `${q}-landed` });
            sent++;
          }
        }
        await done();
        return sent;
      }
    }

    await store.set(flightKey(q), fl, { ttlSec: 4 * 86400 });
    for (const w of watches) {
      if (await store.get(watchKey(w.token, w.q))) await store.set(watchKey(w.token, w.q), w, { ttlSec: 4 * 86400 });
    }
    return sent;
  }

  let timer = null;
  function start(everyMs = MIN) {
    if (timer) return;
    timer = setInterval(() => { tick().catch((e) => log('[notify] ' + e.message)); }, everyMs);
    timer.unref();
  }
  function stop() { clearInterval(timer); timer = null; }

  return { addWatch, removeWatch: removeWatchFor, listWatches, setPro, tick, start, stop, isPro };
}

module.exports = { createNotifier, bumpyPatches, bumpAlert };
