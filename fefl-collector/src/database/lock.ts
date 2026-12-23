/**
 * One collector at a time, using a TRANSACTION-level advisory lock. It lives and dies with one open transaction, so it also works through a
 * connection pooler (Neon/Supabase "-pooler" hosts). A session lock there can be taken on one server connection, "unlocked" on another and stay held.
 */
export const LOCK_KEY = 481517; // new number on purpose: a lock leaked under the old one can no longer block anyone
export const OLD_LOCK_KEY = 481516;

/** Who is holding these locks, in words, for the run log. Never throws. */
export async function holders(db: any, keys: number[]): Promise<string[]> {
  try {
    const r = await db.query(
      `select l.objid::bigint as key, l.pid, a.application_name as app, a.client_addr::text as addr, a.state, a.state_change as since, left(a.query, 60) as query
       from pg_locks l left join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.granted and l.objid::bigint = any($1::bigint[])`, [keys]);
    return r.rows.map((x: any) => `key ${x.key}, pid ${x.pid}, app "${x.app ?? '?'}", from ${x.addr ?? '?'}, ${x.state ?? '?'} since ${x.since?.toISOString?.() ?? '?'}, last query: ${x.query ?? '?'}`);
  } catch (e) { return [`could not read pg_locks: ${(e as Error).message}`]; }
}

/** Waits up to waitMs for the lock. Returns null if someone else kept it: the caller must then collect and publish nothing. */
export async function acquireLock(pool: any, { waitMs = 240_000, retryMs = 15_000, beatMs = 30_000 } = {}) {
  const c = await pool.connect();
  let lost: Error | null = null;
  c.on?.('error', (e: Error) => { lost = e; });
  const end = Date.now() + waitMs;
  for (;;) {
    await c.query('begin');
    await c.query("set local idle_in_transaction_session_timeout = '3min'"); // a runner that dies cannot keep the lock
    if ((await c.query('select pg_try_advisory_xact_lock($1) as ok', [LOCK_KEY])).rows[0].ok) break;
    await c.query('rollback');
    if (Date.now() >= end) { c.release(); return null; }
    console.log('[collector] another collector is mid-run, waiting');
    await new Promise((res) => setTimeout(res, retryMs));
  }
  const beat = setInterval(() => { c.query('select 1').catch((e: Error) => { lost = e; }); }, beatMs);
  return {
    async stillHeld() {
      if (lost) throw new Error(`lost the collector lock: ${lost.message}`);
      await c.query('select 1');
    },
    async release() {
      clearInterval(beat);
      try { await c.query('rollback'); c.release(); } catch { c.release(true); } // ending the connection also ends the lock
    },
  };
}
