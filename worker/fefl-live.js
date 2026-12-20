/**
 * FEFL Graphing live Worker (Cloudflare, free plan).  Replaces the old fefl-live Worker.
 *
 *   GET  /live                 the small LIVE PATCH (scores, events, live points, per-game lines), refreshed every few seconds by the live loop
 *   GET  /fefl-stats.json      the big season export (as before)
 *   GET  /status               a page for you: is the loop alive, what was sent, who was told, what failed (open it on your phone)
 *   GET  /health               the same as JSON
 *   PUT  /publish?kind=...     (key needed) live | state | sched | snap | stats | diag
 *   GET  /state /snap /sched   (key needed) what the loops saved
 *   POST /lease                (key needed) only one live loop may notify at a time
 *   cron (every minute)        the WATCHDOG: starts the live loop / the collector on GitHub when a match window is open and they have gone quiet
 *
 * Needs (all free): a D1 database bound as DB, a KV namespace bound as KV, secrets PUBLISH_KEY and GH_TOKEN, a cron trigger "* * * * *".
 * Nothing here parses the big export: it is stored and served as plain text, so the 10 ms free CPU limit is never an issue.
 */
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, PUT, POST, OPTIONS', 'access-control-allow-headers': '*', 'access-control-expose-headers': 'x-hb, x-live-t, x-seq, x-gen' };
const J = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
const MAX = { live: 800e3, state: 2e6, sched: 50e3, snap: 2e6, stats: 8e6, diag: 200e3 };
const KV_DAILY_BUDGET = 900;   // the free plan allows 1000 KV writes a day: keep a safety margin
let ready = null;

async function init(env) {
  if (!ready) ready = env.DB.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT, t INTEGER, x TEXT)').run().catch(e => { ready = null; throw e; });
  return ready;
}
const rowGet = (env, k) => env.DB.prepare('SELECT v,t,x FROM kv WHERE k=?').bind(k).first();
const rowPut = (env, k, v, t = Date.now(), x = '') => env.DB.prepare('INSERT INTO kv(k,v,t,x) VALUES(?,?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,t=excluded.t,x=excluded.x').bind(k, v, t, x).run();
const same = (a, b) => { a = String(a || ''); b = String(b || ''); if (a.length !== b.length || !a) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const authed = (req, env) => same(req.headers.get('x-key'), env.PUBLISH_KEY);

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), path = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      if (!env.DB) return J({ error: 'The D1 database is not connected to this Worker yet (Settings > Bindings > D1, name DB). See LIVE-SETUP.md.' }, 503);
      await init(env);
      if (path === '/live' && req.method === 'GET') return live(req, env, ctx);
      if ((path === '/fefl-stats.json' || path === '/stats') && req.method === 'GET') return stats(env);
      if (path === '/status') return statusPage(env);
      if (path === '/health') return J(await health(env));
      if (path === '/diag') return diagOut(env);
      if (path === '/publish' && req.method === 'PUT') return authed(req, env) ? publish(req, env, url) : J({ error: 'bad key' }, 401);
      if (path === '/lease' && req.method === 'POST') return authed(req, env) ? leaseOp(env, url) : J({ error: 'bad key' }, 401);
      if (['/state', '/snap', '/sched'].includes(path) && req.method === 'GET') {
        if (!authed(req, env)) return J({ error: 'bad key' }, 401);
        const r = await rowGet(env, path.slice(1)); return new Response(r ? r.v : 'null', { headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' } });
      }
      if (path === '/') return Response.redirect(new URL('/status', url).toString(), 302);
      return J({ error: 'not found' }, 404);
    } catch (e) { return J({ error: String((e && e.message) || e) }, 500); }
  },
  async scheduled(ev, env, ctx) { try { await init(env); await watchdog(env); } catch (e) { console.log('watchdog failed: ' + e.message); } },
};

// ------------------------------------------------------------------ reading
async function live(req, env, ctx) {
  const cache = caches.default, ck = new Request(new URL('/live', req.url).toString());
  const hit = await cache.match(ck); if (hit) return withCors(hit, req);
  const r = await rowGet(env, 'live'); const hb = await rowGet(env, 'hb:loop');
  if (!r) return J({ v: 2, none: true }, 200, { 'cache-control': 'public, max-age=5' });
  const headers = { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=3', etag: `"${r.x}"`, 'x-live-t': String(r.t), 'x-seq': r.x.split('-')[0], 'x-hb': String(hb ? hb.t : 0) };
  const res = new Response(r.v, { headers });
  ctx.waitUntil(cache.put(ck, res.clone()));
  return withCors(res, req);
}
function withCors(res, req) {
  if (req.headers.get('if-none-match') && req.headers.get('if-none-match') === res.headers.get('etag')) return new Response(null, { status: 304, headers: { ...CORS, etag: res.headers.get('etag') } });
  const h = new Headers(res.headers); for (const k in CORS) h.set(k, CORS[k]); return new Response(res.body, { status: res.status, headers: h });
}
async function stats(env) {
  if (!env.KV) return J({ error: 'KV namespace not bound (Settings > Bindings > KV namespace, name KV)' }, 503);
  const body = await env.KV.get('stats', { type: 'stream' }); const meta = await rowGet(env, 'stats:meta');
  if (!body) return J({ error: 'no stats published yet' }, 404);
  return new Response(body, { headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-gen': meta ? meta.x : '' } });
}

// ------------------------------------------------------------------ writing
async function publish(req, env, url) {
  const kind = url.searchParams.get('kind') || '', now = Date.now();
  if (!MAX[kind] && kind !== 'hb') return J({ error: 'unknown kind' }, 400);
  if (kind === 'hb') { await rowPut(env, 'hb:loop', '', now, url.searchParams.get('run') || ''); return J({ ok: true }); }
  const body = await req.text();
  if (body.length > MAX[kind]) return J({ error: 'too big' }, 413);
  if (kind === 'stats') {
    await rowPut(env, 'hb:stats', '', now, url.searchParams.get('run') || '');
    if (!env.KV) return J({ error: 'KV namespace not bound' }, 503);
    const gen = ((body.slice(0, 600).match(/"generatedAt":"([^"]+)"/) || [])[1]) || '';
    const prev = await rowGet(env, 'stats:meta');
    if (prev && prev.x && gen && prev.x >= gen) return J({ ok: true, skipped: 'not newer' }, 202);
    if (prev && now - prev.t < 25e3) return J({ ok: true, skipped: 'too soon' }, 202);
    const day = 'kvw:' + new Date(now).toISOString().slice(0, 10), c = await rowGet(env, day), n = c ? +c.v : 0;
    if (n >= KV_DAILY_BUDGET) return J({ error: 'daily KV write budget used up' }, 429);
    await env.KV.put('stats', body); await rowPut(env, 'stats:meta', String(body.length), now, gen); await rowPut(env, day, String(n + 1), now);
    return J({ ok: true, writes: n + 1 });
  }
  if (kind === 'live') {
    let j; try { j = JSON.parse(body); } catch { return J({ error: 'not json' }, 400); }
    if (!j || j.v !== 2 || typeof j.t !== 'number' || !j.fx) return J({ error: 'not a live patch' }, 400);
    const old = await rowGet(env, 'live');
    if (old && +j.t < old.t) return J({ ok: true, skipped: 'older than what is stored' }, 202);   // data from an older read can never overwrite newer data
    await rowPut(env, 'live', body, +j.t, `${j.seq || 0}-${j.t}`);
    await rowPut(env, 'hb:loop', '', now, url.searchParams.get('run') || '');
    return J({ ok: true });
  }
  if (kind === 'diag' || kind === 'state') await rowPut(env, 'hb:loop', '', now, url.searchParams.get('run') || '');
  await rowPut(env, kind, body, now);
  return J({ ok: true });
}
async function leaseOp(env, url) {
  const id = url.searchParams.get('id') || '', ttl = Math.min(120, +url.searchParams.get('ttl') || 45) * 1e3, now = Date.now();
  if (!id) return J({ error: 'id needed' }, 400);
  if (url.searchParams.get('release')) { await env.DB.prepare("UPDATE kv SET t=0 WHERE k='lease' AND x=?").bind(id).run(); return J({ own: false, released: true }); }
  const r = await env.DB.prepare("INSERT INTO kv(k,v,t,x) VALUES('lease','',?,?) ON CONFLICT(k) DO UPDATE SET t=excluded.t,x=excluded.x WHERE kv.x=excluded.x OR kv.t<?").bind(now + ttl, id, now).run();
  if (r.meta && r.meta.changes > 0) return J({ own: true });
  const cur = await rowGet(env, 'lease'); return J({ own: false, by: cur ? cur.x : '', exp: cur ? cur.t : 0 });
}

// ------------------------------------------------------------------ watchdog (cron, every minute)
const OWNER_REPO = env => env.GH_REPO || 'impalien/FEFL-Imp-Graphing1';
async function dispatch(env, workflow, why) {
  if (!env.GH_TOKEN) { await rowPut(env, 'disp:' + workflow, why + ' -> GH_TOKEN secret missing', Date.now(), 'nokey'); return false; }
  try {
    const r = await fetch(`https://api.github.com/repos/${OWNER_REPO(env)}/actions/workflows/${workflow}/dispatches`, { method: 'POST', headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'fefl-live-worker', 'content-type': 'application/json' }, body: JSON.stringify({ ref: env.GH_REF || 'main' }) });
    await rowPut(env, 'disp:' + workflow, why + ' -> HTTP ' + r.status, Date.now(), String(r.status));
    return r.ok;
  } catch (e) { await rowPut(env, 'disp:' + workflow, why + ' -> ' + e.message, Date.now(), 'err'); return false; }
}
export async function watchdog(env) {
  const now = Date.now(), HOUR = 3600e3;
  const get = async k => { const r = await rowGet(env, k); return r || { v: '', t: 0, x: '' }; };
  const sched = JSON.parse((await get('sched')).v || '[]'), schedAt = (await get('sched')).t;
  const hbLoop = (await get('hb:loop')).t, hbStats = (await get('hb:stats')).t;
  const dLoop = (await get('disp:' + (env.LOOP_WORKFLOW || 'fefl-live-loop.yml'))).t, dColl = (await get('disp:' + (env.COLLECT_WORKFLOW || 'fefl-collect.yml'))).t;
  const inWin = sched.some(k => now >= k - 40 * 60e3 && now <= k + 3.5 * HOUR);
  const loopWf = env.LOOP_WORKFLOW || 'fefl-live-loop.yml', collWf = env.COLLECT_WORKFLOW || 'fefl-collect.yml';
  if (inWin) {
    if (now - hbLoop > 75e3 && now - dLoop > 150e3) await dispatch(env, loopWf, 'match window, loop silent for ' + Math.round((now - hbLoop) / 1e3) + ' s');
    if (now - hbStats > 5 * 60e3 && now - dColl > 6 * 60e3) await dispatch(env, collWf, 'match window, big export ' + Math.round((now - hbStats) / 6e4) + ' min old');
  } else {
    if (now - hbStats > 55 * 60e3 && now - dColl > 50 * 60e3) await dispatch(env, collWf, 'quiet hour, refresh');
    if ((!sched.length || now - schedAt > 3 * HOUR) && now - dLoop > HOUR) await dispatch(env, loopWf, 'schedule unknown or older than 3 h');
  }
}

// ------------------------------------------------------------------ for you
async function health(env) {
  const now = Date.now(), g = async k => (await rowGet(env, k)) || { v: '', t: 0, x: '' };
  const live = await g('live'), hb = await g('hb:loop'), st = await g('hb:stats'), sm = await g('stats:meta'), sched = await g('sched'), lease = await g('lease');
  const ks = JSON.parse(sched.v || '[]'), next = ks.find(k => k > now) || null;
  return { now, live: { ageSec: live.t ? Math.round((now - live.t) / 1e3) : null, seq: live.x.split('-')[0] }, loop: { ageSec: hb.t ? Math.round((now - hb.t) / 1e3) : null, run: hb.x, lease: lease.t > now ? lease.x : null }, collector: { ageSec: st.t ? Math.round((now - st.t) / 1e3) : null, run: st.x }, stats: { generatedAt: sm.x || null, bytes: +sm.v || 0 }, nextKickoff: next ? new Date(next).toISOString() : null, matchWindowOpen: ks.some(k => now >= k - 40 * 60e3 && now <= k + 3.5 * 3600e3), dispatches: { loop: (await g('disp:fefl-live-loop.yml')).v, collector: (await g('disp:fefl-collect.yml')).v } };
}
async function diagOut(env) { const d = await rowGet(env, 'diag'); return new Response(d ? d.v : '{}', { headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' } }); }
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
async function statusPage(env) {
  const h = await health(env), dg = JSON.parse(((await rowGet(env, 'diag')) || { v: '{}' }).v || '{}'), ago = s => s == null ? 'never' : s < 90 ? s + ' s ago' : Math.round(s / 60) + ' min ago';
  const ok = (cond, txt) => `<b style="color:${cond ? '#3ddc84' : '#ff6b6b'}">${cond ? 'OK' : 'CHECK'}</b> ${txt}`;
  const rows = [
    ok(!h.matchWindowOpen || (h.loop.ageSec != null && h.loop.ageSec < 90), `Live loop: last heard ${ago(h.loop.ageSec)} (${esc(h.loop.run || '-')})`),
    ok(h.live.ageSec != null && (!h.matchWindowOpen || h.live.ageSec < 120), `Live data: ${ago(h.live.ageSec)}, change number ${esc(h.live.seq)}`),
    ok(!h.matchWindowOpen || (h.collector.ageSec != null && h.collector.ageSec < 400), `Big export: ${ago(h.collector.ageSec)}, built ${esc(h.stats.generatedAt || '-')}`),
    `Match window: ${h.matchWindowOpen ? 'OPEN' : 'closed'}; next kick-off ${esc(h.nextKickoff || 'unknown')}`,
    `Last start requests: loop ${esc(h.dispatches.loop || '-')}; collector ${esc(h.dispatches.collector || '-')}`,
    `ESPN second opinion: ${dg.espn ? esc(dg.espn.note) + (dg.espn.race && dg.espn.race.n ? `; goals timed so far: ${dg.espn.race.n} (ESPN first ${dg.espn.race.espnFirst}, Fantasy EFL first ${dg.espn.race.feflFirst}, middle lead ${dg.espn.race.medianEspnLeadSec} s)` : '; no goals timed yet') + (dg.espn.lead ? ' <b>early bells ON</b>' : ' (early bells off)') : 'not running yet'}`,
    `Phase ${esc(dg.phase || '-')}, ${esc(dg.devices || 0)} device(s) on the alert list${dg.alertListError ? ' <b style="color:#ff6b6b">(alert list problem: ' + esc(dg.alertListError) + ')</b>' : ''}; OneSignal accepted ${esc(dg.onesignal ? dg.onesignal.sent : 0)}, nobody-to-tell ${esc(dg.onesignal ? dg.onesignal.none : 0)}, failed ${esc(dg.onesignal ? dg.onesignal.fail : 0)}`,
  ];
  const sent = (dg.sent || []).slice(0, 25).map(s => `<tr><td>${new Date(s.t).toISOString().slice(11, 19)}</td><td>${esc(s.head)}<br><small>${esc(s.text)}</small></td><td>${s.devices}</td><td>${s.accepted ? 'sent' : s.err ? 'FAILED' : '-'}</td><td>${Math.round((s.lag || 0) / 1e3)} s</td></tr>`).join('');
  const html = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta http-equiv=refresh content=10><title>FEFL live status</title><style>body{font:15px system-ui;background:#0f1b17;color:#e8f0ec;margin:0;padding:14px}h1{font-size:19px}p{margin:6px 0;line-height:1.4}table{width:100%;border-collapse:collapse;margin-top:8px}td{border-top:1px solid #243b33;padding:5px 4px;vertical-align:top}small{color:#9bb5aa}</style><h1>FEFL Graphing live status</h1>${rows.map(r => `<p>${r}</p>`).join('')}<h1>Last messages</h1><table><tr><td>Time</td><td>Message</td><td>Devices</td><td></td><td>Delay</td></tr>${sent || '<tr><td colspan=5>none yet</td></tr>'}</table><h1>Recent loop log</h1><pre style="white-space:pre-wrap;font-size:12px;color:#9bb5aa">${esc((dg.log || []).slice(-25).join('\n'))}</pre>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}
