// FEFL live loop: one lean Node process (no database, no npm packages) that runs on GitHub Actions for as long as matches are on.
//   every few seconds: read Fantasy EFL's rounds.json + players.json  ->  core.step()  ->  push notifications straight to OneSignal
//   and publish a small "live patch" (scores, events, live points, per-game lines) to the Cloudflare Worker, which the site reads every ~8 s.
// The slow, heavy season-long export (collector + database) keeps running separately; this loop is the fast lane.
// Safe by design: a failure in any one step never stops the loop; state is saved to the Worker so a restart carries on without re-announcing anything;
// every push has a deterministic idempotency key so even two loops running at once cannot send the same message twice.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { step, emptyState, nextKickoff, evType, clubName, HOLD_MS } from './core.mjs';
import { fetchBoards, mapGames, observe, raceSummary, espnFetch, subsOff, norm } from './espn.mjs';

const STAT_KEYS_SHORT = ['ap', 'g', 'a', 'kp', 'sot', 'cs', 'cl', 'bl', 'tk', 'int', 'sv'];
const E = process.env, ARGV = process.argv.slice(2);
const ONCE = ARGV.includes('--once'), DRY = ARGV.includes('--dry') || E.DRY === '1';
const FEFL = (E.FEFL_BASE || 'https://fantasy.efl.com/json/fantasy/').replace(/\/?$/, '/');
const LIVE = (E.LIVE_URL || '').replace(/\/$/, ''), KEY = E.PUBLISH_KEY || '';
const SITE = E.SITE_URL || 'https://impalien.github.io/FEFL-Imp-Graphing1/';
const OS_URL = E.ONESIGNAL_URL || 'https://api.onesignal.com/notifications?c=push';
const FS_PROJECT = E.FIREBASE_PROJECT || 'fefl-graphing', FS_KEY = E.FIREBASE_API_KEY || 'AIzaSyBStMUHEwIQtxpYsLUTFrxzn6zRB0joe5U';   // the web key already public in index.html
const FS_URL = (E.FIRESTORE_URL || `https://firestore.googleapis.com/v1/projects/${FS_PROJECT}/databases/(default)/documents`).replace(/\/$/, '');
const RUN_ID = E.GITHUB_RUN_ID ? `gh-${E.GITHUB_RUN_ID}-${E.GITHUB_RUN_ATTEMPT || 1}` : `local-${process.pid}`;
const MAX_RUN_MS = +E.MAX_RUN_MS || (5 * 60 + 40) * 60e3, HANDOVER_AT = MAX_RUN_MS - 5 * 60e3;
const IDLE_EXIT_MS = +E.IDLE_EXIT_MS || 25 * 60e3, STANDBY_EXIT_MS = +E.STANDBY_EXIT_MS || 150e3;
const CAD = { live: +E.TICK_LIVE_MS || 10e3, pre: +E.TICK_PRE_MS || 20e3, settle: +E.TICK_SETTLE_MS || 30e3, idle: +E.TICK_IDLE_MS || 60e3 };
const HOLD = +E.HOLD_MS || HOLD_MS;
const USE_ESPN = E.ESPN !== '0', ESPN_LEAD = E.ESPN_LEAD === '1', ESPN_EVERY = +E.ESPN_EVERY_MS || 15e3, ESPN_URL = E.ESPN_BASE || '';
const T0 = Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms));
const log = [];
const say = (...a) => { const s = `[${new Date().toISOString().slice(11, 19)}] ` + a.join(' '); console.log(s); log.push(s); if (log.length > 400) log.shift(); };

// ---------------------------------------------------------------- http
async function http(url, opt = {}, tries = 3, ms = 15000) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(ms) });
      if ((r.status === 429 || r.status >= 500) && i < tries - 1) { const ra = +r.headers.get('retry-after'); await sleep(Math.min(ra ? ra * 1000 : 800 * (i + 1), 6000)); continue; }
      return r;
    } catch (e) { last = e; await sleep(500 * (i + 1)); }
  }
  throw last || new Error('request failed');
}
const etags = {}, bodies = {};
/** Polite conditional GET of one public Fantasy EFL file. Returns { data, changed }. */
async function feflGet(name) {
  const h = { 'user-agent': 'fefl-graphing-live (personal project)', accept: 'application/json', 'cache-control': 'no-cache' };
  if (etags[name]) h['if-none-match'] = etags[name];
  const r = await http(`${FEFL}${name}?t=${Date.now()}`, { headers: h }, 2, 20000);
  if (r.status === 304 && bodies[name]) return { data: bodies[name], changed: false };
  if (!r.ok) throw new Error(`${name} HTTP ${r.status}`);
  const text = await r.text(); const data = JSON.parse(text);
  const changed = !bodies[name] || bodies[name + ':len'] !== text.length || bodies[name + ':h'] !== crypto.createHash('sha1').update(text).digest('hex');
  if (r.headers.get('etag')) etags[name] = r.headers.get('etag');
  bodies[name] = data; bodies[name + ':len'] = text.length; bodies[name + ':h'] = crypto.createHash('sha1').update(text).digest('hex');
  return { data, changed };
}

// ---------------------------------------------------------------- the Worker (optional extra: the loop still notifies if it is down)
const wh = { 'x-key': KEY };
const W = { bad: 0, until: 0 };
async function wput(kind, body, ms = 8000) {
  if (!LIVE || !KEY || Date.now() < W.until || DRY) return false;
  try { const r = await http(`${LIVE}/publish?kind=${kind}&run=${encodeURIComponent(RUN_ID)}`, { method: 'PUT', headers: wh, body: typeof body === 'string' ? body : JSON.stringify(body) }, 2, ms); if (r.ok) { W.bad = 0; return true; } say(`Worker ${kind}: HTTP ${r.status} ${(await r.text()).slice(0, 80)}`); }
  catch (e) { say(`Worker ${kind}: ${e.message}`); }
  if (++W.bad >= 3) W.until = Date.now() + 15e3 * Math.min(W.bad, 6);   // back off a little, never give up
  return false;
}
async function wget(path) { if (!LIVE || !KEY) return null; try { const r = await http(`${LIVE}${path}`, { headers: wh }, 2, 8000); if (!r.ok) return null; return await r.json(); } catch { return null; } }
/** Only one loop may notify at a time. Fails OPEN: if the Worker cannot be reached, carry on (idempotency keys stop duplicates anyway). */
async function lease(release = false) {
  if (!LIVE || !KEY || DRY) return { own: true };
  try { const r = await http(`${LIVE}/lease?id=${encodeURIComponent(RUN_ID)}&ttl=45${release ? '&release=1' : ''}`, { method: 'POST', headers: wh }, 1, 5000); if (r.ok) return await r.json(); } catch { /* fail open */ }
  return { own: true, open: true };
}

// ---------------------------------------------------------------- who gets what: the alert list each device saved in Firestore
const arr = f => ((f && f.arrayValue && f.arrayValue.values) || []).map(v => v.stringValue != null ? v.stringValue : String(v.integerValue != null ? v.integerValue : '')).filter(Boolean);
const toSub = d => { const f = d.fields || {}; return { id: String(d.name || '').split('/').pop(), p: new Set(arr(f.p)), bp: new Set(arr(f.bp)), bm: new Set(arr(f.bm)), t: new Set(arr(f.t)), u: +((f.u && (f.u.integerValue || f.u.doubleValue)) || 0) }; };
const REG = { subs: new Map(), at: 0, fullAt: 0, maxU: 0, err: '' };
async function regFull() {
  const m = new Map(); let token = '', pages = 0;
  do {
    const u = `${FS_URL}/pushSubs?pageSize=300&key=${FS_KEY}` + (token ? `&pageToken=${encodeURIComponent(token)}` : '');
    const r = await http(u, { headers: { Referer: SITE } }, 3); const t = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status} ${t.replace(/\s+/g, ' ').slice(0, 200)}`);
    const j = JSON.parse(t); for (const d of j.documents || []) { const s = toSub(d); if (s.id) m.set(s.id, s); }
    token = j.nextPageToken || '';
  } while (token && ++pages < 30);
  REG.subs = m; REG.fullAt = REG.at = Date.now(); REG.maxU = Math.max(0, ...[...m.values()].map(s => s.u));
}
/** Only the devices that changed since last time (a few reads instead of hundreds). */
async function regDelta() {
  const body = { structuredQuery: { from: [{ collectionId: 'pushSubs' }], where: { fieldFilter: { field: { fieldPath: 'u' }, op: 'GREATER_THAN', value: { integerValue: String(Math.max(0, REG.maxU - 5 * 60e3)) } } }, limit: 500 } };
  const r = await http(`${FS_URL}:runQuery?key=${FS_KEY}`, { method: 'POST', headers: { 'content-type': 'application/json', Referer: SITE }, body: JSON.stringify(body) }, 2);
  const t = await r.text(); if (!r.ok) throw new Error(`HTTP ${r.status} ${t.slice(0, 160)}`);
  for (const row of JSON.parse(t)) if (row.document) { const s = toSub(row.document); if (s.id) { REG.subs.set(s.id, s); REG.maxU = Math.max(REG.maxU, s.u); } }
  REG.at = Date.now();
}
async function registry(maxAge = 15e3) {
  const age = Date.now() - REG.at;
  try {
    if (!REG.fullAt || Date.now() - REG.fullAt > 10 * 60e3) await regFull();
    else if (age > maxAge) { try { await regDelta(); } catch (e) { await regFull(); } }
    REG.err = '';
  } catch (e) { REG.err = e.message; say('alert list: could not read it (' + e.message + '); using the last copy of ' + REG.subs.size + ' device(s)'); }
  return [...REG.subs.values()];
}
/** The same rules the site's alert settings promise. */
export function targetsFor(subs, j) {
  const has = (set, k) => set.has(String(k));
  if (j.bell) return subs.filter(s => has(s.bm, j.gid) && !(j.told && j.told.has(s.id))).map(s => s.id);
  return subs.filter(s => (has(s.p, j.pid) && s.t.has(j.type) && !(j.extra || []).some(x => has(s.p, x))) || (has(s.bp, j.pid) && !(has(s.p, j.pid) && s.t.has(j.type)))).map(s => s.id);
}

// ---------------------------------------------------------------- OneSignal
let AUTH = 'Key ';
const ST = { sent: 0, none: 0, fail: 0 };
const uuidOf = s => { const h = crypto.createHash('sha1').update(s).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; };
async function osPost(b) {
  if (DRY) return { id: 'dry-run' };
  const body = JSON.stringify({ app_id: E.ONESIGNAL_APP_ID, target_channel: 'push', url: SITE + '?go=team', ...b });
  for (let a = 0; a < 2; a++) {
    const r = await http(OS_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: AUTH + E.ONESIGNAL_API_KEY }, body }, 3);
    const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch { /* not json */ }
    if ((r.status === 401 || r.status === 403) && a === 0 && AUTH === 'Key ') { AUTH = 'Basic '; continue; }
    j._status = r.status; j._text = t.slice(0, 220); return j;
  }
}
const badge=s=>SITE+'badge-'+(/yellow|red card|booked/i.test(s)?'card':/clean sheet|conce|save|block|clearance|tackle|intercept/i.test(s)?'shield':/assist|key pass/i.test(s)?'assist':/scored|goal/i.test(s)?'goal':/minute|appearance/i.test(s)?'clock':'fefl')+'.png';
/** Sends one job to its devices. Returns { n: devices, ok: accepted requests, err }. */
async function sendJob(job, ids) {
  let ok = 0, bad = 0, err = '';
  for (let i = 0; i < ids.length; i += 2000) {
    const chunk = ids.slice(i, i + 2000);
    try {
      const j = await osPost({ include_subscription_ids: chunk, headings: { en: job.head || 'FEFL Graphing' }, contents: { en: job.text }, chrome_web_badge: badge((job.head || '') + ' ' + job.text), chrome_web_icon: SITE + 'icon-192.png', firefox_icon: SITE + 'icon-192.png', ttl: 900, priority: 10, idempotency_key: uuidOf(job.key + '|' + chunk.join(',')) });
      if (j.id) { ok++; ST.sent++; }
      else if (j._status >= 200 && j._status < 300 || /subscri|recipient|no.{0,10}target/i.test(j._text || '')) { ST.none++; err = 'not delivered: ' + (j._text || ''); }
      else { bad++; ST.fail++; err = `HTTP ${j._status} ${j._text}`; }
    } catch (e) { bad++; ST.fail++; err = e.message; }
  }
  return { n: ids.length, ok, bad, err };
}

// ---------------------------------------------------------------- the loop
let seenAction = false, S = emptyState(), lastSig = '', lastSave = '', lastSaveAt = 0, lastLivePut = 0, lastSched = '', lastDiagAt = 0, lastDiag = '', squads = [], squadsAt = 0, idleSince = 0, standbyStart = 0, ticks = 0, lastData = 0;
const ES = { seen: {}, race: [], at: 0, mapped: 0, of: 0, last: '' };
const DIAG = { sent: [], errors: [], ticks: 0, devices: 0, phase: '', lastFefl: 0, lastChange: 0, run: RUN_ID };
const diagPush = (arr, x, n = 40) => { arr.unshift(x); if (arr.length > n) arr.length = n; };

async function loadState() {
  const j = await wget('/state'); if (j && j.v === 2 && j.games) { S = Object.assign(emptyState(), j); say(`state restored from the Worker (${Object.keys(S.games).length} games, ${Object.keys(S.players).length} players, ${S.outbox ? S.outbox.length : 0} unsent)`); }
  else say('no saved state: starting fresh (events already on the pitch are recorded, never announced)');
  S.outbox = S.outbox || [];
  try { const d = LIVE ? await (await http(`${LIVE}/diag`, {}, 1, 5000)).json() : null; if (d && Array.isArray(d.sent)) { DIAG.sent = d.sent.slice(0, 40); DIAG.errors = (d.errors || []).slice(0, 40); } } catch { /* the history is only for the status page */ }
}
async function saveState(force) {
  const s = JSON.stringify(S); const now = Date.now();
  if (!force && (s === lastSave || now - lastSaveAt < 20e3)) return;
  if (await wput('state', s)) { lastSave = s; lastSaveAt = now; }
}

const FALLBACK = (() => { try { const d = JSON.parse(fs.readFileSync('data/fefl-stats.json', 'utf8')); return { t: Date.parse(d.meta.generatedAt), players: Object.fromEntries(d.players.map(p => [p.id, STAT_KEYS_SHORT.map(k => +p[k] || 0)])) }; } catch { return null; } })();

/** A keeper/defender taken off before his side first conceded keeps the clean sheet. Only possible if that goal came after 60'. */
const KS = { boards: [], at: 0, seen: {} };
function samePlayer(name, pool) {
  const n = norm(name), last = n.split(' ').pop();
  let hit = pool.filter(p => norm(`${p.firstName || ''} ${p.lastName || ''}`) === n || norm(p.displayName) === n);
  if (hit.length !== 1) { const sur = pool.filter(p => norm(p.lastName || p.displayName).split(' ').pop() === last); hit = sur.length > 1 ? sur.filter(p => norm(p.firstName || p.displayName)[0] === n[0]) : sur; }
  return hit.length === 1 ? hit[0] : null;
}
async function keepSheets(rounds, players, now) {
  if (!USE_ESPN) return;
  const want = [];
  for (const r of rounds) for (const g of r.games || []) {
    if (!/^playing|^live|^in.?play|^started/i.test(g.status || '') || now - (KS.seen[g.id] || 0) < 20e3) continue;
    const firstGoal = side => Math.min(999, ...(g.events || []).filter(e => /^(g|og)$/.test(evType(e)) && String(e.side).toLowerCase().startsWith(side) && +e.minute).map(e => +e.minute));
    const first = { home: firstGoal('a'), away: firstGoal('h') };   // the minute each side first conceded
    if (Object.values(first).some(m => m > 60 && m < 999)) want.push({ g, first });
  }
  if (!want.length) return;
  const f = ESPN_URL ? (u => espnFetch(u.replace('https://site.api.espn.com/apis/site/v2/sports/soccer', ESPN_URL))) : espnFetch;
  if (now - KS.at > 10 * 60e3 || !KS.boards.length) { KS.boards = await fetchBoards(f, now); KS.at = now; }
  const byId = Object.fromEntries(squads.map(s => [s.id, s]));
  const map = mapGames(want.map(w => w.g), byId, KS.boards);
  S.keep = S.keep || {};
  for (const k in S.keep) if (now - S.keep[k] > 12 * 3600e3) delete S.keep[k];
  await Promise.all(want.filter(w => map[w.g.id]).map(async ({ g, first }) => {
    KS.seen[g.id] = now;
    const r = await f(`https://site.api.espn.com/apis/site/v2/sports/soccer/${map[g.id].league}/summary?event=${map[g.id].id}`);
    if (!r.ok) return;
    for (const s of subsOff(await r.json())) {
      if (!(first[s.side] < 999 && s.minute < first[s.side])) continue;
      const p = samePlayer(s.name, players.filter(x => x.squadId === (s.side === 'home' ? g.homeId : g.awayId)));
      if (p) S.keep[g.id + ':' + p.id] = now; else say('clean sheet check: no match for ' + s.name);
    }
  }));
}

async function tick() {
  const now = Date.now();
  const [rj, pj] = await Promise.all([feflGet('rounds.json'), feflGet('players.json')]);
  if (now - squadsAt > 30 * 60e3 || !squads.length) { try { squads = (await feflGet('squads.json')).data; squadsAt = now; } catch (e) { say('squads.json: ' + e.message); squadsAt = now - 25 * 60e3; } }
  if (!Array.isArray(rj.data) || !rj.data.length || !Array.isArray(pj.data) || pj.data.length < 100) throw new Error('Fantasy EFL answered with something that does not look right: ignored');
  DIAG.lastFefl = now; if (rj.changed || pj.changed) { DIAG.lastChange = now; lastData = now; }
  await Promise.race([keepSheets(rj.data, pj.data, now).catch(e => say('clean sheet check: ' + e.message)), sleep(4000)]);   // a slow ESPN never holds up scores or alerts
  const out = step(S, { rounds: rj.data, players: pj.data, squads, fallback: FALLBACK }, now, { holdMs: HOLD });
  DIAG.phase = out.phase; DIAG.ticks++;
  const early = await espnCheck(out, now).catch(e => { ES.last = 'ESPN: ' + e.message; return []; });
  out.bells = out.bells.filter(b => !S.sent[b.key]);   // a score the early ESPN bell already announced is not announced twice
  // jobs for the outbox: goals/cards/points to the people who own the player, bells to the people following the match
  const told = new Map();
  for (const e of out.events) S.outbox.push({ key: e.key, type: e.type, pid: e.pid, gid: e.gid, extra: e.extra || [], text: e.text, head: e.head, born: now, tries: 0, ...(e.quiet ? { quiet: e.quiet } : {}) });
  for (const b of out.bells) { S.outbox.push({ key: b.key, bell: true, gid: b.gid, text: b.text, head: b.head, goal: b.goal, born: now, tries: 0 }); S.sent[b.key] = now; }
  for (const b of early) { S.outbox.push({ ...b, bell: true, born: now, tries: 0 }); S.sent[b.key] = now; }
  if (out.events.length || out.bells.length) say(`${out.events.length} message(s), ${out.bells.length} bell(s): ` + [...out.events, ...out.bells].map(m => `${m.head} · ${m.text}`).slice(0, 4).join(' | '));
  await drainOutbox();
  // publish the patch
  const sig = out.sig, changed = sig !== lastSig;
  if (changed) { S.seq++; lastSig = sig; }
  out.patch.seq = S.seq;
  if (changed || now - lastLivePut > 20e3) { if (await wput('live', out.patch)) lastLivePut = now; }
  const sched = []; for (const r of rj.data) for (const g of r.games || []) { const t = Date.parse(g.date); if (isFinite(t) && !/postpon|cancel|abandon|void/i.test(g.status || '') && t > now - 2 * 864e5 && t < now + 21 * 864e5) sched.push(t); }
  const ss = JSON.stringify([...new Set(sched)].sort((a, b) => a - b)); if (ss !== lastSched && await wput('sched', ss)) lastSched = ss;
  await saveState(false);
  return { out, next: nextKickoff(rj.data, now) };
}


/** ESPN as a second opinion (see espn.mjs): race log always, early bell only when ESPN_LEAD=1. Returns early bells to send. */
async function espnCheck(out, now) {
  if (!USE_ESPN || out.phase !== 'live' || now - ES.at < ESPN_EVERY) return [];
  ES.at = now;
  const f = ESPN_URL ? (u => fetch(u.replace('https://site.api.espn.com/apis/site/v2/sports/soccer', ESPN_URL), { signal: AbortSignal.timeout(8000) })) : (u => fetch(u, { signal: AbortSignal.timeout(8000) }));
  const events = await fetchBoards(f, now); if (!events.length) { ES.last = 'ESPN: no matches on its scoreboard'; return []; }
  const byId = {}; for (const s of squads) byId[s.id] = s;
  const map = mapGames(out.hotGames.filter(g => /^playing|^live/i.test(g.status || '')), byId, events);
  ES.mapped = Object.keys(map).length; ES.of = out.hotGames.length; ES.last = `ESPN: ${ES.mapped} of ${out.hotGames.length} games matched`;
  const early = [];
  for (const gid in map) {
    const gs = S.games[gid]; if (!gs) continue;
    const e = map[gid], v = observe(ES, gid, e, [gs.hs ?? 0, gs.as ?? 0], now);
    if (v && v.early && ESPN_LEAD) {
      const [eh, ea] = v.early, scoring = eh > (gs.hs ?? 0) ? gs.h : gs.a, nm = id => clubName(byId[id]);
      early.push({ key: `sc|${gid}|${eh}-${ea}`, gid, goal: true, head: `${nm(scoring)} have scored`, text: `${nm(gs.h)} ${eh}-${ea} ${nm(gs.a)}` });
      say(`ESPN saw ${eh}-${ea} in game ${gid} before Fantasy EFL: early bell`);
    }
  }
  DIAG.espn = { mapped: ES.mapped, of: ES.of, note: ES.last, race: raceSummary(ES), lead: ESPN_LEAD };
  return early;
}

async function drainOutbox() {
  if (!S.outbox.length) return;
  const now = Date.now(), keep = [];
  const needReg = S.outbox.length > 0;
  const subs = needReg ? await registry(S.outbox.some(j => j.tries === 0) ? 6e3 : 15e3) : [];
  DIAG.devices = subs.length;
  // a device told about a goal by its own player message must not get the bell for the same goal as well
  const told = new Set(); for (const j of S.outbox) if (!j.bell && j.type === 'gl') for (const id of targetsFor(subs, j)) told.add(id + '|' + j.gid);
  const jobs = [], quiet = new Map();   // quiet = minutes points for a whole team at once: ONE message per device instead of eleven
  for (const j of S.outbox) {
    const ids = j.bell ? subs.filter(s => s.bm.has(String(j.gid)) && !(j.goal && told.has(s.id + '|' + j.gid))).map(s => s.id) : targetsFor(subs, j);
    if (!ids.length) { if (!REG.err) continue; if (now - j.born < 10 * 60e3) keep.push(j); continue; }   // nobody to tell (or the alert list was unreadable: try again)
    if (j.quiet) { for (const id of ids) { if (!quiet.has(id)) quiet.set(id, []); quiet.get(id).push(j); } continue; }
    jobs.push({ j, ids });
  }
  const groups = new Map();
  for (const [dev, list] of quiet) {
    if (list.length === 1) { const k = list[0].key; if (!groups.has(k)) groups.set(k, { j: list[0], ids: [] }); groups.get(k).ids.push(dev); continue; }
    const sorted = list.slice().sort((a, b) => a.key < b.key ? -1 : 1), sig = sorted.map(x => x.key).join('~');
    if (!groups.has(sig)) { const w = sorted[0].quiet.why, ds = [...new Set(sorted.map(x => x.quiet.d))];
      const pts = ds.length === 1 ? `+${ds[0]} point${ds[0] === 1 ? '' : 's'}` : 'Points';
      groups.set(sig, { j: { key: 'grp|' + crypto.createHash('sha1').update(sig).digest('hex'), type: 'pt', head: `${pts} · ${w === 'appearance' ? 'appearance' : w ? '60 minutes' : 'each'}`, text: `${sorted.slice(0, 4).map(x => x.quiet.n).join(', ')}${sorted.length > 4 ? ` +${sorted.length - 4} more` : ''}`, born: Math.min(...sorted.map(x => x.born)), tries: 0 }, ids: [] }); }
    groups.get(sig).ids.push(dev);
  }
  for (const g of groups.values()) jobs.push(g);
  if (jobs.length && !DRY && (!E.ONESIGNAL_APP_ID || !E.ONESIGNAL_API_KEY)) { say('OneSignal secrets missing: nothing can be sent'); S.outbox = []; return; }
  let i = 0; const results = [];
  await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, async () => { while (i < jobs.length) { const x = jobs[i++]; const r = await sendJob(x.j, x.ids); results.push([x, r]); } }));
  for (const [x, r] of results) {
    diagPush(DIAG.sent, { t: now, head: x.j.head, text: x.j.text.replace(/\n/g, ' / '), devices: r.n, accepted: r.ok, failed: r.bad, err: r.err || undefined, lag: now - x.j.born });
    if (r.bad && x.j.tries < 6 && now - x.j.born < 10 * 60e3) { x.j.tries++; keep.push(x.j); say(`will retry: ${x.j.text.slice(0, 40)} (${r.err})`); }
    else if (r.err) diagPush(DIAG.errors, { t: now, text: x.j.text.slice(0, 60), err: r.err });
  }
  S.outbox = keep;
  if (results.length) say(`OneSignal: accepted ${ST.sent}, nobody-to-tell ${ST.none}, failed ${ST.fail} (devices on the list: ${subs.length})`);
  if (results.length) publishDiag(true);
  await saveState(true);   // only now is it safe to forget them: a crash before this point simply re-sends the same idempotent messages
}

async function publishDiag(force) {
  const now = Date.now(); const body = JSON.stringify({ ...DIAG, now, up: Math.round((now - T0) / 1e3), alertListError: REG.err, onesignal: ST, log: log.slice(-60) });
  if (!force && now - lastDiagAt < 10e3) return;
  lastDiagAt = now; if (body !== lastDiag) { lastDiag = body; await wput('diag', body); }
}

async function main() {
  say(`live loop ${RUN_ID} starting${DRY ? ' (DRY RUN: nothing is sent)' : ''}${ONCE ? ' (one pass)' : ''}`);
  if (!ONCE) {
    // wait for the lease if another loop is running (standby), then take over seamlessly
    standbyStart = Date.now();
    for (;;) { const l = await lease(); if (l.own) { if (l.open) say('Worker not reachable for the lease: carrying on anyway'); break; } if (Date.now() - standbyStart > STANDBY_EXIT_MS) { say(`another loop (${l.by}) is running: this one is not needed, stopping`); return; } await sleep(5e3); }
  }
  await loadState();
  let nextHeavy = 0, errRun = 0;
  for (;;) {
    const t = Date.now();
    let phase = 'live', next = null;
    try {
      const l = ONCE ? { own: true } : await lease(); if (!l.own) { say(`lease taken by ${l.by}: stopping`); await saveState(true); return; }
      const r = await tick(); phase = r.out.phase; next = r.next; errRun = 0; ticks++;
    } catch (e) { errRun++; say(`tick failed (${errRun}): ${e.message}`); phase = 'live'; }
    await publishDiag(false);
    if (ONCE) break;
    if (phase !== 'idle') seenAction = true;
    if (phase === 'idle') { if (!idleSince) idleSince = Date.now(); } else idleSince = 0;
    const idleFor = idleSince ? Date.now() - idleSince : 0;
    if (idleFor > (seenAction ? IDLE_EXIT_MS : 20e3) && (next == null || next - Date.now() > 50 * 60e3)) { say('no match on and none within 50 minutes: stopping (the Worker starts the loop again before the next kick-off)'); break; }
    if (Date.now() - T0 > HANDOVER_AT && !globalThis.__handover) { globalThis.__handover = 1; await selfDispatch(); }
    if (Date.now() - T0 > MAX_RUN_MS) { say('time limit reached: handing over'); break; }
    const gap = errRun ? Math.min(30e3, 5e3 * errRun) : CAD[phase] || CAD.live;
    await sleep(Math.max(1500, gap - (Date.now() - t)));
  }
  await saveState(true); await publishDiag(true); if (!ONCE) await lease(true);
  try { if (E.GITHUB_STEP_SUMMARY) fs.appendFileSync(E.GITHUB_STEP_SUMMARY, '### Live loop\n```\n' + log.slice(-80).join('\n') + '\n```\n'); } catch { /* optional */ }
}
async function selfDispatch() {
  const tok = E.GITHUB_TOKEN, repo = E.GITHUB_REPOSITORY, wf = E.LIVE_WORKFLOW || 'fefl-live-loop.yml'; if (!tok || !repo || DRY) return;
  try { const r = await http(`https://api.github.com/repos/${repo}/actions/workflows/${wf}/dispatches`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, accept: 'application/vnd.github+json', 'x-github-version': '2022-11-28', 'user-agent': 'fefl-live' }, body: JSON.stringify({ ref: E.GITHUB_REF_NAME || 'main' }) }, 2, 10000); say('handover: next loop requested (' + r.status + ')'); } catch (e) { say('handover request failed: ' + e.message); }
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { say(`${sig}: saving state and letting go of the lease`); try { await Promise.race([(async () => { await saveState(true); await publishDiag(true); await lease(true); })(), sleep(4000)]); } catch { /* leaving anyway */ } process.exit(0); });
process.on('unhandledRejection', e => say('unhandled: ' + (e && e.message)));
if (import.meta.url === `file://${process.argv[1]}`) main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
export { main };
