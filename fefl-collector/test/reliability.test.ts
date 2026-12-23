import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { reconcile, sourceProblem } from '../src/integrity.ts';
import { acquireLock } from '../src/database/lock.ts';

const mk = (ids: number[], extra: object = {}) => ids.map((id) => ({ id, ap: 5, g: 1, ...extra }));
const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);
const exp = (players: object[]) => ({ meta: { generatedAt: new Date().toISOString() }, players, clubs: range(1, 73).map((id) => ({ id })), fx: [{ n: 1, g: [] }] });

test('players already carried forward are not counted as newly lost', () => {
  const prev = exp([...mk(range(0, 500)), ...mk(range(500, 600), { z: 1 })]);
  const next = exp(mk(range(0, 500)));
  assert.equal(reconcile(prev, next).ok, true);
  assert.equal(next.players.length, 600, 'they are still carried');
});

test('a fresh mass disappearance is still refused', () => {
  const prev = exp([...mk(range(0, 500)), ...mk(range(500, 600), { z: 1 })]);
  assert.equal(reconcile(prev, exp(mk(range(0, 400)))).ok, false);
});

test('an incomplete download is spotted before it is stored', () => {
  const prev = exp([...mk(range(0, 500)), ...mk(range(500, 600), { z: 1 })]);
  const raw = (n: number, apps = 5) => range(0, n).map((id) => ({ id, appearances: apps, goalsScored: 1 }));
  assert.equal(sourceProblem(prev, raw(500)), null);
  assert.match(sourceProblem(prev, raw(300))!, /200 players missing/);
  assert.match(sourceProblem(prev, raw(500, 4))!, /went down/);
});

test('lock: gives up when busy, releases by ending the transaction', async () => {
  const fake = (free: boolean) => {
    const log: string[] = [];
    return { log, connect: async () => ({ query: async (q: string) => { log.push(q); return { rows: [{ ok: free }] }; }, release: () => log.push('released') }) };
  };
  const busy = fake(false);
  assert.equal(await acquireLock(busy, { waitMs: 0 }), null);
  assert.deepEqual(busy.log.slice(-2), ['rollback', 'released']);
  const free = fake(true);
  const lock = await acquireLock(free);
  await lock!.stillHeld();
  await lock!.release();
  assert.ok(free.log.some((q) => q.includes('pg_try_advisory_xact_lock')));
  assert.deepEqual(free.log.slice(-2), ['rollback', 'released']);
});

/** Runs the real collect.sh against a throwaway repository, with the collector and the Worker replaced by stubs. */
function publishRun(collector: string, workerHttp = '200') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fefl-')), repo = path.join(root, 'repo'), origin = path.join(root, 'origin.git'), bin = path.join(root, 'bin');
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
  for (const d of [path.join(repo, 'fefl-collector'), path.join(repo, 'data'), bin]) fs.mkdirSync(d, { recursive: true });
  git(root, 'init', '-q', '--bare', origin);
  git(repo, 'init', '-q', '-b', 'data-publish');
  fs.writeFileSync(path.join(repo, 'fefl-stats.json'), 'OLD');
  git(repo, 'add', 'fefl-stats.json'); git(repo, 'commit', '-qm', 'old'); git(repo, 'push', '-q', origin, 'data-publish');
  git(repo, 'remote', 'add', 'origin', origin);
  fs.copyFileSync(new URL('../collect.sh', import.meta.url), path.join(repo, 'fefl-collector', 'collect.sh'));
  fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\n${collector}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\necho called >> "${root}/curl.log"\nprintf ${workerHttp}\n`, { mode: 0o755 });
  const r = spawnSync('bash', ['fefl-collector/collect.sh'], { cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LIVE_URL: 'http://worker', PUBLISH_REMOTE: origin, RETRY_S: '0' } });
  return { code: r.status, published: git(origin, 'show', 'data-publish:fefl-stats.json'), worker: fs.existsSync(`${root}/curl.log`) };
}

test('publish: a good collection reaches the Worker and data-publish', () => {
  assert.deepEqual(publishRun('printf NEW > "$OUT_FILE"'), { code: 0, published: 'NEW', worker: true });
});
test('publish: refused, locked or crashed runs fail and publish nothing', () => {
  for (const code of [3, 75, 1]) assert.deepEqual(publishRun(`exit ${code}`), { code, published: 'OLD', worker: false });
});
test('publish: nothing written means nothing published', () => {
  assert.deepEqual(publishRun('exit 0'), { code: 0, published: 'OLD', worker: false });
});
test('publish: a Worker that refuses turns the run red', () => {
  assert.equal(publishRun('printf NEW > "$OUT_FILE"', '401').code, 1);
});
