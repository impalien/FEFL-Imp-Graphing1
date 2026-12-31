"""Who takes penalties, corners and free kicks, read from ESPN's free match commentary. Writes data/set-pieces.json."""
import json, re, sys, time, unicodedata, datetime as dt, urllib.request, os

API = 'https://site.api.espn.com/apis/site/v2/sports/soccer/'
OUT = 'data/set-pieces.json'
START = dt.date(2026, 7, 31)
# Commentary never records long throws: add them here as ('Player Name', 'Club Name')
LONG_THROWS = []
DROP = {'afc', 'fc', 'the', 'town', 'city', 'united', 'utd', 'athletic', 'rovers', 'wanderers', 'albion', 'county', 'and'}

def get(url):
    for i in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'fefl-graphing'}), timeout=30) as r:
                return json.load(r)
        except Exception as e:
            err = e
            time.sleep(2 * (i + 1))
    print('could not read', url, err)

def norm(s):
    s = unicodedata.normalize('NFD', s or '').encode('ascii', 'ignore').decode().lower()
    return ' '.join(re.sub(r'[^a-z ]', ' ', s.replace('&', ' and ')).split())

def core(s):
    return ' '.join(w for w in norm(s).split() if w not in DROP) or norm(s)

def parse(text):
    """-> list of (team, player, kind)"""
    m = re.search(r'\(([^()]+)\)', text)
    if not m:
        return []
    team = m.group(1)
    shooter = re.split(r'[.!]\s+', text[:m.start()].strip())[-1].replace('Bad penalty by ', '').strip()
    out = []
    low = text.lower()
    if 'converts the penalty' in low or low.startswith(('penalty missed', 'penalty saved')):
        out.append((team, shooter, 'P'))
    elif re.search(r'from a (direct )?free kick', low):
        out.append((team, shooter, 'F'))
    a = re.search(r'Assisted by (.+?) with a cross following (a corner|a set piece)', text)
    if a:
        out.append((team, a.group(1), 'C' if a.group(2) == 'a corner' else 'S'))
    return out

def club_id(team, clubs):
    t = core(team)
    hit = [c for c in clubs if norm(team) in (norm(c['name']), norm(c['short']))] or [c for c in clubs if t in (core(c['name']), core(c['short']))]
    if len(hit) != 1:
        hit = [c for c in clubs if len(t) > 4 and (t in core(c['name']) or core(c['name']) in t)]
    return hit[0]['id'] if len(hit) == 1 else None

def player_id(name, cid, players):
    e = norm(name).split()
    hit = []
    for p in players:
        if p['c'] != cid or p.get('z') or not e:
            continue
        m = re.match(r'^(\w)\.\s*(.+)$', p['n'])
        ini, rest = (norm(m[1]), norm(m[2])) if m else (None, norm(p['n']))
        r = rest.split()
        if r and e[-len(r):] == r and (ini is None or e[0].startswith(ini)):
            hit.append(p)
    return str(hit[0]['id']) if len(hit) == 1 else None

def main():
    old = json.load(open(OUT)) if os.path.exists(OUT) else {}
    done = old.get('done', {})
    today = dt.date.today()
    d = START
    with_text = new = 0
    while d <= today:
        end = min(d + dt.timedelta(days=13), today)
        for lg in ('eng.2', 'eng.3', 'eng.4'):
            board = get(f'{API}{lg}/scoreboard?dates={d:%Y%m%d}-{end:%Y%m%d}&limit=500') or {}
            for ev in board.get('events', []):
                if ev['id'] in done or not ev.get('status', {}).get('type', {}).get('completed'):
                    continue
                s = get(f'{API}{lg}/summary?event={ev["id"]}')
                lines = [c.get('text', '') for c in (s or {}).get('commentary', [])]
                if not lines:
                    continue  # no commentary yet: try again next run
                new += 1
                done[ev['id']] = {'d': ev['date'], 'teams': [c['team']['displayName'] for c in ev['competitions'][0]['competitors']],
                                  'ev': [x for t in lines for x in parse(t)]}
                time.sleep(0.2)
        d = end + dt.timedelta(days=1)
    if not done:
        sys.exit('No match commentary found at all: ESPN may have changed. Nothing written.')

    data = json.load(open('data/fefl-stats.json'))
    clubs, players = data['clubs'], data['players']
    games = {}
    for g in sorted(done.values(), key=lambda g: g['d'], reverse=True):
        for t in g['teams']:
            games.setdefault(t, []).append(g)
    tags, missed = {}, set()
    def tag(team, name, kind):
        cid = club_id(team, clubs)
        pid = cid and player_id(name, cid, players)
        if pid:
            tags.setdefault(pid, [])
            if kind not in tags[pid]:
                tags[pid].append(kind)
        else:
            missed.add(f'{name} ({team})')
    for team, gs in games.items():
        ev = [x for g in gs[:15] for x in g['ev'] if x[0] == team]  # newest first
        pens = [x[1] for x in ev if x[2] == 'P']
        if pens:
            tag(team, pens[0], 'P')
        for kinds, label, need in (('C', 'C', 3), ('FS', 'F', 3)):
            names = [x[1] for x in ev if x[2] in kinds]
            for n in set(names):
                if names.count(n) >= need and names.count(n) >= 0.2 * len(names):
                    tag(team, n, label)
    for name, team in LONG_THROWS:
        tag(team, name, 'T')
    json.dump({'updated': dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds'), 'tags': tags, 'done': done},
              open(OUT, 'w'), separators=(',', ':'))
    print(f'{new} new matches read, {len(done)} in total, {len(tags)} players tagged')
    if missed:
        print('Not matched to a Fantasy EFL player:', ', '.join(sorted(missed)[:40]))

if __name__ == '__main__':
    main()
