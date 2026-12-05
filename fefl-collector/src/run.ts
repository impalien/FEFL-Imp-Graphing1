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
import * as db from './store.ts';

const force = process.argv.includes('--force');
const OUT = process.env.OUT_FILE ?? 'data/fefl-stats.json';
const now = new Date();

await pool.query(SCHEMA); // safe to repeat: only creates what is missing
const rounds = await collectRounds(); // fetched first: it tells us whether a full collection is due
const gate = collectionDue(rounds.data, await db.lastRunAt(), now, force);
console.log(`[collector] ${gate.due ? 'RUNNING' : 'skipping'}: ${gate.why}`);
fs.writeFileSync('.collector-live', gate.active ? '1' : '0'); // read by the workflow to decide whether to keep looping
if (!gate.due) { await close(); process.exit(0); }

// Several staggered collectors may wake close together: only one may collect at a time.
const lock = await pool.connect();
const got = (await lock.query('select pg_try_advisory_lock(481516) as ok')).rows[0].ok;
if (!got) { console.log('[collector] another collector is mid-run, skipping'); lock.release(); await close(); process.exit(0); }
const again = collectionDue(rounds.data, await db.lastRunAt(), new Date(), force); // another collector may have just finished
if (!again.due) { console.log(`[collector] skipping after lock: ${again.why}`); await lock.query('select pg_advisory_unlock(481516)'); lock.release(); await close(); process.exit(0); }

const runId = await db.startRun(force ? 'manual' : process.env.GITHUB_EVENT_NAME ?? 'local');
try {
  const [players, squads] = await Promise.all([collectPlayers(), collectSquads()]);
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
    const after = live ? nowAt : await db.playersAt(new Date(r.completedAt ?? now));
    await db.saveRoundLines(r.id, r.roundNumber, over, roundLines(before, after));
  }
  } catch (e) { console.warn('[collector] gameweek stat lines skipped this run:', (e as Error).message); } // optional extra: never stops the main export

  const input = await db.loadExportInput(now);
  const json = JSON.stringify(buildStatsExport({ ...input, now }));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, json);
  await db.finishRun(runId, 'ok', `snapshots added ${JSON.stringify(added)}; rounds attributed ${attributed}; wrote ${OUT} (${Math.round(json.length / 1024)} KB)`);
  console.log(`[collector] done. added ${JSON.stringify(added)}, rounds attributed ${attributed}, wrote ${OUT} (${Math.round(json.length / 1024)} KB)`);
} catch (e) {
  await db.finishRun(runId, 'failed', (e as Error).message);
  console.error('[collector] FAILED:', e);
  process.exitCode = 1;
} finally {
  try { await lock.query('select pg_advisory_unlock(481516)'); } catch { /* the lock also ends with the connection */ }
  lock.release();
  await close();
}
