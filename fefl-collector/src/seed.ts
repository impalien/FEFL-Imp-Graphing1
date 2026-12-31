/**
 * Fills an EMPTY database from what the site has already published, so losing the database never loses anything.
 * Sources: the last published export (PREV_FILE) and the backup copies of data/fefl-stats.json in the repo's recent history.
 * Those give the "before kick-off" player totals the per-game lines are worked out from. Does nothing once the database has a good run.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { pool } from './database/db.ts';
import type { RawRound } from './types.ts';

const H = 3600e3, DAYS = '9 days ago';
const REPO = fileURLToPath(new URL('../../', import.meta.url));

/** Older published exports still in git history. Any problem just means fewer of them. */
function olderExports(): any[] {
  const git = (...a: string[]) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8', maxBuffer: 64e6, stdio: ['ignore', 'pipe', 'ignore'] });
  try { git('fetch', '-q', `--shallow-since=${DAYS}`, 'origin', process.env.GITHUB_REF_NAME || 'main'); } catch { /* use what is already here */ }
  try {
    return git('log', `--since=${DAYS}`, '--format=%H', '--', 'data/fefl-stats.json').split('\n').filter(Boolean)
      .flatMap((h) => { try { return [JSON.parse(git('show', `${h}:data/fefl-stats.json`))]; } catch { return []; } });
  } catch { return []; }
}

export async function seedIfEmpty(rounds: RawRound[], file: string): Promise<void> {
  if ((await pool.query(`select 1 from collection_runs where status = 'ok' limit 1`)).rows.length) return;
  if (!fs.existsSync(file)) { console.log('[seed] no published export yet: starting empty'); return; }
  const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
  const when = (e: any) => Date.parse(e?.meta?.generatedAt ?? '');
  const newest = when(prev);
  if (!Array.isArray(prev.players) || !newest) throw new Error('the published export cannot be used to seed the database');

  const byTime = new Map<number, any>();
  for (const e of olderExports()) if (Array.isArray(e.players) && when(e) < newest) byTime.set(when(e), e);
  byTime.set(newest, prev);
  const exports_ = [...byTime.entries()].sort((a, b) => a[0] - b[0]);

  // gameweek number -> Fantasy EFL round (the real one when a number is listed twice)
  const rank = (r: RawRound) => (r.status === 'playing' ? 3 : r.status === 'completed' ? 2 : 1);
  const round = new Map<number, RawRound>();
  for (const r of rounds) {
    const o = round.get(r.roundNumber);
    if (!o || rank(r) > rank(o)) round.set(r.roundNumber, r);
  }
  const locks = [...round.values()].filter((r) => r.lockoutDate).map((r) => ({ n: r.roundNumber, t: Date.parse(r.lockoutDate) })).sort((a, b) => a.t - b.t);

  const c = await pool.connect();
  try {
    await c.query('begin');
    for (const [t, e] of exports_) {
      const at = new Date(t).toISOString();
      const run = (await c.query(`insert into collection_runs (started_at, finished_at, trigger, status, note) values ($1, $1, 'seed', 'ok', 'rebuilt from a published export') returning id`, [at])).rows[0].id;
      const next = locks.find((l) => l.t >= t)?.n; // ownership at that lockout is already published: keep it exactly
      const rows = e.players.filter((p: any) => !p.z).map((p: any) => {
        const history = t !== newest ? [] : (prev.gh?.[p.id] ?? []).flatMap((pts: number | null, i: number) => (pts == null || !round.has(i + 1) ? [] : [{ roundId: round.get(i + 1)!.id, points: pts }]));
        return {
          run_id: run, player_id: p.id, collected_at: at, state_hash: 'seed', status: p.s, total_points: p.t, average_points: p.v, round_points: p.r,
          percent_selected: (next != null ? prev.ow?.[p.id]?.[next] : undefined) ?? p.o,
          appearances: p.ap, goals: p.g, assists: p.a, key_passes: p.kp, shots_on_target: p.sot, clean_sheets: p.cs, clearances: p.cl, blocks: p.bl, tackles: p.tk, interceptions: p.int, saves: p.sv,
          last_three: history.length ? history : null, club_id: p.c,
        };
      });
      const cols = Object.keys(rows[0] ?? {}).join(', ');
      if (rows.length) await c.query(`insert into player_snapshots (${cols}) select ${cols} from jsonb_populate_recordset(null::player_snapshots, $1::jsonb)`, [JSON.stringify(rows)]);
    }

    const first = exports_[0][0];
    for (const g of prev.fx ?? []) for (const f of g.g ?? []) {
      const lines = prev.gm?.[f[0]];
      if (!lines) continue;
      const ko = Date.parse(f[3] ?? '');
      // final = nothing better can be worked out: the game was long over, or we hold no totals from before it
      const final = (/complete|final|full/i.test(f[4]) && ko < newest - 6 * H) || !exports_.some(([t]) => t <= ko && t > ko - 72 * H) || ko < first;
      await c.query(`insert into fixture_lines (fixture_id, round_number, final, lines) values ($1, $2, $3, $4) on conflict do nothing`, [f[0], g.n, final, JSON.stringify(lines)]);
    }
    for (const [n, lines] of Object.entries(prev.gs ?? {})) {
      const r = round.get(Number(n));
      const done = (prev.fx ?? []).find((g: any) => g.n === Number(n))?.st === 'completed';
      if (r) await c.query(`insert into round_lines (round_id, round_number, final, lines) values ($1, $2, $3, $4) on conflict do nothing`, [r.id, Number(n), done, JSON.stringify(lines)]);
    }
    await c.query('commit');
    console.log(`[seed] database rebuilt from ${exports_.length} published export(s), oldest ${new Date(first).toISOString()}, newest ${new Date(newest).toISOString()}`);
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally { c.release(); }
}
