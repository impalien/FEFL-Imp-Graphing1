// Runs inside the collector workflow, right after a collection.
//  1) sends push notifications for what changed since the last run (this is the important part and never waits on the Worker).
//     WHO gets each message comes from the alert list the site saves in Firestore (collection pushSubs, one document per device).
//     OneSignal tags are NOT used any more: the free plan allows only 6 per device, so tags for a whole team could never be stored.
//  2) uploads the fresh data to the Cloudflare Worker (optional extra: the site also reads the GitHub copy if the Worker is slow or full)
//  3) writes snap-out/snap.json, which the workflow publishes next to the stats so the "what changed" baseline survives a Worker outage
// Run `node notify.mjs --test` (see notify-test.yml) to send a real test push and print who is registered. `--dry` prints what would be sent without sending.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const E = process.env, ARGV = process.argv.slice(2);
const LIVE = (E.LIVE_URL || '').replace(/\/$/, ''), KEY = E.PUBLISH_KEY;
const SITE = E.SITE_URL || 'https://impalien.github.io/FEFL-Imp-Graphing1/';
const REPO = E.GITHUB_REPOSITORY || 'impalien/FEFL-Imp-Graphing1';
const OS_URL = E.ONESIGNAL_URL || 'https://api.onesignal.com/notifications?c=push';
const RAW_SNAP = E.SNAP_URL || `https://raw.githubusercontent.com/${REPO}/data-publish/snap.json`;
const SNAP_OUT = E.SNAP_OUT || 'snap-out/snap.json';
const STATS = E.STATS_FILE || 'data/fefl-stats.json';
const FS_PROJECT = E.FIREBASE_PROJECT || 'fefl-graphing', FS_KEY = E.FIREBASE_API_KEY || 'AIzaSyBStMUHEwIQtxpYsLUTFrxzn6zRB0joe5U';   // the web key already public in index.html
const FS_URL = (E.FIRESTORE_URL || `https://firestore.googleapis.com/v1/projects/${FS_PROJECT}/databases/(default)/documents`).replace(/\/$/, '');
const DRY = ARGV.includes('--dry');
const T0 = Date.now(), BUDGET = +E.NOTIFY_BUDGET_MS || 100000;   // never hold the workflow up for more than ~100 s
const MAX_JOBS = 240, STALE_MS = 90 * 6e4;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const lines = [];
const say = (...a) => { const s = a.join(' '); console.log(s); lines.push(s); };
const finish = () => { try { if (E.GITHUB_STEP_SUMMARY) fs.appendFileSync(E.GITHUB_STEP_SUMMARY, '### Notifications\n```\n' + lines.join('\n') + '\n```\n'); } catch {} };

async function http(url, opt = {}, tries = 3, ms = 20000) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(ms) });
      if ((r.status === 429 || r.status >= 500) && i < tries - 1) { const ra = +r.headers.get('retry-after'); await sleep(Math.min(ra ? ra * 1000 : 1200 * (i + 1), 8000)); continue; }
      return r;
    } catch (e) { last = e; await sleep(700 * (i + 1)); }
  }
  throw last || new Error('request failed');
}

// ---------- OneSignal ----------
let AUTH = 'Key ';
const st = { sent: 0, none: 0, fail: 0, skipped: 0, errs: [] };
async function post(b) {
  if (Date.now() - T0 > BUDGET) { st.skipped++; return; }
  const body = JSON.stringify({ app_id: E.ONESIGNAL_APP_ID, target_channel: 'push', url: SITE, ...b });
  if (DRY) { st.sent++; return { id: 'dry-run' }; }
  for (let a = 0; a < 2; a++) {
    try {
      const r = await http(OS_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: AUTH + E.ONESIGNAL_API_KEY }, body }, 3);
      const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch {}
      if ((r.status === 401 || r.status === 403) && a === 0 && AUTH === 'Key ') { AUTH = 'Basic '; continue; }   // older style REST key
      if (!r.ok) { if (/subscri|recipient|no.{0,10}target/i.test(t)) { st.none++; if (st.errs.length < 5) st.errs.push(`not delivered (${t.slice(0, 160)})`); return j; } st.fail++; if (st.errs.length < 5) st.errs.push(`HTTP ${r.status} ${t.slice(0, 220)}`); return j; }
      if (j.id) st.sent++; else { st.none++; if (j.errors && st.errs.length < 5) st.errs.push('not delivered: ' + JSON.stringify(j.errors).slice(0, 200)); }
      return j;
    } catch (e) { st.fail++; if (st.errs.length < 5) st.errs.push(e.message); return; }
  }
}
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); })); }
const HEAD = { en: 'FEFL Graphing' };
async function sendTo(ids, msg) {   // one request can name up to 2000 devices; ttl stops a message turning up hours late on a phone that was off
  for (let i = 0; i < ids.length; i += 2000) await post({ include_subscription_ids: ids.slice(i, i + 2000), headings: HEAD, contents: { en: msg }, ttl: 1800, priority: 10, idempotency_key: crypto.randomUUID() });
}

// ---------- who gets what: the alert list each device saved in Firestore ----------
const arr = f => ((f && f.arrayValue && f.arrayValue.values) || []).map(v => v.stringValue != null ? v.stringValue : String(v.integerValue != null ? v.integerValue : '')).filter(Boolean);
async function registry() {
  const subs = []; let token = '', pages = 0;
  try {
    do {
      const u = `${FS_URL}/pushSubs?pageSize=300&key=${FS_KEY}` + (token ? `&pageToken=${encodeURIComponent(token)}` : '');
      const r = await http(u, { headers: { Referer: SITE } }, 3);
      const t = await r.text();
      if (!r.ok) return { subs, error: `HTTP ${r.status} ${t.replace(/\s+/g, ' ').slice(0, 240)}` };
      const j = JSON.parse(t);
      for (const d of j.documents || []) {
        const f = d.fields || {};
        subs.push({ id: String(d.name || '').split('/').pop(), p: new Set(arr(f.p)), bp: new Set(arr(f.bp)), bm: new Set(arr(f.bm)), t: new Set(arr(f.t)), u: +((f.u && (f.u.integerValue || f.u.doubleValue)) || 0) });
      }
      token = j.nextPageToken || '';
    } while (token && ++pages < 20);
  } catch (e) { return { subs, error: e.message }; }
  return { subs: subs.filter(s => s.id), error: '' };
}
const regLine = r => `alert list: ${r.error ? 'COULD NOT READ IT (' + r.error + ')' : `${r.subs.length} device(s) registered, ${r.subs.filter(s => s.t.size && s.p.size).length} with alerts on and a team, ${r.subs.filter(s => s.bp.size || s.bm.size).length} with bells`}`;

if (ARGV.includes('--test')) {
  if (!E.ONESIGNAL_APP_ID || !E.ONESIGNAL_API_KEY) { say('ONESIGNAL_APP_ID / ONESIGNAL_API_KEY secrets are missing in GitHub: nothing can be sent.'); finish(); process.exit(1); }
  const reg = await registry(); say(regLine(reg));
  if (reg.error) say(/403|PERMISSION/i.test(reg.error) ? '  -> Firestore is refusing to show the alert list. Add the pushSubs rules (see the setup steps) and publish them.' : '  -> check the error above.');
  else if (!reg.subs.some(s => s.t.size || s.bp.size || s.bm.size)) say('  -> nobody has live alerts switched on yet. On your phone: open the site, switch notifications on, then tap "Send a test notification" in the settings cog. Real alerts can only reach registered devices.');
  const msg = 'Server test: if you can read this, live alerts can reach this device.';
  const live = reg.subs.filter(s => s.t.size || s.bp.size || s.bm.size);   // devices that switched notifications off save an empty list
  if (live.length) await sendTo(live.map(s => s.id), msg);
  let accepted = st.sent;
  say(`test push to registered devices: accepted by OneSignal ${st.sent}, not delivered ${st.none}, failed ${st.fail}`);
  if (!live.length || !st.sent) {   // still prove OneSignal itself works, by sending to everyone it knows about
    let j = await post({ included_segments: ['Total Subscriptions'], headings: HEAD, contents: { en: 'Server test (everyone): OneSignal works, but this device is not on the live alert list yet.' } });
    if (!j || !j.id) j = await post({ included_segments: ['Subscribed Users'], headings: HEAD, contents: { en: 'Server test (everyone): OneSignal works, but this device is not on the live alert list yet.' } });
    say(`test push to everyone: accepted by OneSignal ${st.sent - accepted}`);
  }
  st.errs.forEach(e => say('  error: ' + e));
  finish(); process.exit(st.sent && live.length && !reg.error ? 0 : 1);
}

// ---------- data ----------
const raw = fs.readFileSync(STATS, 'utf8'), D = JSON.parse(raw);
const num = v => +v || 0, pick = (p, ...k) => { for (const x of k) if (p[x] != null) return num(p[x]); return 0; };
const C = Object.fromEntries((D.clubs || []).map(c => [c.id, c.name]));
const P = {}, cur = {}, G = {};
for (const p of D.players || []) { P[p.id] = p; cur[p.id] = [num(p.g), num(p.a), num(p.cs), pick(p, 'yc', 'yellow', 'yellowCards'), pick(p, 'rc', 'red', 'redCards'), pick(p, 'ps', 'pensSaved'), num(p.t), num(p.kp), num(p.sot), num(p.int), num(p.tk), num(p.cl), num(p.bl), num(p.sv)]; }
const K = {};   // kickoff time of every match, so a club's CURRENT match can be told apart from its earlier ones
for (const r of D.fx || []) for (const g of r.g || []) { if (g[5] != null && g[6] != null) G[g[0]] = [+g[5], +g[6], g[1], g[2]]; K[g[0]] = (g[3] && Date.parse(g[3])) || 0; }

// kickoff list for the Worker
const now = Date.now(), ks = new Set();
for (const r of D.fx || []) for (const g of r.g || []) {
  const t = g[3] && Date.parse(g[3]);
  if (t && isFinite(t) && !/postpon|cancel|abandon|void/i.test(g[4] || '') && t > now - 2 * 864e5 && t < now + 21 * 864e5) ks.add(t);
}
const sched = [...ks].sort((a, b) => a - b);

// ---------- previous snapshot: newest of the Worker's copy and the GitHub copy ----------
async function snapFrom(url, headers) {
  try { const r = await http(url, { headers }, 2, 15000); if (!r.ok) return null; const t = (await r.text()).trim(); if (!t) return null; const j = JSON.parse(t); return j && j.p && typeof j.p === 'object' ? { g: {}, ...j } : null; } catch { return null; }
}
const [sw, sg] = await Promise.all([LIVE && KEY ? snapFrom(`${LIVE}/snap`, { 'x-key': KEY }) : null, snapFrom(`${RAW_SNAP}?t=${Date.now()}`, { 'Cache-Control': 'no-cache' })]);
const prev = [sw, sg].filter(Boolean).sort((a, b) => (b.t || 0) - (a.t || 0))[0] || null;
say(`previous snapshot: ${prev ? `${sw ? 'worker' : ''}${sw && sg ? '+' : ''}${sg ? 'github' : ''}, ${Math.round((now - (prev.t || 0)) / 6e4)} min old` : 'none (first run, baseline will be saved)'}`);

// ---------- what changed ----------
const ev = [];
const body = { t: now, gw: D.meta && D.meta.gameweek, p: cur, g: G, s: prev && prev.s };
let rebase = '';
if (!prev) rebase = 'baseline saved';
else if (prev.t && now - prev.t > STALE_MS) rebase = `last snapshot is ${Math.round((now - prev.t) / 6e4)} min old: not sending stale news`;
else if (Object.keys(cur).filter(id => prev.p[id] && cur[id][6] < prev.p[id][6]).length > 60) rebase = 'many totals went DOWN at once (new season or data reset)';

if (!rebase) {
  const ids = Object.keys(cur).filter(id => prev.p[id]);
  const up = (id, i) => cur[id][i] > prev.p[id][i];
  const sn = p => String(p.n).trim().split(/\s+/).pop();
  const gs = ids.filter(id => up(id, 0)), as = ids.filter(id => up(id, 1)), used = new Set();
  for (const id of gs) {
    const a = as.find(k => k != id && !used.has(k) && P[k].c === P[id].c); if (a) used.add(a);
    ev.push([`⚽ ${sn(P[id])} scored` + (a ? ` (assist: ${sn(P[a])})` : ''), 'gl', id]);
    if (a) ev.push([`🎯 ${sn(P[a])} assisted ${sn(P[id])}'s goal`, 'as', a, [id]]);   // owners of both players get one message, not two
  }
  for (const a of as) if (!used.has(a)) ev.push([`🎯 ${sn(P[a])} got an assist`, 'as', a]);
  for (const id of ids) {
    if (up(id, 3)) ev.push([`🟨 ${sn(P[id])} was booked`, 'yc', id]);
    if (up(id, 4)) ev.push([`🟥 ${sn(P[id])} was sent off`, 'rc', id]);
    if (up(id, 5)) ev.push([`🧤 ${sn(P[id])} saved a penalty`, 'pen', id]);
  }
  const conceded = new Set();
  for (const m in G) { const a = prev.g[m] || [0, 0]; if (G[m][1] > a[1]) conceded.add(G[m][2]); if (G[m][0] > a[0]) conceded.add(G[m][3]); }
  for (const id of ids) if (conceded.has(P[id].c) && /^(GK|DEF)/i.test(P[id].p || '') && P[id].r != null) ev.push([`🥅 ${C[P[id].c] || 'Their club'} conceded: ${sn(P[id])} loses clean sheet points`, 'gc', id]);
  // every time a player gains or loses points that no other message already explains: work out what moved, e.g. "+2 interception"
  const IDX = { kp: 7, sot: 8, int: 9, tk: 10, cl: 11, bl: 12, sv: 13 }, NAME = { kp: 'key pass', sot: 'shot on target', int: 'interception', tk: 'tackle', cl: 'clearance', bl: 'block', sv: 'save' };
  const RULE = { MID: { int: 2, sot: 1 }, FWD: { sot: 1 } }, STEP = { MID: ['kp'], FWD: ['kp'], DEF: ['tk', 'cl', 'bl'], GK: ['sv'] };
  const plural = (k, n) => n === 1 ? `1 ${NAME[k]}` : k === 'sot' ? `${n} shots on target` : `${n} ${NAME[k]}s`, fmt = (pts, k, n) => n === 1 ? `+${pts} ${NAME[k]}` : `+${pts} from ${plural(k, n)}`;
  const why = (p, a, b, d) => {
    const pos = /^att|^fwd|^for/i.test(p.p || '') ? 'FWD' : String(p.p || '').toUpperCase().slice(0, 3) === 'MID' ? 'MID' : String(p.p || '').toUpperCase().slice(0, 3) === 'DEF' ? 'DEF' : /^g/i.test(p.p || '') ? 'GK' : '';
    const dl = k => (b[IDX[k]] ?? 0) - (a[IDX[k]] ?? b[IDX[k]] ?? 0);
    const o = []; let rest = d;
    for (const k of Object.keys(RULE[pos] || {})) { const n = dl(k); if (n > 0 && rest > 0) { const pts = Math.min(rest, n * RULE[pos][k]); o.push(fmt(pts, k, n)); rest -= pts; } }
    const moved = (STEP[pos] || []).filter(k => dl(k) > 0);
    if (rest > 0 && moved.length === 1) o.push(fmt(rest, moved[0], dl(moved[0])));
    else if (rest > 0 && moved.length > 1) o.push(`+${rest} from ${moved.map(k => NAME[k] + 's').join(' and ')}`);
    return o.join(', ');
  };
  const have = new Set(ev.map(e => String(e[2]))), pts = [];
  for (const id of ids) {
    const a = prev.p[id], b = cur[id]; if (a.length < 8 || have.has(String(id))) continue;
    const d = Math.round((b[6] - a[6]) * 10) / 10; if (!d) continue;
    const n = Math.abs(d), w = n === 1 ? 'point' : 'points', r = d > 0 ? why(P[id], a, b, d) : '';
    pts.push([d > 0 ? `📈 ${sn(P[id])} ${r || `gained ${n} ${w}`}` : `📉 ${sn(P[id])} lost ${n} ${w}`, 'pt', id]);
  }
  // A big pile of points changes at once is the league being rescored, not news. Otherwise send them, newest-most-important first.
  if (pts.length > 150) say(`${pts.length} points changes at once look like a rescore: points messages skipped this run`);
  else ev.push(...pts.slice(0, 80));
}

const PRI = { gl: 0, rc: 0, pen: 0, as: 1, gc: 2, yc: 3, pt: 4 };
ev.sort((a, b) => PRI[a[1]] - PRI[b[1]]);
const bells = prev && !rebase ? Object.keys(G).filter(m => { const a = prev.g[m] || [0, 0]; return G[m][0] + G[m][1] !== a[0] + a[1]; }) : [];
const byType = {}; ev.forEach(e => byType[e[1]] = (byType[e[1]] || 0) + 1);
say(`detected: ${ev.length} player events ${JSON.stringify(byType)}, ${bells.length} match score changes${rebase ? ` | no messages this run: ${rebase}` : ''}`);
ev.slice(0, 6).forEach(e => say('  ' + e[0]));

// ---------- send ----------
if (!rebase && (ev.length || bells.length)) {
  if (!DRY && (!E.ONESIGNAL_APP_ID || !E.ONESIGNAL_API_KEY)) { say('!! ONESIGNAL_APP_ID / ONESIGNAL_API_KEY are not set in GitHub secrets: NOTHING WAS SENT'); console.log('::warning::OneSignal secrets missing, no notifications sent'); }
  else {
    const reg = await registry(); say(regLine(reg));
    if (reg.error) console.log('::warning::Could not read the alert list from Firestore, so nothing could be sent. See the Notifications summary.');
    const subs = reg.subs, has = (set, k) => set.has(String(k));
    const line = m => `${C[G[m][2]] || 'Home'} ${G[m][0]}-${G[m][1]} ${C[G[m][3]] || 'Away'}`;
    const curMatch = club => Object.keys(G).filter(k => (G[k][2] === club || G[k][3] === club) && K[k] && K[k] <= now).sort((x, y) => K[y] - K[x])[0];   // the club's most recent kickoff
    const jobs = [], told = new Map(), tellN = (sid, m) => told.get(sid + '|' + m) || 0;
    const add = (msg, ids) => { ids = [...new Set(ids)]; if (ids.length) jobs.push([msg, ids]); };

    // 1) match bells for score changes come first
    for (const m of bells) {
      const a = prev.g[m] || [0, 0], Hm = C[G[m][2]] || 'Home', A = C[G[m][3]] || 'Away', d = G[m][0] + G[m][1] - (a[0] + a[1]);
      const msg = d < 0 ? `🚫 Goal chalked off. ${line(m)}` : `⚽ ${G[m][0] > a[0] ? Hm : A} score! ${line(m)}`;
      jobs.push({ m, d, msg });
    }
    // 2) player events: owners (alert type switched on) and bell-ringers who do not already get it as owners
    const pj = [];
    for (const [msg, type, own, extra = []] of ev) {
      const to = new Set();
      for (const s of subs) {
        const owner = has(s.p, own) && s.t.has(type) && !extra.some(x => has(s.p, x));
        const bell = has(s.bp, own) && !(has(s.p, own) && s.t.has(type));
        if (owner || bell) to.add(s.id);
      }
      const m = (type === 'gl' || type === 'rc' || type === 'pen') && P[own] ? curMatch(P[own].c) : null;
      if (m && type === 'gl') for (const sid of to) told.set(sid + '|' + m, tellN(sid, m) + 1);   // they already heard about this goal
      pj.push({ msg, type, own, m, to });
    }
    // score-change bells: skip a device that was already told about those goals through a player message
    for (const j of jobs.splice(0)) {
      const ids = subs.filter(s => has(s.bm, j.m) && (j.d < 0 || tellN(s.id, j.m) < j.d)).map(s => s.id);
      add(j.msg, ids);
    }
    for (const j of pj) {
      add(j.msg, [...j.to]);
      if (j.m && (j.type === 'rc' || j.type === 'pen')) add(`${j.msg}. ${line(j.m)}`, subs.filter(s => has(s.bm, j.m) && !j.to.has(s.id)).map(s => s.id));   // red cards and penalty saves also go to the match bell
    }
    const todo = jobs.slice(0, MAX_JOBS);
    todo.slice(0, 8).forEach(([msg, ids]) => say(`  -> ${ids.length} device(s): ${msg}`));
    await pool(todo, 4, ([msg, ids]) => sendTo(ids, msg));
    const total = todo.reduce((n, j) => n + j[1].length, 0);
    say(`${DRY ? 'DRY RUN, nothing sent. ' : ''}OneSignal: ${todo.length} message(s) for ${total} device delivery(ies) -> accepted ${st.sent}, not delivered ${st.none}, failed ${st.fail}, skipped (time budget) ${st.skipped}`);
    if (!todo.length && !reg.error) say(subs.length ? 'events were detected but nobody has those players or bells on their alert list: nothing to send' : 'nobody is on the alert list yet (open the site, switch notifications on, tap Send a test notification)');
    st.errs.forEach(e => say('  error: ' + e));
    if (st.fail) console.log('::warning::Some notifications failed to send. Open this run and read the Notifications summary.');
  }
}

// ---------- publish (everything below is an extra and can fail without losing the notifications above) ----------
let workerBad = false;   // after one failed upload (e.g. the Worker's daily write limit) the others are skipped instead of waiting on retries
const put = async (kind, b) => {
  if (!LIVE || !KEY || workerBad) return false;
  try { const r = await http(`${LIVE}/publish?kind=${kind}`, { method: 'PUT', headers: { 'x-key': KEY }, body: b }, 3); if (r.ok) return true; say(`Worker ${kind}: HTTP ${r.status} ${(await r.text()).slice(0, 100)}`); }
  catch (e) { say(`Worker ${kind}: ${e.message}`); }
  workerBad = true;
  return false;
};
const statsOk = await put('stats', raw);
if (JSON.stringify(prev && prev.s) !== JSON.stringify(sched)) { if (await put('sched', JSON.stringify(sched))) body.s = sched; } else body.s = sched;   // kickoff times only when they changed (saves Worker writes)
const same = prev && JSON.stringify(prev.p) === JSON.stringify(cur) && JSON.stringify(prev.g) === JSON.stringify(G);
const snapStr = JSON.stringify(body);
fs.mkdirSync(path.dirname(SNAP_OUT), { recursive: true }); fs.writeFileSync(SNAP_OUT, snapStr);
const snapOk = same && sw && Math.abs((sw.t || 0) - now) < 30 * 6e4 ? true : await put('snap', snapStr);
say(`published: stats ${statsOk ? 'ok' : 'FAILED (site falls back to the GitHub copy)'}, snapshot ${snapOk ? 'ok' : 'Worker copy not updated (GitHub copy is used)'}`);
finish();
