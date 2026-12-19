import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from '../src/integrity.ts';
import { buildStatsExport } from '../src/export.ts';
import { emptyLine } from '../src/analytics/teamMetrics.ts';

const player = (id: number, over: any = {}) => ({ id, c: 1, n: 'P' + id, p: 'MID', s: 'available', o: 1, t: 10, v: 2, r: null, l: [0, 0, 0], lr: [17, 18, 19], tr: 'flat', ap: 5, g: 1, a: 1, kp: 4, sot: 3, cs: 0, cl: 0, bl: 0, tk: 0, int: 6, sv: 0, d: { ppa: 2 }, yc: 1, rc: 0, ...over });
const club = (id: number) => ({ id, comp: 10, name: 'C' + id, short: 'C' + id, abbr: 'C' + id, pos: 1, form: [], fp: 0, fdrH: 3, fdrA: 3, bg: '#fff', tx: '#000', pts: 0, l3: 0, o: 0, games: 10, gf: 10, ga: 10, cs: 2, yc: 5, rc: 0, f: {} });
const mk = (nPlayers = 320, fx: any[] = []) => ({
  meta: { generatedAt: '2026-12-18T10:00:00.000Z', rounds: { completed: 18, current: 19 } },
  clubs: Array.from({ length: 72 }, (_, i) => club(i + 1)),
  players: Array.from({ length: nPlayers }, (_, i) => player(1000 + i, { c: (i % 72) + 1 })),
  fx: [{ n: 19, st: 'playing', lock: null, g: fx }],
  ow: {}, gs: {}, gm: {}, gh: {}, cd: [], concede: {}, lg: { n: 0 },
});
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

test('a score never jumps back, and a finished score is not wiped by a missing one', () => {
  const prev = mk(320, [[1, 1, 2, '2026-12-18T19:45:00Z', 'playing', 2, 1], [2, 3, 4, '2026-12-18T19:45:00Z', 'completed', 0, 0]]);
  const next = clone(prev); next.fx[0].g = [[1, 1, 2, '2026-12-18T19:45:00Z', 'playing', 1, 1], [2, 3, 4, '2026-12-18T19:45:00Z', 'scheduled', null, null]];
  const r = reconcile(prev, next);
  assert.ok(r.ok);
  assert.deepEqual(next.fx[0].g[0].slice(5), [2, 1]);
  assert.equal(next.fx[0].g[1][4], 'completed');
  assert.deepEqual(next.fx[0].g[1].slice(5), [0, 0]);
});

test('a fixture whose home and away swap keeps its first orientation and score', () => {
  const prev = mk(320, [[1, 1, 2, 'k', 'completed', 3, 0]]);
  const next = clone(prev); next.fx[0].g = [[1, 2, 1, 'k', 'completed', 0, 3]];
  const r = reconcile(prev, next);
  assert.ok(r.ok);
  assert.deepEqual(next.fx[0].g[0].slice(1, 3), [1, 2]);
  assert.deepEqual(next.fx[0].g[0].slice(5), [3, 0]);
  assert.ok(r.warnings.some((w) => /changed sides/.test(w)));
});

test('missing players, fixtures, game lines, ownership and history are carried forward', () => {
  const prev: any = mk(320, [[1, 1, 2, 'k', 'completed', 1, 0]]);
  prev.gm = { 1: { 1000: [1, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0] } }; prev.ow = { 1000: { 18: 12.5 } }; prev.gh = { 1000: Array.from({ length: 19 }, (_, i) => (i === 17 ? 9 : null)) };
  const next: any = clone(prev);
  next.players = next.players.slice(3); next.fx[0].g = []; next.gm = {}; next.ow = {}; next.gh = { 1000: Array.from({ length: 19 }, () => 0) };
  const r = reconcile(prev, next);
  assert.ok(r.ok, r.errors.join());
  assert.equal(next.players.length, 320);
  assert.equal(next.players.filter((p: any) => p.z).length, 3);
  assert.equal(next.fx[0].g.length, 1);
  assert.ok(next.gm[1]);
  assert.equal(next.ow[1000][18], 12.5);
  assert.equal(next.gh[1000][17], 9);
});

test('a season total that goes down is held back once, and accepted when the same lower number is seen again', () => {
  const prev: any = mk();
  const a: any = clone(prev); a.players[0].kp = 3;
  const r1 = reconcile(prev, a);
  assert.ok(r1.ok);
  assert.equal(a.players[0].kp, 4);                       // held back
  assert.equal(a.meta.pending[a.players[0].id].kp, 3);
  const b: any = clone(a); b.players[0].kp = 3;            // the source still says 3 on the next collection
  reconcile(a, b);
  assert.equal(b.players[0].kp, 3);                        // a real correction goes through
});

test('a half-built source (many players going down) is refused, but accepted once the last good export is old', () => {
  const prev: any = mk();
  const bad: any = clone(prev); bad.players.forEach((p: any) => { p.ap = 0; });
  const r = reconcile(prev, bad, { now: Date.parse('2026-12-18T10:05:00Z') });
  assert.equal(r.ok, false);
  const later = reconcile(prev, clone(bad), { now: Date.parse('2026-12-18T12:00:00Z') });
  assert.equal(later.ok, true);
});

test('too few players or no fixtures is never published', () => {
  const prev: any = mk();
  assert.equal(reconcile(prev, mk(50)).ok, false);
  const nf: any = clone(prev); nf.fx = [];
  assert.equal(reconcile(prev, nf).ok, false);
});

test('export names the gameweek of each last-three entry', () => {
  const base: any = { players: [{ id: 1, club: 1, comp: 10, name: 'A', pos: 'MID', status: 'a', pts: 5, avg: 1, rp: 0, l3: [{ roundId: 501, points: 0 }, { roundId: 502, points: 10 }, { roundId: 503, points: 0 }], own: 1, inj: null, sus: null, s: emptyLine() }],
    clubs: [], fixtures: [], events: [], deltas: [], rounds: { total: 3, completed: 2, attributed: 0, skipped: 0, current: 3 }, snapshots: 0, runs: 0, now: new Date('2026-12-18T10:00:00Z'), roundNo: { 501: 17, 502: 18, 503: 19 } };
  const e = buildStatsExport(base);
  assert.deepEqual(e.players[0].lr, [17, 18, 19]);
  assert.deepEqual(e.players[0].l, [0, 10, 0]);
});
