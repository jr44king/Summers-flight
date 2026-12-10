// Turbulence Tracker — small server with no dependencies (Node 18+).
// It fetches turbulence data from aviationweather.gov and live aircraft
// positions from OpenSky, caches both, and serves the website in /public.
//
//   node server.js            → http://localhost:3000
//
// Optional settings (environment variables):
//   PORT                    port to listen on (default 3000)
//   OPENSKY_CLIENT_ID       OpenSky API client id     (free account → 10x more lookups)
//   OPENSKY_CLIENT_SECRET   OpenSky API client secret
//   FLIGHT_REFRESH_SEC      how often to refresh a tracked plane (default 15 with account, 30 without)
//   TURB_REFRESH_SEC        how often to refresh turbulence data (default 300 = 5 min)

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { normalizeTurbulence } = require('./lib/normalize');
const { forecastTrip } = require('./lib/plan');
const { routeWeather, timeZoneFor } = require('./lib/weather');
const { localToUtc, validZone } = require('./lib/time');
const { describePlace, aircraftName, airlineName } = require('./lib/places');
const { createFlightAware, remainingPath } = require('./lib/flightaware');
const { forecastRadar } = require('./lib/radar');
const { config, publicConfig } = require('./lib/config');
const { createStore } = require('./lib/store');
const { createApns } = require('./lib/apns');
const { createNotifier } = require('./lib/notify');
const { proFromTransaction } = require('./lib/appstore');
const { createAccess, lockForecast, devOk } = require('./lib/access');

const PORT = Number(process.env.PORT) || 3000;
const OS_ID = process.env.OPENSKY_CLIENT_ID || '';
const OS_SECRET = process.env.OPENSKY_CLIENT_SECRET || '';
const HAS_OS_AUTH = Boolean(OS_ID && OS_SECRET);
const FLIGHT_REFRESH = (Number(process.env.FLIGHT_REFRESH_SEC) || (HAS_OS_AUTH ? 15 : 30)) * 1000;
const TURB_REFRESH = (Number(process.env.TURB_REFRESH_SEC) || 300) * 1000;
const UA = 'TurbulenceTracker/1.0 (personal flight-ride outlook)';
const AWC = 'https://aviationweather.gov/api/data';
const OPENSKY = 'https://opensky-network.org/api';
const OS_TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- small helpers ----------
async function fetchJSON(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeout || 20000);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) },
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`${new URL(url).host} answered ${res.status}`);
      err.status = res.status;
      err.headers = res.headers;
      // Log the service's own reason (never the URL, which can hold an API key).
      let reason = ''; try { reason = (JSON.parse(text) || {}).reason || ''; } catch { /* not JSON */ }
      if (reason) console.warn(`[${new URL(url).host}] ${res.status}: ${String(reason).slice(0, 200)}`);
      throw err;
    }
    const out = text.trim() ? JSON.parse(text) : null;
    return { data: out, headers: res.headers };
  } finally {
    clearTimeout(timer);
  }
}

function send(res, status, body, extraHeaders = {}) {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(json);
}

// ---------- FlightAware (optional, paid): real filed route + real flown track ----------
const fa = createFlightAware({ apiKey: process.env.FLIGHTAWARE_API_KEY || '', fetchJSON: (...a) => fetchJSON(...a) });

// Everything we know about a live flight's route: airports (with coordinates), real track, filed plan.
async function liveRouteInfo(st) {
  const out = { route: null, track: null, plan: null, source: 'estimate' };
  const info = fa.enabled ? await fa.currentFlight(st.callsign).catch(() => null) : null;
  if (info && info.origin && info.dest) {
    const withCoords = async (a) => {
      for (const code of [a.id, a.iata].filter(Boolean)) {
        try { const g = await getAirport(code); return { ...g, iata: a.iata || g.iata, name: a.name || g.name, tz: a.tz || g.tz }; } catch { /* try the next code */ }
      }
      return { id: a.id, iata: a.iata, name: a.name, lat: null, lon: null, noCoords: true };
    };
    const [track, plan] = await Promise.all([fa.flownTrack(info.faId).catch(() => null), fa.filedRoute(info.faId).catch(() => null)]);
    const [o, d] = await Promise.all([withCoords(info.origin), withCoords(info.dest)]);
    // Fill missing airport coordinates from the real track (first point ≈ departure).
    if (o.noCoords && track && track.length) { o.lat = track[0][0]; o.lon = track[0][1]; }
    if (o.lat != null && d.lat != null) out.route = { origin: o, dest: d, plausible: true, source: 'flightaware' };
    else out.routeNames = { origin: o, dest: d };
    out.track = track; out.plan = plan; out.info = info;
    if (plan) out.source = 'flightaware';
  }
  if (!out.route) out.route = await flightRoute(st.callsign, st.lat, st.lon);
  if (!out.route && out.routeNames) out.route = { ...out.routeNames, plausible: false, namesOnly: true };
  return out;
}

// Combine report lists without duplicates.
function mergeReports(...lists) {
  const seen = new Set(), out = [];
  for (const l of lists) for (const p of Array.isArray(l) ? l : []) {
    const k = `${p.obsTime}|${p.lat}|${p.lon}|${p.fltLvl}`;
    if (!seen.has(k)) { seen.add(k); out.push(p); }
  }
  return out;
}

// ---------- turbulence data (refreshed every 5 minutes) ----------
const turb = { data: null, at: 0, pending: null, error: null };

async function loadTurbulence() {
  // Each source is fetched separately so one outage doesn't blank the map.
  const sources = {
    pireps: `${AWC}/pirep?format=json&bbox=-90,-180,90,180&age=3&inten=lgt`,
    pirepsRecent: `${AWC}/pirep?format=json&bbox=-90,-180,90,180&age=3&level=340`,
    airsigmet: `${AWC}/airsigmet?format=json`,
    isigmet: `${AWC}/isigmet?format=geojson`,
    gairmetHi: `${AWC}/gairmet?format=json&hazard=turb-hi`,
    gairmetLo: `${AWC}/gairmet?format=json&hazard=turb-lo`,
  };
  const entries = await Promise.all(
    Object.entries(sources).map(async ([k, url]) => {
      try {
        const { data } = await fetchJSON(url);
        return [k, { ok: true, data }];
      } catch (e) {
        return [k, { ok: false, error: e.message }];
      }
    })
  );
  const raw = Object.fromEntries(entries);
  const failed = Object.entries(raw).filter(([, v]) => !v.ok).map(([k, v]) => `${k}: ${v.error}`);
  if (failed.length === entries.length) throw new Error('All turbulence sources failed — ' + failed.join('; '));
  const out = normalizeTurbulence({
    pireps: mergeReports(raw.pireps.ok ? raw.pireps.data : [], raw.pirepsRecent.ok ? raw.pirepsRecent.data : []),
    airsigmet: raw.airsigmet.ok ? raw.airsigmet.data : [],
    isigmet: raw.isigmet.ok ? raw.isigmet.data : null,
    gairmet: [].concat(raw.gairmetHi.ok ? raw.gairmetHi.data || [] : [], raw.gairmetLo.ok ? raw.gairmetLo.data || [] : []),
  });
  out.official = await getOfficialForecast().catch(() => null);
  out.updated = Date.now();
  out.refreshSec = TURB_REFRESH / 1000;
  out.warnings = failed;
  return out;
}

// The Weather Service's official turbulence forecast (G-AIRMETs) for now, +3, +6, +9 and +12 hours.
// It's updated every few hours, so we refresh it every 30 minutes.
const official = { data: null, at: 0 };
async function getOfficialForecast() {
  if (official.data && Date.now() - official.at < 30 * 60000) return official.data;
  const jobs = [];
  for (const hz of ['turb-hi', 'turb-lo']) for (const f of [0, 3, 6, 9, 12]) {
    jobs.push(fetchJSON(`${AWC}/gairmet?format=json&hazard=${hz}&fore=${f}`).then((r) => ({ ok: true, hz, list: Array.isArray(r.data) ? r.data : [] }), () => ({ ok: false, hz })));
  }
  const res = await Promise.all(jobs);
  const hi = res.filter((r) => r.hz === 'turb-hi');
  const all = res.flatMap((r) => (r.ok ? r.list : []));
  // When the forecast was issued: any snapshot's valid time minus its forecast hour.
  const one = all.find((g) => g.validTime && g.forecastHour != null);
  if (!hi.every((r) => r.ok) || !one) {
    if (official.data) return official.data; // keep the last good one
    throw new Error('Official turbulence forecast unavailable');
  }
  const issued = Date.parse(one.validTime) - Number(one.forecastHour) * 3600000;
  const areas = normalizeTurbulence({ gairmet: all }).areas;
  official.data = { from: issued - 90 * 60000, to: issued + 12 * 3600000 + 90 * 60000, areas };
  official.at = Date.now();
  return official.data;
}

async function getTurbulence() {
  const fresh = turb.data && Date.now() - turb.at < TURB_REFRESH;
  if (fresh) return turb.data;
  if (!turb.pending) {
    turb.pending = loadTurbulence()
      .then((d) => { turb.data = d; turb.at = Date.now(); turb.error = null; return d; })
      .catch((e) => { turb.error = e.message; turb.at = Date.now() - TURB_REFRESH + 60000; if (turb.data) return turb.data; throw e; })
      .finally(() => { turb.pending = null; });
  }
  return turb.pending;
}

// ---------- live pilot-report feed (refreshed every minute) ----------
const feed = { data: null, at: 0, pending: null };
const FEED_REFRESH = 60 * 1000;
async function getPirepFeed() {
  if (feed.data && Date.now() - feed.at < FEED_REFRESH) return feed.data;
  if (!feed.pending) {
    feed.pending = (async () => {
      // Every report with turbulence from the last 3 hours, plus smooth-ride reports at cruising height.
      const [bumpy, cruise] = await Promise.all([
        fetchJSON(`${AWC}/pirep?format=json&bbox=-90,-180,90,180&age=3&inten=lgt`).then((r) => r.data).catch(() => null),
        fetchJSON(`${AWC}/pirep?format=json&bbox=-90,-180,90,180&age=3&level=340`).then((r) => r.data).catch(() => null),
      ]);
      if (!bumpy && !cruise) throw new Error('Pilot reports unavailable');
      const data = mergeReports(bumpy || [], cruise || []);
      const { pireps } = normalizeTurbulence({ pireps: data || [] });
      const reports = pireps
        .filter((p) => p.time != null)
        .sort((a, b) => b.time - a.time)
        .slice(0, 300)
        .map((p) => ({
          id: `${p.time}-${p.lat.toFixed(2)}-${p.lon.toFixed(2)}-${p.altFt}`,
          time: p.time, lat: p.lat, lon: p.lon, altFt: p.altFt, baseFt: p.baseFt, topFt: p.topFt,
          intensity: p.intensity, urgent: p.urgent,
          place: describePlace(p.lat, p.lon),
          aircraft: aircraftName(p.ac),
          raw: p.raw,
        }));
      feed.data = { reports, updated: Date.now(), refreshSec: FEED_REFRESH / 1000 };
      feed.at = Date.now();
      return feed.data;
    })()
      .catch((e) => { feed.at = Date.now() - FEED_REFRESH + 20000; if (feed.data) return feed.data; throw e; })
      .finally(() => { feed.pending = null; });
  }
  return feed.pending;
}

// ---------- OpenSky (live aircraft positions) ----------
const osToken = { value: null, exp: 0 };
const osCredits = { remaining: null, retryAfter: 0 };

async function openskyHeaders() {
  if (!HAS_OS_AUTH) return {};
  if (osToken.value && Date.now() < osToken.exp) return { Authorization: `Bearer ${osToken.value}` };
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: OS_ID, client_secret: OS_SECRET });
  const { data } = await fetchJSON(OS_TOKEN_URL, {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  osToken.value = data.access_token;
  osToken.exp = Date.now() + ((data.expires_in || 1800) - 60) * 1000;
  return { Authorization: `Bearer ${osToken.value}` };
}

async function opensky(pathAndQuery) {
  if (Date.now() < osCredits.retryAfter) {
    const err = new Error('OpenSky daily lookup limit reached');
    err.status = 429;
    throw err;
  }
  try {
    const { data, headers } = await fetchJSON(OPENSKY + pathAndQuery, { headers: await openskyHeaders() });
    const rem = headers.get('x-rate-limit-remaining');
    if (rem != null) osCredits.remaining = Number(rem);
    return data;
  } catch (e) {
    if (e.status === 401 && HAS_OS_AUTH) osToken.exp = 0; // token expired: next call fetches a new one
    if (e.status === 429) {
      const wait = Number(e.headers && e.headers.get('x-rate-limit-retry-after-seconds')) || 3600;
      osCredits.retryAfter = Date.now() + wait * 1000;
      e.message = 'OpenSky lookup limit reached';
    }
    throw e;
  }
}

// Common airline IATA (2-letter) → ICAO (3-letter) codes, so "UA123" finds "UAL123".
const AIRLINES = {
  UA: 'UAL', AA: 'AAL', DL: 'DAL', WN: 'SWA', AS: 'ASA', B6: 'JBU', NK: 'NKS', F9: 'FFT', HA: 'HAL', G4: 'AAY',
  SY: 'SCX', MX: 'MXY', XP: 'VXP', QX: 'QXE', OO: 'SKW', YX: 'RPA', MQ: 'ENY', '9E': 'EDV', OH: 'JIA', YV: 'ASH',
  PT: 'PDT', ZW: 'AWI', C5: 'UCA', G7: 'GJS', FX: 'FDX', '5X': 'UPS', AC: 'ACA', WS: 'WJA', PD: 'POE', AM: 'AMX',
  Y4: 'VOI', VB: 'VIV', BA: 'BAW', VS: 'VIR', LH: 'DLH', AF: 'AFR', KL: 'KLM', IB: 'IBE', AY: 'FIN', SK: 'SAS',
  LX: 'SWR', OS: 'AUA', SN: 'BEL', TP: 'TAP', EI: 'EIN', FR: 'RYR', U2: 'EZY', W6: 'WZZ', TK: 'THY', EK: 'UAE',
  QR: 'QTR', EY: 'ETD', SQ: 'SIA', CX: 'CPA', NH: 'ANA', JL: 'JAL', KE: 'KAL', OZ: 'AAR', CI: 'CAL', BR: 'EVA',
  QF: 'QFA', NZ: 'ANZ', VA: 'VOZ', CA: 'CCA', MU: 'CES', CZ: 'CSN', AI: 'AIC', LA: 'LAN', AV: 'AVA', CM: 'CMP',
  ET: 'ETH', SA: 'SAA', MS: 'MSR', LY: 'ELY', PR: 'PAL', TG: 'THA', MH: 'MAS', GA: 'GIA', VN: 'HVN', '6E': 'IGO',
};

function callsignCandidates(q) {
  const c = new Set([q]);
  const m = q.match(/^([A-Z0-9]{2})(\d{1,4}[A-Z]?)$/);
  if (m && AIRLINES[m[1]]) c.add(AIRLINES[m[1]] + m[2].replace(/^0+(?=\d)/, ''));
  const m3 = q.match(/^([A-Z]{3})0+(\d+[A-Z]?)$/);
  if (m3) c.add(m3[1] + m3[2]);
  return c;
}

function shapeState(s) {
  const m2ft = 3.28084;
  const alt = s[7] != null ? s[7] : s[13];
  return {
    icao24: s[0],
    callsign: (s[1] || '').trim(),
    country: s[2],
    posTime: (s[3] || s[4]) * 1000,
    lat: s[6],
    lon: s[5],
    altFt: alt != null ? Math.round(alt * m2ft) : null,
    onGround: s[8],
    gsKt: s[9] != null ? Math.round(s[9] * 1.94384) : null,
    track: s[10],
    vsFpm: s[11] != null ? Math.round(s[11] * 196.85) : 0,
    squawk: s[14],
  };
}

// ---------- free ADS-B networks (readsb "v2" API format) ----------
const ADSB_SOURCES = config.adsbSources;

function shapeAdsb(a, nowMs) {
  const ground = a.alt_baro === 'ground';
  const alt = ground ? 0 : (typeof a.alt_baro === 'number' ? a.alt_baro : typeof a.alt_geom === 'number' ? a.alt_geom : null);
  const vs = typeof a.baro_rate === 'number' ? a.baro_rate : typeof a.geom_rate === 'number' ? a.geom_rate : 0;
  return {
    icao24: String(a.hex || '').replace(/^~/, ''),
    callsign: String(a.flight || '').trim(),
    country: a.r ? `Reg. ${a.r}` : '',
    posTime: nowMs - (Number(a.seen_pos) || 0) * 1000,
    lat: a.lat, lon: a.lon,
    altFt: alt != null ? Math.round(alt) : null,
    onGround: ground,
    gsKt: typeof a.gs === 'number' ? Math.round(a.gs) : null,
    track: typeof a.track === 'number' ? a.track : (typeof a.true_heading === 'number' ? a.true_heading : null),
    vsFpm: Math.round(vs),
    squawk: a.squawk || null,
    type: a.t || '',
  };
}

// Returns a shaped state, or null if the networks answered but can't see the flight.
// Throws only if every source is unreachable.
async function adsbLookup(q, knownHex) {
  adsbLookup.lastAnswered = false;
  const paths = [];
  if (knownHex) paths.push(`/hex/${knownHex}`);
  if (/^[0-9A-F]{6}$/.test(q)) paths.push(`/hex/${q.toLowerCase()}`);
  for (const c of callsignCandidates(q)) paths.push(`/callsign/${c}`);
  let lastErr = null;
  for (const base of ADSB_SOURCES) {
    let answered = false;
    for (const p of paths) {
      try {
        const { data } = await fetchJSON(base + p, { timeout: 10000 });
        answered = true;
        const now = (data && data.now) || Date.now();
        const hits = ((data && data.ac) || []).filter((a) => typeof a.lat === 'number' && typeof a.lon === 'number');
        if (hits.length) {
          hits.sort((a, b) => (a.seen_pos || 0) - (b.seen_pos || 0));
          adsbLookup.lastAnswered = true;
          return shapeAdsb(hits[0], now);
        }
      } catch (e) {
        lastErr = e;
        if (!answered) break; // this source is down or rate-limiting: try the next one
      }
    }
    if (answered) adsbLookup.lastAnswered = true; // empty here; another network may still see it
  }
  if (adsbLookup.lastAnswered) return null;
  throw lastErr || new Error('No live-flight source reachable');
}

const tracked = new Map(); // query → { icao24, state, at, pending }
const trackPaths = new Map(); // icao24 → { path, at }

async function findFlight(q) {
  const entry = tracked.get(q) || {};
  tracked.set(q, entry);
  if (entry.state && Date.now() - entry.at < FLIGHT_REFRESH) return entry;
  if (entry.pending) return entry.pending;

  entry.pending = (async () => {
    // 1) Free community ADS-B networks (work from hosting services like Render).
    let state = null;
    try {
      state = await adsbLookup(q, entry.icao24);
    } catch (e) {
      state = null; // all ADS-B sources unreachable: fall through to OpenSky
    }
    if (state) return remember(entry, state);
    if (adsbLookup.lastAnswered || !config.openskyAllowed) {
      // ADS-B networks answered but don't see this flight right now (or OpenSky isn't allowed: commercial mode).
      const err = new Error(`No live aircraft found for “${q}”. Check the flight is in the air right now, and try the airline’s 3-letter code (e.g. UAL123 instead of UA123).`);
      err.status = 404;
      throw err;
    }
    // 2) OpenSky as a last resort. Cheap lookup (1 credit): a small box around where the plane was last seen.
    if (entry.state && entry.state.lat != null) {
      const { lat, lon } = entry.state;
      const d = 2.4; // 4.8° × 4.8° ≈ 23 sq° → the cheapest OpenSky price tier
      const box = `lamin=${(lat - d).toFixed(3)}&lomin=${(lon - d).toFixed(3)}&lamax=${(lat + d).toFixed(3)}&lomax=${(lon + d).toFixed(3)}`;
      const data = await opensky(`/states/all?${box}`);
      const s = (data && data.states || []).find((v) => v[0] === entry.icao24);
      if (s) state = shapeState(s);
    }
    // Full lookup (4 credits): search every airborne aircraft by callsign or transponder code.
    if (!state) {
      const data = await opensky('/states/all');
      const cands = callsignCandidates(q);
      const hex = q.toLowerCase();
      const s = (data && data.states || []).find((v) => cands.has((v[1] || '').trim().toUpperCase()) || v[0] === hex || v[0] === entry.icao24);
      if (s) state = shapeState(s);
    }
    if (!state) {
      const err = new Error(`No live aircraft found for “${q}”. Check the flight is airborne now and try the airline's ICAO callsign (e.g. UAL123 instead of UA123).`);
      err.status = 404;
      throw err;
    }
    return remember(entry, state);
  })().finally(() => { entry.pending = null; });
  return entry.pending;
}

// Where the plane has been since we started watching it (server-wide, per aircraft).
const trails = new Map(); // icao24 → [[lat, lon, altFt, ms], ...]
function remember(entry, state) {
  entry.icao24 = state.icao24;
  entry.state = state;
  entry.at = Date.now();
  const tr = trails.get(state.icao24) || [];
  const last = tr[tr.length - 1];
  if (!last || last[0] !== state.lat || last[1] !== state.lon) tr.push([state.lat, state.lon, state.altFt, state.posTime || Date.now()]);
  if (tr.length > 720) tr.splice(0, tr.length - 720);
  trails.set(state.icao24, tr);
  if (trails.size > 500) trails.delete(trails.keys().next().value);
  return entry;
}

// Departure and arrival airports for an airline flight (adsb.lol route database).
const routes = new Map(); // callsign → { at, route }
async function flightRoute(callsign, lat, lon) {
  if (!/^[A-Z]{3}\d{1,4}[A-Z]?$/.test(callsign || '')) return null;
  const c = routes.get(callsign);
  if (c && Date.now() - c.at < 30 * 60000) return c.route;
  let route = null;
  try {
    const { data } = await fetchJSON('https://api.adsb.lol/api/0/routeset', {
      method: 'POST', timeout: 10000,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ planes: [{ callsign, lat, lng: lon }] }),
    });
    const r = Array.isArray(data) ? data[0] : null;
    const ap = (r && r._airports) || [];
    if (ap.length >= 2) {
      const shape = (a) => ({ id: a.icao, iata: a.iata, name: a.location || a.name, lat: Number(a.lat), lon: Number(a.lon), elevFt: Number(a.alt_feet) || 0 });
      route = { origin: shape(ap[0]), dest: shape(ap[ap.length - 1]), plausible: r.plausible !== false };
    }
  } catch { route = null; }
  routes.set(callsign, { at: Date.now(), route });
  return route;
}

async function getTrackPath(icao24) {
  if (!config.openskyAllowed) return [];
  const c = trackPaths.get(icao24);
  if (c && Date.now() - c.at < 10 * 60 * 1000) return c.path;
  try {
    const data = await opensky(`/tracks/all?icao24=${icao24}&time=0`);
    const path = (data && data.path || []).filter((p) => p[1] != null).map((p) => [p[1], p[2], p[3] != null ? Math.round(p[3] * 3.28084) : null]);
    trackPaths.set(icao24, { path, at: Date.now() });
    return path;
  } catch {
    trackPaths.set(icao24, { path: (c && c.path) || [], at: Date.now() });
    return (c && c.path) || [];
  }
}

// ---------- airports (for the destination) ----------
const airports = new Map();
// Built-in worldwide list (OurAirports, public domain): [iata, icao, city, name, lat, lon, elevFt]
const AIRPORT_DB = (() => {
  const byCode = new Map();
  try {
    for (const [iata, icao, city, name, lat, lon, elev] of require('./lib/airports.json')) {
      const cleanCity = (city || name).split(/[(,]/)[0].trim();
      const a = { id: icao || iata, iata, name: cleanCity, fullName: name, lat, lon, elevFt: elev || 0 };
      byCode.set(iata, a);
      if (icao && !byCode.has(icao)) byCode.set(icao, a);
    }
  } catch { /* list missing: fall back to NOAA lookups only */ }
  return byCode;
})();

async function getAirport(id) {
  if (airports.has(id)) return airports.get(id);
  if (AIRPORT_DB.has(id)) { const a = { ...AIRPORT_DB.get(id) }; airports.set(id, a); return a; }
  const tries = [id];
  if (id.length === 3) tries.push('K' + id); // small US airports not in the list
  for (const t of tries) {
    let data = null;
    try { ({ data } = await fetchJSON(`${AWC}/airport?ids=${encodeURIComponent(t)}&format=json`)); } catch { continue; }
    const a = Array.isArray(data) && data[0];
    if (a && a.lat != null) {
      const out = { id: a.icaoId || t, iata: a.iataId, name: (a.name || '').trim(), lat: Number(a.lat), lon: Number(a.lon), elevFt: Number(a.elev) * 3.28084 || 0 };
      airports.set(id, out);
      return out;
    }
  }
  const err = new Error(`Couldn't find an airport with the code “${id}”. Try the 3-letter code on your ticket, like SFO or JFK.`);
  err.status = 404;
  throw err;
}

// Airport with its time zone (so "8:30 AM" means 8:30 at that airport).
async function getAirportWithZone(id) {
  const a = await getAirport(id);
  if (!a.tz) {
    try {
      const tz = await timeZoneFor(a.lat, a.lon, meteoFetch);
      a.tz = validZone(tz) ? tz : 'UTC';
    } catch {
      return { ...a, tz: 'UTC', tzGuess: true }; // try again next time
    }
  }
  return a;
}

// ---------- trip forecasts ----------
// Weather is cached per map square (about 15 miles across), so a live flight that moves a little
// between updates, or two people checking the same route, reuse what we already have.
const CELL = 0.25;
const snap = (v) => Math.round(v / CELL) * CELL;
const cellKey = (p) => `${snap(p.lat).toFixed(2)},${snap(p.lon).toFixed(2)}`;
const weatherCells = new Map(); // "lat,lon" → [{ at, from, to, sampler }] (a few time windows each)
const WEATHER_FRESH = 60 * 60000, WEATHER_STALE_OK = 12 * 3600000;
async function cachedWeather(points, fromMs, toMs) {
  const keys = points.map(cellKey);
  const covers = (c) => c.from <= fromMs - 30 * 60000 && c.to >= toMs + 60 * 60000;
  const best = (k, maxAge) => {
    const now = Date.now();
    return (weatherCells.get(k) || []).filter((c) => covers(c) && now - c.at < maxAge).sort((a, b) => b.at - a.at)[0] || null;
  };
  const need = [...new Set(keys.filter((k) => !best(k, WEATHER_FRESH)))];
  let error = null;
  if (need.length) {
    const pts = need.map((k) => { const [lat, lon] = k.split(',').map(Number); return { lat, lon }; });
    try {
      const samplers = await routeWeather(pts, fromMs, toMs, meteoFetch);
      const at = Date.now();
      need.forEach((k, i) => {
        const list = (weatherCells.get(k) || []).filter((c) => at - c.at < WEATHER_STALE_OK).slice(-3);
        list.push({ at, from: fromMs - 3600000, to: toMs + 2 * 3600000, sampler: samplers[i] });
        weatherCells.delete(k);
        weatherCells.set(k, list);
      });
      while (weatherCells.size > 3000) weatherCells.delete(weatherCells.keys().next().value);
    } catch (e) {
      error = e; // fall back to older weather we already have, if any
    }
  }
  const out = keys.map((k) => { const c = best(k, WEATHER_STALE_OK); return c ? c.sampler : null; });
  if (error && !out.some(Boolean)) throw error;
  return out.map((f) => f || (() => null));
}

// Open-Meteo (the free weather forecast) allows a limited number of lookups per minute and per day.
// Ask one at a time, and when it says "busy" (429), wait and try again instead of failing.
let meteoChain = Promise.resolve(), meteoBusyUntil = 0;
const METEO_RETRY_MS = process.env.METEO_FAST_RETRY ? [20, 40] : [3000, 8000];
let meteoActive = 0;
const meteoWaiting = [];
function meteoUrl(url) {
  if (!config.openMeteoKey) return url;
  const u = url.replace('https://api.open-meteo.com/', 'https://customer-api.open-meteo.com/');
  return u + (u.includes('?') ? '&' : '?') + 'apikey=' + encodeURIComponent(config.openMeteoKey);
}
function meteoFetch(url, opts = {}) {
  url = meteoUrl(url);
  if (config.openMeteoKey) {
    // Paid plan: up to 6 lookups at once, still retrying if it says "busy".
    const run = async () => {
      for (let i = 0; ; i++) {
        try { return await fetchJSON(url, opts); } catch (e) {
          if (e.status !== 429 || i >= METEO_RETRY_MS.length) throw e;
          await new Promise((r) => setTimeout(r, METEO_RETRY_MS[i]));
        }
      }
    };
    return new Promise((resolve, reject) => {
      const go = () => { meteoActive++; run().then(resolve, reject).finally(() => { meteoActive--; const n = meteoWaiting.shift(); if (n) n(); }); };
      if (meteoActive < 6) go(); else meteoWaiting.push(go);
    });
  }
  const optional = opts.optional;
  const run = async () => {
    for (let i = 0; ; i++) {
      if (optional && Date.now() < meteoBusyUntil) throw Object.assign(new Error('api.open-meteo.com is busy'), { status: 429 });
      try {
        return await fetchJSON(url, opts);
      } catch (e) {
        if (e.status !== 429) throw e;
        meteoBusyUntil = Date.now() + 60000;
        if (optional || i >= METEO_RETRY_MS.length) throw e;
        await new Promise((r) => setTimeout(r, METEO_RETRY_MS[i]));
      }
    }
  };
  const p = meteoChain.then(run, run);
  meteoChain = p.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 150)));
  return p;
}

// "Future radar" for planned flights: only fetched when someone turns the radar switch on.
const radarCache = new Map();
async function radarForecast(params) {
  const path = (params.get('path') || '').split(';').map((s) => s.split(',').map(Number))
    .filter((p) => p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180).slice(0, 200);
  const from = Number(params.get('from')), to = Number(params.get('to'));
  if (path.length < 2 || !Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 24 * 3600000) {
    throw Object.assign(new Error('Bad radar request'), { status: 400 });
  }
  const key = `${path[0]}>${path[path.length - 1]}@${Math.floor(from / 3600000)}-${Math.floor(to / 3600000)}`;
  const hit = radarCache.get(key);
  if (hit && Date.now() - hit.at < 60 * 60000) return hit.radar;
  const radar = await forecastRadar(path, from, to, (u, o) => meteoFetch(u, { ...o, optional: true }));
  radarCache.set(key, { at: Date.now(), radar });
  if (radarCache.size > 100) radarCache.delete(radarCache.keys().next().value);
  return radar;
}
const withRadar = (out) => out; // radar now loads separately, on demand

const MAX_AHEAD_DAYS = 15;
async function tripForecast(params) {
  const code = (v) => (v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const toCode = code(params.get('to'));
  const dest = toCode ? await getAirportWithZone(toCode) : null;
  let turbData = null;
  try { turbData = await getTurbulence(); } catch { /* forecast still works without live reports */ }
  const now = Date.now();

  // Already in the air: start from the plane's current position.
  if (params.get('lat') != null) {
    const n = (k) => (params.get(k) != null && params.get(k) !== '' ? Number(params.get(k)) : null);
    const live = { altFt: n('alt'), gsKt: n('gs'), track: n('track'), vsFpm: n('vs') || 0 };
    const lat = n('lat'), lon = n('lon');
    if (!isFinite(lat) || !isFinite(lon)) { const e = new Error('Missing position'); e.status = 400; throw e; }
    let path = null;
    const q = (params.get('q') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (fa.enabled && q && dest) {
      const info = await fa.currentFlight(q).catch(() => null);
      const sameDest = info && info.dest && (info.dest.iata === dest.iata || info.dest.id === dest.id);
      const plan = sameDest ? await fa.filedRoute(info.faId).catch(() => null) : null;
      path = plan ? remainingPath(plan, [lat, lon]) : null;
    }
    const out = await forecastTrip({ origin: { lat, lon, elevFt: 0, code: 'current position' }, dest: dest ? { ...dest, code: dest.iata || dest.id } : null, departUtc: now, live, path, turb: turbData, getWeather: cachedWeather, now });
    return { ...out, live: true, dest };
  }

  const fromCode = code(params.get('from'));
  if (!fromCode || !toCode) { const e = new Error('Enter both a departure and an arrival airport.'); e.status = 400; throw e; }
  if (fromCode === toCode) { const e = new Error('Departure and arrival airports are the same.'); e.status = 400; throw e; }
  const origin = await getAirportWithZone(fromCode);
  const depart = params.get('depart') || 'now';
  let departUtc = depart === 'now' ? now : localToUtc(depart, origin.tz);
  if (!isFinite(departUtc)) { const e = new Error('Pick a departure date and time.'); e.status = 400; throw e; }
  if (departUtc < now - 60 * 60000) { const e = new Error('That departure time has already passed. For a flight in the air now, use “Live flight”.'); e.status = 400; throw e; }
  if (departUtc > now + MAX_AHEAD_DAYS * 86400000) { const e = new Error(`Weather forecasts only reach about ${MAX_AHEAD_DAYS} days ahead. Check back closer to your trip.`); e.status = 400; throw e; }
  departUtc = Math.max(departUtc, now - 60 * 60000);
  const out = await forecastTrip({
    origin: { ...origin, code: origin.iata || origin.id }, dest: { ...dest, code: dest.iata || dest.id },
    departUtc, turb: turbData, getWeather: cachedWeather, now,
  });
  return withRadar({ ...out, live: false, origin, dest });
}

// A flight number that hasn't taken off yet: forecast it at its scheduled takeoff time (needs FlightAware).
async function upcomingForecast(q) {
  if (!fa.enabled) { const e = new Error('Looking up a flight before takeoff needs the FlightAware key. Use “Plan a trip” with the airports and time instead.'); e.status = 400; throw e; }
  const cands = [...callsignCandidates(q)].sort((a, b) => b.length - a.length);
  let up = null, airborne = null;
  for (const c of cands) {
    up = await fa.upcomingFlight(c);
    if (up) break;
    const cur = await fa.currentFlight(c);
    if (cur && cur.departed && !cur.arrivedAt) { airborne = cur; break; }
  }
  if (!up && airborne) return { airborne: true, ident: airborne.ident };
  if (!up) { const e = new Error(`Couldn’t find an upcoming flight “${q}” in the next 2 days. Check the flight number, or use “Plan a trip”.`); e.status = 404; throw e; }
  if (!up.origin || !up.dest) { const e = new Error('FlightAware doesn’t list the airports for this flight yet.'); e.status = 404; throw e; }
  const place = async (a) => {
    for (const c of [a.id, a.iata].filter(Boolean)) {
      try { const g = await getAirportWithZone(c); return { ...g, iata: a.iata || g.iata, name: g.name, city: a.name, tz: a.tz || g.tz }; } catch { /* next */ }
    }
    const e = new Error(`Couldn’t find airport ${a.iata || a.id}.`); e.status = 404; throw e;
  };
  const [origin, dest] = await Promise.all([place(up.origin), place(up.dest)]);
  const plan = await fa.filedRoute(up.faId).catch(() => null);
  let turbData = null;
  try { turbData = await getTurbulence(); } catch { /* optional */ }
  const now = Date.now();
  const departUtc = Math.max(up.takeoffMs || now, now);
  const out = await forecastTrip({
    origin: { ...origin, code: origin.iata || origin.id }, dest: { ...dest, code: dest.iata || dest.id },
    departUtc, path: plan, cruiseFt: up.filedAltitudeFt, turb: turbData, getWeather: cachedWeather, now,
  });
  return withRadar({
    ...out, live: false, origin, dest,
    upcoming: {
      ident: up.ident, identIata: up.identIata, airline: airlineName(up.ident), aircraft: aircraftName(up.aircraftType),
      takeoffMs: up.takeoffMs, scheduledOut: up.scheduledOut, status: up.status, cancelled: up.cancelled, filedRoute: Boolean(plan),
    },
  });
}

// Non-subscribers get the overall rating only (see lib/access.js); their first flight is on the house.
async function gated(o, gate) {
  if (gate.level === 'locked' && !o.airborne) return lockForecast(o);
  await gate.consume();
  return { ...o, access: gate.level };
}

// ---------- many users: share answers, limit runaway use ----------
// Identical questions asked at the same time (or within a few minutes) get one shared answer.
const answers = new Map(); // key → { at, ttl, promise }
function shared(key, ttlMs, fn) {
  const hit = answers.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.promise;
  const promise = fn();
  answers.set(key, { at: Date.now(), ttl: ttlMs, promise });
  promise.catch(() => answers.delete(key));
  if (answers.size > 2000) for (const [k, v] of answers) if (Date.now() - v.at > v.ttl) answers.delete(k);
  return promise;
}

// Per-visitor limits, so one stuck page or script can't run up the paid data plans.
const buckets = new Map(); // ip → { general: [tokens, at], lookup: [tokens, at] }
function clientIp(req) {
  if (config.trustProxy && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}
function allow(ip, kind, perMin) {
  let b = buckets.get(ip);
  if (!b) { b = {}; buckets.set(ip, b); }
  const now = Date.now();
  const [tokens, at] = b[kind] || [perMin, now];
  const refilled = Math.min(perMin, tokens + ((now - at) / 60000) * perMin);
  if (refilled < 1) { b[kind] = [refilled, now]; return false; }
  b[kind] = [refilled - 1, now];
  return true;
}
setInterval(() => { const cut = Date.now() - 10 * 60000; for (const [ip, b] of buckets) if (Object.values(b).every(([, at]) => at < cut)) buckets.delete(ip); }, 5 * 60000).unref();

function readBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Request too large'), { status: 400 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('Bad request'), { status: 400 })); } });
    req.on('error', reject);
  });
}

// ---------- iPhone app: notifications and subscriptions ----------
const store = createStore(config);
const apns = createApns({ ...config.apns, bundleId: config.bundleId });
const access = createAccess({ mode: config.paywall, secret: config.proSecret, compDevices: config.proTestDevices, store, freeFirstFlight: config.freeFirstFlight });
const flightNorm = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
const tokenOk = (t) => typeof t === 'string' && /^[0-9a-fA-F]{32,200}$/.test(t);

function infoFromForecast(o, q) {
  const up = o.upcoming || {};
  return {
    ident: up.identIata || up.ident || q,
    departUtc: o.departUtc, arriveUtc: o.arriveUtc,
    originTz: o.origin && o.origin.tz, destCode: o.dest && (o.dest.iata || o.dest.id),
    destCity: o.dest && (o.dest.city || o.dest.name),
    rating: o.rating ? { label: o.rating.label, headline: o.rating.headline, score: o.rating.score } : null,
  };
}
async function liveInfo(q) {
  const entry = await findFlight(q);
  const ri = await liveRouteInfo(entry.state).catch(() => ({}));
  const dest = ri.route && ri.route.dest;
  return { ident: entry.state.callsign || q, seenAirborne: !entry.state.onGround, airborne: !entry.state.onGround, pos: entry.state, destCode: dest && (dest.iata || dest.id), destCity: dest && (dest.city || dest.name) };
}
const notifier = createNotifier({
  store, apns,
  deps: {
    async lookup(q) {
      try {
        const o = await upcomingForecast(q);
        if (!o.airborne) return infoFromForecast(o, q);
      } catch (e) {
        if (e.status !== 404 && e.status !== 400) throw e;
      }
      try {
        return await liveInfo(q);
      } catch (e) {
        const err = new Error(`Couldn’t find flight “${q}” taking off in the next 2 days or in the air now. Check the flight number, like DL173.`);
        err.status = 404; throw err;
      }
    },
    async upcoming(q) {
      const o = await upcomingForecast(q);
      return o.airborne ? { seenAirborne: true } : infoFromForecast(o, q);
    },
    async position(q) { return (await findFlight(q)).state; },
    async liveForecast(pos, destCode, q) {
      const params = new URLSearchParams({ lat: pos.lat, lon: pos.lon, alt: pos.altFt || 0, gs: pos.gsKt || 0, track: pos.track || 0, vs: pos.vsFpm || 0, q });
      if (destCode) params.set('to', destCode);
      return tripForecast(params);
    },
  },
});

// The app sends the phone's App Store subscription (a receipt signed by Apple).
function proUntilFrom(transaction) {
  if (!transaction) return { pro: false, until: 0 };
  const r = proFromTransaction(transaction, { bundleId: config.bundleId, productIds: config.proProductIds, allowSandbox: config.allowSandboxPurchases });
  return { pro: r.pro, until: r.pro ? r.until : 0, reason: r.reason };
}

async function appRoute(req, res, p, url) {
  if (p === '/api/watch' && req.method === 'POST') {
    const b = await readBody(req);
    const q = flightNorm(b.flight);
    if (!tokenOk(b.deviceToken)) return send(res, 400, { error: 'Notifications aren’t set up on this phone yet.' });
    if (!q) return send(res, 400, { error: 'Enter a flight number, like DL173.' });
    const sub = proUntilFrom(b.transaction);
    const { flight } = await notifier.addWatch({ token: b.deviceToken, env: b.env, q, proUntil: sub.until });
    return send(res, 200, {
      ok: true, pro: sub.pro, flight: { ident: flight.ident || q, departUtc: flight.departUtc || null, destCity: flight.destCity || null, airborne: Boolean(flight.airborne) },
      message: sub.pro
        ? `You’ll get the forecast before takeoff, a heads-up before bumpy patches, and a note when you land.`
        : `You’ll get the forecast about 2 hours before takeoff and a note when you land.`,
    });
  }
  if (p === '/api/watch' && req.method === 'DELETE') {
    const b = await readBody(req);
    if (!tokenOk(b.deviceToken)) return send(res, 400, { error: 'Missing phone.' });
    await notifier.removeWatch(b.deviceToken, flightNorm(b.flight));
    return send(res, 200, { ok: true });
  }
  if (p === '/api/watches' && req.method === 'POST') {
    const b = await readBody(req);
    if (!tokenOk(b.deviceToken)) return send(res, 400, { error: 'Missing phone.' });
    return send(res, 200, { flights: await notifier.listWatches(b.deviceToken) });
  }
  if (p === '/api/pro-pass' && req.method === 'POST') {
    // The app trades Apple's signed receipt for a pass the page sends with every request (as a cookie).
    const b = await readBody(req);
    if (!devOk(b.device)) return send(res, 400, { error: 'Missing phone ID.' });
    const comp = config.proTestDevices.includes(b.device);
    const sub = comp ? { pro: true, until: Date.now() + 30 * 86400000 } : proUntilFrom(b.transaction);
    if (!sub.pro) return send(res, 200, { pro: false });
    const until = Math.min(sub.until, Date.now() + 8 * 86400000); // re-checked with Apple at least weekly
    return send(res, 200, { pro: true, pass: access.issuePass(b.device, until), until });
  }
  if (p === '/api/subscription' && req.method === 'POST') {
    const b = await readBody(req);
    const sub = proUntilFrom(b.transaction);
    if (tokenOk(b.deviceToken)) await notifier.setPro(b.deviceToken, sub.until);
    return send(res, 200, { pro: sub.pro, until: sub.until || null });
  }
  return null;
}

// ---------- HTTP routes ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

// A fingerprint of the page's files, so phones never mix an old page with new code.
const ASSET_VERSION = require('crypto').createHash('sha1')
  .update(['app.js', 'style.css', 'mapkit-shim.js'].map((f) => { try { return fs.readFileSync(path.join(PUBLIC_DIR, f)); } catch { return ''; } }).join('|'))
  .digest('hex').slice(0, 10);

function serveStatic(req, res, pathname) {
  const pretty = { '/': 'index.html', '/privacy': 'privacy.html', '/terms': 'terms.html', '/support': 'support.html', '/about': 'about.html' };
  const rel = pretty[pathname] || decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    const ext = path.extname(file);
    if (ext === '.html' || ext === '.json') {
      // Fill in the app's name, support email and settings.
      const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const out = buf.toString('utf8')
        .replace(/\{\{APP_NAME\}\}/g, ext === '.json' ? config.appName.replace(/"/g, '') : esc(config.appName))
        .replace(/\{\{COMPANY\}\}/g, esc(config.companyName))
        .replace(/\{\{SUPPORT_EMAIL\}\}/g, esc(config.supportEmail || 'the email address on our App Store page'))
        .replace(/\{\{CONFIG_JSON\}\}/g, JSON.stringify(publicConfig()).replace(/</g, '\\u003c'))
        .replace(/\{\{V\}\}/g, ASSET_VERSION);
      res.writeHead(200, { 'Content-Type': MIME[ext], 'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache' });
      return res.end(out);
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'public, max-age=300' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  try {
    if (p === '/healthz') return send(res, 200, { ok: true });
    if (p.startsWith('/api/')) {
      const ip = clientIp(req);
      if (!allow(ip, 'general', config.rateLimitPerMin)) return send(res, 429, { error: 'Too many requests. Try again in a minute.' }, { 'Retry-After': '30' });
      const costly = ['/api/flight', '/api/upcoming', '/api/forecast', '/api/radar', '/api/watch'].includes(p);
      if (costly && !allow(ip, 'lookup', config.lookupLimitPerMin)) return send(res, 429, { error: 'Too many flight lookups. Try again in a minute.' }, { 'Retry-After': '30' });
    }
    if (p === '/api/config') return send(res, 200, publicConfig());
    const handled = await appRoute(req, res, p, url);
    if (handled !== null) return handled;
    if (p === '/api/turbulence') {
      if ((await access.check(req, '*')).level === 'locked') return send(res, 402, { locked: true, error: 'Pilot reports are part of Pro.' });
      const data = await getTurbulence();
      const { official: _skip, ...rest } = data; // the full 12-hour official forecast is only used for scoring
      return send(res, 200, { ...rest, error: turb.error });
    }
    if (p === '/api/flight') {
      const q = (url.searchParams.get('q') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!q || q.length > 8) return send(res, 400, { error: 'Enter a flight callsign like UAL123 or a 6-character transponder code.' });
      const gate = await access.check(req, `flt:${q}`);
      if (gate.level === 'locked') return send(res, 402, { locked: true, error: 'Live tracking is part of Pro.' });
      const entry = await findFlight(q);
      await gate.consume();
      const withPath = url.searchParams.get('path') === '1';
      const st = entry.state;
      const ri = await liveRouteInfo(st);
      const seen = trails.get(entry.icao24) || [];
      // Real flown path: FlightAware's track up to when it was fetched, then our own live positions.
      const lastFa = ri.track && ri.track.length ? ri.track[ri.track.length - 1][3] : 0;
      const trail = [...(ri.track || []), ...seen.filter((p) => !lastFa || p[3] > lastFa)].map((p) => [+p[0].toFixed(4), +p[1].toFixed(4)]);
      const type = st.type || (ri.info && ri.info.aircraftType) || '';
      return send(res, 200, {
        flight: { ...st, aircraft: aircraftName(type), airline: airlineName(st.callsign), faStatus: ri.info ? ri.info.status : null, landed: Boolean(st.onGround && ri.info && ri.info.departed) },
        route: ri.route,
        trail,
        trailIsComplete: Boolean(ri.track && ri.track.length),
        plan: ri.plan,
        pathSource: ri.source,
        path: withPath ? await getTrackPath(entry.icao24) : undefined,
        fetchedAt: entry.at,
        refreshSec: FLIGHT_REFRESH / 1000,
        creditsRemaining: osCredits.remaining,
        authenticated: HAS_OS_AUTH,
        access: gate.level,
      });
    }
    if (p === '/api/airport') {
      const id = (url.searchParams.get('id') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (id.length < 3 || id.length > 4) return send(res, 400, { error: 'Use a 3- or 4-letter airport code like JFK or KJFK.' });
      return send(res, 200, await getAirport(id));
    }
    if (p === '/api/pireps') {
      if ((await access.check(req, null)).level === 'locked') return send(res, 402, { locked: true, error: 'Pilot reports are part of Pro.' });
      return send(res, 200, await getPirepFeed());
    }
    if (p === '/api/upcoming') {
      const q = (url.searchParams.get('q') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!q) return send(res, 400, { error: 'Enter a flight number, like DL173.' });
      const gate = await access.check(req, `flt:${q}`);
      const o = await shared(`up:${q}`, 2 * 60000, () => upcomingForecast(q));
      return send(res, 200, await gated(o, gate));
    }
    if (p === '/api/forecast') {
      // Planned trips: the same route and time asked by many people → one shared answer for 5 minutes.
      const sp = url.searchParams;
      if (sp.get('lat') == null) {
        const key = `plan:${(sp.get('from') || '').toUpperCase()}>${(sp.get('to') || '').toUpperCase()}@${sp.get('depart') || ''}`;
        const gate = await access.check(req, `${key.slice(0, key.indexOf('@') + 11)}`); // same trip, same day
        return send(res, 200, await gated(await shared(key, 5 * 60000, () => tripForecast(sp)), gate));
      }
      const f = (sp.get('f') || sp.get('q') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const gate = await access.check(req, f ? `flt:${f}` : null);
      if (gate.level === 'locked') return send(res, 402, { locked: true, error: 'Live tracking is part of Pro.' });
      return send(res, 200, await tripForecast(sp));
    }
    if (p === '/api/storms') {
      // Thunderstorm warnings worldwide (US and international SIGMETs): the weather layer where there's no radar.
      const data = await getTurbulence();
      const now = Date.now();
      const storms = (data.areas || [])
        .filter((a) => a.kind === 'Convective SIGMET' && (a.to == null || a.to > now))
        .map((a) => ({ poly: a.poly.map(([la, lo]) => [+la.toFixed(3), +lo.toFixed(3)]), from: a.from, to: a.to, topFt: a.topFt, region: a.region || '' }));
      return send(res, 200, { storms, updated: data.updated || now });
    }
    if (p === '/api/radar') {
      if ((await access.check(req, '*')).level === 'locked') return send(res, 402, { locked: true, error: 'The rain forecast is part of Pro.' });
      return send(res, 200, await radarForecast(url.searchParams));
    }
    if (p === '/api/diagnostics') {
      // No secrets here: shows whether FlightAware is on, recent call results, and the shape of its answers.
      return send(res, 200, { flightaware: { enabled: fa.enabled, calls: fa.status.calls, lastError: fa.status.lastError, recent: fa.status.log, answerShapes: fa.status.samples } });
    }
    if (p === '/api/status') {
      return send(res, 200, { commercial: config.commercial, weatherPlan: config.openMeteoKey ? 'paid' : 'free', notifications: apns.enabled ? 'on' : 'off (dry run)', storage: store.kind, flightaware: { enabled: fa.enabled, lastError: fa.status.lastError, calls: fa.status.calls }, flightRefreshSec: FLIGHT_REFRESH / 1000, turbRefreshSec: TURB_REFRESH / 1000, authenticated: HAS_OS_AUTH, creditsRemaining: osCredits.remaining, turbulenceUpdated: turb.at || null, turbulenceError: turb.error });
    }
    if (p.startsWith('/api/')) return send(res, 404, { error: 'Unknown endpoint' });
    return serveStatic(req, res, p);
  } catch (e) {
    if (res.headersSent) return;
    const status = [400, 404, 429, 503].includes(e.status) ? e.status : 502;
    return send(res, status, { error: e.message || 'Something went wrong' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Turbulence Tracker running → http://localhost:${PORT}`);
    const lan = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
    if (lan.length) {
      console.log('');
      console.log('  On your iPhone (same Wi-Fi), open Safari and go to:');
      for (const ip of lan) console.log(`     http://${ip}:${PORT}`);
      console.log('');
    }
    console.log(`FlightAware real flight paths: ${fa.enabled ? 'ON' : 'off (set FLIGHTAWARE_API_KEY to turn on)'}`);
    console.log(`Mode: ${config.commercial ? 'commercial (App Store)' : 'personal'} · weather plan: ${config.openMeteoKey ? 'paid' : 'free'} · iPhone notifications: ${apns.enabled ? 'ON' : 'dry run (set APNS_* to turn on)'} · saved sign-ups: ${store.kind}`);
    if (config.commercial) {
      const missing = [!config.openMeteoKey && 'OPEN_METEO_API_KEY', !config.arcgisKey && 'ARCGIS_API_KEY', !apns.enabled && 'APNS_KEY_ID/APNS_TEAM_ID/APNS_KEY/APP_BUNDLE_ID'].filter(Boolean);
      if (missing.length) console.log(`⚠ App Store mode is missing: ${missing.join(', ')}`);
    }
    notifier.start();
    console.log(`Plane refresh every ${FLIGHT_REFRESH / 1000}s, turbulence every ${TURB_REFRESH / 60000} min. OpenSky account: ${HAS_OS_AUTH ? 'yes' : 'no (400 lookups/day)'}`);
  });
}

module.exports = { server, callsignCandidates, shapeState, notifier, store };
