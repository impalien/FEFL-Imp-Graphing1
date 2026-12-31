/**
 * DATA INTEGRITY LAYER. Runs on every export, comparing it with the last export that was published.
 *
 * Rules (each one exists because a real glitch was seen on the site):
 *   1. NOTHING THAT WAS THERE VANISHES. A player, club, fixture, per-game line, per-gameweek line, ownership value, card or
 *      conceded table that the last export had and this one lacks is carried forward (and the player/fixture is marked stale).
 *   2. NUMBERS ONLY GO ONE WAY, UNLESS THEY PROVE IT. A player's season totals, a live score and a club's conceded games never go down between two exports.
 *      (Fantasy EFL occasionally returns a half-built file; the site must never show it.) A lower number is held back the first time it is seen and accepted when
 *      the next export shows the same lower number, so a genuine correction still gets through within one collection while a one-off bad response never does.
 *   3. A FIXTURE'S SCORE BELONGS TO ITS HOME/AWAY CLUBS. If a fixture's sides ever swap between exports, the earlier orientation and score win,
 *      so a score can never be credited to the wrong club. Every finished fixture must have both scores.
 *   4. A COMPLETED GAMEWEEK'S POINTS DO NOT BECOME 0. A player's points for a finished round are only replaced by another real value.
 *   5. A BROKEN EXPORT IS NEVER PUBLISHED. If the new export is structurally wrong or loses a large share of what was there, `ok` is false
 *      and the caller keeps publishing the previous file instead. (A condition that lasts longer than `staleMs` is accepted with a warning,
 *      so a genuine large correction can never freeze the site.)
 */
export interface Integrity { ok: boolean; errors: string[]; warnings: string[]; carried: Record<string, number> }

import { STAT_KEYS as RAW_KEYS } from './types.ts';

/** Season counters that only ever grow. (Total POINTS are not here: a live yellow card or a disallowed goal really does lower them.) */
const STAT_KEYS = ['ap', 'g', 'a', 'kp', 'sot', 'cs', 'cl', 'bl', 'tk', 'int', 'sv'] as const;
const FINAL = /complete|final|full/i;
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isFinalStatus = (s: unknown) => FINAL.test(String(s ?? ''));
const apps = (lines: Record<string, number[]> | undefined) => Object.values(lines ?? {}).filter((l) => Array.isArray(l) && l[0] > 0).length;

export function reconcile(prev: any | null, next: any, opts: { now?: number; staleMs?: number } = {}): Integrity {
  const R: Integrity = { ok: true, errors: [], warnings: [], carried: {} };
  const bump = (k: string, n = 1) => { R.carried[k] = (R.carried[k] ?? 0) + n; };
  const now = opts.now ?? Date.now(), staleMs = opts.staleMs ?? 60 * 60e3;
  const err = (m: string) => { R.errors.push(m); };
  const warn = (m: string) => { if (R.warnings.length < 60) R.warnings.push(m); };

  // ---- structure: is this even a sane export? ----
  if (!next || !Array.isArray(next.players) || next.players.length < 300) err(`export has ${next?.players?.length ?? 0} players (need 300+)`);
  if (!next || !Array.isArray(next.clubs) || next.clubs.length < 60) err(`export has ${next?.clubs?.length ?? 0} clubs (need 60+)`);
  if (!next || !Array.isArray(next.fx) || !next.fx.length) err('export has no fixtures');
  if (R.errors.length) { R.ok = false; return R; }

  const clubIds = new Set<number>(next.clubs.map((c: any) => Number(c.id)));
  // structural checks that need no previous file
  for (const g of next.fx) for (const f of g.g ?? []) {
    if (!clubIds.has(Number(f[1])) || !clubIds.has(Number(f[2])) || f[1] === f[2]) warn(`fixture ${f[0]} has an unknown or repeated club (${f[1]} v ${f[2]})`);
    if (isFinalStatus(f[4]) && (f[5] == null || f[6] == null)) warn(`fixture ${f[0]} is finished but has no score`);
  }

  if (!prev || !Array.isArray(prev.players)) { next.meta = { ...(next.meta ?? {}), integrity: { checked: false, carried: {}, warnings: R.warnings.slice(0, 30) } }; return R; }

  const prevAt = Date.parse(prev.meta?.generatedAt ?? '') || 0, stale = prevAt > 0 && now - prevAt > staleMs;
  const soft = (m: string) => (stale ? warn(`${m} (accepted: the last good export is over an hour old)`) : err(m));

  // ---- 1+2. players ----
  const np = new Map<number, any>(next.players.map((p: any) => [p.id, p]));
  let lost = 0, regressed = 0;
  const pend: Record<string, Record<string, number>> = prev.meta?.pending ?? {}, newPend: Record<string, Record<string, number>> = {};
  for (const o of prev.players) {
    const n = np.get(o.id);
    if (!n) {
      next.players.push({ ...o, z: 1 }); np.set(o.id, o); bump('players'); // still carried: nothing vanishes from the site
      if (!o.z) lost++; // but one already carried last time is a KNOWN absence, not a new loss (counting it again refused every export)
      continue;
    }
    let held = false;
    for (const k of STAT_KEYS) {
      if (num(n[k]) == null || num(o[k]) == null || n[k] >= o[k]) continue;
      if (pend[o.id]?.[k] === n[k]) continue; // second sighting of the same lower number: a real correction, accept it
      (newPend[o.id] ??= {})[k] = n[k]; n[k] = o[k]; held = true;
    }
    if (held) { regressed++; bump('playerStats'); if (o.d) n.d = o.d; } // per-appearance rates stay consistent with the carried totals
    // a card count can only grow
    for (const k of ['yc', 'rc'] as const) if (num(o[k]) != null && (num(n[k]) == null || n[k] < o[k])) { n[k] = o[k]; bump('cards'); }
  }
  const present = prev.players.filter((p: any) => !p.z).length;
  if (lost > Math.max(5, present * 0.1)) soft(`${lost} players that were in the last export are missing`);
  else if (lost) warn(`${lost} player(s) missing from this export were carried forward`);
  if (regressed > 40) soft(`${regressed} players' season totals went DOWN (looks like a half-built source file)`);
  else if (regressed) warn(`${regressed} player(s) had a season total that went down; the earlier numbers were kept`);

  // ---- clubs ----
  const nc = new Map<number, any>(next.clubs.map((c: any) => [c.id, c]));
  for (const o of prev.clubs ?? []) {
    const n = nc.get(o.id);
    if (!n) { next.clubs.push(o); bump('clubs'); continue; }
    if (num(o.games) != null && num(n.games) != null && n.games < o.games) { for (const k of ['games', 'gf', 'ga', 'cs', 'yc', 'rc', 'f']) if (o[k] !== undefined) n[k] = o[k]; bump('clubTotals'); }
  }

  // ---- 3. fixtures: orientation, scores, vanished rows ----
  const nfx = new Map<number, { row: any[]; gw: any }>();
  for (const g of next.fx) for (const f of g.g ?? []) nfx.set(Number(f[0]), { row: f, gw: g });
  const nGwByN = new Map<number, any>(next.fx.map((g: any) => [g.n, g]));
  let prevFx = 0, fxLost = 0;
  for (const pg of prev.fx ?? []) for (const o of pg.g ?? []) {
    prevFx++;
    const hit = nfx.get(Number(o[0]));
    if (!hit) {
      const tgt = nGwByN.get(pg.n);
      if (tgt) { (tgt.g ??= []).push(o); fxLost++; bump('fixtures'); }
      continue;
    }
    const f = hit.row;
    if (f[1] !== o[1] || f[2] !== o[2]) { // sides swapped or changed: the score would belong to the wrong club
      warn(`fixture ${o[0]} changed sides (${o[1]} v ${o[2]} became ${f[1]} v ${f[2]}); the first orientation and score were kept`);
      f[1] = o[1]; f[2] = o[2]; f[5] = o[5]; f[6] = o[6]; bump('fixtureSides'); continue;
    }
    const pF = isFinalStatus(o[4]), nF = isFinalStatus(f[4]);
    if (pF && !nF) { f[4] = o[4]; f[5] = o[5]; f[6] = o[6]; bump('fixtureScores'); continue; }
    if (o[5] != null && o[6] != null) {
      if (f[5] == null || f[6] == null) { f[5] = o[5]; f[6] = o[6]; bump('fixtureScores'); }
      else if (!nF) { // a live score only goes up
        if (f[5] < o[5] || f[6] < o[6]) { f[5] = Math.max(f[5], o[5]); f[6] = Math.max(f[6], o[6]); bump('fixtureScores'); }
      } else if (pF && (f[5] !== o[5] || f[6] !== o[6])) warn(`fixture ${o[0]} final score corrected ${o[5]}-${o[6]} -> ${f[5]}-${f[6]}`);
    }
  }
  if (prevFx && fxLost > prevFx * 0.1) soft(`${fxLost} of ${prevFx} fixtures were missing from this export`);

  // ---- per-game lines (gm) and per-gameweek lines (gs): never thinner than before ----
  next.gm = next.gm ?? {};
  for (const [fid, lines] of Object.entries<any>(prev.gm ?? {})) {
    const n = next.gm[fid];
    if (!n || apps(n) < apps(lines)) { next.gm[fid] = lines; bump('gameLines'); }
  }
  next.gs = next.gs ?? {};
  for (const [rd, lines] of Object.entries<any>(prev.gs ?? {})) {
    const n = next.gs[rd];
    if (!n || apps(n) < apps(lines)) { next.gs[rd] = lines; bump('roundLines'); }
  }

  // ---- 4. gameweek points history: a finished round never goes from a real score to nothing ----
  next.gh = next.gh ?? {};
  const completed = Number(next.meta?.rounds?.completed ?? 0);
  for (const [pid, oa] of Object.entries<any>(prev.gh ?? {})) {
    const na: (number | null)[] | undefined = next.gh[pid];
    if (!na) { next.gh[pid] = oa; bump('history'); continue; }
    for (let i = 0; i < oa.length; i++) {
      if (i >= completed) break; // only finished gameweeks: a live one can really go down (cards, disallowed goals)
      if (oa[i] != null && oa[i] !== 0 && (na[i] == null || na[i] === 0)) { na[i] = oa[i]; bump('history'); }
    }
    while (na.length < oa.length) na.push(oa[na.length] ?? null);
  }

  // ---- ownership at each lockout, cards, conceded tables ----
  next.ow = next.ow ?? {};
  for (const [pid, rounds] of Object.entries<any>(prev.ow ?? {})) {
    const n = (next.ow[pid] ??= {});
    for (const [rd, v] of Object.entries<any>(rounds)) if (n[rd] == null) { n[rd] = v; bump('ownership'); }
  }
  const cardKey = (c: any[]) => `${c[0]}|${c[1]}|${c[2]}`;
  const have = new Set((next.cd ?? []).map(cardKey));
  next.cd = next.cd ?? [];
  for (const c of prev.cd ?? []) if (!have.has(cardKey(c))) { next.cd.push(c); bump('cardEvents'); }
  next.concede = next.concede ?? {};
  for (const [cid, o] of Object.entries<any>(prev.concede ?? {})) {
    const n = next.concede[cid];
    if (!n || (num(n.n) != null && num(o.n) != null && n.n < o.n)) { next.concede[cid] = o; bump('conceded'); }
  }
  if (prev.lg && (!next.lg || (next.lg.n ?? 0) < (prev.lg.n ?? 0))) { next.lg = prev.lg; bump('conceded'); }

  // the count of gameweeks behind the opponent tables never drops (a rebuilt database has to start counting again)
  if (next.meta?.rounds && prev.meta?.rounds) next.meta.rounds.attributed = Math.max(next.meta.rounds.attributed ?? 0, prev.meta.rounds.attributed ?? 0);

  if (R.errors.length) R.ok = false;
  next.meta = { ...(next.meta ?? {}), pending: newPend, integrity: { checked: true, prevAt: prev.meta?.generatedAt ?? null, carried: R.carried, warnings: R.warnings.slice(0, 30) } };
  return R;
}

/**
 * A look at the raw players.json BEFORE it is stored: is it obviously thinner than what was last published? It only decides whether to
 * download again; reconcile() stays the judge of what may be published.
 */
export function sourceProblem(prev: any | null, raw: any[]): string | null {
  if (!Array.isArray(prev?.players)) return null;
  const by = new Map<number, any>(raw.map((p) => [p.id, p]));
  const present = prev.players.filter((p: any) => !p.z);
  let lost = 0, down = 0;
  for (const o of present) {
    const n = by.get(o.id);
    if (!n) lost++;
    else if (STAT_KEYS.some((k, i) => num(o[k]) != null && num(n[RAW_KEYS[i]]) != null && n[RAW_KEYS[i]] < o[k])) down++;
  }
  if (lost > Math.max(5, present.length * 0.1)) return `${lost} players missing`;
  return down > 40 ? `${down} players' totals went down` : null;
}
