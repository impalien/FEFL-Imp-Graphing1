// ESPN's public scoreboard as a SECOND OPINION on scores (no key, free). Used for two things only:
//   1. the race log on the /status page: which source saw each goal first, and by how many seconds
//   2. (only if ESPN_LEAD=1) an early "goal for X" bell when ESPN has shown the new score on two reads in a row and Fantasy EFL has not caught up yet
// It never changes the official score and never sends player messages. Everything is wrapped so a change to ESPN's format just switches it off.
const LEAGUES = ['eng.2', 'eng.3', 'eng.4'];
const DROP = /\b(afc|fc|the|town|city|united|utd|athletic|rovers|wanderers|albion|county|rangers|hotspur|and)\b/g;
export const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const core = s => norm(s).replace(DROP, ' ').replace(/\s+/g, ' ').trim();
/** How well do a Fantasy EFL club and an ESPN team match?  3 same name, 2 one contains the other, 1 same first word, 0 no. */
export function teamScore(fefl, espn) {
  const A = [fefl.name, fefl.shortName].filter(Boolean).map(norm), B = [espn.displayName, espn.shortDisplayName, espn.name, espn.location].filter(Boolean).map(norm);
  let best = 0;
  for (const a of A) for (const b of B) { if (a === b) best = Math.max(best, 3); else { const ca = core(a), cb = core(b); if (ca && ca === cb) best = Math.max(best, 3); else if (ca.length >= 5 && cb.length >= 5 && (ca.includes(cb) || cb.includes(ca))) best = Math.max(best, 2); else { const fa = ca.split(' ')[0], fb = cb.split(' ')[0]; if (fa && fa === fb && fa.length >= 4) best = Math.max(best, 1); } } }
  const ab = String(fefl.abbreviation || '').toLowerCase(); if (ab && ab === String(espn.abbreviation || '').toLowerCase()) best = Math.max(best, 2);
  return best;
}
/** ESPN JSON -> [{ id, ko, home:{team,score}, away:{team,score}, state, clock }]  (returns [] if the format is not what we expect) */
export function parseScoreboard(j) {
  const out = [];
  for (const e of (j && j.events) || []) {
    try {
      const c = e.competitions[0], H = c.competitors.find(x => x.homeAway === 'home'), A = c.competitors.find(x => x.homeAway === 'away'), st = (e.status && e.status.type) || {};
      if (!H || !A) continue;
      const num = v => (v == null || v === '' || isNaN(+v)) ? null : +v;
      out.push({ id: String(e.id), ko: Date.parse(e.date), home: { team: H.team, score: num(H.score) }, away: { team: A.team, score: num(A.score) }, state: st.state || '', clock: (e.status && e.status.displayClock) || '' });
    } catch { /* one odd event is skipped */ }
  }
  return out;
}
/** Match each live-window Fantasy EFL game to one ESPN event, or leave it out. Returns { [fefl gid]: espn event }. */
export function mapGames(games, squadsById, events) {
  const map = {};
  for (const g of games) {
    const h = squadsById[g.homeId], a = squadsById[g.awayId]; if (!h || !a) continue;
    const ko = Date.parse(g.date); let best = null, tie = false;
    for (const e of events) {
      if (Math.abs(e.ko - ko) > 100 * 60e3) continue;
      const sh = teamScore(h, e.home.team), sa = teamScore(a, e.away.team); if (!sh || !sa) continue;
      const s = sh + sa; if (!best || s > best.s) { best = { s, e }; tie = false; } else if (s === best.s) tie = true;
    }
    if (best && !tie && best.s >= 4) map[g.id] = best.e;
  }
  return map;
}
export async function fetchBoards(fetchFn, now) {
  const d = new Date(now), ymd = x => x.toISOString().slice(0, 10).replace(/-/g, '');
  const days = [ymd(d)]; if (d.getUTCHours() < 4) days.push(ymd(new Date(now - 864e5)));
  const all = [];
  await Promise.all(LEAGUES.flatMap(l => days.map(async day => {
    try { const r = await fetchFn(`https://site.api.espn.com/apis/site/v2/sports/soccer/${l}/scoreboard?dates=${day}`); if (r.ok) all.push(...parseScoreboard(await r.json()).map(e => ({ ...e, league: l }))); } catch { /* ESPN being down changes nothing */ }
  })));
  return all;
}
/** Race log + the early-bell decision. state = { seen: { gid: {hs,as,n,t} }, race: [...] } kept in memory. */
export function observe(st, gid, espn, fefl, now) {
  const e = espn && espn.home.score != null && espn.away.score != null ? [espn.home.score, espn.away.score] : null; if (!e) return null;
  const rec = st.seen[gid] || (st.seen[gid] = { hs: e[0], as: e[1], n: 2, t: now, first: null, early: null });
  const total = e[0] + e[1], prevTotal = rec.hs + rec.as, f = fefl;
  if (total > prevTotal) { rec.hs = e[0]; rec.as = e[1]; rec.n = 1; rec.t = now; rec.first = { total, t: now }; rec.early = null; }
  else if (total === prevTotal && (e[0] !== rec.hs || e[1] !== rec.as)) { rec.hs = e[0]; rec.as = e[1]; rec.n = 1; }   // same total, different split: a correction
  else if (e[0] === rec.hs && e[1] === rec.as) rec.n++;
  let verdict = null;
  if (rec.first && f[0] + f[1] >= rec.first.total) { const lead = Math.round((now - rec.first.t) / 1e3); st.race.unshift({ gid, total: rec.first.total, espnLeadSec: lead, at: now }); if (st.race.length > 60) st.race.length = 60; rec.first = null; verdict = { race: lead }; }
  else if (rec.first && rec.n >= 2 && !rec.early && e[0] + e[1] > f[0] + f[1] && e[0] >= f[0] && e[1] >= f[1]) { rec.early = true; verdict = { early: [e[0], e[1]] }; }
  return verdict;
}
export function raceSummary(st) { const r = st.race, n = r.length; if (!n) return { n: 0 }; const lead = r.map(x => x.espnLeadSec).sort((a, b) => a - b); return { n, espnFirst: lead.filter(x => x > 0).length, feflFirst: lead.filter(x => x <= 0).length, medianEspnLeadSec: lead[Math.floor(n / 2)] }; }

/** ESPN request with a second host, because the first sometimes refuses non-browser clients. */
export async function espnFetch(u) {
  const get = x => fetch(x, { signal: AbortSignal.timeout(8000) });
  try { const r = await get(u); if (r.ok) return r; } catch { /* try the other host */ }
  return get(u.replace('//site.api.', '//site.web.api.'));
}
/** ESPN match summary -> players taken off: [{ side: 'home'|'away', name, minute }] */
export function subsOff(j) {
  const out = [], on = new Set(), all = new Map();
  for (const t of (j && j.rosters) || []) for (const x of t.roster || []) if (x.athlete) { all.set(x.athlete.id, { side: t.homeAway, name: x.athlete.displayName }); if (x.starter) on.add(x.athlete.id); }
  for (const e of (j && j.keyEvents) || []) {
    const minute = parseInt((e.clock && e.clock.displayValue) || '', 10);
    if (!minute || !/substitution/i.test((e.type && e.type.text) || '')) continue;
    const ids = (e.participants || []).map(p => p.athlete && p.athlete.id).filter(Boolean);
    const off = ids.find(i => on.has(i)), came = ids.find(i => !on.has(i));
    if (off && all.has(off)) { out.push({ ...all.get(off), minute }); on.delete(off); }
    if (came) on.add(came);
  }
  return out;
}
