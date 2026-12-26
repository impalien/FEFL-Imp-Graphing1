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
const badge=s=>SITE+'badge-'+(/yellow|red card|booked/i.test(s)?'card':/clean sheet|conce|save|block|clearance|tackle|intercept/i.test(s)?'shield':/assist|key pass/i.test(s)?'assist':/scored|goal/i.test(s)?'goal':/minute|appearance/i.test(s)?'clock':'fefl')+'.png';

async function sendTo(ids, msg, head) {   // one request can name up to 2000 devices; ttl stops a message turning up hours late on a phone that was off
  for (let i = 0; i < ids.length; i += 2000) await post({ include_subscription_ids: ids.slice(i, i + 2000), headings: head ? { en: head } : HEAD, chrome_web_badge: badge((head || '') + ' ' + msg), chrome_web_icon: SITE + 'icon-192.png', firefox_icon: SITE + 'icon-192.png', contents: { en: msg }, ttl: 1800, priority: 10, idempotency_key: crypto.randomUUID() });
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
let local = null; try { local = JSON.parse(fs.readFileSync(SNAP_OUT, 'utf8')); } catch {}   // last pass of this run: always the truest
const prev = local || [sw, sg].filter(Boolean).sort((a, b) => (b.t || 0) - (a.t || 0))[0] || null;
const gw = D.meta && D.meta.gameweek, sameGw = prev && prev.gw === gw;
const F = ['g','a','cs','','','','t','kp','sot','int','tk','cl','bl','sv','r','ap'];
for (const id in cur) cur[id].push(num(P[id].r), num(P[id].ap));

// ---------- never go backwards on one read: Fantasy EFL sometimes serves older copies ----------
const pend = {}, corrected = new Set();
const confirmed = (key, v) => { let q = prev.pend && prev.pend[key]; if (!q || q.v !== v) q = { v, t: now, n: 0 }; q.n++; pend[key] = q; return q.n >= 5 && now - q.t >= 6e5; };
if (prev) {
  for (const m in prev.g) {
    const o = prev.g[m], c = G[m];
    if (!c) { if (K[m] && now - K[m] < 5 * 36e5) G[m] = o; continue; }
    if (c[0] < o[0] || c[1] < o[1]) { if (confirmed('m' + m, c[0] + '-' + c[1])) corrected.add(m); else { c[0] = o[0]; c[1] = o[1]; } }
  }
  const hit = new Set(); for (const m in G) { const o = prev.g[m] || [0, 0]; if (G[m][1] > o[1]) hit.add(G[m][2]); if (G[m][0] > o[0]) hit.add(G[m][3]); }
  for (const id in cur) {
    const o = prev.p[id]; if (!o) continue;
    const explained = hit.has(P[id].c) || cur[id][3] > o[3] || cur[id][4] > o[4];
    cur[id].forEach((v, i) => { if (o[i] == null || v >= o[i] || (i === 14 && !sameGw) || ((i === 6 || i === 14) && explained)) return; if (!confirmed(`p${id}.${i}`, v)) cur[id][i] = o[i]; });
  }
}
for (const id in cur) F.forEach((f, i) => { if (f && P[id][f] != null) P[id][f] = cur[id][i]; });
for (const r of D.fx || []) for (const g of r.g || []) if (G[g[0]]) { g[5] = G[g[0]][0]; g[6] = G[g[0]][1]; }
const held = JSON.stringify(D); if (!DRY) fs.writeFileSync(STATS, held);

// ---------- what changed ----------
const body = { t: now, gw, p: cur, g: G, pend, s: prev && prev.s };
let rebase = '';
if (!prev) rebase = 'baseline saved';
else if (prev.t && now - prev.t > STALE_MS) rebase = 'old snapshot: not sending stale news';
const sn = p => String(p.n).trim().split(/\s+/).pop();
const curMatch = club => Object.keys(G).filter(k => (G[k][2] === club || G[k][3] === club) && K[k] && K[k] <= now).sort((x, y) => K[y] - K[x])[0];
const title = m => {   // every message: the match and the score, plus which game in a double gameweek
  if (!m) return 'FEFL Graphing';
  const [hs, as, h, a] = G[m], R = (D.fx || []).find(r => r.n === gw);
  const dg = club => ((R && R.g) || []).filter(g => g[1] === club || g[2] === club).sort((x, y) => Date.parse(x[3]) - Date.parse(y[3]));
  let tag = ''; for (const c of [h, a]) { const L = dg(c), i = L.findIndex(g => String(g[0]) === String(m)); if (L.length > 1 && i >= 0) { tag = ` · ${C[c]} game ${i + 1} of ${L.length}`; break; } }
  return `${C[h] || 'Home'} ${hs} - ${as} ${C[a] || 'Away'}${tag}`;
};
const ev = [], q = {}, WAIT = 4 * 6e4;
body.q = q;
if (!rebase) {
  const IDX = { kp: 7, sot: 8, int: 9, tk: 10, cl: 11, bl: 12, sv: 13 }, NAME = { kp: 'key pass', sot: 'shot on target', int: 'interception', tk: 'tackle', cl: 'clearance', bl: 'block', sv: 'save' };
  const RULE = { MID: { int: 2, sot: 1 }, FWD: { sot: 1 } }, STEP = { MID: ['kp'], FWD: ['kp'], DEF: ['tk', 'cl', 'bl'], GK: ['sv'] };
  const plural = (k, n) => n === 1 ? `1 ${NAME[k]}` : k === 'sot' ? `${n} shots on target` : `${n} ${NAME[k]}s`, fmt = (pts, k, n) => n === 1 ? `+${pts} ${NAME[k]}` : `+${pts} from ${plural(k, n)}`;
  const why = (p, a, b, d) => {
    const pos = /^att|^fwd|^for/i.test(p.p || '') ? 'FWD' : String(p.p || '').toUpperCase().slice(0, 3) === 'MID' ? 'MID' : String(p.p || '').toUpperCase().slice(0, 3) === 'DEF' ? 'DEF' : /^g/i.test(p.p || '') ? 'GK' : '';
    const dl = k => (b[IDX[k]] ?? 0) - (a[IDX[k]] ?? b[IDX[k]] ?? 0);
    const o = []; let rest = d;
    for (const k of Object.keys(RULE[pos] || {})) { const n = dl(k); if (n > 0 && rest > 0) { const pts = Math.min(rest, n * RULE[pos][k]); o.push(fmt(pts, k, n)); rest -= pts; } }
    // name only the stat that actually reached its next point in this match (2 tackles, 4 clearances, 2 blocks)
    const L = D.gm && D.gm[curMatch(p.c)] && D.gm[curMatch(p.c)][p.id];
    const LI = { kp: 3, cl: 6, bl: 7, tk: 8, sv: 10 }, EVERY = { kp: 2, tk: 2, bl: 2, cl: 4, sv: 3 };
    const earned = k => { const n = L ? +L[LI[k]] : NaN, x = dl(k); return !(n >= x) || Math.floor(n / EVERY[k]) > Math.floor((n - x) / EVERY[k]); };
    const moved = (STEP[pos] || []).filter(k => dl(k) > 0 && earned(k));
    if (rest > 0 && moved.length === 1) o.push(fmt(rest, moved[0], dl(moved[0])));
    else if (rest > 0 && moved.length > 1) o.push(`+${rest} from ${moved.map(k => NAME[k] + 's').join(' and ')}`);
    return o.join(', ');
  };
  const ids = Object.keys(cur).filter(id => prev.p[id]);
  const up = (id, i) => cur[id][i] > (prev.p[id][i] ?? cur[id][i]);
  const delta = id => Math.round((cur[id][6] - prev.p[id][6]) * 10) / 10;
  const tail = id => { const d = delta(id); return d ? `\n${d > 0 ? '+' : ''}${d} pts · ${cur[id][14]} this gameweek` : ''; };
  const gs = ids.filter(id => up(id, 0)), as = ids.filter(id => up(id, 1)), used = new Set(), done = new Set();
  const push = (text, type, id, extra = []) => { done.add(id); ev.push({ text, type, id, extra, m: curMatch(P[id].c) }); };
  for (const id of gs) {
    const a = as.find(k => k !== id && !used.has(k) && P[k].c === P[id].c); if (a) used.add(a);
    push(`⚽ Goal: ${sn(P[id])}${a ? ` (assist ${sn(P[a])})` : ''}${tail(id)}`, 'gl', id);
    if (a) push(`🅰️ Assist: ${sn(P[a])} (goal by ${sn(P[id])})${tail(a)}`, 'as', a, [id]);
  }
  for (const id of as) if (!used.has(id)) push(`🅰️ Assist: ${sn(P[id])}${tail(id)}`, 'as', id);
  for (const id of ids) {
    if (done.has(id)) continue;
    const p = P[id], d = delta(id), m = curMatch(p.c), old = m && prev.g[m];
    const let_in = old && (p.c === G[m][2] ? G[m][1] > old[1] : G[m][0] > old[0]);
    if (up(id, 4)) push(`🟥 Red card: ${sn(p)}${tail(id)}`, 'rc', id);
    else if (up(id, 3)) push(`🟨 Yellow card: ${sn(p)}${tail(id)}`, 'yc', id);
    else if (up(id, 5)) push(`🧤 Penalty saved: ${sn(p)}${tail(id)}`, 'pen', id);
    else if (let_in && d < 0 && /^(GK|DEF)/i.test(p.p || '')) push(`🥅 Goal conceded: ${sn(p)}${tail(id)}`, 'gc', id);
    else {
      // Fantasy EFL can update a player's points and his stats on different reads, so compare with the last thing we explained
      const k = prev.q && prev.q[id], w = (sameGw && k && k.m === m && k) || { v: prev.p[id], t: now, m }, o = w.v, c = cur[id];
      const got = Math.round((c[6] - o[6]) * 10) / 10;
      if (got > 0) {
        const r = why(p, o, c, got) || (c[15] > o[15] ? `+${got} for appearing` : c[2] > o[2] ? `+${got} clean sheet` : '');
        if (r || now - w.t >= WAIT) push(`➕ ${sn(p)}: ${r || `+${got} pts`}\n${c[14]} pts this gameweek`, 'pt', id);
        else q[id] = w;                                              // points are in, the reason isn't yet
      } else if (got < 0) push(`➖ ${sn(p)}: ${got} pts (correction)\n${c[14]} pts this gameweek`, 'pt', id);
      else if ([7, 8, 9, 10, 11, 12, 13].some(i => c[i] > o[i])) q[id] = w;   // stat is in, points aren't yet
    }
  }
}
if (ev.length > 250) { say(`${ev.length} changes at once looks like a rescore: not sent`); ev.length = 0; }
const bells = rebase ? [] : Object.keys(G).filter(m => { const a = prev.g[m] || [0, 0]; return G[m][0] !== a[0] || G[m][1] !== a[1]; });
// save the baseline BEFORE sending, so nothing can ever be sent twice
fs.mkdirSync(path.dirname(SNAP_OUT), { recursive: true }); fs.writeFileSync(SNAP_OUT, JSON.stringify(body));
fs.writeFileSync(path.join(path.dirname(SNAP_OUT), 'live'), Object.values(K).some(t => t && now > t - 6e5 && now < t + 135 * 6e4) ? '1' : '0');
say(`detected ${ev.length} player events, ${bells.length} score changes ${rebase}`);
ev.slice(0, 6).forEach(e => say('  -> ' + title(e.m) + ' | ' + e.text.replace(/\n/g, ' / ')));

// ---------- send ----------
if (ev.length || bells.length) {
  const reg = await registry(); say(regLine(reg));
  const subs = reg.subs, has = (set, k) => set.has(String(k)), jobs = [], told = new Set();
  for (const e of ev) {
    const ids = subs.filter(s => (has(s.p, e.id) && s.t.has(e.type) && !e.extra.some(x => has(s.p, x))) || (has(s.bp, e.id) && !(has(s.p, e.id) && s.t.has(e.type)))).map(s => s.id);
    if (e.type === 'gl') ids.forEach(i => told.add(i + '|' + e.m));
    jobs.push([title(e.m), e.text, ids]);
  }
  for (const m of bells) {
    const a = prev.g[m] || [0, 0], who = G[m][0] > a[0] ? C[G[m][2]] : C[G[m][3]];
    const text = corrected.has(m) ? '🚫 Score corrected' : `⚽ Goal for ${who}`;
    jobs.push([title(m), text, subs.filter(s => has(s.bm, m) && !told.has(s.id + '|' + m)).map(s => s.id)]);
  }
  const todo = jobs.filter(j => j[2].length).slice(0, MAX_JOBS);
  todo.slice(0, 8).forEach(j => say(`  -> ${j[2].length}: ${j[0]} | ${j[1].replace(/\n/g, ' ')}`));
  if (todo.length && !DRY && (!E.ONESIGNAL_APP_ID || !E.ONESIGNAL_API_KEY)) say('OneSignal secrets missing: nothing sent');
  else await pool(todo, 4, ([h, text, ids]) => sendTo(ids, text, h));
  say(`OneSignal accepted ${st.sent}, not delivered ${st.none}, failed ${st.fail}`); st.errs.forEach(e => say('  error: ' + e));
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
const sig = x => x.replace(/"generatedAt":"[^"]*"/, ''); body.h = crypto.createHash('sha1').update(sig(held)).digest('hex');
const statsOk = prev && prev.h === body.h ? true : await put('stats', held);
if (JSON.stringify(prev && prev.s) !== JSON.stringify(sched)) { if (await put('sched', JSON.stringify(sched))) body.s = sched; } else body.s = sched;   // kickoff times only when they changed (saves Worker writes)
const snapStr = JSON.stringify(body);
fs.writeFileSync(SNAP_OUT, snapStr);
const snapOk = prev && prev.h === body.h ? true : await put('snap', snapStr);
say(`published: stats ${statsOk ? 'ok' : 'FAILED (site falls back to the GitHub copy)'}, snapshot ${snapOk ? 'ok' : 'Worker copy not updated (GitHub copy is used)'}`);
finish();
