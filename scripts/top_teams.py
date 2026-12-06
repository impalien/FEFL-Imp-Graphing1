#!/usr/bin/env python3
"""Stores what the top 100 and top 1000 Fantasy EFL managers have picked, and their ownership %.

  python scripts/top_teams.py probe --gw 17   try likely Fantasy EFL endpoints and print what answers
  python scripts/top_teams.py fetch --gw 17   read the leaderboard + each team -> data/top-teams/GW17.json
  python scripts/top_teams.py store --gw 17   work out ownership -> data/top-ownership.json

fetch needs two URL templates (set as repo variables / env, see the printed hint):
  FEFL_LB_URL    leaderboard page, with {page} in it            e.g. https://.../leaderboard?page={page}
  FEFL_TEAM_URL  one manager's team, with {entry} and {gw}      e.g. https://.../team/{entry}/{gw}
  FEFL_HEADERS   optional JSON of headers (cookie / token) if the pages need a login
Nothing here is shown on the site yet. data/top-ownership.json is the file the site will read when you say what to do with it.
"""
import json, os, sys, time, urllib.request, datetime as dt, collections

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TT = os.path.join(ROOT, 'data', 'top-teams')
OWN = os.path.join(ROOT, 'data', 'top-ownership.json')
BASE = 'https://fantasy.efl.com/json/fantasy/'
GUESS = ['leaderboard.json', 'leaderboards.json', 'leagues.json', 'overall.json', 'top.json', 'entries.json', 'teams.json', 'users.json', 'ranking.json', 'standings.json']
IDK = ('player_id', 'playerId', 'element', 'id')

def get(url, hdr=None, tries=3):
    h = {'User-Agent': 'fefl-graphing (personal project)', 'Accept': 'application/json'}
    h.update(hdr or {})
    for i in range(tries):
        try:
            return urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=30).read().decode('utf-8', 'replace')
        except Exception as e:
            if i == tries - 1: raise
            time.sleep(1.5 * 2 ** i)

def rows_of(d):
    if isinstance(d, list): return d
    for k in ('entries', 'results', 'leaderboard', 'rows', 'data', 'teams', 'users'):
        v = d.get(k) if isinstance(d, dict) else None
        if isinstance(v, list): return v
        if isinstance(v, dict):
            r = rows_of(v)
            if r: return r
    return []

def pick(o, keys):
    for k in keys:
        if isinstance(o, dict) and o.get(k) is not None: return o[k]

def team_of(d):
    """Return (player/club ids, captain id, vice id) from whatever shape the team JSON has."""
    ids, cap, vc = [], None, None
    def walk(x):
        nonlocal cap, vc
        if isinstance(x, list):
            for i in x: walk(i)
        elif isinstance(x, dict):
            pid = pick(x, IDK[:3]) if any(k in x for k in IDK[:3]) else None
            if pid is None and 'id' in x and len(x) <= 8: pid = x['id']
            if pid is not None and isinstance(pid, (int, str)):
                ids.append(int(pid))
                if x.get('is_captain') or x.get('captain') is True: cap = int(pid)
                if x.get('is_vice_captain') or x.get('vice_captain') is True or x.get('viceCaptain') is True: vc = int(pid)
            else:
                for v in x.values(): walk(v)
        elif isinstance(x, int):
            ids.append(x)
    for k in ('picks', 'squad', 'players', 'team', 'lineup', 'clubs'):
        if isinstance(d, dict) and k in d: walk(d[k])
    if isinstance(d, dict):
        cap = cap or pick(d, ('captain', 'captain_id', 'captainId')) if not isinstance(pick(d, ('captain',)), dict) else cap
        vc = vc or pick(d, ('vice_captain', 'vice_captain_id', 'viceCaptainId'))
    return list(dict.fromkeys(ids)), cap, vc

def probe(gw):
    for g in GUESS:
        try:
            t = get(BASE + g, tries=1); print('OK  ', BASE + g, len(t), 'bytes', t[:120].replace('\n', ' '))
        except Exception as e:
            print('NO  ', BASE + g, e)
    print('\nIf none answer, open the site on a computer, press F12 > Network, open the leaderboard and a top team, '
          'copy those two request URLs and set them as FEFL_LB_URL / FEFL_TEAM_URL (use {page}, {entry}, {gw}).')

def fetch(gw, top=1000):
    lb, tm = os.environ.get('FEFL_LB_URL'), os.environ.get('FEFL_TEAM_URL')
    if not lb or not tm: sys.exit('Set FEFL_LB_URL and FEFL_TEAM_URL first (run "probe" for help).')
    hdr = json.loads(os.environ.get('FEFL_HEADERS') or '{}')
    entries, page = [], 1
    while len(entries) < top and page <= 60:
        r = rows_of(json.loads(get(lb.format(page=page), hdr)))
        if not r: break
        for i, x in enumerate(r):
            e = pick(x, ('entry', 'entry_id', 'team_id', 'teamId', 'userId', 'id'))
            if e is not None: entries.append({'rank': pick(x, ('rank', 'position', 'overall_rank')) or len(entries) + 1, 'entry': e})
        page += 1; time.sleep(.4)
    entries = entries[:top]; out = []
    for x in entries:
        try:
            ids, c, v = team_of(json.loads(get(tm.format(entry=x['entry'], gw=gw), hdr)))
            if ids: out.append({'rank': x['rank'], 'entry': x['entry'], 'p': ids, 'c': c, 'vc': v})
        except Exception as e:
            print('skip', x['entry'], e)
        time.sleep(.4)
    os.makedirs(TT, exist_ok=True)
    json.dump({'gw': gw, 'fetched': dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds'), 'teams': out}, open(os.path.join(TT, 'GW%s.json' % gw), 'w'), separators=(',', ':'))
    print('stored %d teams for GW%s' % (len(out), gw))

def tier(teams, n):
    t = sorted(teams, key=lambda z: z.get('rank') or 1e9)[:n]; N = max(1, len(t))
    own, cap = collections.Counter(), collections.Counter()
    for z in t:
        own.update(set(z['p']))
        if z.get('c') is not None: cap[int(z['c'])] += 1
    return {'n': len(t), 'own': {str(k): round(v / N * 100, 1) for k, v in own.most_common()}, 'cap': {str(k): round(v / N * 100, 1) for k, v in cap.most_common()}}

def store(gw):
    d = json.load(open(os.path.join(TT, 'GW%s.json' % gw)))
    cur = json.load(open(OWN)) if os.path.exists(OWN) else {'history': {}}
    cur['history'] = cur.get('history', {})
    res = {'top100': tier(d['teams'], 100), 'top1000': tier(d['teams'], 1000)}
    cur.update({'updated': d['fetched'], 'gw': gw, **res}); cur['history'][str(gw)] = {k: v['own'] for k, v in res.items()}
    json.dump(cur, open(OWN, 'w'), separators=(',', ':')); print('top 100 from %d teams, top 1000 from %d teams' % (res['top100']['n'], res['top1000']['n']))

if __name__ == '__main__':
    a = sys.argv[1:]; gw = int(a[a.index('--gw') + 1]) if '--gw' in a else 0
    {'probe': probe, 'fetch': fetch, 'store': store}.get(a[0] if a else '', lambda g: sys.exit(__doc__))(gw)
