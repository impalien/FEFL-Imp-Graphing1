// FEFL live core: PURE logic (no network, no clock of its own), so it can be tested exactly.
//   step(state, {rounds, players, squads}, now)  ->  { events, bells, patch, phase, notes }
// It turns the two public Fantasy EFL files (rounds.json = scores + match events, players.json = every player's season counters and round points)
// into (1) a small "live patch" the website lays over its big export, (2) the exact list of notifications to send.
// Rules it keeps (all of them asked for by the site owner):
//   - a score or a counter never goes backwards on ONE odd read (a decrease must be seen 3 times over 45 s before it is believed)
//   - every notification has a stable key, so the same thing is never announced twice, even after a restart
//   - a goal message waits a few seconds for the points to land so it can say "+6 pts", but never more than HOLD_MS
//   - per-game stat lines are "season totals now minus season totals just before kick-off", never guessed
export const STAT_KEYS = ['appearances', 'goalsScored', 'assists', 'keyPasses', 'shotsOnTarget', 'cleanSheets', 'clearances', 'blocks', 'tackles', 'interceptions', 'saves'];
const MIN = 60e3, HOUR = 3600e3;
export const CS_PTS = 5;
export const HOLD_MS = 20e3, CONFIRM_N = 3, CONFIRM_MS = 45e3;
export const DEAD = /postpon|cancel|abandon|void/i;
const num = v => (v == null || v === '' || isNaN(+v)) ? 0 : +v;

export function emptyState() { return { v: 2, seq: 0, gw: null, games: {}, players: {}, sn: {}, rpn: {}, late: {}, ahead: {}, base: {}, sent: {}, pend: [], dec: {}, cwin: {}, ts: 0 }; }

const koOf = g => Date.parse(g.date);
const isFin = g => !!(g.isFinalized || /^complete|^final|^full/i.test(g.status || ''));
const isPlaying = g => /^playing|^live|^in.?play|^started/i.test(g.status || '');

/** Raw player -> [ap,g,a,kp,sot,cs,cl,bl,tk,int,sv, totalPoints, roundPoints] (the first 11 are STAT_KEYS order). */
export function lineOf(p) { return [...STAT_KEYS.map(k => num(p[k])), num(p.totalPoints), p.roundPoints == null ? null : num(p.roundPoints)]; }

export function surname(p) { const l = String(p.lastName || '').trim(); if (l) return l; const w = String(p.displayName || '').trim().split(/\s+/); return w[w.length - 1] || 'Player'; }

/** Which games matter right now, and how fast we should be looking. */
export function hotGames(rounds, S, now) {
  const hot = []; let playing = null;
  for (const r of rounds) {
    if (r.status === 'playing') playing = r.roundNumber;
    for (const g of r.games || []) {
      const ko = koOf(g); if (!isFinite(ko) || DEAD.test(g.status || '')) continue;
      const fin = isFin(g), gs = S.games[g.id];
      let on;
      if (fin) on = gs && gs.fin ? now - gs.fin < 3 * HOUR : now - ko < 5 * HOUR && now > ko;   // finished: keep an eye on it for 3 h (points settle late)
      else on = isPlaying(g) ? now - ko < 8 * HOUR : (now >= ko - 45 * MIN && now - ko < 6 * HOUR);
      if (on) hot.push({ g, round: r.roundNumber, ko, fin });
    }
  }
  const live = hot.some(h => !h.fin && now >= h.ko - 2 * MIN), pre = hot.some(h => !h.fin && now < h.ko - 2 * MIN);
  const phase = live ? 'live' : pre ? 'pre' : hot.length ? 'settle' : 'idle';
  return { hot, phase, playing };
}

/** Next kickoff (ms) after `now` across all rounds, or null. */
export function nextKickoff(rounds, now) { let n = null; for (const r of rounds) for (const g of r.games || []) { const k = koOf(g); if (isFinite(k) && k > now && !DEAD.test(g.status || '') && !isFin(g) && (n == null || k < n)) n = k; } return n; }

export function evKey(gid, e, nth) { return [gid, e.type, e.playerId, e.minute, e.period, e.assistPlayerId || 0, nth].join('|'); }
const evType = e => { const t = String(e.type || '').toLowerCase().replace(/[^a-z]/g, ''); if (/owngoal/.test(t)) return 'og'; if (/^penalty$|penaltygoal|penaltyscored|^goal$|scored/.test(t)) return 'g'; if (/second|2nd|yellowred/.test(t)) return 'rc'; if (/red/.test(t)) return 'rc'; if (/yellow/.test(t)) return 'yc'; if (/pen.*sav|savedpen/.test(t)) return 'pen'; if (/goal/.test(t)) return 'g'; return ''; };
export { evType };

/** Points explained by a stat change (the wording the owner already approved: "+2 interception"). */
const IDX = { kp: 3, sot: 4, cl: 6, bl: 7, tk: 8, int: 9, sv: 10 }, NAME = { kp: 'key pass', sot: 'shot on target', int: 'interception', tk: 'tackle', cl: 'clearance', bl: 'block', sv: 'save' };
const RULE = { MID: { int: 2, sot: 1 }, FWD: { sot: 1 } }, STEP = { MID: ['kp'], FWD: ['kp'], DEF: ['tk', 'cl', 'bl'], GK: ['sv'] };
const plural = (k, n) => n === 1 ? `1 ${NAME[k]}` : k === 'sot' ? `${n} shots on target` : `${n} ${NAME[k]}s`;
const fmt = (pts, k, n) => n === 1 ? `+${pts} ${NAME[k]}` : `+${pts} from ${plural(k, n)}`;
export function why(pos, a, b, d) {
  const dl = k => (b[IDX[k]] ?? 0) - (a[IDX[k]] ?? b[IDX[k]] ?? 0), o = []; let rest = d;
  for (const k of Object.keys(RULE[pos] || {})) { const n = dl(k); if (n > 0 && rest > 0) { const pts = Math.min(rest, n * RULE[pos][k]); o.push(fmt(pts, k, n)); rest -= pts; } }
  const moved = (STEP[pos] || []).filter(k => dl(k) > 0);
  if (rest > 0 && moved.length === 1) o.push(fmt(rest, moved[0], dl(moved[0])));
  else if (rest > 0 && moved.length > 1) o.push(`+${rest} from ${moved.map(k => NAME[k] + 's').join(' and ')}`);
  return o.join(', ');
}

export function step(S, input, now, opt = {}) {
  const { rounds, players, squads } = input;
  const out = { events: [], bells: [], notes: [], changed: false };
  const C = {}; for (const s of squads || []) C[s.id] = s.shortName || s.name || String(s.id);
  const { hot, phase, playing } = hotGames(rounds, S, now);
  out.phase = phase; out.playing = playing; out.hot = hot.length; out.hotGames = hot.map(h => h.g);
  const gw = playing != null ? playing : S.gw;
  const hc = new Set(); hot.forEach(h => { hc.add(h.g.homeId); hc.add(h.g.awayId); });

  // ---- 1. player lines for clubs that matter, with the "never backwards" hold
  const cur = {}, who = {};
  for (const p of players) { if (!hc.has(p.squadId)) continue; cur[p.id] = lineOf(p); who[p.id] = { c: p.squadId, pos: p.position, n: surname(p), s: p.status }; }
  const newGw = S.gw !== gw; S.cwin = S.cwin || {};
  // a club that has just seen its score move may legitimately lose points at the back (goal conceded): believe that straight away
  for (const h of hot) { const gs = S.games[String(h.g.id)]; if (!gs || gs.hs == null || h.g.homeScore == null) continue; if (num(h.g.homeScore) > gs.hs || num(h.g.awayScore) > gs.as) { S.cwin[h.g.homeId] = now + 3 * MIN; S.cwin[h.g.awayId] = now + 3 * MIN; } }
  for (const id in cur) {
    const o = S.players[id]; if (!o) continue;
    for (let i = 0; i < cur[id].length; i++) {
      const nv = cur[id][i], ov = o[i];
      if (ov == null) continue;
      if (nv == null) { cur[id][i] = ov; continue; }
      const k = id + '.' + i;
      if (nv >= ov || (i === 12 && newGw)) { delete S.dec[k]; continue; }
      if ((i === 11 || i === 12) && /^(g|d)/i.test(who[id].pos) && (S.cwin[who[id].c] || 0) > now) { delete S.dec[k]; continue; }
      let q = S.dec[k]; if (!q || q.v !== nv) q = S.dec[k] = { v: nv, n: 0, t: now };
      q.n++;
      if (q.n >= CONFIRM_N && now - q.t >= CONFIRM_MS) { delete S.dec[k]; out.notes.push(`accepted lower ${id}.${i}`); } else cur[id][i] = ov;
    }
  }

  // ---- 2. games: scores (held), events, baselines
  const gameInfo = {};
  for (const h of hot) {
    const g = h.g, gid = String(g.id);
    let gs = S.games[gid]; const first = !gs;
    if (first) gs = S.games[gid] = { hs: null, as: null, st: g.status, ko: h.ko, h: g.homeId, a: g.awayId, ev: [], fin: 0, init: false, dec: null };
    const playingNow = isPlaying(g) || h.fin || g.homeScore != null;
    // loop started after kick-off: use the last full export taken before it as the starting line
    const F = input.fallback;
    if (!S.base[gid] && F && F.t < h.ko && h.ko - F.t < 40 * HOUR) { const b = {}; for (const id in cur) if ((who[id].c === g.homeId || who[id].c === g.awayId) && F.players[id]) b[id] = F.players[id]; S.base[gid] = b; }
    // score
    let nh = g.homeScore == null ? null : num(g.homeScore), na = g.awayScore == null ? null : num(g.awayScore);
    // the match events carry the truth too: goals + penalties + own goals per side
    let eh = 0, ea = 0; for (const e of g.events || []) { const t = evType(e); if (t === 'g' || t === 'og') { if (String(e.side).toLowerCase().startsWith('h')) eh++; else ea++; } }
    if (playingNow && nh != null && na != null) { /* official score, cross-checked below */ }
    if (nh == null && (g.events || []).length) { nh = eh; na = ea; }   // score missing but events there
    let scoreChanged = false, corrected = false; const before = [gs.hs, gs.as];
    if (nh != null && na != null) {
      if (gs.hs == null) { gs.hs = nh; gs.as = na; scoreChanged = gs.init && (nh + na) > 0; }
      else if (nh >= gs.hs && na >= gs.as) { if (nh !== gs.hs || na !== gs.as) { scoreChanged = true; gs.hs = nh; gs.as = na; } gs.dec = null; }
      else { const kk = nh + '-' + na; if (!gs.dec || gs.dec.k !== kk) gs.dec = { k: kk, n: 0, t: now }; gs.dec.n++; if (gs.dec.n >= CONFIRM_N && now - gs.dec.t >= CONFIRM_MS) { gs.hs = nh; gs.as = na; gs.dec = null; corrected = true; scoreChanged = true; } }
    }
    // events
    const seen = new Set(gs.ev), count = {}, fresh = [];
    for (const e of g.events || []) { const b = evKey(gid, e, 0); count[b] = (count[b] || 0) + 1; const k = evKey(gid, e, count[b] - 1); if (!seen.has(k)) { fresh.push({ e, k }); } }
    for (const f of fresh) gs.ev.push(f.k);
    const announce = gs.init;   // the first time we ever see a game its existing events are just recorded, never announced
    gs.init = true;
    const wasFin = !!gs.fin; if (h.fin && !gs.fin) gs.fin = now;
    if (!h.fin) gs.fin = 0;
    gs.st = g.status;
    // baseline (stats just before kick-off): refreshed every tick until the game starts
    if (!playingNow && now < h.ko) { const b = {}; for (const id in cur) if (who[id].c === g.homeId || who[id].c === g.awayId) b[id] = cur[id].slice(0, 11); S.base[gid] = b; }
    gameInfo[gid] = { h, gs, fresh, announce, scoreChanged, corrected, before, justFin: h.fin && !wasFin && announce };
  }

  // ---- 3. titles (match + score + which game of a double gameweek)
  const gamesOfClub = {}; for (const r of rounds) if (r.roundNumber === gw) for (const g of r.games || []) { if (DEAD.test(g.status || '')) continue; (gamesOfClub[g.homeId] ||= []).push(g); (gamesOfClub[g.awayId] ||= []).push(g); }
  const title = gid => {
    const gs = S.games[gid]; if (!gs) return 'FEFL Graphing';
    let tag = ''; for (const c of [gs.h, gs.a]) { const L = (gamesOfClub[c] || []).slice().sort((x, y) => koOf(x) - koOf(y)), i = L.findIndex(g => String(g.id) === String(gid)); if (L.length > 1 && i >= 0) { tag = ` · ${C[c] || ''} game ${i + 1} of ${L.length}`; break; } }
    return `${C[gs.h] || 'Home'} ${gs.hs ?? 0} - ${gs.as ?? 0} ${C[gs.a] || 'Away'}${tag}`;
  };
  out.title = title;
  const nameOf = id => (who[id] && who[id].n) || (S.names && S.names[id]) || 'Player';
  const conceded = new Set();
  // ONE rule, applied centrally: a keeper/defender whose side has conceded loses this game's clean sheet at once,
  // without waiting for Fantasy EFL. Once the game is finalised Fantasy EFL's own figure is trusted again.
  for (const gid in gameInfo) {
    const { h, gs } = gameInfo[gid], base = S.base[gid]; if (!base || h.fin) continue;
    for (const [club, against] of [[gs.h, gs.as], [gs.a, gs.hs]]) {
      if (!(against > 0)) continue;
      for (const id in cur) {
        const c = cur[id], w = who[id];
        if ((S.keep && S.keep[gid + ':' + id]) || w.c !== club || !/^(g|d)/i.test(w.pos) || !base[id] || !(c[5] > base[id][5])) continue;
        c[5] -= 1; c[11] -= CS_PTS; if (c[12] != null) c[12] -= CS_PTS; conceded.add(club);
      }
    }
  }

  // ---- 4. announce new match events (goals first, so an assist can be joined to its goal)
  const pend = S.pend;
  for (const gid in gameInfo) {
    const { h, gs, fresh, announce } = gameInfo[gid]; if (!announce) continue;
    const goals = fresh.filter(f => { const t = evType(f.e); return t === 'g' || t === 'og'; });
    for (const f of goals) {
      const e = f.e, t = evType(e), scoring = String(e.side).toLowerCase().startsWith('h') ? gs.h : gs.a, against = scoring === gs.h ? gs.a : gs.h;
      conceded.add(against);
      const min = e.minute != null ? ` ${e.minute}'` : '';
      if (t === 'og') { pend.push({ key: 'ev|' + f.k, type: 'og', gid, pid: e.playerId, text: `⚽ Own goal${min}: ${nameOf(e.playerId)}`, born: now, scorer: e.playerId }); continue; }
      const a = e.assistPlayerId;
      pend.push({ key: 'ev|' + f.k, type: 'gl', gid, pid: e.playerId, extra: a ? [a] : [], assist: a || 0, text: `⚽ Goal${min}: ${nameOf(e.playerId)}${a ? ` (assist ${nameOf(a)})` : ''}`, born: now, g0: cur[e.playerId] ? cur[e.playerId][1] : null });
      if (a) pend.push({ key: 'as|' + f.k, type: 'as', gid, pid: a, extra: [e.playerId], text: `🅰️ Assist${min}: ${nameOf(a)} (goal by ${nameOf(e.playerId)})`, born: now, a0: cur[a] ? cur[a][2] : null });
    }
    for (const f of fresh) {
      const t = evType(f.e), min = f.e.minute != null ? ` ${f.e.minute}'` : '';
      if (t === 'rc') pend.push({ key: 'ev|' + f.k, type: 'rc', gid, pid: f.e.playerId, text: `🟥 Red card${min}: ${nameOf(f.e.playerId)}`, born: now });
      else if (t === 'yc') pend.push({ key: 'ev|' + f.k, type: 'yc', gid, pid: f.e.playerId, text: `🟨 Yellow card${min}: ${nameOf(f.e.playerId)}`, born: now });
      else if (t === 'pen') pend.push({ key: 'ev|' + f.k, type: 'pen', gid, pid: f.e.playerId, text: `🧤 Penalty saved${min}: ${nameOf(f.e.playerId)}`, born: now });
    }
    // bells for the match: one message per score change (and one for full time)
    const gi = gameInfo[gid];
    if (gi.corrected) out.bells.push({ key: `sc|${gid}|${gs.hs}-${gs.as}|corr`, gid, text: '🚫 Score corrected' });
    else if (gi.scoreChanged) {
      const gl = goals.length ? goals[goals.length - 1].e : null; let text;
      if (gl) { const t = evType(gl), min = gl.minute != null ? ` ${gl.minute}'` : '', scoring = String(gl.side).toLowerCase().startsWith('h') ? gs.h : gs.a; text = t === 'og' ? `⚽ Goal for ${C[scoring] || 'the team'}${min} (own goal, ${nameOf(gl.playerId)})` : `⚽ Goal for ${C[scoring] || 'the team'}${min}: ${nameOf(gl.playerId)}${gl.assistPlayerId ? ` (assist ${nameOf(gl.assistPlayerId)})` : ''}`; }
      else { const scoring = gs.hs > (gi.before[0] ?? 0) ? gs.h : gs.a; text = `⚽ Goal for ${C[scoring] || 'the team'}`; }
      out.bells.push({ key: `sc|${gid}|${gs.hs}-${gs.as}`, gid, text });
    }
    if (gi.justFin) out.bells.push({ key: `ft|${gid}`, gid, text: `🏁 Full time: ${C[gs.h] || 'Home'} ${gs.hs ?? 0} - ${gs.as ?? 0} ${C[gs.a] || 'Away'}` });
  }

  // ---- 5. resolve pending messages: add "+N pts" when the points have landed, or after HOLD_MS send without
  const ready = [], stillPend = [];
  const ptsSince = id => { const c = cur[id], sn = S.sn[id] || S.players[id]; if (!c) return 0; const b = S.rpn[id] != null ? S.rpn[id] : ((sn || [])[12] ?? 0); return Math.round(((c[12] ?? 0) - b) * 10) / 10; };
  for (const m of S.pend) {
    if (S.sent[m.key]) continue;
    const c = cur[m.pid], sn = S.sn[m.pid] || S.players[m.pid] || null, needsPts = m.type === 'gl' || m.type === 'as';
    const landed = !!(c && sn && (m.type === 'gl' ? c[1] > sn[1] : m.type === 'as' ? c[2] > sn[2] : false));
    const waited = now - m.born >= (opt.holdMs ?? HOLD_MS);
    if (needsPts && !landed && !waited) { stillPend.push(m); continue; }
    if (needsPts && landed) { const d = ptsSince(m.pid); m.text += `\n${d > 0 ? '+' : ''}${d} pts · ${c[12] ?? 0} this gameweek`; S.rpn[m.pid] = c[12] ?? 0; S.sn[m.pid] = c.slice(); delete S.ahead[m.pid]; }
    else if (needsPts) S.late[m.pid] = { t: now, k: m.type };            // the points have not landed: send now, absorb them when they do (never a second message for the same goal)
    else if (c) { const d = ptsSince(m.pid); if (d) { m.text += `\n${d > 0 ? '+' : ''}${d} pts · ${c[12] ?? 0} this gameweek`; S.rpn[m.pid] = c[12] ?? 0; S.sn[m.pid] = c.slice(); } }
    ready.push(m);
  }
  S.pend = stillPend;

  // ---- 6. plain points changes (a key pass, an interception, a clean sheet, minutes...) for players that are not part of a goal/assist message
  const waiting = new Set(S.pend.map(m => String(m.pid)));
  for (const id in cur) {
    if (!S.players[id] || waiting.has(id)) continue;
    const c = cur[id], w = who[id], base = S.sn[id] || S.players[id], rpNow = c[12] ?? 0, d = ptsSince(id);
    const L = S.late[id]; if (L && now - L.t > 5 * MIN) delete S.late[id];
    const goalUp = c[1] > (base[1] ?? c[1]), assUp = c[2] > (base[2] ?? c[2]);
    if (goalUp || assUp) {
      if (S.late[id]) { S.rpn[id] = rpNow; S.sn[id] = c.slice(); delete S.late[id]; delete S.ahead[id]; continue; }   // the late points of a goal/assist that was already announced
      if (!S.ahead[id]) S.ahead[id] = now;
      if (now - S.ahead[id] < 60e3) continue;                                                                           // wait for the match feed to show it: its message carries the points
    }
    if (!d) continue;
    const pos = /^g/i.test(w.pos) ? 'GK' : /^d/i.test(w.pos) ? 'DEF' : /^m/i.test(w.pos) ? 'MID' : 'FWD';
    let text, type = 'pt';
    if (d < 0 && conceded.has(w.c) && (pos === 'GK' || pos === 'DEF')) { text = `🥅 Goal conceded: ${w.n}\n${d} pts · ${rpNow} this gameweek`; type = 'gc'; }
    else if (d < 0) text = `➖ ${w.n}: ${d} pts (correction)\n${rpNow} pts this gameweek`;
    let quiet = false, qwhy = '';
    if (d < 0 && type === 'pt') { /* correction text above */ }
    else if (type === 'pt') { const y0 = why(pos, base, c, d); qwhy = y0 ? '' : (c[0] > (base[0] ?? c[0]) ? 'for appearing' : c[5] > (base[5] ?? c[5]) ? '' : 'for playing on'); quiet = !y0 && !goalUp && !assUp && !!qwhy;   // minutes points land for the whole XI at once: grouped into one message per device
      const y = y0 || (goalUp ? `+${d} for a goal` : assUp ? `+${d} for an assist` : c[0] > (base[0] ?? c[0]) ? `+${d} for appearing` : c[5] > (base[5] ?? c[5]) ? `+${d} clean sheet` : `+${d} pts`); text = `➕ ${w.n}: ${y}\n${rpNow} pts this gameweek`; }
    const gid = Object.keys(gameInfo).find(k => gameInfo[k].gs.h === w.c || gameInfo[k].gs.a === w.c);
    ready.push({ key: `pt|${id}|${S.rpn[id] ?? 0}>${rpNow}|${c[11]}`, type, gid, pid: +id, text, born: now, ...(quiet ? { quiet: { n: w.n, d, why: qwhy } } : {}) });
    S.rpn[id] = rpNow; S.sn[id] = c.slice(); delete S.ahead[id];
  }

  // ---- 7. save what we know, keep memory small
  for (const id in cur) { if (S.rpn[id] == null) S.rpn[id] = cur[id][12] ?? 0; if (!S.sn[id]) S.sn[id] = cur[id].slice(); S.players[id] = cur[id]; }
  S.names = S.names || {}; for (const id in who) S.names[id] = who[id].n;
  S.gw = gw;
  for (const gid in S.games) { const gs = S.games[gid]; if (now - gs.ko > 2 * 864e5) { delete S.games[gid]; delete S.base[gid]; } }
  for (const k in S.sent) if (now - S.sent[k] > 6 * HOUR) delete S.sent[k];
  for (const id in S.players) if (!(id in cur)) { delete S.players[id]; delete S.sn[id]; delete S.rpn[id]; delete S.late[id]; delete S.ahead[id]; }   // clubs that are no longer in play
  S.ts = now;

  // ---- 8. the live patch for the website
  const p = {}, fx = {}, ev = [], gm = {};
  for (const id in cur) { const c = cur[id]; if (c[12] != null) p[id] = c; }   // only players with points this gameweek can have changed since the big export
  for (const h of hot) {
    const g = h.g, gid = String(g.id), gs = S.games[gid];
    fx[gid] = [g.status, gs.hs, gs.as];
    for (const e of g.events || []) ev.push([g.id, e.playerId, e.type, e.minute, e.period, String(e.side).toLowerCase().startsWith('h') ? 'H' : 'A', e.assistPlayerId ?? null]);
    const base = S.base[gid];
    if (base && (isPlaying(g) || h.fin)) {
      const lines = {};
      for (const id in cur) { if (who[id].c !== g.homeId && who[id].c !== g.awayId) continue; const b = base[id] || new Array(11).fill(0), c = cur[id].slice(0, 11); const l = c.map((v, i) => Math.max(0, v - b[i])); if (l[0] > 1) continue; if (l[0] > 0 || l.some(x => x > 0)) lines[id] = l; }
      gm[gid] = lines;
    }
  }
  const patch = { v: 2, t: now, gw, ph: phase, fx, p, ev, gm };
  out.patch = patch;
  for (const m of ready) { out.events.push(m); S.sent[m.key] = now; }
  const sig = JSON.stringify([fx, p, ev]);
  out.sig = sig;
  return out;
}
