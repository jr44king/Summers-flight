(function () {
  'use strict';
  // An old copy of the page is still saved on this phone: reload once to get the new one.
  if (!document.getElementById('sheet')) {
    let again = false;
    try { again = sessionStorage.getItem('reloadedForNew') !== '1'; sessionStorage.setItem('reloadedForNew', '1'); } catch { /* private mode */ }
    if (again) location.reload();
    return;
  }
  const $ = (id) => document.getElementById(id);
  // A tiny tap of vibration in the iPhone app (like native apps), and when a finger last touched the screen.
  const haptic = (style) => { try { window.webkit.messageHandlers.app.postMessage({ type: 'haptic', style: style || 'light' }); } catch { /* website */ } };
  let lastTouch = 0;
  ['touchstart', 'touchmove'].forEach((ev) => document.addEventListener(ev, () => { lastTouch = Date.now(); }, { passive: true, capture: true }));
  // No pinch-zooming the whole page like a website (Safari ignores the page's no-zoom setting); the map still zooms.
  ['gesturestart', 'gesturechange'].forEach((ev) => document.addEventListener(ev, (e) => { if (!e.target.closest || !e.target.closest('#map')) e.preventDefault(); }, { passive: false }));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem('tt.' + k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem('tt.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
  };

  const state = { mode: 'plan', result: null, live: null, liveTimer: null, fcTimer: null, fcAt: 0, refreshSec: 30, fetchedAt: 0, turb: null };

  // ---------- formatting ----------
  const fmtTime = (ms, tz) => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz || undefined }).format(ms);
  const fmtDay = (ms, tz) => new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: tz || undefined }).format(ms);
  const dur = (m) => { m = Math.round(m); if (m < 60) return `${m} min`; const h = Math.floor(m / 60), r = m % 60; return r ? `${h} h ${r} min` : `${h} h`; };
  const niceName = (a) => {
    if (!a) return '';
    const n = (a.name || '').split('/')[0].trim().toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
    return n || a.id;
  };
  const code = (a) => (a && (a.iata || a.id)) || '';
  const cityName = (a) => (a && a.name && a.name.includes('/') ? niceName(a) : a && a.name ? a.name : '');
  const ago = (ms) => {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return s < 10 ? 'just now' : `${s}s ago`;
    const m = Math.floor(s / 60);
    return m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60 ? (m % 60) + ' min ' : ''}ago`;
  };
  const cleanCode = (v) => v.toUpperCase().replace(/[^A-Z0-9]/g, '');

  // ---------- tabs ----------
  function setMode(mode) {
    const prev = state.mode;
    if (prev !== mode) haptic('select');
    state.mode = mode;
    $('tabPlan').setAttribute('aria-selected', mode === 'plan');
    $('tabLive').setAttribute('aria-selected', mode === 'live');
    $('tabFeed').setAttribute('aria-selected', mode === 'feed');
    $('planForm').classList.toggle('hidden', mode !== 'plan');
    $('liveForm').classList.toggle('hidden', mode !== 'live');
    $('feed').classList.toggle('hidden', mode !== 'feed');
    hideError();
    if (mode === 'feed') { $('results').classList.add('hidden'); updateLiveIntro(); loadFeed(); return; }
    clearTimeout(feedState.timer);
    if (prev === 'feed' && state.result && (mode === 'plan' ? !state.result.live : state.live)) { $('results').classList.remove('hidden'); updateLiveIntro(); return; }
    if (mode === 'plan') stopLive(true);
    $('results').classList.add('hidden');
    updateLiveIntro();
  }
  $('tabPlan').onclick = () => setMode('plan');
  $('tabLive').onclick = () => setMode('live');
  $('tabFeed').onclick = () => setMode('feed');

  // Live flight: show what you get (and recent flights) until a flight is on screen.
  function updateLiveIntro() {
    const show = state.mode === 'live' && $('results').classList.contains('hidden');
    $('liveIntro').classList.toggle('hidden', !show);
    if (!show) return;
    const recent = store.get('recentFlights') || [];
    $('liRecentWrap').classList.toggle('hidden', !recent.length);
    $('liRecent').innerHTML = '';
    recent.forEach((q) => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = q;
      b.onclick = () => { $('flight').value = q; $('liveForm').requestSubmit(); };
      $('liRecent').appendChild(b);
    });
  }
  new MutationObserver(updateLiveIntro).observe($('results'), { attributes: true, attributeFilter: ['class'] });

  // ---------- live pilot-report feed ----------
  const feedState = { data: null, timer: null, seen: null, filter: store.get('feedFilter') || 'bumpy', open: new Set() };
  const feedLevel = (s) => (s < 0.5 ? 'Smooth ride' : s < 0.75 ? 'Mostly smooth' : s < 1.5 ? 'Light bumps' : s < 2.25 ? 'Moderate bumps' : s < 3 ? 'Strong bumps' : 'Severe turbulence');
  const feedColor = (s) => (s < 0.75 ? '#34c759' : s < 1.5 ? '#c7cf2f' : s < 2.25 ? '#ff9500' : s < 3 ? '#ff3b30' : '#af52de');
  const ft = (v) => `${(Math.round(v / 1000)).toLocaleString()},000 ft`;
  const nm = (a, b) => {
    const r = Math.PI / 180, dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
    return 2 * 3440.065 * Math.asin(Math.min(1, Math.sqrt(h)));
  };

  function setFeedFilter(f) {
    feedState.filter = f; store.set('feedFilter', f);
    [...$('feedFilter').children].forEach((b) => b.setAttribute('aria-selected', b.dataset.f === f));
    renderFeed(false);
  }
  [...$('feedFilter').children].forEach((b) => { b.onclick = () => setFeedFilter(b.dataset.f); });
  setFeedFilter(feedState.filter);

  async function loadFeed() {
    clearTimeout(feedState.timer);
    let wait = 60;
    try {
      const d = await getJSON('/api/pireps');
      const firstLoad = !feedState.seen;
      const prevSeen = feedState.seen || new Set();
      feedState.data = d;
      wait = d.refreshSec || 60;
      const fresh = firstLoad ? new Set() : new Set(d.reports.filter((r) => !prevSeen.has(r.id)).map((r) => r.id));
      feedState.seen = new Set(d.reports.map((r) => r.id));
      renderFeed(fresh);
    } catch (e) {
      if (e.locked) {
        $('feedFresh').textContent = 'What pilots are reporting right now';
        $('feedList').innerHTML = '<li class="empty" style="display:block">Live pilot reports are part of Pro.<br><button type="button" class="unlockbtn" data-unlock>Try free for 3 days</button></li>';
        return;
      }
      $('feedFresh').textContent = 'Couldn’t load reports — retrying…';
      wait = 30;
    }
    if (state.mode === 'feed' && !document.hidden) feedState.timer = setTimeout(loadFeed, wait * 1000);
  }

  function renderFeed(fresh) {
    const d = feedState.data;
    if (!d) return;
    let list = d.reports;
    const f = feedState.filter;
    if (f === 'bumpy') list = list.filter((r) => r.intensity >= 0.75);
    let note = '';
    if (f === 'trip') {
      const o = state.result;
      if (!o) { $('feedList').innerHTML = '<li class="empty" style="display:block">Check a trip on the “Plan a trip” tab first, then come back to see reports along your route.</li>'; $('newCount').classList.add('hidden'); return; }
      const route = o.points.map((p) => [p.lat, p.lon]);
      list = list.filter((r) => route.some((p) => nm(p, [r.lat, r.lon]) < 100));
      note = o.live ? 'along this flight’s path' : `near ${code(o.origin)} → ${code(o.dest)}`;
    }
    const newOnes = fresh && fresh.size ? list.filter((r) => fresh.has(r.id)).length : 0;
    $('newCount').textContent = `${newOnes} new`;
    $('newCount').classList.toggle('hidden', !newOnes);
    if (!list.length) {
      $('feedList').innerHTML = `<li class="empty" style="display:block">${f === 'bumpy' ? 'No bumpy reports in the last 3 hours. Smooth skies.' : f === 'trip' ? `No pilot reports ${esc(note)} in the last 3 hours.` : 'No pilot reports right now.'}</li>`;
      return;
    }
    $('feedList').innerHTML = list.slice(0, 120).map((r) => {
      const alt = r.baseFt != null && r.topFt != null && r.topFt - r.baseFt >= 1000 ? `${(Math.round(r.baseFt / 1000)).toLocaleString()},000–${ft(r.topFt)}` : ft(r.altFt);
      return `<li data-id="${esc(r.id)}" class="${fresh && fresh.has && fresh.has(r.id) ? 'new' : ''}">
        <span class="d" style="background:${feedColor(r.intensity)}"></span>
        <span class="t">${esc(feedLevel(r.intensity))}${r.urgent ? '<span class="badge">URGENT</span>' : ''}</span>
        <span class="r" data-time="${r.time}">${esc(ago(r.time))}</span>
        <span class="lvl">${esc(alt)} · ${esc(r.place)}</span>
        ${r.aircraft ? `<span class="s">${esc(r.aircraft)}</span>` : ''}
        ${feedState.open.has(r.id) && r.raw ? `<span class="raw">${esc(r.raw)}</span>` : ''}
      </li>`;
    }).join('');
    // Fade the "new" highlight after a few seconds.
    setTimeout(() => document.querySelectorAll('#feedList li.new').forEach((li) => li.classList.remove('new')), 4000);
    updateFeedTimes();
  }
  function updateFeedTimes() {
    if (!feedState.data) return;
    $('feedFresh').textContent = `Updated ${ago(feedState.data.updated)} · ${feedState.data.reports.length} reports, last 3 hours`;
    document.querySelectorAll('#feedList [data-time]').forEach((el) => { el.textContent = ago(Number(el.dataset.time)); });
  }
  setInterval(() => { if (state.mode === 'feed') updateFeedTimes(); }, 5000);
  $('feedList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    const id = li.dataset.id;
    if (feedState.open.has(id)) feedState.open.delete(id); else feedState.open.add(id);
    renderFeed(false);
  });

  // ---------- errors & buttons ----------
  function showError(msg) { const e = $('error'); e.textContent = msg; e.classList.remove('hidden'); }
  function hideError() { $('error').classList.add('hidden'); }
  function busy(btn, on, label) {
    btn.disabled = on;
    btn.innerHTML = on ? `<span class="spin"></span>${esc(label)}` : esc(btn.dataset.label || btn.textContent);
  }
  ['planBtn', 'liveBtn'].forEach((id) => { $(id).dataset.label = $(id).textContent; });

  async function getJSON(url) {
    const r = await fetch(url);
    let data = null;
    try { data = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) throw Object.assign(new Error((data && data.error) || 'Something went wrong. Is the server still running on your Mac?'), { status: r.status, locked: Boolean(data && data.locked) });
    return data;
  }

  // ---------- plan form ----------
  const pad = (n) => String(n).padStart(2, '0');
  function defaultDeparture() {
    const d = new Date(Date.now() + 2 * 3600000);
    d.setMinutes(Math.ceil(d.getMinutes() / 15) * 15, 0, 0);
    return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: `${pad(d.getHours())}:${pad(d.getMinutes())}` };
  }
  (function initPlan() {
    const saved = store.get('plan') || {};
    const def = defaultDeparture();
    $('from').value = saved.from || '';
    $('to').value = saved.to || '';
    const savedWhen = saved.date && saved.time && Date.parse(`${saved.date}T${saved.time}`) > Date.now() ? saved : def;
    $('date').value = savedWhen.date; $('time').value = savedWhen.time;
    const today = new Date();
    $('date').min = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    const max = new Date(Date.now() + 15 * 86400000);
    $('date').max = `${max.getFullYear()}-${pad(max.getMonth() + 1)}-${pad(max.getDate())}`;
    $('flight').value = (store.get('live') || {}).flight || '';
    $('liveTo').value = ''; // no longer asked: the destination comes from the flight
  })();
  ['from', 'to', 'flight', 'liveTo'].forEach((id) => $(id).addEventListener('input', (e) => {
    const v = cleanCode(e.target.value); if (v !== e.target.value) e.target.value = v;
    if (id === 'from') $('fromName').textContent = '';
    if (id === 'to') $('toName').textContent = '';
  }));
  $('swapBtn').onclick = () => {
    const a = $('from').value; $('from').value = $('to').value; $('to').value = a;
    const n = $('fromName').textContent; $('fromName').textContent = $('toName').textContent; $('toName').textContent = n;
  };

  $('planForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    hideError();
    const from = cleanCode($('from').value), to = cleanCode($('to').value);
    if (!from || !to) return showError('Enter both airports, like SFO and JFK.');
    if (!$('date').value || !$('time').value) return showError('Pick a departure date and time.');
    document.activeElement && document.activeElement.blur();
    store.set('plan', { from, to, date: $('date').value, time: $('time').value });
    haptic('medium');
    busy($('planBtn'), true, 'Checking the skies…');
    try {
      const o = await getJSON(`/api/forecast?from=${from}&to=${to}&depart=${$('date').value}T${$('time').value}`);
      $('fromName').textContent = niceName(o.origin);
      $('toName').textContent = niceName(o.dest);
      const u = new URL(location.href);
      u.search = `?from=${from}&to=${to}&depart=${$('date').value}T${$('time').value}`;
      history.replaceState(null, '', u);
      render(o);
    } catch (err) {
      showError(err.message);
      $('results').classList.add('hidden');
    } finally {
      busy($('planBtn'), false);
    }
  });

  // ---------- results ----------
  // Inside the iPhone app: keep a copy of this flight on the phone, so it still shows with no Wi-Fi in the air.
  function saveForOffline(o) {
    const nat = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.app;
    if (!nat || !o || o.locked || !o.departUtc || !o.arriveUtc) return;
    const up = o.upcoming || {};
    const ident = up.identIata || up.ident || (state.live && state.live.q) || '';
    const from = o.origin ? code(o.origin) : '', to = o.dest ? code(o.dest) : '';
    try {
      nat.postMessage({
        type: 'saveFlight',
        flight: {
          id: ident || `${from}-${to}-${new Date(o.departUtc).toISOString().slice(0, 10)}`,
          ident, from, to,
          fromCity: o.origin ? (o.origin.city || cityName(o.origin)) : '', toCity: o.dest ? (o.dest.city || cityName(o.dest)) : '',
          departUtc: o.departUtc, arriveUtc: o.arriveUtc, live: Boolean(o.live),
          rating: { label: o.rating.label, color: o.rating.color, score: o.rating.score },
          bumps: (o.segments || []).filter((s) => s.level.key !== 'smooth').map((s) => ({
            startUtc: s.startUtc || o.departUtc + s.startT * 60000,
            minutes: Math.max(5, Math.round(s.minutes / 5) * 5),
            level: s.level.name, color: s.level.color,
            why: uniqueReasons(s.reasons || []).join(' · '),
          })),
          savedAt: Date.now(),
        },
      });
    } catch { /* older app */ }
  }

  function render(o, refit) {
    state.result = o;
    saveForOffline(o);
    document.querySelectorAll('#results > .hidden:not(#liveBar):not(#lockCard):not(#freeNote)').forEach((el) => el.classList.remove('hidden'));
    showLock(o);
    const r = o.rating;
    $('results').classList.remove('hidden');
    [...$('meter').children].forEach((el, i) => { el.style.background = i < r.score ? r.color : ''; });
    $('rLabel').textContent = r.label;
    $('rLabel').style.color = r.color;
    $('rHeadline').textContent = r.headline;
    [...$('peekMeter').children].forEach((el, i) => { el.style.background = i < r.score ? r.color : ''; });
    $('peekLabel').textContent = r.label;
    $('peekLabel').style.color = r.color;
    $('peekText').textContent = shortLine(o);
    $('peek').classList.remove('hidden');
    $('rAdvice').textContent = r.advice;

    const oTz = o.origin && o.origin.tz, dTz = o.dest && o.dest.tz;
    if (o.live) {
      $('rMeta').textContent = o.dest ? `To ${code(o.dest)} · about ${dur(o.durationMin)} left · lands around ${fmtTime(o.arriveUtc, dTz)}` : 'Next 2 hours on the current heading';
    } else {
      $('rMeta').textContent = `${code(o.origin)} → ${code(o.dest)} · ${fmtDay(o.departUtc, oTz)} · ${dur(o.durationMin)} · ${o.distanceMi.toLocaleString()} mi · cruising ${o.cruiseText}`;
    }

    // Strip: one block per forecast point.
    $('strip').innerHTML = o.points.map((p) => `<i style="flex:1;background:${p.color}"></i>`).join('');
    $('stripLabels').innerHTML = o.live
      ? `<span>Now</span><span>${o.dest ? 'Landing ' + esc(fmtTime(o.arriveUtc, dTz)) : '+2 h'}</span>`
      : `<span>Takeoff ${esc(fmtTime(o.departUtc, oTz))}</span><span>Landing ${esc(fmtTime(o.arriveUtc, dTz))}${dTz && oTz !== dTz ? ' local' : ''}</span>`;

    $('phases').innerHTML = o.phases.map((p) => `
      <li>
        <span class="d" style="background:${p.level.color}"></span>
        <span class="t">${esc(p.title)}</span>
        <span class="r">${esc(phaseTime(p, o))}</span>
        <span class="lvl">${esc(p.text)}</span>
      </li>`).join('');

    if (o.locked) {
      // Made-up rows, blurred: the real times never reach this phone.
      const fake = [['Light bumps', '45 min in', '10 min'], ['Moderate bumps', '2 h in', '20 min'], ['Light bumps', '3 h 10 min in', '5 min'], ['Light bumps', '4 h in', '10 min']];
      const n = o.bumpy ? 3 : 0; // the real number isn't sent either
      $('bumps').innerHTML = n
        ? fake.slice(0, n).map((f, i) => `<li class="lockedrow"><span class="d" style="background:${i % 2 ? '#ff9500' : '#c7cf2f'}"></span><span class="t">${f[0]}</span><span class="r">${f[1]}</span><span class="lvl">${f[2]}</span><span class="s">Why it happens</span></li>`).join('')
        : '<li class="empty" style="display:block">None expected. Enjoy the ride.</li>';
    } else if (o.segments.length) {
      $('bumps').innerHTML = o.segments.map((s, i) => `
        <li data-i="${i}">
          <span class="d" style="background:${s.level.color}"></span>
          <span class="t">${esc(s.level.name)}</span>
          <span class="r">${s.startT < 3 ? (o.live ? 'Now' : 'At takeoff') : `${o.live ? 'In ' : ''}${esc(dur(Math.round(s.startT / 5) * 5 || s.startT))}${o.live ? '' : ' in'}`}</span>
          <span class="lvl">${esc(dur(Math.max(5, Math.round(s.minutes / 5) * 5)))}</span>
          ${s.reasons.length ? `<span class="s">${esc(uniqueReasons(s.reasons).join(' · '))}</span>` : ''}
        </li>`).join('');
    } else {
      $('bumps').innerHTML = '<li class="empty" style="display:block">None expected. Enjoy the ride.</li>';
    }

    const c = o.confidence;
    $('accLabel').textContent = c.label;
    [...$('accDots').children].forEach((d, i) => d.classList.toggle('on', i < (c.score || 3)));
    $('accText').textContent = o.warnings && o.warnings.length ? o.warnings.join(' ') : '';
    // For flights more than a few hours away: say plainly that this is an estimate and to check again.
    const hoursAway = (o.departUtc - Date.now()) / 3600000;
    if (!o.live && hoursAway > 6) {
      const tz = o.origin && o.origin.tz;
      const dayKey = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: tz || undefined }).format(ms);
      const daysAway = Math.round((Date.parse(dayKey(o.departUtc)) - Date.parse(dayKey(Date.now()))) / 86400000);
      const when = daysAway <= 0 ? 'later today' : daysAway === 1 ? 'tomorrow' : new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: tz || undefined }).format(o.departUtc);
      const checkWhen = daysAway <= 0 ? 'a few hours before the flight' : daysAway === 1 ? 'tomorrow morning' : `the day before, and once more on ${when} morning`;
      const far = hoursAway > 48;
      $('estimateNote').textContent = `Forecasts change${far ? ' a lot this far out' : ''}. Check again ${checkWhen}.`;
      $('estimateNote').classList.remove('hidden');
    } else {
      $('estimateNote').classList.add('hidden');
    }
    drawRoute(refit !== false && (refit === undefined || refit));
    if (refit !== false) $('radarTime').value = '0';
    if ($('showRadar').checked) showRadar(); else hideRadar();
  }

  // Drop a reason when a longer one already says it ("Winds changing…" inside "Fast jet-stream winds changing…").
  // ---------- free vs Pro ----------
  // The server decides; the page only shows what it was sent. state.pro comes from the iPhone app.
  function showLock(o) {
    const locked = Boolean(o && o.locked);
    document.body.classList.toggle('is-locked', locked);
    $('lockCard').classList.toggle('hidden', !locked);
    $('freeNote').classList.toggle('hidden', !(o && o.access === 'free'));
    ['accuracyCard', 'flightHead', 'stripCard'].forEach((id) => $(id).classList.toggle('hidden', locked));
    if (locked) {
      $('lockTitle').textContent = o.bumpy ? 'See when the bumps hit' : 'See your whole flight';
      $('lockText').textContent = o.bumpy ? 'When each bumpy patch starts, how long it lasts, why it happens, and every bump on a live map.' : 'The map, live tracking, and alerts if anything changes.';
    }
    updateMapLock();
  }
  function updateMapLock() {
    const o = state.result;
    const show = o ? Boolean(o.locked) : state.pro === false;
    $('mapLock').classList.toggle('hidden', !show);
  }
  function showLockedLive(L0) {
    $('results').classList.remove('hidden');
    document.querySelectorAll('#results > :not(#liveBar)').forEach((el) => el.classList.add('hidden'));
    $('liveBar').classList.remove('hidden');
    $('lbCall').textContent = L0.q; $('lbPlane').textContent = '';
    $('lbRoute').classList.add('hidden'); $('lbChips').classList.add('hidden'); $('lbNext').classList.add('hidden');
    $('lbFresh').textContent = 'live';
    $('lbStatus').textContent = 'Live tracking is part of Pro.'; $('lbStatus').classList.remove('hidden');
    $('lockTitle').textContent = 'Follow this flight live';
    $('lockText').textContent = 'Where the plane is, the bumps ahead, and a heads-up before each one.';
    $('lockCard').classList.remove('hidden');
    $('mapLock').classList.remove('hidden');
    hideError();
  }
  document.addEventListener('click', (e) => {
    if (!e.target.closest('[data-unlock]')) return;
    haptic('medium');
    if (native) native.postMessage({ type: 'paywall' });
    else location.href = '/about';
  });

  const uniqueReasons = (list) => list.filter((r, i) => !list.some((o, j) => j !== i && o.length > r.length && o.toLowerCase().includes(r.toLowerCase())));

  // Two short lines for the top of the sheet: the bumpiest stretch, then what else is coming.
  const when = (t, live) => (t < 3 ? (live ? 'now' : 'at takeoff') : live ? `in ${dur(Math.round(t / 5) * 5 || t)}` : `${dur(Math.round(t / 5) * 5 || t)} in`);
  function shortLine(o) {
    if (o.locked) {
      return o.bumpy ? 'Bumps expected on this flight\nTry Pro free to see when' : 'Smooth all the way';
    }
    const segs = (o.segments || []).filter((s) => s.level.key !== 'smooth');
    if (!segs.length) return 'Smooth all the way';
    const worst = segs.reduce((a, b) => (b.level.score > a.level.score || (b.level.score === a.level.score && b.minutes > a.minutes) ? b : a));
    const main = `Biggest bumps ${when(worst.startT, o.live)} · ${dur(Math.max(5, Math.round(worst.minutes / 5) * 5))}`;
    const others = segs.filter((s) => s !== worst);
    if (!others.length) return `${main}\nThe rest looks smooth`;
    const order = ['severe', 'strong', 'moderate', 'light'];
    const counts = order.map((k) => [k, others.filter((s) => s.level.key === k).length]).filter(([, n]) => n);
    const kinds = counts.map(([k, n]) => `${n} ${k}`);
    const list = kinds.length > 1 ? `${kinds.slice(0, -1).join(', ')} & ${kinds[kinds.length - 1]}` : kinds[0];
    const first = others.reduce((a, b) => (b.startT < a.startT ? b : a));
    const firstAt = first.startT < 3 ? (o.live ? 'happening now' : 'at takeoff') : `${o.live ? 'next' : 'first'} ${when(first.startT, o.live)}`;
    return `${main}\nAlso ${list}, ${firstAt}`;
  }

  // What each level feels like, in a few words.
  const FEEL = {
    light: 'A gentle rocking, like a car on a gravel road. Totally normal.',
    moderate: 'Firmer bumps for a while. The seatbelt sign comes on as a routine precaution.',
    strong: 'A bumpier stretch. The crew takes a seat until it smooths out, and it always does.',
    severe: 'Rare and brief. Pilots plan around it, and your seatbelt keeps you safe.',
  };

  function phaseTime(p, o) {
    if (o.live) return '';
    const len = p.endT - p.startT;
    return len >= 1 ? dur(len) : '';
  }

  $('bumps').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-i]');
    if (!li || !state.result) return;
    const s = state.result.segments[Number(li.dataset.i)];
    const pts = state.result.points.filter((p) => p.t >= s.startT - 1 && p.t <= s.endT + 1).map((p) => [p.lat, p.lon]);
    if (!pts.length) return;
    sheet.to('peek');
    setTimeout(() => fitTo(L.latLngBounds(pts).pad(1.2), 7), 320);
  });

  // ---------- map ----------
  const dark = false; // the light-blue theme is always light
  const map = L.map('map', { zoomSnap: 0.25, zoomControl: false, attributionControl: true, dragging: true, touchZoom: true, scrollWheelZoom: true, doubleClickZoom: true, boxZoom: false, keyboard: false, tap: false, worldCopyJump: true }).setView([39, -97], 3);
  map.attributionControl.setPosition('topleft');
  // Esri's clean grey basemap (with an ArcGIS key in the App Store version: see lib/config.js).
  const CFG = window.APP_CONFIG || {};
  const bm = CFG.basemap || { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}', tileSize: 256, zoomOffset: 0, attribution: 'Tiles © Esri — Esri, HERE, Garmin, © OpenStreetMap contributors' };
  if (!L.isMapKit) L.tileLayer(dark && bm.darkUrl ? bm.darkUrl : bm.url, { maxZoom: 12, tileSize: bm.tileSize || 256, zoomOffset: bm.zoomOffset || 0, attribution: bm.attribution }).addTo(map); // Apple Maps brings its own
  if (CFG.commercial) $('legalLinks').classList.remove('hidden');
  const routeLayer = L.layerGroup().addTo(map);
  const planeLayer = L.layerGroup().addTo(map);
  const reportLayer = L.layerGroup();

  // Great-circle points between two [lat, lon] positions, so long lines curve like real flight paths.
  function gcLine(a, b, n) {
    const r = Math.PI / 180, out = [];
    const [la1, lo1, la2, lo2] = [a[0] * r, a[1] * r, b[0] * r, b[1] * r];
    const d = 2 * Math.asin(Math.sqrt(Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2));
    if (d < 1e-6) return [a, b];
    n = n || Math.max(2, Math.ceil(d / r / 2));
    let prevLon = null;
    for (let i = 0; i <= n; i++) {
      const f = i / n, A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
      const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2);
      const y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2);
      const z = A * Math.sin(la1) + B * Math.sin(la2);
      let lon = Math.atan2(y, x) / r;
      if (prevLon != null) { while (lon - prevLon > 180) lon -= 360; while (lon - prevLon < -180) lon += 360; }
      prevLon = lon;
      out.push([Math.atan2(z, Math.sqrt(x * x + y * y)) / r, lon]);
    }
    return out;
  }

  function drawRoute(refit) {
    routeLayer.clearLayers();
    const o = state.result;
    if (!o) return;
    if (o.locked) { // no route line to draw: just frame the two airports under the blur
      const pts = [o.origin, o.dest].filter((x) => x && x.lat != null).map((x) => [x.lat, x.lon]);
      if (pts.length && refit !== false) { state.routeBounds = L.latLngBounds(pts); if (refit === true || !state.sheetMoved) sheet.to('half'); setTimeout(() => fitTo(state.routeBounds, 6), 340); }
      return;
    }
    const pinIcon = () => L.divIcon({ className: '', html: '<div class="ap-pin"></div>', iconSize: [14, 14], iconAnchor: [7, 7] });
    const live = o.live && state.plane;
    const elapsed = live ? (Date.now() - o.departUtc) / 60000 : 0;
    const here = live ? planeNow() : null;

    // Path ahead: [lat, lon, colour, minute] every 2 min along the exact route (filed plan when available).
    let ahead = (o.line && o.line.length ? o.line : o.points.map((p) => [p.lat, p.lon, p.color, p.t]));
    if (live) {
      const rest = ahead.filter((p) => p[3] > elapsed);
      ahead = [[here[0], here[1], (rest[0] || ahead[ahead.length - 1])[2], elapsed], ...rest];
    }

    if (live) {
      // Path behind: the real track when we have it, otherwise departure airport → what we've seen → now.
      const trail = (state.trail || []).slice();
      const rt = state.liveRoute;
      const flown = [];
      if (!state.trailIsComplete && rt && rt.origin) flown.push(...gcLine([rt.origin.lat, rt.origin.lon], trail[0] || here));
      flown.push(...trail, here);
      if (flown.length > 1) {
        L.polyline(flown, state.trailIsComplete
          ? { color: '#6f93b5', weight: 3.5, opacity: 0.85, lineCap: 'round', lineJoin: 'round' }
          : { color: '#8fb3d4', weight: 3, dashArray: '2 7', lineCap: 'round', opacity: 0.9 }).addTo(routeLayer);
      }
      if (rt && rt.origin) L.marker([rt.origin.lat, rt.origin.lon], { icon: pinIcon() }).bindTooltip(code(rt.origin), { permanent: true, direction: 'left', offset: [-8, 0] }).addTo(routeLayer);
    }

    // White halo, then the forecast colours on top (one polyline per run of the same colour).
    L.polyline(ahead.map((p) => [p[0], p[1]]), { color: '#fff', weight: 9, opacity: 0.85, lineJoin: 'round' }).addTo(routeLayer);
    let run = [ahead[0]];
    const flush = () => {
      if (run.length < 2) return;
      const mid = run[Math.floor(run.length / 2)];
      const sp = o.points.reduce((a, b) => (Math.abs(b.t - mid[3]) < Math.abs(a.t - mid[3]) ? b : a));
      L.polyline(run.map((p) => [p[0], p[1]]), { color: run[1][2], weight: 5, lineCap: 'round', lineJoin: 'round' })
        .bindPopup(`<b>${esc(sp.levelName)}</b><br>${esc(o.live ? 'In' : 'About')} ${esc(dur(Math.max(0, mid[3] - elapsed)))}${o.live ? '' : ' into the flight'} · ${esc(Math.round(sp.altFt / 1000))},000 ft${sp.why ? '<br>' + esc(sp.why) : ''}`)
        .addTo(routeLayer);
    };
    for (let i = 1; i < ahead.length; i++) {
      if (ahead[i][2] !== run[run.length - 1][2] && run.length > 1) { flush(); run = [run[run.length - 1]]; }
      run.push(ahead[i]);
    }
    flush();

    if (!o.live && o.origin) L.marker([o.origin.lat, o.origin.lon], { icon: pinIcon() }).bindTooltip(code(o.origin), { permanent: true, direction: 'left', offset: [-8, 0] }).addTo(routeLayer);
    if (o.dest) L.marker([o.dest.lat, o.dest.lon], { icon: pinIcon() }).bindTooltip(code(o.dest), { permanent: true, direction: 'right', offset: [8, 0] }).addTo(routeLayer);

    // Where the line comes from, in plain words.
    $('pathNote').textContent = live
      ? (o.followsFiledRoute ? 'Ahead: the airline’s filed flight plan. ' : 'Ahead: estimated (shortest path) — real routes can curve. ')
        + (state.trailIsComplete ? 'Behind: the plane’s actual track.' : 'Behind: estimated, then actual since you started tracking.')
      : o.upcoming ? (o.followsFiledRoute ? 'Route: the airline’s filed flight plan.' : 'Estimated route for now — the airline usually files the flight plan 1–2 hours before departure, and the map updates when it does.')
      : 'Estimated route (shortest path). Real routes follow air-traffic lanes and can curve.';

    if (refit !== false) {
      const b = L.latLngBounds(ahead.map((p) => [p[0], p[1]]));
      if (o.dest) b.extend([o.dest.lat, o.dest.lon]);
      if (live) { (state.trail || []).forEach((p) => b.extend(p)); if (state.liveRoute && state.liveRoute.origin) b.extend([state.liveRoute.origin.lat, state.liveRoute.origin.lon]); }
      state.routeBounds = b;
      if (refit === true || !state.sheetMoved) sheet.to('half');
      setTimeout(() => fitTo(b, 8), 340);
    }
    if ($('showReports').checked) drawReports();
  }

  // ---------- the sheet (swipe up for details, like Apple Maps) ----------
  // Three resting heights: "peek" (title or summary), "half", and "full". On wide screens it's a side panel.
  const sheetEl = $('sheet'), scroller = $('sheetScroll');
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;top:0;left:0;width:0;visibility:hidden;padding-top:env(safe-area-inset-top)';
  document.body.appendChild(probe);
  const safeTop = () => probe.offsetHeight || 0;
  // The summary at the top of the sheet only shows while there's a forecast on screen.
  new MutationObserver(() => {
    const showing = !$('results').classList.contains('hidden');
    $('peek').classList.toggle('hidden', !showing || $('peekLabel').textContent === '—');
  }).observe($('results'), { attributes: true, attributeFilter: ['class'] });
  const wide = () => window.matchMedia('(min-width: 768px)').matches;
  const sheet = {
    at: 'half', y: 0,
    heights() {
      const H = window.innerHeight;
      const top = safeTop();
      const headEnd = ($('peek').classList.contains('hidden') ? $('grab') : $('peek'));
      const peek = Math.min(H * 0.45, headEnd.offsetTop + headEnd.offsetHeight + 22);
      return { peek, half: Math.max(peek + 60, Math.round(H * 0.52)), full: H - top - 12 };
    },
    visible() { return wide() ? 0 : window.innerHeight - sheetEl.getBoundingClientRect().top; },
    set(px, animate) {
      const h = this.heights();
      px = Math.max(h.peek - 40, Math.min(h.full, px));
      sheetEl.style.transition = animate ? 'transform .32s cubic-bezier(.2,.8,.2,1)' : 'none';
      sheetEl.style.transform = `translateY(${h.full - px}px)`;
      this.y = px;
    },
    to(name) {
      if (wide()) return;
      this.at = name;
      this.set(this.heights()[name], true);
      sheetEl.classList.toggle('isfull', name === 'full');
      if (name !== 'full') scroller.scrollTop = 0;
      // Apple Maps: keep its logo and legal link just above the sheet.
      if (map.setControlInsets) map.setControlInsets(safeTop(), this.heights()[name] + 8);
    },
  };
  sheetEl.style.height = `${sheet.heights().full}px`;
  sheet.to('half');
  // Opening view: North America with the U.S. in the middle, framed in the part of the map above the panel.
  const US_BOUNDS = [[17, -127], [57, -64]];
  // Wait until the panel has finished sliding into place (and again shortly after, once the map is fully
  // sized), unless a flight is showing or the person has already moved the map.
  let mapTouched = false;
  ['touchstart', 'mousedown', 'wheel'].forEach((ev) => $('map').addEventListener(ev, () => { mapTouched = true; }, { passive: true, once: true }));
  [450, 1200].forEach((ms) => setTimeout(() => { if (!state.routeBounds && !mapTouched) fitTo(L.latLngBounds(US_BOUNDS), 5); }, ms));

  // Dragging: the grabber always drags; the content drags too unless it's open full and scrolled down.
  let drag = null;
  const startDrag = (y, fromContent) => { drag = { y0: y, h0: sheet.y, last: y, t: performance.now(), v: 0, fromContent, moved: false }; };
  const moveDrag = (y, e) => {
    if (!drag) return;
    const dy = drag.y0 - y;
    if (!drag.moved) {
      if (Math.abs(dy) < 7) return;
      // At full height, let the content scroll normally unless it's at the top and pulled down.
      if (drag.fromContent && sheet.at === 'full' && (dy > 0 || scroller.scrollTop > 0)) { drag = null; return; }
      drag.moved = true;
      if (document.activeElement && document.activeElement.blur && sheetEl.contains(document.activeElement)) document.activeElement.blur();
    }
    if (e && e.cancelable) e.preventDefault();
    const now = performance.now();
    drag.v = (drag.last - y) / Math.max(1, now - drag.t);
    drag.last = y; drag.t = now;
    sheet.set(drag.h0 + dy, false);
  };
  const endDrag = () => {
    if (!drag) return;
    const moved = drag.moved, v = drag.v;
    drag = null;
    if (!moved) return;
    state.sheetMoved = true;
    const h = sheet.heights();
    const order = ['peek', 'half', 'full'];
    let pick = order.reduce((a, b) => (Math.abs(h[b] - sheet.y) < Math.abs(h[a] - sheet.y) ? b : a));
    if (Math.abs(v) > 0.5) { // a flick goes to the next height in that direction
      const i = order.indexOf(sheet.at);
      pick = order[Math.max(0, Math.min(2, i + (v > 0 ? 1 : -1)))];
    }
    if (pick !== sheet.at) haptic('soft');
    sheet.to(pick);
  };
  sheetEl.addEventListener('touchstart', (e) => {
    if (wide() || e.touches.length !== 1) return;
    if (e.target.closest('input[type=range], .strip')) return;
    startDrag(e.touches[0].clientY, !e.target.closest('#grab'));
  }, { passive: true });
  sheetEl.addEventListener('touchmove', (e) => moveDrag(e.touches[0].clientY, e), { passive: false });
  sheetEl.addEventListener('touchend', endDrag);
  sheetEl.addEventListener('touchcancel', endDrag);
  // Mouse (website on a computer): drag the grabber, or click it to cycle.
  $('grab').addEventListener('mousedown', (e) => {
    startDrag(e.clientY, false);
    const mm = (ev) => moveDrag(ev.clientY, ev);
    const mu = () => { const was = drag && drag.moved; endDrag(); if (!was) sheet.to(sheet.at === 'full' ? 'peek' : sheet.at === 'peek' ? 'half' : 'full'); window.removeEventListener('mousemove', mm); window.removeEventListener('mouseup', mu); };
    window.addEventListener('mousemove', mm);
    window.addEventListener('mouseup', mu);
  });
  $('peek').addEventListener('click', () => sheet.to(sheet.at === 'full' ? 'half' : 'full'));
  // Typing: open the sheet fully so the keyboard doesn't cover the fields.
  sheetEl.addEventListener('focusin', (e) => {
    if (!e.target.matches('input:not([type=checkbox]):not([type=range])') || wide()) return;
    if (sheet.at !== 'full') sheet.to('full');
    [60, 360, 700].forEach((ms) => setTimeout(revealFocused, ms)); // after the sheet and the keyboard finish moving
  });

  // Keep the box being typed in visible above the keyboard. The keyboard either shrinks the page (in the app)
  // or covers part of it (in Safari), and iOS sometimes scrolls the whole page out from under the sheet.
  const vv = window.visualViewport;
  function revealFocused() {
    const el = document.activeElement;
    if (!el || !sheetEl.contains(el) || !el.matches('input, select, textarea')) return;
    if (window.scrollY || document.documentElement.scrollTop || document.body.scrollTop) { window.scrollTo(0, 0); document.body.scrollTop = 0; }
    const visibleBottom = (vv ? vv.height + vv.offsetTop : window.innerHeight) - 20;
    const top = scroller.getBoundingClientRect().top + 12;
    const r = (el.closest('label, .row, .route') || el).getBoundingClientRect();
    if (r.bottom > visibleBottom) scroller.scrollTop += r.bottom - visibleBottom;
    else if (r.top < top) scroller.scrollTop -= top - r.top;
  }
  function keyboardRoom() {
    const kb = vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
    scroller.style.paddingBottom = kb > 80 ? `${kb}px` : ''; // lets the last boxes scroll up above a covering keyboard
    revealFocused();
  }
  if (vv) { vv.addEventListener('resize', keyboardRoom); vv.addEventListener('scroll', keyboardRoom); }
  window.addEventListener('scroll', () => { if (window.scrollY) window.scrollTo(0, 0); });
  window.addEventListener('resize', () => { sheetEl.style.height = `${sheet.heights().full}px`; sheet.to(sheet.at); map.invalidateSize(); setTimeout(revealFocused, 50); });

  // Fit something on the map in the part of the screen the sheet doesn't cover.
  function fitTo(bounds, maxZoom) {
    map.invalidateSize();
    const side = wide() ? sheetEl.getBoundingClientRect().right + 20 : 34;
    const topPad = 64 + safeTop();
    map.fitBounds(bounds, { maxZoom, paddingTopLeft: [side, topPad], paddingBottomRight: [56, sheet.visible() + 24] });
  }
  $('fitBtn').onclick = () => { fitTo(state.routeBounds || L.latLngBounds(US_BOUNDS), state.routeBounds ? 8 : 5); };

  // Map layers (radar, pilot reports) in a small panel, like Apple Maps.
  $('layersBtn').onclick = (e) => {
    e.stopPropagation();
    const open = $('layerPanel').classList.toggle('hidden') === false;
    $('layersBtn').setAttribute('aria-expanded', open);
  };
  document.addEventListener('click', (e) => {
    if (!$('layerPanel').classList.contains('hidden') && !e.target.closest('#layerPanel, #layersBtn')) {
      $('layerPanel').classList.add('hidden');
      $('layersBtn').setAttribute('aria-expanded', 'false');
    }
  });

  // Pilot reports & official warning areas (off by default to keep the map clean).
  const lvColor = (s) => (s < 0.75 ? '#34c759' : s < 1.5 ? '#c7cf2f' : s < 2.25 ? '#ff9500' : s < 3 ? '#ff3b30' : '#af52de');
  const plain = (s) => (s < 0.75 ? 'Smooth' : s < 1.5 ? 'Light bumps' : s < 2.25 ? 'Moderate bumps' : s < 3 ? 'Strong bumps' : 'Severe turbulence');
  async function drawReports() {
    reportLayer.clearLayers();
    try {
      if (!state.turb || Date.now() - state.turb.updated > 5 * 60000) state.turb = await getJSON('/api/turbulence');
    } catch { return; }
    if (!$('showReports').checked) return;
    const now = Date.now();
    for (const a of state.turb.areas) {
      if ((a.from != null && now < a.from) || (a.to != null && now > a.to)) continue;
      const storm = /Convective/.test(a.kind);
      L.polygon(a.poly, { color: lvColor(a.severity), weight: 1.5, fillOpacity: 0.1, dashArray: a.kind === 'G-AIRMET' ? '5 5' : null })
        .bindPopup(`<b>${storm ? 'Thunderstorm warning' : a.kind === 'G-AIRMET' ? 'Turbulence forecast area' : 'Turbulence warning'}</b><br>${esc(plain(a.severity))} · ${esc(Math.round(a.baseFt / 1000))},000–${esc(Math.round(a.topFt / 1000))},000 ft`)
        .addTo(reportLayer);
    }
    for (const p of state.turb.pireps) {
      L.circleMarker([p.lat, p.lon], { radius: 4 + p.intensity * 1.5, color: '#fff', weight: 1, fillColor: lvColor(p.intensity), fillOpacity: 0.9 })
        .bindPopup(`<b>Pilot report: ${esc(plain(p.intensity).toLowerCase())}</b><br>${esc(Math.round(p.altFt / 1000))},000 ft · ${esc(ago(p.time))}`)
        .addTo(reportLayer);
    }
  }
  // Weather radar. Live flights: real radar now (RainViewer). Planned/upcoming flights: forecast rain & storms
  // along the route for the flight's own hours, with a time slider that moves the plane through the trip.
  let radarLayer = null, radarTimer = null;
  map.createPane('rainFc'); map.getPane('rainFc').style.zIndex = 390; // under the route lines
  const fcLayer = L.layerGroup().addTo(map);
  // Storm warnings worldwide: outside the US there's no free radar, so these show where the storms are.
  const stormLayer = L.layerGroup().addTo(map);
  const storms = { list: null, at: 0 };
  async function drawStorms(fromMs, toMs) {
    try {
      if (!storms.list || Date.now() - storms.at > 10 * 60000) { storms.list = (await getJSON('/api/storms')).storms || []; storms.at = Date.now(); }
    } catch { return; }
    stormLayer.clearLayers();
    if (!$('showRadar').checked) return;
    const tz = undefined;
    for (const s of storms.list) {
      if (s.to != null && s.to < fromMs) continue;
      if (s.from != null && s.from > toMs) continue;
      // Over the US the live radar already shows storms; only draw the warnings elsewhere.
      const c = s.poly.reduce((m, p) => [m[0] + p[0] / s.poly.length, m[1] + p[1] / s.poly.length], [0, 0]);
      if (!forecastMode() && inUS(c[0], c[1]) && CFG.liveRadar !== 'rainviewer') continue;
      L.polygon(s.poly, { color: '#8e44ad', weight: 1.5, dashArray: '4 4', fillColor: '#af52de', fillOpacity: 0.22, interactive: true })
        .bindPopup(`<b>Thunderstorms</b><br>Storm warning${s.topFt ? ` · tops near ${esc(Math.round(s.topFt / 1000))},000 ft` : ''}${s.to ? `<br>Until ${esc(fmtTime(s.to, tz))}` : ''}${s.region ? `<br>${esc(s.region)}` : ''}`)
        .addTo(stormLayer);
    }
  }
  const ghostLayer = L.layerGroup().addTo(map);
  const forecastMode = () => Boolean(state.result && !state.result.live && state.result.line && state.result.line.length > 1);
  const rainColor = (mm, storm) => (storm ? '#b44fd6' : mm >= 10 ? '#ef4444' : mm >= 5 ? '#f59e0b' : mm >= 2 ? '#eccc2a' : mm >= 0.5 ? '#4cc46a' : '#a7e3a1');

  // NOAA HRRR simulated radar (via Iowa Environmental Mesonet): radar-quality detail, US only, ~18 h ahead.
  const hrrr = { run: null, initMs: 0, at: 0, layer: null, url: '' };
  async function loadHrrr() {
    if (hrrr.run && Date.now() - hrrr.at < 15 * 60000) return hrrr;
    try {
      const get = () => fetch('https://mesonet.agron.iastate.edu/data/gis/images/4326/hrrr/refd_1080.json').then((r) => r.json());
      // One quick retry: a dropped connection shouldn't cost the detailed radar.
      const j = await get().catch(() => new Promise((ok) => setTimeout(ok, 1500)).then(get));
      const d = new Date(j.model_init_utc);
      const p2 = (n) => String(n).padStart(2, '0');
      hrrr.run = `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}`;
      hrrr.initMs = d.getTime(); hrrr.at = Date.now();
    } catch { hrrr.run = null; hrrr.at = Date.now() - 14 * 60000; } // try again in a minute
    return hrrr;
  }
  const inUS = (lat, lon) => lat > 21 && lat < 53 && lon > -134 && lon < -60;
  function clearHrrr() { if (typeof scrub !== 'undefined') clearTimeout(scrub.hrrrTimer); if (hrrr.layer) { map.removeLayer(hrrr.layer); hrrr.layer = null; } hrrr.url = ''; }

  // Scrubbing fires many times a second. Rebuilding the map each time (new radar layers, new plane,
  // new rain circles) ran the phone out of memory, so we reuse what's drawn and only swap the radar
  // picture once the finger slows down.
  const scrub = { k: -1, hrrrTimer: null, plane: null, brg: null, raf: 0 };
  function resetScrub() { scrub.k = -1; scrub.plane = null; scrub.brg = null; clearTimeout(scrub.hrrrTimer); }
  function drawForecastRain() {
    const o = state.result;
    if (scrub.result !== o) { fcLayer.clearLayers(); ghostLayer.clearLayers(); resetScrub(); scrub.result = o; }
    if (!forecastMode() || !$('showRadar').checked) { fcLayer.clearLayers(); ghostLayer.clearLayers(); resetScrub(); clearHrrr(); return; }
    const t = Number($('radarTime').value) || 0;
    const when = o.departUtc + t * 60000;
    const rd = o.radar;
    const line0 = o.line || [];
    const usRoute = line0.length && line0.every((q) => inUS(q[0], q[1]));
    const offMin = hrrr.run ? Math.round((when - hrrr.initMs) / 900000) * 15 : -1;
    if (usRoute && hrrr.run && offMin >= 0 && offMin <= 1080) {
      // Detailed simulated radar for this exact time.
      const url = `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/hrrr::REFD-F${String(offMin).padStart(4, '0')}-${hrrr.run}/{z}/{x}/{y}.png`;
      if (url !== hrrr.url) {
        hrrr.url = url;
        clearTimeout(scrub.hrrrTimer);
        const swap = () => {
          if (hrrr.url !== url) return;
          const layer = L.tileLayer(url, { opacity: 0.7, zIndex: 300, maxZoom: 12, attribution: 'Radar forecast: NOAA HRRR via <a href="https://mesonet.agron.iastate.edu" target="_blank" rel="noopener">IEM</a>' }).addTo(map);
          const prev = hrrr.layer; hrrr.layer = layer;
          if (prev) setTimeout(() => { if (prev !== hrrr.layer) map.removeLayer(prev); }, 500);
        };
        if (hrrr.layer) scrub.hrrrTimer = setTimeout(swap, 250); else swap(); // wait until the finger pauses
      }
      $('radarNote').textContent = 'Simulated radar forecast for your flight time';
    } else {
      clearHrrr();
      const lastHrrr = hrrr.run ? hrrr.initMs + 1080 * 60000 : 0;
      const tzh = o.origin && o.origin.tz;
      $('radarNote').textContent = !usRoute ? 'Rough forecast of rain & storms during your flight'
        : hrrr.run && when > lastHrrr && o.departUtc < lastHrrr ? `Rough forecast — the detailed radar forecast only reaches ${fmtTime(lastHrrr, tzh)} so far`
        : !hrrr.run ? 'Rough forecast of rain & storms during your flight'
        : 'Rough forecast — detailed radar forecast appears about 15 hours before takeoff';
    }
    let k = 0;
    if (rd && rd.times) for (let i = 1; i < rd.times.length; i++) if (Math.abs(rd.times[i] - when) < Math.abs(rd.times[k] - when)) k = i;
    let drawn = 0;
    const kKey = hrrr.layer || hrrr.url ? -2 : k;
    if (kKey !== scrub.k) { // rain circles only change when the forecast hour changes
      fcLayer.clearLayers();
      scrub.k = kKey; scrub.drawn = 0;
      if (kKey >= 0 && rd && rd.cells) rd.cells.forEach((c, i) => {
        const mm = (rd.rain[i] || [])[k] || 0, storm = (rd.storm[i] || [])[k];
        if (mm < 0.1 && !storm) return;
        scrub.drawn++;
        L.circle(c, { pane: 'rainFc', radius: rd.radiusKm * 1000, stroke: false, fillColor: rainColor(mm, storm), fillOpacity: storm ? 0.42 : 0.32, interactive: false }).addTo(fcLayer);
      });
    }
    drawn = scrub.drawn || 0;
    // Where the plane will be at that moment.
    const line = o.line || [];
    let p = line[0];
    for (const q of line) if (Math.abs(q[3] - t) < Math.abs(p[3] - t)) p = q;
    if (p) {
      const next = line[Math.min(line.indexOf(p) + 1, line.length - 1)];
      const brg = next && next !== p ? (Math.atan2((next[1] - p[1]) * Math.cos(p[0] * Math.PI / 180), next[0] - p[0]) * 180 / Math.PI + 360) % 360 : 90;
      const b10 = Math.round(brg / 10) * 10;
      const icon = () => L.divIcon({ className: '', iconSize: [28, 28], iconAnchor: [14, 14], html: `<svg class="plane-ico" width="28" height="28" viewBox="0 0 24 24" style="transform:rotate(${b10}deg)"><path fill="#1f7fd1" stroke="#fff" stroke-width="1.2" d="M12 2c.7 0 1.2.8 1.2 1.8v5.4l7.3 4.3v1.9l-7.3-2.2v4.6l2.2 1.6v1.6L12 20.1 8.6 21v-1.6l2.2-1.6v-4.6l-7.3 2.2v-1.9l7.3-4.3V3.8C10.8 2.8 11.3 2 12 2z"/></svg>` });
      if (!scrub.plane) { ghostLayer.clearLayers(); scrub.plane = L.marker([p[0], p[1]], { interactive: false, zIndexOffset: 900, icon: icon() }).addTo(ghostLayer); scrub.brg = b10; }
      else { scrub.plane.setLatLng([p[0], p[1]]); if (scrub.brg !== b10) { scrub.plane.setIcon(icon()); scrub.brg = b10; } }
    }
    const tz = o.origin && o.origin.tz;
    // Always say what the weather layer is showing, even when there's nothing to draw.
    const wetAny = rd && rd.cells && rd.cells.some((_, i) => (rd.rain[i] || []).some((v) => v >= 0.1) || (rd.storm[i] || []).some(Boolean));
    const chipText = hrrr.layer ? 'Radar forecast for your flight'
      : drawn ? 'Rain forecast for your flight'
      : rd && !wetAny ? 'No rain or storms on your route'
      : rd ? 'Dry here at this point in the flight' : '';
    $('radarChip').textContent = chipText;
    $('radarChip').classList.toggle('hidden', !chipText);
    $('radarTimeLabel').textContent = t <= 0 ? `Takeoff · ${fmtTime(o.departUtc, tz)}` : t >= o.durationMin ? `Landing · ${fmtTime(o.arriveUtc, o.dest && o.dest.tz)}` : `${fmtTime(when, tz)} · ${dur(t)} into the flight`;
  }

  let loopTimer = null;
  function stopLoop() { clearTimeout(loopTimer); loopTimer = null; $('radarChip').classList.add('hidden'); }

  async function showRadar() {
    clearTimeout(radarTimer);
    if (forecastMode()) {
      stopLoop();
      if (radarLayer) { map.removeLayer(radarLayer); radarLayer = null; }
      const o = state.result;
      const sl = $('radarTime');
      sl.max = String(o.durationMin); sl.step = '5';
      if (Number(sl.value) > o.durationMin) sl.value = '0';
      $('radarTimeRow').classList.remove('hidden');
      await loadHrrr();
      if (!forecastMode() || !$('showRadar').checked) return;
      // The detailed US radar forecast covers it? Then the rougher rain grid isn't needed.
      const line = o.line, usRoute = line.every((q) => inUS(q[0], q[1]));
      const hrrrCovers = usRoute && hrrr.run && o.departUtc >= hrrr.initMs && o.arriveUtc <= hrrr.initMs + 1080 * 60000;
      if (!o.radar && !hrrrCovers) {
        const step = Math.max(1, Math.ceil(line.length / 60));
        const pts = line.filter((_, i) => i % step === 0).concat([line[line.length - 1]]).map((q) => `${q[0].toFixed(2)},${q[1].toFixed(2)}`).join(';');
        try {
          const rd = await getJSON(`/api/radar?path=${pts}&from=${o.departUtc}&to=${o.arriveUtc}`);
          if (state.result === o) o.radar = rd;
        } catch { /* only the detailed radar (if any) will show */ }
        if (state.result !== o || !$('showRadar').checked) return;
      }
      drawForecastRain();
      drawStorms(o.departUtc, o.arriveUtc);
      if (!o.radar && !hrrr.layer) $('radarNote').textContent = 'Rain forecast is busy right now — switch it off and on again in a minute';
      if (!hrrr.run && o.line.every((q) => inUS(q[0], q[1]))) radarTimer = setTimeout(showRadar, 60000); // detailed radar didn't load: retry
      return;
    }
    $('radarTimeRow').classList.add('hidden'); fcLayer.clearLayers(); ghostLayer.clearLayers(); resetScrub(); clearHrrr();
    if (CFG.liveRadar !== 'rainviewer') {
      // NOAA radar (US), via Iowa State's free public-domain tiles, allowed in commercial apps.
      // The last hour plays as a loop, 5 minutes per frame, so rain and storms visibly move.
      stopLoop();
      const mins = [50, 40, 30, 25, 20, 10, 5, 0]; // 8 frames: lighter on the phone than 12
      const bust = Math.floor(Date.now() / 300000);
      const frames = mins.map((m) => L.tileLayer(`https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913${m ? '-m' + String(m).padStart(2, '0') + 'm' : ''}/{z}/{x}/{y}.png?${bust}`, {
        opacity: 0, maxZoom: 12, zIndex: 300, className: 'radarframe',
        attribution: m ? '' : 'Radar: NOAA via <a href="https://mesonet.agron.iastate.edu" target="_blank" rel="noopener">IEM</a>',
      }));
      const group = L.layerGroup(frames).addTo(map);
      if (radarLayer) map.removeLayer(radarLayer);
      radarLayer = group;
      drawStorms(Date.now(), Date.now() + 3600000);
      let i = frames.length - 1;
      frames[i].setOpacity(0.7);
      const chip = $('radarChip');
      chip.textContent = 'Radar · now';
      chip.classList.remove('hidden');
      $('radarNote').textContent = 'Rain & storms: live radar in the US, storm warnings worldwide';
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const step = () => {
          if (radarLayer !== group) return;
          // Hold still while a finger is on the screen or the panel is open, so dragging stays smooth.
          if (Date.now() - lastTouch < 900 || sheet.at === 'full' || document.hidden) { loopTimer = setTimeout(step, 400); return; }
          frames[i].setOpacity(0);
          i = (i + 1) % frames.length;
          frames[i].setOpacity(0.7);
          chip.textContent = mins[i] ? `Radar · ${mins[i]} min ago` : 'Radar · now';
          loopTimer = setTimeout(step, i === frames.length - 1 ? 1800 : 420);
        };
        loopTimer = setTimeout(step, 2500); // give the frames a moment to load
      }
      radarTimer = setTimeout(showRadar, 5 * 60000);
      return;
    }
    try {
      const d = await fetch('https://api.rainviewer.com/public/weather-maps.json').then((r) => r.json());
      const frames = (d.radar && d.radar.past) || [];
      const last = frames[frames.length - 1];
      if (!last || !$('showRadar').checked || forecastMode()) return;
      const layer = L.tileLayer(`${d.host}${last.path}/256/{z}/{x}/{y}/2/1_0.png`, {
        opacity: 0.6, maxNativeZoom: 7, maxZoom: 12, zIndex: 300, attribution: 'Radar © <a href="https://www.rainviewer.com" target="_blank" rel="noopener">RainViewer</a>',
      });
      layer.addTo(map);
      if (radarLayer) setTimeout(((old) => () => map.removeLayer(old))(radarLayer), 1500); // swap without a flash
      radarLayer = layer;
      $('radarNote').textContent = `Rain & storms · ${ago(last.time * 1000)}`;
    } catch {
      $('radarNote').textContent = 'Radar unavailable right now';
    }
    radarTimer = setTimeout(showRadar, 10 * 60000);
  }
  function hideRadar() {
    clearTimeout(radarTimer);
    stormLayer.clearLayers();
    stopLoop();
    if (radarLayer) { map.removeLayer(radarLayer); radarLayer = null; }
    fcLayer.clearLayers(); ghostLayer.clearLayers(); resetScrub(); clearHrrr();
    $('radarTimeRow').classList.add('hidden');
    $('radarNote').textContent = forecastMode() ? 'Forecast rain & storms during your flight' : 'Rain & storms, last 2 hours';
  }
  $('radarTime').addEventListener('input', () => { if (scrub.raf) return; scrub.raf = requestAnimationFrame(() => { scrub.raf = 0; drawForecastRain(); }); });
  $('showRadar').checked = store.get('radar') !== false; // weather shows on the map unless she turned it off
  if ($('showRadar').checked) showRadar();
  $('showRadar').addEventListener('change', (e) => {
    store.set('radar', e.target.checked);
    if (e.target.checked) showRadar(); else hideRadar();
  });

  $('showReports').addEventListener('change', (e) => {
    if (e.target.checked) { reportLayer.addTo(map); drawReports(); } else reportLayer.remove();
  });

  // ---------- live flight ----------
  $('liveForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    hideError();
    const q = cleanCode($('flight').value), to = cleanCode($('liveTo').value);
    if (!q) return showError('Enter a flight, like UAL123.');
    document.activeElement && document.activeElement.blur();
    stopLive(true);
    store.set('live', { flight: q, to });
    store.set('recentFlights', [q, ...(store.get('recentFlights') || []).filter((x) => x !== q)].slice(0, 4));
    state.live = { q, to };
    showAlertBtn(); $('alertNote').classList.add('hidden');
    haptic('medium');
    busy($('liveBtn'), true, 'Finding the flight…');
    const u = new URL(location.href); u.search = `?flight=${q}${to ? '&to=' + to : ''}`; history.replaceState(null, '', u);
    try {
      await startFlight(state.live);
    } finally {
      busy($('liveBtn'), false);
    }
  });
  const isBusy = (err) => err && (err.status === 503 || err.status === 502 || err.status === 429);
  async function startFlight(L0) {
    if (state.live !== L0) return;
    try {
      try {
        await pollFlight(true);
      } catch (err) {
        if (err.status !== 404) throw err;
        // Not in the air yet: show the forecast for its scheduled takeoff instead.
        clearTimeout(state.liveTimer);
        await showUpcoming(L0);
      }
    } catch (err) {
      if (state.live !== L0) return;
      if (err.locked) { showLockedLive(L0); return; }
      if (isBusy(err)) {
        // The weather service is busy: keep trying by itself instead of giving up.
        showError('The weather forecast is busy right now. Trying again in a minute…');
        clearTimeout(state.liveTimer);
        state.liveTimer = setTimeout(() => startFlight(L0), 60000);
        return;
      }
      showError(err.message);
      state.live = null;
      $('results').classList.add('hidden');
    }
  }
  $('stopBtn').onclick = () => { stopLive(false); $('results').classList.add('hidden'); };

  // ---------- inside the iPhone app: follow a flight for notifications ----------
  // The app's native code does the sign-up (notification permission, subscription) and answers
  // through window.appBridge. On the website these buttons stay hidden.
  const native = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.app;
  const following = new Set();
  if (native) {
    $('settingsBtn').classList.remove('hidden');
    $('settingsBtn').onclick = () => native.postMessage({ type: 'settings' });
  }
  function showAlertBtn() {
    if (!native || !state.live) return $('alertBtn').classList.add('hidden');
    const q = state.live.q, on = following.has(q);
    $('alertBtn').classList.remove('hidden');
    $('alertBtn').classList.toggle('on', on);
    $('alertBtn').disabled = false;
    $('alertLabel').textContent = on ? 'Following this flight · tap to stop' : 'Alert me about bumps';
  }
  $('alertBtn').onclick = () => {
    if (!native || !state.live) return;
    const q = state.live.q;
    $('alertBtn').disabled = true;
    native.postMessage({ type: following.has(q) ? 'unwatch' : 'watch', flight: q });
  };
  window.appBridge = {
    // { ok, flight, following: bool, message }
    watchResult(r) {
      if (r && r.flight) { if (r.following) following.add(r.flight); else following.delete(r.flight); }
      showAlertBtn();
      const note = $('alertNote');
      note.textContent = (r && r.message) || '';
      note.classList.toggle('hidden', !note.textContent);
    },
    // Whether this phone has Pro (the app tells the page; the server still checks every request).
    setPro(on) { state.pro = Boolean(on); updateMapLock(); },
    // The flights this phone already follows (sent when the page loads).
    setFollowing(list) { following.clear(); for (const q of list || []) following.add(q); showAlertBtn(); },
    // The app can open a flight directly (e.g. after tapping a notification).
    openFlight(q) { $('tabLive').click(); $('flight').value = q; $('liveForm').requestSubmit(); },
  };
  if (native) native.postMessage({ type: 'ready', settings: true });

  // A flight that hasn't taken off yet (needs FlightAware on the server).
  async function showUpcoming(L0) {
    const o = await getJSON(`/api/upcoming?q=${encodeURIComponent(L0.q)}`);
    if (state.live !== L0) return;
    if (o.airborne) { L0.noUpcoming = true; await pollFlight(true); return; }
    state.upcoming = o.upcoming; state.upAt = Date.now();
    const u = o.upcoming;
    $('liveBar').classList.remove('hidden');
    $('lbCall').textContent = u.ident;
    $('lbPlane').textContent = [u.airline, u.aircraft].filter(Boolean).join(' · ') || 'Aircraft type unknown';
    $('lbRoute').classList.remove('hidden');
    $('lbFrom').textContent = code(o.origin); $('lbFromName').textContent = o.origin.city || cityName(o.origin);
    $('lbTo').textContent = code(o.dest); $('lbToName').textContent = o.dest.city || cityName(o.dest);
    state.cardAirports = { from: o.origin, to: o.dest };
    $('lbChips').classList.add('hidden'); $('lbStatus').classList.remove('hidden');
    updateUpcomingStatus();
    render(o, true);
    updateCard();
    // Check for takeoff every 2 minutes; refresh the forecast every 15 (the flight plan may get filed).
    state.liveTimer = setTimeout(() => waitForTakeoff(L0), 2 * 60000);
  }
  // The live card: progress along the route, time left, landing time, and the next bumpy patch.
  function updateCard() {
    const o = state.result, f = state.plane;
    // Progress: how far along the route the plane is (0 before takeoff).
    let frac = 0;
    const ap = state.cardAirports || {};
    if (state.upcoming) frac = 0;
    else if (f && ap.from && ap.to && ap.from.lat != null && ap.to.lat != null) {
      const a = nm([ap.from.lat, ap.from.lon], [f.lat, f.lon]), b = nm([f.lat, f.lon], [ap.to.lat, ap.to.lon]);
      frac = a + b > 0 ? a / (a + b) : 0;
    } else if (f && o && o.live && o.durationMin && state.flightMin) frac = Math.max(0, 1 - o.durationMin / state.flightMin);
    frac = Math.max(0.02, Math.min(0.98, frac));
    $('lbFill').style.width = `${frac * 100}%`;
    $('lbPlaneIco').style.left = `${frac * 100}%`;
    // Times
    if (o && o.live && o.dest) {
      $('lbLeft').textContent = `${dur(Math.max(1, Math.round(o.durationMin / 5) * 5))} left`;
      $('lbLands').textContent = `Lands ${fmtTime(o.arriveUtc, o.dest.tz)}`;
    } else if (o && state.upcoming) {
      $('lbLeft').textContent = `Takes off ${fmtTime(state.upcoming.takeoffMs, o.origin && o.origin.tz)}`;
      $('lbLands').textContent = `Lands ${fmtTime(o.arriveUtc, o.dest && o.dest.tz)}`;
    } else { $('lbLeft').textContent = ''; $('lbLands').textContent = ''; }
    // Next bumps
    const segs = o ? (o.segments || []).filter((s) => s.level.key !== 'smooth') : [];
    if (!o || (!o.live && !state.upcoming)) { $('lbNext').classList.add('hidden'); return; }
    $('lbNext').classList.remove('hidden');
    if (o.locked) {
      $('lbNextDot').style.background = o.bumpy ? '#ff9500' : '#34c759';
      $('lbNextText').textContent = o.bumpy ? 'Bumps expected · Try Pro free to see when' : 'Smooth flight expected';
      return;
    }
    if (!segs.length) {
      $('lbNextDot').style.background = '#34c759';
      $('lbNextText').textContent = o.live ? 'Smooth for the rest of the flight' : 'Smooth flight expected';
    } else {
      const s = segs[0];
      const when = s.startT < 3 ? (o.live ? 'now' : 'at takeoff') : o.live ? `in ${dur(Math.round(s.startT / 5) * 5 || s.startT)}` : `${dur(Math.round(s.startT / 5) * 5 || s.startT)} in`;
      $('lbNextDot').style.background = s.level.color;
      $('lbNextText').textContent = `Next: ${s.level.name.toLowerCase()} ${when} · ${dur(Math.max(5, Math.round(s.minutes / 5) * 5))}`;
    }
  }

  function updateUpcomingStatus() {
    const u = state.upcoming;
    if (!u || !state.result) return;
    const mins = Math.round((u.takeoffMs - Date.now()) / 60000);
    const when = fmtTime(u.takeoffMs, state.result.origin && state.result.origin.tz);
    // Countdown in the pill; a status line only when there's news (cancelled, delayed…).
    const news = u.cancelled ? 'This flight is cancelled' : u.status && !/sched|on time|en route/i.test(u.status) ? u.status : '';
    $('lbStatus').textContent = news;
    $('lbStatus').classList.toggle('hidden', !news);
    $('lbFresh').textContent = u.cancelled ? 'cancelled' : mins > 0 ? `takes off in ${dur(mins)}` : `due to take off`;
    $('lbLeft').textContent = `Takes off ${when}`;
  }
  async function waitForTakeoff(L0) {
    if (state.live !== L0) return;
    try {
      const d = await getJSON(`/api/flight?q=${encodeURIComponent(L0.q)}`);
      if (state.live !== L0) return;
      if (d.flight && !d.flight.onGround) { state.upcoming = null; await pollFlight(true); return; }
    } catch { /* still on the ground or not visible yet */ }
    if (state.live !== L0) return;
    if (Date.now() - state.upAt > 15 * 60000) { try { await showUpcoming(L0); return; } catch { /* keep the old forecast */ } }
    updateUpcomingStatus();
    state.liveTimer = setTimeout(() => waitForTakeoff(L0), 2 * 60000);
  }

  function stopLive(silent) {
    $('alertBtn').classList.add('hidden'); $('alertNote').classList.add('hidden');
    clearTimeout(state.liveTimer); state.upcoming = null;
    state.live = null; state.fcAt = 0; state.fcDest = null; state.plane = null; state.trail = []; state.liveRoute = null; state.routeNames = null; state.cardAirports = null; state.flightMin = 0;
    planeLayer.clearLayers(); planeMarker = null;
    $('liveTo').placeholder = 'Optional';
    $('liveBar').classList.add('hidden'); $('lbRoute').classList.add('hidden');
    if (!silent) { const u = new URL(location.href); u.search = ''; history.replaceState(null, '', u); }
  }

  // Plane position right now: last report moved forward at its speed and heading (max 90 s).
  function planeNow() {
    const f = state.plane;
    if (!f) return null;
    const dt = Math.min(90, Math.max(0, (Date.now() - (f.posTime || state.planeAt)) / 1000));
    if (!f.gsKt || f.onGround) return [f.lat, f.lon];
    const distNm = (f.gsKt * dt) / 3600, r = Math.PI / 180, d = distNm / 3440.065, b = (f.track || 0) * r, la = f.lat * r, lo = f.lon * r;
    const la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
    const lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
    return [la2 / r, lo2 / r];
  }
  let planeMarker = null;
  function placePlane() {
    const f = state.plane;
    if (!f) return;
    const pos = planeNow();
    const html = `<svg class="plane-ico" width="30" height="30" viewBox="0 0 24 24" style="transform:rotate(${f.track || 0}deg)"><path fill="#1f7fd1" stroke="#fff" stroke-width="1.2" d="M12 2c.7 0 1.2.8 1.2 1.8v5.4l7.3 4.3v1.9l-7.3-2.2v4.6l2.2 1.6v1.6L12 20.1 8.6 21v-1.6l2.2-1.6v-4.6l-7.3 2.2v-1.9l7.3-4.3V3.8C10.8 2.8 11.3 2 12 2z"/></svg>`;
    if (!planeMarker || !planeLayer.hasLayer(planeMarker)) {
      planeLayer.clearLayers();
      planeMarker = L.marker(pos, { zIndexOffset: 1000, icon: L.divIcon({ className: '', iconSize: [30, 30], iconAnchor: [15, 15], html }) }).addTo(planeLayer);
    } else {
      planeMarker.setLatLng(pos);
      planeMarker.setIcon(L.divIcon({ className: '', iconSize: [30, 30], iconAnchor: [15, 15], html }));
    }
  }
  // Glide the plane between position updates.
  setInterval(() => { if (state.live && state.plane && !document.hidden) { const p = planeNow(); if (planeMarker) planeMarker.setLatLng(p); } }, 1000);

  async function pollFlight(first) {
    clearTimeout(state.liveTimer);
    const L0 = state.live;
    if (!L0) return;
    let wait = state.refreshSec;
    try {
      const d = await getJSON(`/api/flight?q=${encodeURIComponent(L0.q)}`);
      if (state.live !== L0) return;
      const f = d.flight;
      state.refreshSec = d.refreshSec || 30; wait = state.refreshSec; state.fetchedAt = d.fetchedAt;
      state.plane = f; state.planeAt = Date.now();
      state.trail = d.trail || [];
      state.trailIsComplete = Boolean(d.trailIsComplete);
      if (d.route && d.route.plausible) state.liveRoute = d.route;
      else if (d.route && d.route.namesOnly) state.routeNames = d.route;
      const dest = L0.to || (state.liveRoute && (state.liveRoute.dest.iata || state.liveRoute.dest.id)) || '';
      if (!L0.to && dest && !$('liveTo').value) $('liveTo').placeholder = dest;
      $('liveBar').classList.remove('hidden');
      const rt = state.liveRoute || state.routeNames;
      $('lbCall').textContent = f.callsign || f.icao24.toUpperCase();
      $('lbPlane').textContent = [f.airline, f.aircraft].filter(Boolean).join(' · ') || 'Aircraft type unknown';
      const fromAp = rt && rt.origin, toAp = L0.to ? (state.result && state.result.dest) || { iata: L0.to } : rt && rt.dest;
      if (fromAp || toAp) {
        $('lbRoute').classList.remove('hidden');
        $('lbFrom').textContent = fromAp ? code(fromAp) : '—';
        $('lbFromName').textContent = fromAp ? cityName(fromAp) : 'Unknown';
        $('lbTo').textContent = toAp ? code(toAp) : '—';
        $('lbToName').textContent = toAp ? cityName(toAp) : '';
      } else $('lbRoute').classList.add('hidden');
      const mph = f.gsKt != null ? Math.round(f.gsKt * 1.15078) : null;
      const doing = f.onGround ? 'On the ground' : f.vsFpm > 500 ? 'Climbing' : f.vsFpm < -500 ? 'Descending' : 'Cruising';
      $('lbStatus').textContent = f.onGround ? (f.landed ? `Landed${rt && rt.dest ? ' at ' + code(rt.dest) : ''}` : 'On the ground') : '';
      $('lbStatus').classList.toggle('hidden', !f.onGround);
      $('lbChips').classList.toggle('hidden', f.onGround);
      if (!f.onGround) $('lbChips').innerHTML = [doing, `${(Math.round(f.altFt / 1000)).toLocaleString()},000 ft`, mph ? `${mph} mph` : ''].filter(Boolean).map((c) => `<span>${esc(c)}</span>`).join('');
      state.cardAirports = { from: fromAp, to: toAp };
      updateCard();
      placePlane();
      if (f.onGround && !f.landed && first && !L0.noUpcoming) {
        // At the gate or taxiing: show the forecast for its takeoff, then switch to live when it's airborne.
        try { clearTimeout(state.liveTimer); await showUpcoming(L0); return; } catch (e) { if (isBusy(e)) throw e; /* otherwise fall through to the ground message */ }
      }
      if (f.onGround) {
        // Nothing left to forecast while the plane is on the ground.
        $('results').classList.remove('hidden');
        document.querySelectorAll('#results > :not(#liveBar)').forEach((el) => el.classList.add('hidden'));
        showError(f.landed ? 'This flight has landed, so there’s no ride left to forecast. To check an upcoming flight, use “Plan a trip”.' : 'This plane is on the ground right now. Once it takes off, the ride forecast will appear here automatically.');
        state.liveTimer = setTimeout(() => pollFlight(false), Math.max(wait, 60) * 1000);
        return;
      }
      if (!L0.needFit) document.querySelectorAll('#results > .hidden:not(#liveBar)').forEach((el) => el.classList.remove('hidden'));
      // Refresh the ride forecast every 5 minutes (weather doesn't change faster than that).
      if (first || Date.now() - state.fcAt > 5 * 60000 || dest !== state.fcDest) {
        state.fcAt = Date.now(); state.fcDest = dest;
        let o;
        try {
          o = await getJSON(`/api/forecast?lat=${f.lat}&lon=${f.lon}&alt=${f.altFt || 0}&gs=${f.gsKt || 0}&track=${f.track || 0}&vs=${f.vsFpm || 0}${dest ? '&to=' + dest : ''}&q=${encodeURIComponent(f.callsign || L0.q)}&f=${encodeURIComponent(L0.q)}`);
        } catch (err) {
          if (state.live !== L0) return;
          // Keep tracking the plane and try the forecast again in about a minute.
          state.fcAt = Date.now() - 4 * 60000;
          if (first || L0.needFit) {
            L0.needFit = true;
            $('results').classList.remove('hidden');
            document.querySelectorAll('#results > :not(#liveBar)').forEach((el) => el.classList.add('hidden'));
          }
          showError(isBusy(err) ? 'The weather forecast is busy right now. Trying again in a minute…' : 'Couldn’t load the ride forecast. Trying again in a minute…');
          state.liveTimer = setTimeout(() => pollFlight(false), Math.max(wait, 60) * 1000);
          return;
        }
        if (state.live !== L0) return;
        if (L0.needFit) document.querySelectorAll('#results > .hidden:not(#liveBar)').forEach((el) => el.classList.remove('hidden'));
        render(o, first || L0.needFit);
        L0.needFit = false;
        if (!state.flightMin || o.durationMin > state.flightMin) state.flightMin = o.durationMin;
        updateCard();
        if (o.weatherMissing) state.fcAt = Date.now() - 4 * 60000; // only pilot reports this time: get the weather again soon
        if (L0.to && o.dest) { $('lbTo').textContent = code(o.dest); $('lbToName').textContent = cityName(o.dest); $('lbRoute').classList.remove('hidden'); }
      } else {
        drawRoute(false); // keep the line attached to the moving plane
      }
      hideError();
    } catch (err) {
      if (first) throw err;
      showError(err.status === 404 ? 'Lost the flight’s signal — it may have landed. Retrying…' : 'Connection problem — retrying…');
      wait = Math.max(wait, 60);
    }
    state.liveTimer = setTimeout(() => pollFlight(false), wait * 1000);
  }
  setInterval(() => { if (state.upcoming) updateUpcomingStatus(); else if (state.live && state.fetchedAt) $('lbFresh').textContent = `updated ${ago(state.fetchedAt)}`; }, 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { clearTimeout(state.liveTimer); clearTimeout(feedState.timer); return; }
    if (state.live && state.upcoming) waitForTakeoff(state.live); // still waiting for takeoff
    else if (state.live) pollFlight(false);
    if (state.mode === 'feed') loadFeed();
  });

  // ---------- open from a link ----------
  const qs = new URLSearchParams(location.search);
  if (qs.get('tab') === 'reports') {
    setMode('feed');
  } else if (qs.get('flight')) {
    setMode('live');
    $('flight').value = cleanCode(qs.get('flight'));
    $('liveTo').value = cleanCode(qs.get('to') || '');
    $('liveForm').requestSubmit();
  } else if (qs.get('from') && qs.get('to')) {
    $('from').value = cleanCode(qs.get('from'));
    $('to').value = cleanCode(qs.get('to'));
    const d = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(qs.get('depart') || '');
    if (d && Date.parse(`${d[1]}T${d[2]}`) > Date.now() - 3600000) { $('date').value = d[1]; $('time').value = d[2]; }
    $('planForm').requestSubmit();
  }
})();
