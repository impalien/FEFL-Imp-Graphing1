#!/usr/bin/env python3
"""Data vault: stores everything useful from Fantasy EFL in the repo's `vault` branch.
  python scripts/vault.py [auto|probe|discover|archive|elite]
Secret FEFL_COOKIE (your own logged-in cookie) is only used for the leaderboard and manager teams."""
import collections, datetime as dt, gzip, hashlib, json, os, re, sys, time, urllib.parse, urllib.request, urllib.error

BASE = os.environ.get('FEFL_BASE', 'https://fantasy.efl.com').rstrip('/')
OUT = os.environ.get('VAULT_DIR', 'vault')
DELAY = float(os.environ.get('FEFL_DELAY', '0.4'))
TOP = int(os.environ.get('FEFL_TOP', '1000'))
LB = BASE + '/api/en/season/rankings/overall_leaderboard?limit=20&page={}'
TEAM = BASE + '/api/en/season/other-user-team/{}/{}'
STATIC = ['json/fantasy/players.json', 'json/fantasy/squads.json', 'json/fantasy/rounds.json']
UNSAFE = re.compile(r'logout|delete|remove|leave|join|create|update|save|transfer|register|reset|auth|login|password|purchase|user|account|profile', re.I)
PRIVATE = re.compile(r'name|mail|user|token|session|avatar|phone|birth|postcode|address', re.I)
NOW = dt.datetime.now(dt.timezone.utc)

def get(url, login=False, raw=False, tries=4):
    h = {'User-Agent': 'fefl-graphing (personal project)', 'Accept': 'application/json, text/html, */*'}
    if login and os.environ.get('FEFL_COOKIE'): h['Cookie'] = os.environ['FEFL_COOKIE'].strip()
    for i in range(tries):
        try:
            body = urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=40).read().decode('utf-8', 'replace')
            if raw: return body
            try: return json.loads(body)
            except ValueError:
                head = body.strip()[:80].replace('\n', ' ')
                why = 'a login page' if login and not os.environ.get('FEFL_COOKIE') else 'a login page or a block page'
                raise RuntimeError('Login needed: %s returned %s, not data (starts with: %r). Refresh the FEFL_COOKIE secret, or the site is blocking automated requests.' % (url, why, head))
        except urllib.error.HTTPError as e:
            if e.code < 500 and e.code != 429 or i == tries - 1: raise
        except Exception:
            if i == tries - 1: raise
        time.sleep(2 * 2 ** i)

def path(*p):
    f = os.path.join(OUT, *p); os.makedirs(os.path.dirname(f), exist_ok=True); return f
def load(f, d):
    try:
        with (gzip.open if f.endswith('.gz') else open)(os.path.join(OUT, f), 'rt') as x: return json.load(x)
    except (OSError, ValueError): return d
def save(f, v):
    with (gzip.open if f.endswith('.gz') else open)(path(f), 'wt') as x: json.dump(v, x, separators=(',', ':'))
def scrub(v):
    if isinstance(v, dict): return {k: scrub(x) for k, x in v.items() if not PRIVATE.search(k)}
    return [scrub(x) for x in v] if isinstance(v, list) else v

def discover():
    """Read the official site's own code and list every data address it mentions."""
    host = urllib.parse.urlparse(BASE).netloc
    todo, seen, found = [BASE + '/'], set(), set()
    while todo and len(seen) < 150:
        url = todo.pop(0)
        if url in seen: continue
        seen.add(url)
        try: text = get(url, raw=True, tries=2)
        except Exception: continue
        found.update(re.findall(r'["\'`]/?((?:json|api|season)/[A-Za-z0-9_\-./${}:?=&]{3,120})', text))
        for j in re.findall(r'["\'`(=]([A-Za-z0-9_\-./:]+\.js)\b', text):
            full = urllib.parse.urljoin(url, j if j.startswith(('/', 'http', '.')) else '/' + j)
            if urllib.parse.urlparse(full).netloc == host: todo.append(full)
    report = {}
    for p in sorted(found):
        if re.search(r'[${}]|/:', p): report[p] = 'needs an id'; continue
        if UNSAFE.search(p): report[p] = 'skipped (account or action address)'; continue
        url = BASE + '/' + ('api/en/' + p if p.startswith('season/') else p)
        try:
            data = get(url, tries=1)
            report[p] = 'open'
            name = re.sub(r'[^A-Za-z0-9]+', '_', p)
            f = 'raw/extra/%s/%s.json.gz' % (name, NOW.date())
            if p not in STATIC: save(f, data if p.endswith('.json') else scrub(data))
        except urllib.error.HTTPError as e: report[p] = 'HTTP %s' % e.code
        except Exception: report[p] = 'not data'
        time.sleep(DELAY)
    save('discovery.json', {'checked': NOW.isoformat(), 'files_read': len(seen), 'addresses': report})
    print('discovery: %d addresses, %d open' % (len(report), sum(v == 'open' for v in report.values())))
    for p, v in report.items(): print('  %-60s %s' % (p, v))

def archive():
    """Daily full copy of the game files, a copy at each deadline, and every ownership / status change."""
    d = {}
    for p in STATIC:
        k = p.split('/')[-1][:-5]; d[k] = get(BASE + '/' + p)
        if len(d[k]) < 1: raise SystemExit(k + ' came back empty')
    locked = [r for r in d['rounds'] if dt.datetime.fromisoformat(r['lockoutDate'].replace('Z', '+00:00')) <= NOW]
    cur = max(locked, key=lambda r: r['roundNumber']) if locked else None
    gw = cur['roundNumber'] if cur else 0
    for k, v in d.items():
        for f in ['raw/%s/%s.json.gz' % (k, NOW.date())] + (['raw/%s/GW%d-deadline.json.gz' % (k, gw)] if gw else []):
            if not os.path.exists(os.path.join(OUT, f)): save(f, v)
    last = load('ownership/last.json', {})
    now = {'p': {str(x['id']): x.get('percentSelected') for x in d['players']},
           'c': {str(x['id']): x.get('percentSelected') for x in d['squads']},
           's': {str(x['id']): x.get('status') for x in d['players']}}
    diff = {k: {i: v for i, v in m.items() if last.get(k, {}).get(i) != v} for k, m in now.items()}
    if any(diff.values()):
        with open(path('ownership/GW%d.jsonl' % (gw + 1)), 'a') as f:  # changes made before the NEXT deadline
            f.write(json.dumps({'t': NOW.isoformat(timespec='minutes'), **diff}, separators=(',', ':')) + '\n')
        save('ownership/last.json', now)
    return d, gw

def rows(v):
    if isinstance(v, list) and v and isinstance(v[0], dict) and 'userId' in v[0]: return v
    for x in (v.values() if isinstance(v, dict) else v if isinstance(v, list) else []):
        r = rows(x)
        if r: return r
    return []

def team_of(d):
    t = ((d or {}).get('success') or d or {}).get('team') or {}
    lu = t.get('lineup') or {}; pos = lu.get('players') or {}
    return {'p': [i for v in pos.values() for i in (v or [])], 'cl': lu.get('squads') or [],
            'c': t.get('captainId'), 'vc': t.get('viceCaptainId'),
            'f': '-'.join(str(len(v or [])) for v in pos.values()),
            'mc': bool(t.get('maxCaptainEnabled')), 'oc': bool(t.get('oneClubEnabled')), 'raw': scrub(t)}

def summarise(teams, n):
    t = sorted(teams, key=lambda z: z['rank'])[:n]; N = len(t) or 1
    c = collections.defaultdict(collections.Counter)
    for z in t:
        c['own'].update(set(z['p'])); c['clubs'].update(set(z['cl'])); c['cap'][z['c']] += 1; c['vice'][z['vc']] += 1
        c['formation'][z['f']] += 1; c['chips'].update([k for k in ('mc', 'oc') if z[k]])
    return {'n': len(t), **{k: {str(i): round(v * 100 / N, 1) for i, v in c[k].most_common()} for k in ('own', 'clubs', 'cap', 'vice', 'formation', 'chips')}}

def elite(d, gw):
    if not gw: return print('elite: no deadline has passed yet')
    f = 'elite/GW%d.json' % gw
    if load(f, {}).get('complete'): return print('elite: GW%d already stored' % gw)
    board, seen = [], set()
    for page in range(1, TOP + 2):
        new = [x for x in rows(get(LB.format(page), login=True)) if x['userId'] not in seen]
        if not new: break
        for x in new: seen.add(x['userId']); board.append(x)
        if len(board) >= TOP: break
        time.sleep(DELAY)
    if not board: raise RuntimeError('leaderboard answered but listed no managers')
    teams, bad = [], 0
    for n, x in enumerate(board[:TOP], 1):
        try:
            t = team_of(get(TEAM.format(x['userId'], gw), login=True))
            if not t['p']: raise ValueError('empty team')
            teams.append({'m': hashlib.sha256(str(x['userId']).encode()).hexdigest()[:12], 'rank': x.get('rank', n), 'board': scrub(x), **t}); bad = 0
        except Exception as e:
            bad += 1; print('skip manager %d: %s' % (n, e))
            if bad >= 25: break
        time.sleep(DELAY)
    if not teams: raise RuntimeError('no manager teams could be read for GW%d' % gw)
    save('elite/GW%d-teams.json.gz' % gw, teams)
    prev = {z['m']: set(z['p']) for z in load('elite/GW%d-teams.json.gz' % (gw - 1), [])}
    moved_in, moved_out = collections.Counter(), collections.Counter()
    for z in teams:
        if z['m'] in prev: moved_in.update(set(z['p']) - prev[z['m']]); moved_out.update(prev[z['m']] - set(z['p']))
    top100, top1000 = summarise(teams, 100), summarise(teams, 1000)
    squad = {s['id']: s.get('name') for s in d['squads']}
    table = sorted(({'id': p['id'], 'name': p.get('displayName'), 'club': squad.get(p['squadId']), 'pos': p.get('position'),
                     'all': p.get('percentSelected') or 0, 'top100': top100['own'].get(str(p['id']), 0), 'top1000': top1000['own'].get(str(p['id']), 0),
                     'cap100': top100['cap'].get(str(p['id']), 0), 'cap1000': top1000['cap'].get(str(p['id']), 0)}
                    for p in d['players'] if str(p['id']) in top1000['own']), key=lambda r: -r['top1000'])
    for r in table:
        r['gap'] = round(r['top1000'] - r['all'], 1); r['eo100'] = round(r['top100'] + r['cap100'], 1); r['eo1000'] = round(r['top1000'] + r['cap1000'], 1)
    res = {'gw': gw, 'fetched': NOW.isoformat(), 'complete': len(teams) >= 0.95 * min(TOP, len(board)), 'top100': top100, 'top1000': top1000,
           'players': table, 'in': dict(moved_in.most_common(30)), 'out': dict(moved_out.most_common(30))}
    save(f, res); save('elite/latest.json', res)
    msg = 'GW%d: %d teams stored\n\n| Player | Top 100 | Top 1000 | Everyone |\n|---|---|---|---|\n' % (gw, len(teams))
    msg += ''.join('| %s | %s%% | %s%% | %s%% |\n' % (r['name'], r['top100'], r['top1000'], r['all']) for r in table[:20])
    print(msg)
    if os.environ.get('GITHUB_STEP_SUMMARY'): open(os.environ['GITHUB_STEP_SUMMARY'], 'a').write(msg)

def probe(gw):
    try:
        r = rows(get(LB.format(1), login=True))
        print('Leaderboard: OK, %d rows' % len(r) if r else 'Leaderboard: answered, but no managers in it')
        if r:
            t = team_of(get(TEAM.format(r[0]['userId'], gw), login=True))
            print('Manager team: OK, %d players' % len(t['p']) if t['p'] else 'Manager team: answered but empty')
    except urllib.error.HTTPError as e:
        print('HTTP %s. %s' % (e.code, 'Login needed: add or refresh the FEFL_COOKIE secret.' if e.code in (401, 403) else e.reason)); sys.exit(1)

def main(mode):
    if mode == 'discover': return discover()
    try: d, gw = archive()
    except Exception as e:
        print('::error::Could not read the game files: %s' % e); sys.exit(1)
    if mode == 'probe': return probe(gw)
    if mode == 'auto' and load('discovery.json', {}).get('checked', '')[:10] != str(NOW.date()):
        try: discover()
        except Exception as e: print('::warning::discovery failed: %s' % e)
    if mode in ('auto', 'elite'):
        try: elite(d, gw)
        except Exception as e:
            st = load('status.json', {}); first = st.get('alerted') != gw
            why = 'Login needed: add or refresh the FEFL_COOKIE secret.' if getattr(e, 'code', 0) in (401, 403) else str(e)
            save('status.json', {'alerted': gw, 'error': why, 'at': NOW.isoformat()})
            print('::error::Top 1000 for GW%d: %s' % (gw, why))
            if first or mode == 'elite': sys.exit(1)   # one red run (and email) per gameweek, not one an hour

if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else 'auto')
