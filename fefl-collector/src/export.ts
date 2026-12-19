import { POSITIONS } from './types.ts';
import type { Pos, StatLine } from './types.ts';
import { derive, shortLine } from './analytics/playerMetrics.ts';
import { buildConcede, buildConcedeAll, clubSeason, leagueTotals } from './analytics/teamMetrics.ts';
import type { EventCount, FixtureRow, MatchDelta } from './analytics/teamMetrics.ts';
import { formPoints, lastThreePoints, trend } from './analytics/formMetrics.ts';
import { countCards, oneYellowFromBan } from './analytics/cardMetrics.ts';
import type { CardEvent } from './analytics/cardMetrics.ts';

export interface PlayerRow {
  id: number; club: number; comp: number; name: string; pos: Pos; status: string; pts: number; avg: number; rp: number | null;
  l3: { roundId: number; points: number }[]; own: number; s: StatLine;
  inj: null | { type?: string; expectedEndDate?: string | null; status?: string }; sus: null | { matches?: number; endDate?: string | null; description?: string };
}
export interface ClubRow {
  id: number; comp: number; name: string; short: string; abbr: string; pos: number | null; form: string[]; fdrH: number | null; fdrA: number | null;
  bg: string; tx: string; pts: number; l3: { roundId: number; points: number }[]; own: number;
}
export interface ExportInput {
  players: PlayerRow[]; clubs: ClubRow[]; fixtures: FixtureRow[]; events: EventCount[]; deltas: MatchDelta[];
  rounds: { total: number; completed: number; attributed: number; skipped: number; current: number | null }; snapshots: number; runs: number; now: Date;
  cards?: CardEvent[]; gws?: GameweekRow[];
  /** Points each player scored per round (from the last-three snapshots), used for per-gameweek history. */
  hist?: { player: number; round: number; points: number }[];
  /** Ownership (percent selected) as it stood at each gameweek's lockout, so a past gameweek shows its own ownership. */
  own?: { round: number; player: number; pct: number }[];
  /** What each player did in each gameweek (STAT_KEYS order). final=false means that gameweek is still being played. */
  lines?: { round: number; final: boolean; lines: Record<string, number[]> }[];
  /** What each player did in each single GAME (STAT_KEYS order), so double gameweeks are split into their two games. */
  fixtureLines?: { fixture: number; round: number; final: boolean; lines: Record<string, number[]> }[];
  /** Every finished game's per-game lines (all rounds, not just the recent ones), used for the conceded tables. */
  fixtureLinesAll?: { fixture: number; lines: Record<string, number[]> }[];
  /** Fantasy EFL round id -> round number, so a player's "last three" can say WHICH three rounds they are. */
  roundNo?: Record<number, number>;
  /** Events of the last 36 hours' games with their match minute: [fixture, player, type, minute, period, 'H'|'A', assistPlayer]. */
  recentEvents?: { fixture: number; player: number; type: string; minute: number; period: string; side: 'H' | 'A'; assist: number | null }[];
}
export interface GameweekRow { n: number; status: string; lock: string | null }

/** Every gameweek with its fixtures as compact rows: [fixtureId, homeClub, awayClub, kickoff, status, homeScore, awayScore]. A club listed twice in one gameweek is a double gameweek. */
export function groupFixtures(fixtures: FixtureRow[], gws: GameweekRow[]) {
  const by = new Map<number, FixtureRow[]>();
  const locks = gws.filter((g) => g.lock).map((g) => ({ n: g.n, t: new Date(g.lock as any).getTime() })).sort((a, b) => a.t - b.t);
  for (const f of fixtures) {
    if (f.round == null) continue;
    let n = f.round;
    const k = f.kickoff ? new Date(f.kickoff as any).getTime() : 0; // a rearranged game counts in the gameweek it is played
    if (k && !/postpon|cancel|abandon|void/i.test(f.status ?? '')) for (const l of locks) if (l.t <= k) n = l.n;
    by.set(n, [...(by.get(n) ?? []), f]);
  }
  return gws.map((g) => ({
    n: g.n, st: g.status, lock: g.lock,
    g: (by.get(g.n) ?? []).sort((a, b) => String(a.kickoff ?? '').localeCompare(String(b.kickoff ?? '')) || a.id - b.id).map((f) => [f.id, f.home, f.away, f.kickoff ?? null, f.status ?? '', f.hs, f.as]),
  }));
}

const chance = (s?: string) => { const m = /\((\d+)%\)/.exec(s ?? ''); return m ? Number(m[1]) : null; };

/** Everything the website needs, built from database records (never straight from the Fantasy EFL API). Keys are short on purpose. */
export function buildStatsExport(i: ExportInput) {
  const season = clubSeason(i.fixtures, i.events);
  const concede = buildConcedeAll(i.deltas, i.fixtureLinesAll ?? [], i.fixtures, i.players);
  const lg = leagueTotals(concede);
  const cards = countCards(i.cards ?? []);
  const forTotals = new Map<number, Record<string, number>>();
  const maxRound = Math.max(0, ...(i.gws ?? []).map((g) => g.n));
  const hh = new Map<number, (number | null)[]>();
  for (const h of i.hist ?? []) {
    if (h.round < 1 || h.round > maxRound) continue;
    const a = hh.get(h.player) ?? Array.from({ length: maxRound }, () => null as number | null);
    a[h.round - 1] = h.points;
    hh.set(h.player, a);
  }
  const gs: Record<number, Record<string, number[]>> = {};
  let gsLive: number | null = null;
  for (const l of i.lines ?? []) {
    if (!l.lines || !Object.keys(l.lines).length) continue;
    Object.assign((gs[l.round] ??= {}), l.lines);
    if (!l.final) gsLive = l.round;
  }
  const gm: Record<number, Record<string, number[]>> = {};
  for (const f of i.fixtureLines ?? []) gm[f.fixture] = f.lines ?? {};
  const ow: Record<number, Record<number, number>> = {};
  for (const o of i.own ?? []) (ow[o.player] ??= {})[o.round] = o.pct;
  const players = i.players
    .filter((p) => p.status !== 'eliminated') // everyone Fantasy EFL still lists, including players who have not played yet (new signings, squad players): they can be owned, picked and searched
    .map((p) => {
      const f = forTotals.get(p.club) ?? {};
      for (const [k, v] of Object.entries(shortLine(p.s))) f[k] = (f[k] ?? 0) + v;
      forTotals.set(p.club, f);
      const pc = cards.get(p.id) ?? { yc: 0, rc: 0 }, cw = oneYellowFromBan(pc.yc, season.get(p.club)?.games ?? 0);
      return {
        id: p.id, c: p.club, n: p.name, p: p.pos, s: p.status, o: p.own, t: p.pts, v: p.avg, r: p.rp, l: p.l3.map((x) => x.points),
        // lr = the round number of each entry in l. While a gameweek is being played Fantasy EFL's "last three" ENDS AT THAT LIVE GAMEWEEK, so counting back from the last completed
        // round (what the site used to do) shifts every score one gameweek. 0 = a round this export cannot name.
        lr: p.l3.map((x) => (i.roundNo ? i.roundNo[x.roundId] ?? 0 : 0)), tr: trend(p.l3),
        ...shortLine(p.s), d: derive(p.s, p.pts), yc: pc.yc, rc: pc.rc,
        ...(cw ? { cw: { n: cw.next, b: cw.ban, l: cw.matchesLeft } } : {}),
        ...(p.inj ? { i: { t: p.inj.type ?? '', c: chance(p.inj.status), e: p.inj.expectedEndDate ?? null } } : {}),
        ...(p.sus ? { x: { m: p.sus.matches ?? 1, e: p.sus.endDate ?? null, w: p.sus.description ?? '' } } : {}),
      };
    });
  const clubs = i.clubs.map((c) => {
    const s = season.get(c.id) ?? { games: 0, gf: 0, ga: 0, cs: 0, yc: 0, rc: 0 };
    return { id: c.id, comp: c.comp, name: c.name, short: c.short, abbr: c.abbr, pos: c.pos, form: c.form, fp: formPoints(c.form), fdrH: c.fdrH, fdrA: c.fdrA, bg: c.bg, tx: c.tx, pts: c.pts, l3: lastThreePoints(c.l3), o: c.own, ...s, f: forTotals.get(c.id) ?? {} };
  });
  const cc: Record<number, unknown> = {};
  for (const [id, c] of concede) cc[id] = { n: c.n, ...Object.fromEntries(POSITIONS.map((p) => [p, shortLine(c.pos[p])])) };
  return {
    meta: { schema: 3, generatedAt: i.now.toISOString(), source: 'fantasy.efl.com', gameweek: i.rounds.current, rounds: i.rounds, snapshots: i.snapshots, runs: i.runs, players: players.length, gsLive },
    clubs, players, fx: groupFixtures(i.fixtures, i.gws ?? []), ow, gs, gm, gh: Object.fromEntries(players.filter((p) => hh.has(p.id)).map((p) => [p.id, hh.get(p.id)])),
    ev: (i.recentEvents ?? []).map((e) => [e.fixture, e.player, e.type, e.minute, e.period, e.side, e.assist]),
    cd: (i.cards ?? []).map((c) => [c.fixture, c.player, /red|second|2nd|yellowred/i.test(c.type) ? 'R' : 'Y']),
    concede: cc, lg: { n: lg.n, ...Object.fromEntries(POSITIONS.map((p) => [p, shortLine(lg.pos[p])])) },
  };
}
