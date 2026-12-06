#!/usr/bin/env python3
"""Stores what the top 100 and top 1000 Fantasy EFL managers picked, and the ownership % of each player, club and captain.

  python scripts/top_teams.py probe --gw 17            check the two addresses answer from here (run this first)
  python scripts/top_teams.py fetch --gw 17 [--top 1000]   read the leaderboard + each manager's team -> data/top-teams/GW17.json
  python scripts/top_teams.py store --gw 17            work out ownership -> data/top-ownership.json
  python scripts/top_teams.py all --gw 17              fetch, then store

Addresses (used by default; override with FEFL_LB_URL / FEFL_TEAM_URL if the site changes):
  leaderboard  https://fantasy.efl.com/api/en/season/rankings/overall_leaderboard?limit=20&page=N
  team         https://fantasy.efl.com/api/en/season/other-user-team/{userId}/{gw}
If the site wants a login, put the browser's request headers (cookie / authorization) in FEFL_HEADERS as JSON (a GitHub secret).
Nothing here is shown on the site yet. data/top-ownership.json is what the site will read once you say what to do with it.
Player ids are the site's own player ids (the same ones as players.json); club ids are the same ones as squads.json.
"""
import json, os, sys, time, urllib.request, urllib.error, datetime as dt, collections

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TT = os.path.join(ROOT, 'data', 'top-teams')
OWN = os.path.join(ROOT, 'data', 'top-ownership.json')
LB = os.environ.get('FEFL_LB_URL') or 'https://fantasy.efl.com/api/en/season/rankings/overall_leaderboard?limit={limit}&page={page}'
TEAM = os.environ.get('FEFL_TEAM_URL') or 'https://fantasy.efl.com/api/en/season/other-user-team/{entry}/{gw}'
LIMIT = int(os.environ.get('FEFL_LB_LIMIT') or 20)
DELAY = float(os.environ.get('FEFL_DELAY') or 0.4)

def get(url, tries=4):
    h = {'User-Agent': 'Mozilla/5.0 (compatible; fefl-graphing personal project)', 'Accept': 'application/json', 'Accept-Language': 'en'}
    h.update(json.loads(os.environ.get('FEFL_HEADERS') or '{}'))
    for i in range(tries):
        try:
            return json.loads(urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=30).read().decode('utf-8', 'replace'))
        except urllib.error.HTTPError as e:
            if e.code in (400, 401, 403, 404) or i == tries - 1: raise
            time.sleep(2 * 2 ** i)  # 429 / 5xx: wait and try again
        except Exception:
            if i == tries - 1: raise
            time.sleep(2 * 2 ** i)

def rows(d):
    """The list of leaderboard rows, wherever the response keeps it (rows have userId and rank)."""
    if isinstance(d, list):
        if d and isinstance(d[0], dict) and 'userId' in d[0] and 'rank' in d[0]: return d
        for x in d:
            r = rows(x)
            if r: return r
    elif isinstance(d, dict):
        for v in d.values():
            r = rows(v)
            if r: return r
    return []

def team_of(d):
    t = ((d or {}).get('success') or d or {}).get('team') or {}
    lu = t.get('lineup') or {}
    pl = [i for v in (lu.get('players') or {}).values() for i in (v or [])]
    out = {'p': pl, 'cl': lu.get('squads') or [], 'c': t.get('captainId'), 'vc': t.get('viceCaptainId')}
    if t.get('maxCaptainEnabled'): out['mc'] = 1
    if t.get('oneClubEnabled'): out['oc'] = 1
    return out

def probe(gw, top=0):
    try:
        r = rows(get(LB.format(limit=LIMIT, page=1)))
    except urllib.error.HTTPError as e:
        print('Leaderboard: HTTP %s %s.%s' % (e.code, e.reason, ' The site wants a login: set FEFL_HEADERS (see the top of this file).' if e.code in (401, 403) else '')); return
    except Exception as e:
        print('Leaderboard failed:', e); return
    if not r: print('Leaderboard answered, but no rows with userId and rank were found.'); return
    print('Leaderboard OK: %d rows on page 1 (first is rank %s, userId %s)' % (len(r), r[0]['rank'], r[0]['userId']))
    try:
        t = team_of(get(TEAM.format(entry=r[0]['userId'], gw=gw)))
        print('Team OK: %d players, clubs %s, captain %s' % (len(t['p']), t['cl'], t['c']) if t['p'] else 'Team answered but no players found (is GW%s open yet?)' % gw)
    except urllib.error.HTTPError as e:
        print('Team: HTTP %s %s.%s' % (e.code, e.reason, ' The site wants a login: set FEFL_HEADERS.' if e.code in (401, 403) else ''))
    except Exception as e:
        print('Team failed:', e)

def fetch(gw, top=1000):
    lb, page, seen = [], 1, set()
    while len(lb) < top and page <= top // max(1, LIMIT) + 5:
        r = rows(get(LB.format(limit=LIMIT, page=page)))
        new = [x for x in r if x['userId'] not in seen]
        if not new: break
        for x in new: seen.add(x['userId']); lb.append({'rank': x['rank'], 'entry': x['userId']})
        page += 1; time.sleep(DELAY)
    lb = sorted(lb, key=lambda z: z['rank'])[:top]
    print('leaderboard: %d managers' % len(lb))
    out, bad = [], 0
    for n, x in enumerate(lb, 1):
        try:
            t = team_of(get(TEAM.format(entry=x['entry'], gw=gw)))
            if t['p']: out.append({'rank': x['rank'], 'entry': x['entry'], **t}); bad = 0
            else: bad += 1
        except Exception as e:
            bad += 1; print('skip', x['entry'], e)
        if bad >= 25: print('25 failures in a row, stopping (blocked, or GW%s teams are not visible yet).' % gw); break
        if n % 100 == 0: print('  %d / %d teams' % (n, len(lb)))
        time.sleep(DELAY)
    if not out: sys.exit('No teams were read, nothing saved.')
    os.makedirs(TT, exist_ok=True)
    json.dump({'gw': gw, 'fetched': dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds'), 'teams': out}, open(os.path.join(TT, 'GW%s.json' % gw), 'w'), separators=(',', ':'))
    print('stored %d teams for GW%s' % (len(out), gw))

def tier(teams, n):
    t = sorted(teams, key=lambda z: z.get('rank') or 1e9)[:n]; N = max(1, len(t))
    own, clubs, cap = collections.Counter(), collections.Counter(), collections.Counter()
    for z in t:
        own.update(set(z['p'])); clubs.update(set(z.get('cl') or []))
        if z.get('c') is not None: cap[z['c']] += 1
    pc = lambda c: {str(k): round(v / N * 100, 1) for k, v in c.most_common()}
    return {'n': len(t), 'own': pc(own), 'clubs': pc(clubs), 'cap': pc(cap)}

def store(gw):
    d = json.load(open(os.path.join(TT, 'GW%s.json' % gw)))
    cur = json.load(open(OWN)) if os.path.exists(OWN) else {}
    hist = cur.get('history', {})
    res = {'top100': tier(d['teams'], 100), 'top1000': tier(d['teams'], 1000)}
    hist[str(gw)] = {k: {'own': v['own'], 'clubs': v['clubs']} for k, v in res.items()}
    json.dump({'updated': d['fetched'], 'gw': gw, **res, 'history': hist}, open(OWN, 'w'), separators=(',', ':'))
    print('top 100 from %d teams, top 1000 from %d teams' % (res['top100']['n'], res['top1000']['n']))

if __name__ == '__main__':
    a = sys.argv[1:]; mode = a[0] if a else ''
    arg = lambda k, dflt: int(a[a.index(k) + 1]) if k in a else dflt
    gw, top = arg('--gw', 0), arg('--top', 1000)
    if mode == 'probe': probe(gw)
    elif mode == 'fetch': fetch(gw, top)
    elif mode == 'store': store(gw)
    elif mode == 'all': fetch(gw, top); store(gw)
    else: sys.exit(__doc__)
