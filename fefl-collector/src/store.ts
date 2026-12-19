import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pool } from './database/db.ts';
import { STAT_KEYS } from './types.ts';
import type { Pos, RawPlayer, RawRound, RawSquad, StatLine } from './types.ts';
import type { EventCount, FixtureRow, MatchDelta, PlayerAt } from './analytics/teamMetrics.ts';
import type { ClubRow, ExportInput, GameweekRow, PlayerRow } from './export.ts';
import type { CardEvent } from './analytics/cardMetrics.ts';

const sha = (s: string) => crypto.createHash('sha1').update(s).digest('hex');
const N = (v: unknown) => (v == null ? null : Number(v));
const J = (v: unknown) => (v == null ? null : JSON.stringify(v));

export async function lastRunAt(): Promise<Date | null> {
  const r = await pool.query(`select max(finished_at) t from collection_runs where status = 'ok'`);
  return r.rows[0].t;
}
export async function startRun(trigger: string): Promise<number> {
  const r = await pool.query(`insert into collection_runs (trigger) values ($1) returning id`, [trigger]);
  return Number(r.rows[0].id);
}
/** Audit trail for everything the integrity layer carried forward or refused. Never stops a run. */
export async function logIssues(kind: string, ref: string, details: string[]) {
  try { for (const d of details.slice(0, 40)) await pool.query(`insert into data_issues (kind, ref, detail) values ($1, $2, $3)`, [kind, ref, String(d).slice(0, 500)]); } catch { /* audit only */ }
}
export const finishRun = (id: number, status: string, note: string) => pool.query(`update collection_runs set finished_at = now(), status = $2, note = $3 where id = $1`, [id, status, note]);

/** Keep the untouched JSON (gzipped). Skipped when it is byte-for-byte the same as the last copy we hold. */
export async function storeRaw(runId: number, endpoint: string, text: string) {
  await pool.query(
    `insert into raw_snapshots (run_id, endpoint, sha1, bytes, gz) select $1::bigint, $2::text, $3::text, $4::int, $5::bytea
     where not exists (select 1 from raw_snapshots where endpoint = $2::text and sha1 = $3::text)`, [runId, endpoint, sha(text), text.length, zlib.gzipSync(text)]);
}

export async function upsertClubs(rows: RawSquad[]) {
  await pool.query(
    `insert into clubs (id, competition_id, name, short_name, abbreviation, bg, tx)
     select * from unnest($1::int[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
     on conflict (id) do update set competition_id = excluded.competition_id, name = excluded.name, short_name = excluded.short_name, abbreviation = excluded.abbreviation, bg = excluded.bg, tx = excluded.tx, updated_at = now()`,
    [rows.map((r) => r.id), rows.map((r) => r.competitionId), rows.map((r) => r.name), rows.map((r) => r.shortName), rows.map((r) => r.abbreviation), rows.map((r) => r.backgroundColor), rows.map((r) => r.textColor)]);
}
export async function upsertPlayers(rows: RawPlayer[]) {
  await pool.query(
    `insert into players (id, club_id, competition_id, first_name, last_name, display_name, position)
     select * from unnest($1::int[], $2::int[], $3::int[], $4::text[], $5::text[], $6::text[], $7::text[])
     on conflict (id) do update set club_id = excluded.club_id, competition_id = excluded.competition_id, display_name = excluded.display_name, position = excluded.position, updated_at = now()`,
    [rows.map((r) => r.id), rows.map((r) => r.squadId), rows.map((r) => r.competitionId), rows.map((r) => r.firstName), rows.map((r) => r.lastName), rows.map((r) => r.displayName), rows.map((r) => r.position)]);
}
export async function upsertRounds(rounds: RawRound[]) {
  for (const r of rounds) {
    await pool.query(
      `insert into gameweeks (id, round_number, name, status, lockout_at, completed_at, avg_points) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (id) do update set status = excluded.status, lockout_at = excluded.lockout_at, completed_at = excluded.completed_at, avg_points = excluded.avg_points, updated_at = now()`,
      [r.id, r.roundNumber, r.name, r.status, r.lockoutDate, r.completedAt, r.avgPoints]);
  }
  const g = rounds.flatMap((r) => r.games.map((x) => ({ ...x, rid: r.id })));
  // SCORES NEVER JUMP BACK. A live score only moves up (a goal cannot un-happen between two polls of a flaky source); a missing score never wipes a known one;
  // a fixture's home/away sides are fixed at first sight (if a response ever swapped them the score would be credited to the wrong club); a finalised fixture is only
  // corrected by another finalised response. Anything held back is written to data_issues so it can be audited.
  await pool.query(
    `insert into fixtures (id, gameweek_id, competition_id, kickoff, home_id, away_id, status, finalized, home_score, away_score)
     select * from unnest($1::bigint[], $2::int[], $3::int[], $4::timestamptz[], $5::int[], $6::int[], $7::text[], $8::boolean[], $9::int[], $10::int[])
     on conflict (id) do update set
       kickoff = excluded.kickoff,
       status = case when fixtures.finalized and not excluded.finalized then fixtures.status else excluded.status end,
       finalized = fixtures.finalized or excluded.finalized,
       home_score = case
         when excluded.home_id <> fixtures.home_id or excluded.away_id <> fixtures.away_id then fixtures.home_score
         when excluded.home_score is null then fixtures.home_score
         when fixtures.home_score is null then excluded.home_score
         when excluded.finalized then excluded.home_score
         when fixtures.finalized then fixtures.home_score
         else greatest(fixtures.home_score, excluded.home_score) end,
       away_score = case
         when excluded.home_id <> fixtures.home_id or excluded.away_id <> fixtures.away_id then fixtures.away_score
         when excluded.away_score is null then fixtures.away_score
         when fixtures.away_score is null then excluded.away_score
         when excluded.finalized then excluded.away_score
         when fixtures.finalized then fixtures.away_score
         else greatest(fixtures.away_score, excluded.away_score) end,
       updated_at = now()`,
    [g.map((x) => x.id), g.map((x) => x.rid), g.map((x) => x.competitionId), g.map((x) => x.date), g.map((x) => x.homeId), g.map((x) => x.awayId), g.map((x) => x.status), g.map((x) => x.isFinalized), g.map((x) => x.homeScore), g.map((x) => x.awayScore)]);
}

async function latestHashes(table: string, idCol: string): Promise<Map<number, string>> {
  const r = await pool.query(`select distinct on (${idCol}) ${idCol} as id, state_hash from ${table} order by ${idCol}, collected_at desc`);
  return new Map(r.rows.map((x) => [Number(x.id), x.state_hash as string]));
}

/** Append a row only when something changed since the last row we hold. Returns how many rows were added. */
export async function appendPlayerSnapshots(runId: number, rows: RawPlayer[]): Promise<number> {
  const last = await latestHashes('player_snapshots', 'player_id');
  const fresh = rows.map((p) => ({ p, h: sha(JSON.stringify([p.squadId, p.status, p.totalPoints, p.averagePoints, p.roundPoints, p.percentSelected, STAT_KEYS.map((k) => p[k]), p.lastThree, p.suspensionDetails, p.injuryDetails])) })).filter((x) => last.get(x.p.id) !== x.h);
  if (!fresh.length) return 0;
  const c = <T,>(f: (x: { p: RawPlayer; h: string }) => T) => fresh.map(f);
  await pool.query(
    `insert into player_snapshots (run_id, player_id, state_hash, status, total_points, average_points, round_points, percent_selected, appearances, goals, assists, key_passes, shots_on_target, clean_sheets, clearances, blocks, tackles, interceptions, saves, last_three, suspension, injury, club_id)
     select $1::bigint, a.pid, a.h, a.st, a.tp, a.av, a.rp, a.ps, a.ap, a.g, a.a, a.kp, a.sot, a.cs, a.cl, a.bl, a.tk, a.it, a.sv, a.l3::jsonb, a.su::jsonb, a.inj::jsonb, a.club
     from unnest($2::int[], $3::text[], $4::text[], $5::int[], $6::numeric[], $7::int[], $8::numeric[], $9::int[], $10::int[], $11::int[], $12::int[], $13::int[], $14::int[], $15::int[], $16::int[], $17::int[], $18::int[], $19::int[], $20::text[], $21::text[], $22::text[], $23::int[])
     as a(pid, h, st, tp, av, rp, ps, ap, g, a, kp, sot, cs, cl, bl, tk, it, sv, l3, su, inj, club)`,
    [runId, c((x) => x.p.id), c((x) => x.h), c((x) => x.p.status), c((x) => x.p.totalPoints), c((x) => x.p.averagePoints), c((x) => x.p.roundPoints), c((x) => x.p.percentSelected),
      c((x) => x.p.appearances), c((x) => x.p.goalsScored), c((x) => x.p.assists), c((x) => x.p.keyPasses), c((x) => x.p.shotsOnTarget), c((x) => x.p.cleanSheets), c((x) => x.p.clearances), c((x) => x.p.blocks), c((x) => x.p.tackles), c((x) => x.p.interceptions), c((x) => x.p.saves),
      c((x) => J(x.p.lastThree)), c((x) => J(x.p.suspensionDetails)), c((x) => J(x.p.injuryDetails)), c((x) => x.p.squadId)]);
  return fresh.length;
}
export async function appendClubSnapshots(runId: number, rows: RawSquad[]): Promise<number> {
  const last = await latestHashes('club_snapshots', 'club_id');
  const fresh = rows.map((s) => ({ s, h: sha(JSON.stringify([s.totalPoints, s.averagePoints, s.roundPoints, s.percentSelected, s.leaguePosition, s.fdrHome, s.fdrAway, s.last3Form, s.lastThree])) })).filter((x) => last.get(x.s.id) !== x.h);
  for (const { s, h } of fresh) {
    await pool.query(
      `insert into club_snapshots (run_id, club_id, state_hash, total_points, average_points, round_points, percent_selected, league_position, fdr_home, fdr_away, last3_form, last_three) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [runId, s.id, h, s.totalPoints, s.averagePoints, s.roundPoints, s.percentSelected, s.leaguePosition, s.fdrHome, s.fdrAway, (s.last3Form ?? []).join(''), J(s.lastThree)]);
  }
  return fresh.length;
}
export async function appendFixtureSnapshots(runId: number, rounds: RawRound[]): Promise<number> {
  const last = await latestHashes('fixture_snapshots', 'fixture_id');
  let n = 0;
  for (const g of rounds.flatMap((r) => r.games)) {
    const h = sha(JSON.stringify([g.status, g.isFinalized, g.homeScore, g.awayScore, g.date]));
    if (last.get(g.id) === h) continue;
    await pool.query(`insert into fixture_snapshots (run_id, fixture_id, state_hash, status, finalized, home_score, away_score) values ($1, $2, $3, $4, $5, $6, $7)`, [runId, g.id, h, g.status, g.isFinalized, g.homeScore, g.awayScore]);
    n++;
  }
  return n;
}
/** Insert-only, duplicates ignored. Every event in rounds.json is stored each run, so cards from before the collector started are backfilled too. */
export async function insertEvents(rounds: RawRound[], _now: Date): Promise<void> {
  const ev = rounds.flatMap((r) => r.games).flatMap((g) => (g.events ?? []).map((e) => ({ g: g.id, e })));
  for (let i = 0; i < ev.length; i += 5000) await insertEventChunk(ev.slice(i, i + 5000));
}
async function insertEventChunk(ev: { g: number; e: RawRound['games'][number]['events'][number] }[]): Promise<void> {
  if (!ev.length) return;
  await pool.query(
    `insert into match_events (fixture_id, player_id, type, minute, period, side, assist_player_id)
     select * from unnest($1::bigint[], $2::bigint[], $3::text[], $4::int[], $5::text[], $6::text[], $7::bigint[]) on conflict do nothing`,
    [ev.map((x) => x.g), ev.map((x) => x.e.playerId), ev.map((x) => x.e.type), ev.map((x) => x.e.minute ?? 0), ev.map((x) => x.e.period ?? ''), ev.map((x) => x.e.side), ev.map((x) => x.e.assistPlayerId)]);
}

/** Every player's numbers as they stood at a moment in time (latest snapshot at or before it). */
export async function playersAt(t: Date): Promise<Map<number, PlayerAt>> {
  const r = await pool.query(
    `select distinct on (s.player_id) s.player_id, coalesce(s.club_id, p.club_id) as club_id, p.position, s.appearances, s.goals, s.assists, s.key_passes, s.shots_on_target, s.clean_sheets, s.clearances, s.blocks, s.tackles, s.interceptions, s.saves
     from player_snapshots s join players p on p.id = s.player_id where s.collected_at <= $1 order by s.player_id, s.collected_at desc`, [t]);
  return new Map(r.rows.map((x) => [Number(x.player_id), { id: Number(x.player_id), club: Number(x.club_id), pos: x.position as Pos, s: { appearances: x.appearances, goalsScored: x.goals, assists: x.assists, keyPasses: x.key_passes, shotsOnTarget: x.shots_on_target, cleanSheets: x.clean_sheets, clearances: x.clearances, blocks: x.blocks, tackles: x.tackles, interceptions: x.interceptions, saves: x.saves } as StatLine }]));
}
/** True when a successful collection ran in the 8 hours before this moment, so a \"before\" snapshot taken then can be trusted. */
export async function ranBefore(t: Date, hours = 8): Promise<boolean> {
  const r = await pool.query(`select 1 from collection_runs where status = 'ok' and started_at <= $1 and started_at > $1::timestamptz - ($2::float * interval '1 hour') limit 1`, [t, hours]);
  return r.rows.length > 0;
}
/** Per-GAME player lines: what each player did in ONE fixture (season totals after the game minus season totals from before kick-off). A frozen (final) row is never overwritten. */
/** A real game has well over 14 players with an appearance between the two clubs. Fewer means the "after" snapshot was taken before Fantasy EFL had posted the stats. */
const THIN_SQL = `(select count(*) from jsonb_each(%T.lines) e where (e.value->>0)::int > 0) < 14`;
export const saveFixtureLines = (fixtureId: number, round: number, final: boolean, lines: Record<number, number[]>) =>
  pool.query(`insert into fixture_lines (fixture_id, round_number, final, lines) values ($1, $2, $3, $4::jsonb)
    on conflict (fixture_id) do update set final = excluded.final, lines = excluded.lines, updated_at = now() where fixture_lines.final = false or ${THIN_SQL.replace('%T', 'fixture_lines')}`, [fixtureId, round, final, JSON.stringify(lines)]);
/** Frozen games whose lines look complete. A frozen row that is too thin (built from a stale snapshot) is NOT returned, so it gets rebuilt. */
export async function finalFixtureLines(): Promise<Set<number>> {
  return new Set((await pool.query(`select fixture_id from fixture_lines where final and not ${THIN_SQL.replace('%T', 'fixture_lines')}`)).rows.map((x) => Number(x.fixture_id)));
}
/** When each finished fixture was first seen as finalised, so a game is only frozen well after Fantasy EFL posted its stats. */
export async function finalizedAtByFixture(): Promise<Map<number, number>> {
  const r = await pool.query(`select fixture_id, min(collected_at) t from fixture_snapshots where finalized group by 1`);
  return new Map(r.rows.map((x) => [Number(x.fixture_id), new Date(x.t).getTime()]));
}
/** Per-gameweek player lines. A frozen (final) row is never overwritten. */
export const saveRoundLines = (roundId: number, roundNumber: number, final: boolean, lines: Record<number, number[]>) =>
  pool.query(`insert into round_lines (round_id, round_number, final, lines) values ($1, $2, $3, $4::jsonb)
    on conflict (round_id) do update set final = excluded.final, lines = excluded.lines, updated_at = now() where round_lines.final = false`, [roundId, roundNumber, final, JSON.stringify(lines)]);
export async function finalRoundLines(): Promise<Set<number>> {
  return new Set((await pool.query(`select round_id from round_lines where final`)).rows.map((x) => Number(x.round_id)));
}
export async function processedRounds(): Promise<Set<number>> {
  return new Set((await pool.query(`select round_id from round_processing`)).rows.map((x) => Number(x.round_id)));
}
export const markRound = (id: number, status: string, note: string) => pool.query(`insert into round_processing (round_id, status, note) values ($1, $2, $3) on conflict do nothing`, [id, status, note]);
export async function saveDeltas(d: MatchDelta[]) {
  if (!d.length) return;
  const k = (f: (x: MatchDelta) => unknown) => d.map(f);
  await pool.query(
    `insert into player_match_deltas (fixture_id, player_id, club_id, opp_id, position, appearances, goals, assists, key_passes, shots_on_target, clean_sheets, clearances, blocks, tackles, interceptions, saves)
     select * from unnest($1::bigint[], $2::int[], $3::int[], $4::int[], $5::text[], $6::int[], $7::int[], $8::int[], $9::int[], $10::int[], $11::int[], $12::int[], $13::int[], $14::int[], $15::int[], $16::int[]) on conflict do nothing`,
    [k((x) => x.fixtureId), k((x) => x.playerId), k((x) => x.club), k((x) => x.opp), k((x) => x.pos), ...STAT_KEYS.map((s) => k((x) => x.d[s]))]);
}

export async function loadExportInput(now: Date): Promise<Omit<ExportInput, 'now'>> {
  const q = (s: string) => pool.query(s).then((r) => r.rows);
  /** For the optional extras (history, ownership): a problem here must never stop the main export. */
  const qs = (name: string, s: string) => pool.query(s).then((r) => r.rows).catch((e: Error) => { console.warn(`[collector] optional query "${name}" failed, continuing without it: ${e.message}`); return [] as any[]; });
  const [pl, cl, fx, ev, de, gw, cd, runs, snaps, proc, hi, ln, ow, fl, fa, re] = await Promise.all([
    q(`select distinct on (s.player_id) s.*, coalesce(s.club_id, p.club_id) as club_id, p.competition_id, p.display_name, p.position from player_snapshots s join players p on p.id = s.player_id order by s.player_id, s.collected_at desc`),
    q(`select distinct on (s.club_id) s.*, c.competition_id, c.name, c.short_name, c.abbreviation, c.bg, c.tx from club_snapshots s join clubs c on c.id = s.club_id order by s.club_id, s.collected_at desc`),
    q(`select f.id, f.finalized, f.home_id, f.away_id, f.home_score, f.away_score, f.kickoff, f.status, g.round_number from fixtures f left join gameweeks g on g.id = f.gameweek_id`),
    q(`select fixture_id, side, type, count(*)::int n from match_events group by 1, 2, 3`),
    q(`select * from player_match_deltas`),
    q(`select id, round_number, status, lockout_at from gameweeks order by round_number`),
    q(`select fixture_id, player_id, type from match_events where type ilike '%yellow%' or type ilike '%red%'`),
    q(`select count(*)::int n from collection_runs where status = 'ok'`),
    q(`select count(*)::int n from player_snapshots`),
    q(`select status, count(*)::int n from round_processing group by 1`),
    // ONE value per (player, round): the one from the NEWEST snapshot that still lists that round. (Before, every distinct value ever seen was returned and the export kept whichever
    // row happened to come last, so a gameweek could flip between 0 and the real score from one run to the next.)
    qs('history', `select distinct on (s.player_id, e->>'roundId') s.player_id, e->>'roundId' as rid, e->>'points' as pts from player_snapshots s cross join lateral jsonb_array_elements(s.last_three) e where s.last_three is not null and jsonb_typeof(s.last_three) = 'array' order by s.player_id, e->>'roundId', s.collected_at desc`),
    qs('round lines', `select round_number, final, lines from round_lines`),
    qs('ownership', `select g.round_number rn, s.player_id, s.percent_selected pct from gameweeks g cross join lateral (select distinct on (player_id) player_id, percent_selected from player_snapshots where collected_at <= g.lockout_at order by player_id, collected_at desc) s where g.lockout_at is not null and g.lockout_at <= now() and g.round_number > (select coalesce(max(round_number), 0) from gameweeks where lockout_at <= now()) - 8`),
    qs('fixture lines', `select fixture_id, round_number, final, lines from fixture_lines where round_number >= (select coalesce(max(round_number), 0) from gameweeks where lockout_at <= now()) - 5`),
    qs('all fixture lines', `select fixture_id, lines from fixture_lines where final`),
    // Every event (goal, assist, card...) of the games played in the last 36 hours, WITH its match minute, so the site can say how long ago each one really happened
    // (the old pulse stamped everything with the moment the page noticed it, so a page opened late showed old goals as new).
    qs('recent events', `select e.fixture_id, e.player_id, e.type, e.minute, e.period, e.side, e.assist_player_id from match_events e join fixtures f on f.id = e.fixture_id where f.kickoff > now() - interval '36 hours' and f.kickoff < now() + interval '1 hour' order by f.kickoff, e.minute`),
  ]);
  const players: PlayerRow[] = pl.map((s) => ({ id: s.player_id, club: s.club_id, comp: s.competition_id, name: s.display_name, pos: s.position, status: s.status, pts: s.total_points, avg: N(s.average_points) ?? 0, rp: s.round_points, l3: s.last_three ?? [], own: N(s.percent_selected) ?? 0, inj: s.injury, sus: s.suspension,
    s: { appearances: s.appearances, goalsScored: s.goals, assists: s.assists, keyPasses: s.key_passes, shotsOnTarget: s.shots_on_target, cleanSheets: s.clean_sheets, clearances: s.clearances, blocks: s.blocks, tackles: s.tackles, interceptions: s.interceptions, saves: s.saves } }));
  const clubs: ClubRow[] = cl.map((s) => ({ id: s.club_id, comp: s.competition_id, name: s.name, short: s.short_name, abbr: s.abbreviation, pos: s.league_position, form: (s.last3_form ?? '').split('').filter(Boolean), fdrH: s.fdr_home, fdrA: s.fdr_away, bg: s.bg, tx: s.tx, pts: s.total_points, l3: s.last_three ?? [], own: N(s.percent_selected) ?? 0 }));
  const fixtures: FixtureRow[] = fx.map((f) => ({ id: Number(f.id), finalized: f.finalized, home: f.home_id, away: f.away_id, hs: f.home_score, as: f.away_score, kickoff: f.kickoff ? new Date(f.kickoff).toISOString() : null, status: f.status ?? '', round: f.round_number ?? null }));
  const events: EventCount[] = ev.map((e) => ({ fixture: Number(e.fixture_id), side: e.side, type: e.type, n: e.n }));
  const deltas: MatchDelta[] = de.map((d) => ({ fixtureId: Number(d.fixture_id), playerId: d.player_id, club: d.club_id, opp: d.opp_id, pos: d.position, d: { appearances: d.appearances, goalsScored: d.goals, assists: d.assists, keyPasses: d.key_passes, shotsOnTarget: d.shots_on_target, cleanSheets: d.clean_sheets, clearances: d.clearances, blocks: d.blocks, tackles: d.tackles, interceptions: d.interceptions, saves: d.saves } }));
  const rn = new Map(gw.map((g) => [Number(g.id), Number(g.round_number)]));
  const hist = hi.map((h) => ({ player: Number(h.player_id), round: rn.get(Number(h.rid)) ?? 0, points: Number(h.pts) })).filter((h) => h.round > 0 && Number.isFinite(h.points));
  // rounds.json can list a round number twice (e.g. a completed round 1 and an empty scheduled round 1): keep the real one.
  const rank = (s: string) => (s === 'playing' ? 3 : s === 'completed' ? 2 : 1), best = new Map<number, any>();
  for (const g of gw) {
    const o = best.get(g.round_number);
    if (!o || Number(!!g.lockout_at) > Number(!!o.lockout_at) || (Number(!!g.lockout_at) === Number(!!o.lockout_at) && rank(g.status) > rank(o.status))) best.set(g.round_number, g);
  }
  const gwu = [...best.values()].sort((a, b) => a.round_number - b.round_number);
  const done = gwu.filter((g) => g.status === 'completed').length, open = gwu.find((g) => g.status === 'playing') ?? gwu.find((g) => g.status !== 'completed');
  const p = Object.fromEntries(proc.map((x) => [x.status, x.n]));
  const cards: CardEvent[] = cd.map((c) => ({ fixture: Number(c.fixture_id), player: Number(c.player_id), type: String(c.type) }));
  const gws: GameweekRow[] = gwu.map((g) => ({ n: g.round_number, status: g.status, lock: g.lockout_at ? new Date(g.lockout_at).toISOString() : null }));
  const own = ow.map((o) => ({ round: Number(o.rn), player: Number(o.player_id), pct: N(o.pct) ?? 0 })).filter((o) => o.round > 0);
  const roundNo: Record<number, number> = Object.fromEntries(gw.map((g) => [Number(g.id), Number(g.round_number)]));
  const recentEvents = re.map((e: any) => ({ fixture: Number(e.fixture_id), player: Number(e.player_id), type: String(e.type), minute: Number(e.minute) || 0, period: String(e.period ?? ''), side: e.side === 'Home' ? 'H' : 'A', assist: e.assist_player_id == null ? null : Number(e.assist_player_id) }));
  return { players, clubs, fixtures, events, deltas, cards, gws, hist, own, roundNo, recentEvents, snapshots: snaps[0].n, runs: runs[0].n, fixtureLinesAll: fa.map((x) => ({ fixture: Number(x.fixture_id), lines: x.lines ?? {} })), fixtureLines: fl.map((x) => ({ fixture: Number(x.fixture_id), round: Number(x.round_number), final: !!x.final, lines: x.lines ?? {} })), lines: ln.map((x) => ({ round: Number(x.round_number), final: !!x.final, lines: x.lines ?? {} })), rounds: { total: gwu.length, completed: done, attributed: p.processed ?? 0, skipped: p.skipped ?? 0, current: open ? open.round_number : gwu.length ? gwu[gwu.length - 1].round_number : null } };
}
