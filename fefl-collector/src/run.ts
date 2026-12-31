import fs from 'node:fs';
import path from 'node:path';
import { pool, close } from './database/db.ts';
import { SCHEMA } from './database/schema.ts';
import { collectPlayers, URL_PLAYERS } from './collector/players.ts';
import { collectSquads, URL_SQUADS } from './collector/squads.ts';
import { collectRounds, URL_ROUNDS } from './collector/rounds.ts';
import { collectionDue } from './schedule.ts';
import { attributeRound, roundLines } from './analytics/teamMetrics.ts';
import { STAT_KEYS } from './types.ts';
import type { StatLine } from './types.ts';
import type { PlayerAt } from './analytics/teamMetrics.ts';
import { buildStatsExport } from './export.ts';
import { reconcile, sourceProblem } from './integrity.ts';
import { acquireLock, holders, LOCK_KEY, OLD_LOCK_KEY } from './database/lock.ts';
import * as db from './store.ts';
import { seedIfEmpty } from './seed.ts';

const force = process.argv.includes('--force');
const OUT = process.env.OUT_FILE ?? 'data/fefl-stats.json';
const now = new Date();

await pool.query(SCHEMA); // safe to repeat: only creates what is missing
const rounds = await collectRounds(); // fetched first: it tells us whether a full collection is due
// An empty database (first run, or the saved one was lost) is rebuilt from what is already published. Otherwise this does nothing.
await seedIfEmpty(rounds.data, process.env.PREV_FILE ?? OUT);
const gate = collectionDue(rounds.data, await db.lastRunAt(), now, force);
console.log(`[collector] ${gate.due ? 'RUNNING' : 'skipping'}: ${gate.why}`);
if (!gate.due) { await close(); process.exit(0); }

// Exit codes the workflow reads: 0 done (or nothing due: then no file is written), 3 export refused, 75 lock busy, anything else failed.
const lock = await acquireLock(pool);
if (!lock) {
  console.error('[collector] another collector kept the lock: nothing collected, nothing published');
  for (const h of await holders(pool, [LOCK_KEY, OLD_LOCK_KEY])) console.error(`[collector] lock holder: ${h}`);
  await close();
  process.exit(75);
}
for (const h of await holders(pool, [OLD_LOCK_KEY])) console.warn(`[collector] something still holds the OLD lock (leaked connection or a second collector): ${h}`);
const again = collectionDue(rounds.data, await db.lastRunAt(), new Date(), force); // another collector may have just finished
if (!again.due) { console.log(`[collector] skipping after lock: ${again.why}`); await lock.release(); await close(); process.exit(0); }

// PREV_FILE is the last PUBLISHED export (collect.sh fetches it). If it is there but unreadable the run stops: nothing is published unchecked.
let prev: any = null;
const prevFile = process.env.PREV_FILE ?? OUT;
if (fs.existsSync(prevFile)) prev = JSON.parse(fs.readFileSync(prevFile, 'utf8'));

const runId = await db.startRun(force ? 'manual' : process.env.GITHUB_EVENT_NAME ?? 'local');
try {
  let [players, squads] = await Promise.all([collectPlayers(), collectSquads()]);
  for (let i = 1; i <= 2; i++) { // a half-built source file usually heals in seconds: fetch again before storing it
    const why = sourceProblem(prev, players.data);
    if (!why) break;
    console.warn(`[collector] download looks incomplete (${why}); fetching again in 30 s (${i}/2)`);
    await new Promise((res) => setTimeout(res, 30_000));
    [players, squads] = await Promise.all([collectPlayers(), collectSquads()]);
  }
  await db.storeRaw(runId, URL_PLAYERS, players.text);
  await db.storeRaw(runId, URL_SQUADS, squads.text);
  await db.storeRaw(runId, URL_ROUNDS, rounds.text);

  await db.upsertClubs(squads.data);
  await db.upsertPlayers(players.data);
  await db.upsertRounds(rounds.data);
  const added = {
    players: await db.appendPlayerSnapshots(runId, players.data),
    clubs: await db.appendClubSnapshots(runId, squads.data),
    fixtures: await db.appendFixtureSnapshots(runId, rounds.data),
  };
  await db.insertEvents(rounds.data, now);

  // Turn completed gameweeks into per-match player lines (needs a snapshot from BEFORE kick-off and one from AFTER completion).
  const done = await db.processedRounds();
  let attributed = 0;
  for (const r of rounds.data.filter((x) => x.status === 'completed' && x.completedAt && !done.has(x.id))) {
    const before = await db.playersAt(new Date(r.lockoutDate));
    const after = await db.playersAt(new Date(r.completedAt!));
    if (!before.size || !after.size) { await db.markRound(r.id, 'skipped', 'no snapshot from before this gameweek'); continue; }
    const deltas = attributeRound(r, before, after);
    await db.saveDeltas(deltas);
    await db.markRound(r.id, 'processed', `${deltas.length} player lines`);
    attributed++;
  }

  // Per-gameweek player lines (key passes, tackles... for ONE gameweek, double gameweeks included): live while it is being played, frozen when it completes.
  try {
  const frozen = await db.finalRoundLines();
  const nowAt = new Map<number, PlayerAt>(players.data.map((p) => [p.id, { id: p.id, club: p.squadId, pos: p.position, s: Object.fromEntries(STAT_KEYS.map((k) => [k, p[k]])) as StatLine }]));
  for (const r of rounds.data) {
    const live = r.status === 'playing', over = r.status === 'completed' && !frozen.has(r.id);
    if (!live && !over) continue;
    const lock = new Date(r.lockoutDate);
    const before = (await db.ranBefore(lock)) ? await db.playersAt(lock) : new Map<number, PlayerAt>();
    if (!before.size) { if (over) await db.saveRoundLines(r.id, r.roundNumber, true, {}); continue; } // never watched before kick-off: cannot be worked out, do not guess
    // Until the next gameweek locks, today's totals still belong to this one, so late-posted stats are picked up.
    const nextLock = Math.min(...rounds.data.map((x) => new Date(x.lockoutDate).getTime()).filter((t) => t > lock.getTime()));
    const after = live || now.getTime() < nextLock ? nowAt : await db.playersAt(new Date(nextLock));
    await db.saveRoundLines(r.id, r.roundNumber, over, roundLines(before, after));
  }
  } catch (e) { console.warn('[collector] gameweek stat lines skipped this run:', (e as Error).message); } // optional extra: never stops the main export

  // Per-GAME player lines: season totals after the game minus season totals from before its kick-off. One fixture at a time, so a double gameweek gives two separate games.
  // Never guessed: a baseline that obviously includes an earlier game (an appearance count above 1) means nothing is saved for that game.
  // Fixes over the first version: (1) the "after" snapshot is the last one BEFORE either club's next game (not a fixed kick-off + 4 hours, which froze zeros whenever
  // Fantasy EFL posted stats late); (2) the "before" snapshot may be up to 3 days old instead of 6 hours, so a missed run no longer loses the game; (3) a game is only
  // frozen 45 minutes after it was first seen as finalised, and only if the lines look like a whole game (14+ appearances), otherwise it is rebuilt next run.
  try {
    const frozenF = await db.finalFixtureLines();
    const finAt = await db.finalizedAtByFixture();
    const nowAt2 = new Map<number, PlayerAt>(players.data.map((p) => [p.id, { id: p.id, club: p.squadId, pos: p.position, s: Object.fromEntries(STAT_KEYS.map((k) => [k, p[k]])) as StatLine }]));
    const cache = new Map<number, Map<number, PlayerAt>>();
    const at = async (t: number) => { if (!cache.has(t)) cache.set(t, await db.playersAt(new Date(t))); return cache.get(t)!; };
    const H = 3600e3, nowMs = now.getTime();
    const allGames = rounds.data.flatMap((r) => r.games);
    let rebuilt = 0;
    for (const r of rounds.data) {
      const recent = r.status === 'playing' || (r.completedAt != null && nowMs - new Date(r.completedAt).getTime() < 21 * 24 * H);
      if (!recent) continue;
      for (const g of r.games) {
        const ko = new Date(g.date).getTime();
        if (!Number.isFinite(ko) || ko > nowMs || frozenF.has(g.id) || /postpon|cancel|abandon|void/i.test(g.status ?? '')) continue;
        if (!(await db.ranBefore(new Date(ko), 72))) continue; // nobody was watching in the 3 days before kick-off
        const before = await at(ko);
        if (!before.size) continue;
        const nextKo = Math.min(Infinity, ...allGames.filter((x) => x.id !== g.id && (x.homeId === g.homeId || x.homeId === g.awayId || x.awayId === g.homeId || x.awayId === g.awayId)).map((x) => new Date(x.date).getTime()).filter((t) => Number.isFinite(t) && t > ko));
        const endT = Math.min(nowMs, nextKo - 60e3);
        const after = endT >= nowMs - 90e3 ? nowAt2 : await at(endT);
        const club = (m: Map<number, PlayerAt>) => new Map([...m].filter(([, p]) => p.club === g.homeId || p.club === g.awayId));
        const lines = roundLines(club(before), club(after));
        if (Object.values(lines).some((l) => l[0] > 1)) continue; // a baseline that already contains an earlier game
        const fin = finAt.get(g.id);
        const whole = Object.values(lines).filter((l) => l[0] > 0).length >= 14;
        await db.saveFixtureLines(g.id, r.roundNumber, g.isFinalized && fin != null && endT >= fin + 45 * 60e3 && whole, lines);
        rebuilt++;
      }
    }
    if (rebuilt) console.log(`[collector] per-game lines written for ${rebuilt} game(s)`);
  } catch (e) { console.warn('[collector] per-game stat lines skipped this run:', (e as Error).message); } // optional extra: never stops the main export

  const input = await db.loadExportInput(now);
  const exp = buildStatsExport({ ...input, now });

  // INTEGRITY: compare with the last published export (read above). Nothing that was there may vanish, numbers only go one way, a score stays with its club.
  const rep = process.env.INTEGRITY_OFF ? { ok: true, errors: [] as string[], warnings: [] as string[], carried: {} as Record<string, number> } : reconcile(prev, exp, { now: now.getTime() });
  const carriedN = Object.values(rep.carried).reduce((a, b) => a + b, 0);
  if (carriedN || rep.warnings.length || rep.errors.length) {
    console.log(`[collector] integrity: carried ${JSON.stringify(rep.carried)}${rep.warnings.length ? '; ' + rep.warnings.slice(0, 5).join(' | ') : ''}`);
    await db.logIssues(rep.errors.length ? 'refused' : 'carried', `run ${runId}`, [...rep.errors, ...rep.warnings, JSON.stringify(rep.carried)]);
  }
  if (!rep.ok) {
    await db.finishRun(runId, 'rejected', `export not published: ${rep.errors.join('; ')}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::error title=Export refused::${rep.errors.join('; ')}`);
    console.error(`[collector] REFUSING TO PUBLISH a broken export, the previous one stays live: ${rep.errors.join('; ')}`);
    process.exitCode = 3;
  } else {
    await lock.stillHeld();
    const json = JSON.stringify(exp);
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT + '.tmp', json); // written whole, then renamed: a reader never sees half a file
    fs.renameSync(OUT + '.tmp', OUT);
    await db.finishRun(runId, 'ok', `snapshots added ${JSON.stringify(added)}; rounds attributed ${attributed}; wrote ${OUT} (${Math.round(json.length / 1024)} KB); integrity carried ${carriedN}`);
    console.log(`[collector] done. added ${JSON.stringify(added)}, rounds attributed ${attributed}, wrote ${OUT} (${Math.round(json.length / 1024)} KB), integrity carried ${carriedN}`);
  }
} catch (e) {
  await db.finishRun(runId, 'failed', (e as Error).message);
  console.error('[collector] FAILED:', e);
  process.exitCode = 1;
} finally {
  await lock.release();
  await close();
}
