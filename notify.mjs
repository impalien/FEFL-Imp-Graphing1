// Runs inside the collector workflow, right after a collection.
// 1) uploads the fresh data to the live host, 2) tells the Worker the kickoff times, 3) sends push notifications for what changed.
import fs from 'node:fs';
const E = process.env, LIVE = (E.LIVE_URL || '').replace(/\/$/, ''), KEY = E.PUBLISH_KEY, SITE = E.SITE_URL;
const OS = E.ONESIGNAL_URL || 'https://api.onesignal.com/notifications?c=push';
if (!LIVE || !KEY) { console.log('LIVE_URL or PUBLISH_KEY missing: nothing published'); process.exit(1); }
const raw = fs.readFileSync(E.STATS_FILE || 'data/fefl-stats.json', 'utf8'), D = JSON.parse(raw);
const put = (kind, body) => fetch(`${LIVE}/publish?kind=${kind}`, { method: 'PUT', headers: { 'x-key': KEY }, body })
  .then(r => { if (!r.ok) throw new Error(`publish ${kind}: ${r.status}`); });

await put('stats', raw);
const now = Date.now(), ks = new Set();
for (const r of D.fx || []) for (const g of r.g || []) {
  const t = g[3] && Date.parse(g[3]);
  if (t && isFinite(t) && !/postpon|cancel|abandon|void/i.test(g[4] || '') && t > now - 2 * 864e5 && t < now + 21 * 864e5) ks.add(t);
}
await put('sched', JSON.stringify([...ks].sort((a, b) => a - b)));

// ---- what changed since last time ----
const num = v => +v || 0, pick = (p, ...k) => { for (const x of k) if (p[x] != null) return num(p[x]); return 0 };
const C = Object.fromEntries((D.clubs || []).map(c => [c.id, c.name]));
const P = {}, cur = {}, G = {};
for (const p of D.players || []) { P[p.id] = p; cur[p.id] = [num(p.g), num(p.a), num(p.cs), pick(p, 'yc', 'yellow', 'yellowCards'), pick(p, 'rc', 'red', 'redCards'), pick(p, 'ps', 'pensSaved'), num(p.t), num(p.kp), num(p.sot), num(p.int), num(p.tk), num(p.cl), num(p.bl), num(p.sv)]; }
for (const r of D.fx || []) for (const g of r.g || []) if (g[5] != null && g[6] != null) G[g[0]] = [+g[5], +g[6], g[1], g[2]];
const body = JSON.stringify({ p: cur, g: G });
const sr = await fetch(`${LIVE}/snap`, { headers: { 'x-key': KEY } });
const prev = sr.ok ? JSON.parse(await sr.text()) : null;
if (!prev) { await put('snap', body); console.log('baseline saved'); process.exit(0); }

const ids = Object.keys(cur).filter(id => prev.p[id]);
const up = (id, i) => cur[id][i] > prev.p[id][i];
const sn = p => String(p.n).trim().split(/\s+/).pop();
const ev = [], gs = ids.filter(id => up(id, 0)), as = ids.filter(id => up(id, 1)), used = new Set();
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
function why(p, a, b, d) {
  const pos = /^att|^fwd|^for/i.test(p.p || '') ? 'FWD' : String(p.p || '').toUpperCase().slice(0, 3) === 'MID' ? 'MID' : String(p.p || '').toUpperCase().slice(0, 3) === 'DEF' ? 'DEF' : /^g/i.test(p.p || '') ? 'GK' : '';
  const dl = k => (b[IDX[k]] ?? 0) - (a[IDX[k]] ?? b[IDX[k]] ?? 0);
  const out = []; let rest = d;
  for (const k of Object.keys(RULE[pos] || {})) { const n = dl(k); if (n > 0 && rest > 0) { const pts = Math.min(rest, n * RULE[pos][k]); out.push(fmt(pts, k, n)); rest -= pts; } }
  const moved = (STEP[pos] || []).filter(k => dl(k) > 0);
  if (rest > 0 && moved.length === 1) out.push(fmt(rest, moved[0], dl(moved[0])));
  else if (rest > 0 && moved.length > 1) out.push(`+${rest} from ${moved.map(k => NAME[k] + 's').join(' and ')}`);
  return out.join(', ');
}
const have = new Set(ev.map(e => String(e[2])));
for (const id of ids) {
  const a = prev.p[id], b = cur[id]; if (a.length < 8 || have.has(String(id))) continue;
  const d = Math.round((b[6] - a[6]) * 10) / 10; if (!d) continue;
  const n = Math.abs(d), w = n === 1 ? 'point' : 'points', r = d > 0 ? why(P[id], a, b, d) : '';
  ev.push([d > 0 ? `📈 ${sn(P[id])} ${r || `gained ${n} ${w}`}` : `📉 ${sn(P[id])} lost ${n} ${w}`, 'pt', id]);
}
const bells = Object.keys(G).filter(m => { const a = prev.g[m] || [0, 0]; return G[m][0] + G[m][1] !== a[0] + a[1]; });

if (ev.length + bells.length > 60) { console.log('Too many changes at once (new season or data reset?): rebasing without sending'); await put('snap', body); process.exit(0); }
if (!E.ONESIGNAL_APP_ID || !E.ONESIGNAL_API_KEY) { console.log(`${ev.length} events, OneSignal keys not set: not sent`); await put('snap', body); process.exit(0); }

const post = b => fetch(OS, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Key ' + E.ONESIGNAL_API_KEY },
  body: JSON.stringify({ app_id: E.ONESIGNAL_APP_ID, target_channel: 'push', url: SITE, ...b }) }).then(r => { if (!r.ok) console.log('onesignal', r.status) }).catch(e => console.log(e.message));
const tag = (key, relation, value) => ({ field: 'tag', key, relation, ...(value ? { value } : {}) });
const send = (msg, type, own, extra = []) => {
  const f = [tag('p_' + own, 'exists'), { operator: 'AND' }, tag('n_' + type, '=', '1')];
  for (const e of extra) f.push({ operator: 'AND' }, tag('p_' + e, 'not_exists'));
  const h = { headings: { en: 'FEFL Graphing' }, contents: { en: msg } };
  return Promise.all([post({ filters: f, ...h }), post({ filters: [tag('b_' + own, 'exists'), { operator: 'AND' }, tag('p_' + own, 'not_exists')], ...h })]); // 2nd = bell on a player not in your team
};
for (const e of ev) await send(...e);
const line = m => `${C[G[m][2]] || 'Home'} ${G[m][0]}-${G[m][1]} ${C[G[m][3]] || 'Away'}`;
for (const m of bells) {
  const a = prev.g[m] || [0, 0], H = C[G[m][2]] || 'Home', A = C[G[m][3]] || 'Away';
  const msg = G[m][0] + G[m][1] < a[0] + a[1] ? `🚫 Goal chalked off. ${line(m)}` : `⚽ ${G[m][0] > a[0] ? H : A} score! ${line(m)}`;
  await post({ filters: [tag('m_' + m, 'exists')], headings: { en: 'FEFL Graphing' }, contents: { en: msg } });
}
// red cards and penalty saves go to everyone ringing the match bell
for (const [txt, type, id] of ev) {
  if (type !== 'rc' && type !== 'pen') continue;
  const m = Object.keys(G).find(k => G[k][2] === P[id].c || G[k][3] === P[id].c); if (!m) continue;
  await post({ filters: [tag('m_' + m, 'exists')], headings: { en: 'FEFL Graphing' }, contents: { en: `${txt}. ${line(m)}` } });
}
await put('snap', body);
console.log(`sent ${ev.length} player events and ${bells.length} match-bell goals`);
