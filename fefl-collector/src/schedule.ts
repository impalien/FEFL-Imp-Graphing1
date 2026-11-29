import type { RawRound } from './types.ts';

/**
 * "Every hour normally, about every 100 seconds while games are on (several staggered collectors), straight after a gameweek completes."
 * Collectors wake on their own timers on every day of the week; this decides whether a full collection is actually due.
 */
export function collectionDue(rounds: RawRound[], lastRun: Date | null, now: Date, force = false): { due: boolean; why: string; active: boolean } {
  if (force) return { due: true, why: 'forced', active: true };
  if (!lastRun) return { due: true, why: 'first run', active: true };
  const t = now.getTime(), H = 3600e3;
  const games = rounds.flatMap((r) => r.games);
  const live = games.some((g) => { const k = new Date(g.date).getTime(); return t >= k - 0.5 * H && t <= k + 3.5 * H; });
  const settling = games.some((g) => !g.isFinalized && new Date(g.date).getTime() < t - 3.5 * H && new Date(g.date).getTime() > t - 48 * H);
  const justDone = rounds.some((r) => r.status === 'completed' && r.completedAt && t - new Date(r.completedAt).getTime() < 2 * H);
  const recent = games.some((g) => !g.isFinalized && new Date(g.date).getTime() < t - 3.5 * H && new Date(g.date).getTime() > t - 8 * H);
  /** The job keeps itself running (and re-triggers itself) only while this is true. */
  const active = live || justDone || recent;
  const gapMin = live || settling || justDone ? 1 : 55;
  const sinceMin = (t - lastRun.getTime()) / 60e3;
  return { due: sinceMin >= gapMin, active, why: `${live ? 'matchday' : settling ? 'results settling' : justDone ? 'gameweek just completed' : 'quiet period'}, ${Math.round(sinceMin)} min since last run (needs ${gapMin})` };
}
