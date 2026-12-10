// A tiny key-value store for notification sign-ups.
// - Upstash Redis (UPSTASH_REDIS_REST_URL/TOKEN): shared by several servers, survives restarts.
// - DATA_DIR (e.g. a Render persistent disk): one server, survives restarts.
// - Otherwise in memory (fine for testing; lost on restart).
// Only the handful of commands the app needs: get/set (with expiry, NX), del, set-members.
'use strict';
const fs = require('fs');
const path = require('path');

function memoryStore(file) {
  const kv = new Map(); // key → { v, exp }
  const sets = new Map(); // key → Set
  let saveTimer = null;
  if (file) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [k, e] of Object.entries(j.kv || {})) kv.set(k, e);
      for (const [k, arr] of Object.entries(j.sets || {})) sets.set(k, new Set(arr));
    } catch { /* first run */ }
  }
  const save = () => {
    if (!file || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      const tmp = file + '.tmp';
      const out = { kv: Object.fromEntries(kv), sets: Object.fromEntries([...sets].map(([k, s]) => [k, [...s]])) };
      fs.writeFile(tmp, JSON.stringify(out), (err) => { if (!err) fs.rename(tmp, file, () => {}); });
    }, 500);
  };
  const live = (k) => { const e = kv.get(k); if (!e) return null; if (e.exp && e.exp < Date.now()) { kv.delete(k); return null; } return e; };
  return {
    kind: file ? 'file' : 'memory',
    async get(k) { const e = live(k); return e ? e.v : null; },
    async set(k, v, { ttlSec, nx } = {}) {
      if (nx && live(k)) return false;
      kv.set(k, { v, exp: ttlSec ? Date.now() + ttlSec * 1000 : 0 }); save(); return true;
    },
    async del(k) { kv.delete(k); save(); },
    async sadd(k, m) { if (!sets.has(k)) sets.set(k, new Set()); sets.get(k).add(m); save(); },
    async srem(k, m) { const s = sets.get(k); if (s) { s.delete(m); save(); } },
    async smembers(k) { return [...(sets.get(k) || [])]; },
    flush() { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } },
  };
}

function upstashStore(url, token, fetchImpl = fetch) {
  token = String(token || '').trim();
  // A token with spaces or line breaks was pasted wrong (e.g. another key). Say so without printing it.
  const badToken = /\s/.test(token);
  const cmd = async (...args) => {
    if (badToken) throw new Error('Storage error: UPSTASH_REDIS_REST_TOKEN on Render looks wrong (it has spaces or line breaks). Paste the token from Upstash again.');
    const r = await fetchImpl(url.replace(/\/$/, ''), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args.map(String)),
    });
    const j = await r.json();
    if (!r.ok || j.error) throw new Error('Storage error: ' + (j.error || r.status));
    return j.result;
  };
  return {
    kind: 'upstash',
    async get(k) { const v = await cmd('GET', k); return v == null ? null : JSON.parse(v); },
    async set(k, v, { ttlSec, nx } = {}) {
      const args = ['SET', k, JSON.stringify(v)];
      if (ttlSec) args.push('EX', Math.ceil(ttlSec));
      if (nx) args.push('NX');
      return (await cmd(...args)) === 'OK';
    },
    async del(k) { await cmd('DEL', k); },
    async sadd(k, m) { await cmd('SADD', k, m); },
    async srem(k, m) { await cmd('SREM', k, m); },
    async smembers(k) { return (await cmd('SMEMBERS', k)) || []; },
    flush() {},
  };
}

function createStore({ upstashUrl, upstashToken, dataDir } = {}) {
  if (upstashUrl && upstashToken) return upstashStore(upstashUrl, upstashToken);
  if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    return memoryStore(path.join(dataDir, 'store.json'));
  }
  return memoryStore(null);
}

module.exports = { createStore, memoryStore, upstashStore };
