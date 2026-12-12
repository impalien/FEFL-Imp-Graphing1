#!/usr/bin/env python3
"""Club Elo scraper for FEFL Graphing. Output: data/elo.json (never shown on the site).

Source: clubelo.com, which publishes a free CSV API on purpose (http://api.clubelo.com/YYYY-MM-DD returns every club's rating on that day).
Elo is an independent team-strength rating built from results only, with a fresh update after every game, and it covers the three EFL divisions.
It is a different kind of evidence from the betting odds and from the site's own goals model, so index.html uses it as a small third opinion on
each fixture (6%, up to 18% if it disagrees a lot): the Elo gap plus home advantage becomes a win chance, and that is turned back into the
home/away expected-goals split the Poisson model uses.

  python scripts/elo_scrape.py                 download today's ratings and write data/elo.json
  python scripts/elo_scrape.py --file x.csv    use a saved CSV instead (testing)
  python scripts/elo_scrape.py --date 2026-12-10
"""
import csv, difflib, io, json, os, sys, urllib.request, datetime as dt

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from odds_scrape import ALIAS, club_names, core, match_club, norm  # same club matching the odds scraper uses

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'data', 'elo.json')
API = ['https://api.clubelo.com/{d}', 'http://api.clubelo.com/{d}']
LEVELS = {'2', '3', '4'}  # Championship, League One, League Two
MIN_OK = 40               # the page needs at least 40 ratings before it uses the file
HOME_ADV = 60             # Elo points for playing at home (lower leagues sit below the top-flight figure)
EXTRA = {'sheffield utd': 'Sheffield United', 'forest': 'Nottingham Forest', 'nottm forest': 'Nottingham Forest', 'nott m forest': 'Nottingham Forest',
         'preston': 'Preston North End', 'bristol rvs': 'Bristol Rovers', 'sheffield weds': 'Sheffield Wednesday', 'sheffield wed': 'Sheffield Wednesday',
         'oxford': 'Oxford United', 'stoke': 'Stoke City', 'hull': 'Hull City', 'derby': 'Derby County', 'swansea': 'Swansea City', 'cardiff': 'Cardiff City',
         'coventry': 'Coventry City', 'leicester': 'Leicester City', 'norwich': 'Norwich City', 'luton': 'Luton Town', 'ipswich': 'Ipswich Town',
         'huddersfield': 'Huddersfield Town', 'wycombe': 'Wycombe Wanderers', 'lincoln': 'Lincoln City', 'exeter': 'Exeter City', 'bradford': 'Bradford City',
         'barnet': 'Barnet', 'colchester': 'Colchester United', 'crewe': 'Crewe Alexandra', 'port vale': 'Port Vale', 'mk dons': 'MK Dons', 'wimbledon': 'AFC Wimbledon'}

EXTRA_NAME = {k: v for k, v in EXTRA.items()}  # football-data short names such as 'Sheffield Utd' -> full club


def fetch(day):
    last = None
    for tpl in API:
        try:
            req = urllib.request.Request(tpl.format(d=day), headers={'User-Agent': 'fefl-graphing (personal project)'})
            txt = urllib.request.urlopen(req, timeout=60).read().decode('utf-8', 'replace')
            if txt.lstrip().lower().startswith('rank'):
                return txt
            last = 'unexpected answer'
        except Exception as e:  # network trouble: try the other address
            last = str(e)
    raise RuntimeError(f'could not download Club Elo for {day}: {last}')


def rows(txt):
    out = []
    for r in csv.DictReader(io.StringIO(txt)):
        r = {(k or '').strip().lower(): (v or '').strip() for k, v in r.items()}
        try:
            out.append({'club': r['club'], 'country': r.get('country', ''), 'level': r.get('level', ''), 'elo': float(r['elo'])})
        except (KeyError, ValueError):
            continue
    return out


def build(txt, names):
    """Map Club Elo names to Fantasy EFL club names. Returns (ratings, unmatched_fefl_clubs)."""
    pool = [r for r in rows(txt) if r['level'] in LEVELS]
    british = [r for r in pool if r['country'] in ('ENG', 'WAL', 'SCO', 'NIR', 'IRL')] or pool
    ratings, used = {}, set()
    alias_all = {**ALIAS, **EXTRA}
    for r in sorted(british, key=lambda x: -x['elo']):
        n = norm(r['club'])
        hit = None
        if n in EXTRA:
            hit = EXTRA[n] if EXTRA[n] in names else match_club(EXTRA[n], names)
        hit = hit or match_club(r['club'], names)
        if not hit:  # last resort: a close spelling (kept strict so two different clubs never merge)
            close = difflib.get_close_matches(core(r['club']), [core(c) for c in names], n=1, cutoff=0.88)
            if close:
                hit = next(c for c in names if core(c) == close[0])
        if hit and hit not in ratings:
            ratings[hit] = round(r['elo'], 1)
            used.add(r['club'])
    return ratings, [c for c in names if c not in ratings]


def season_start(today=None):
    d = today or dt.datetime.now(dt.timezone.utc).date()
    return d.year if d.month >= 7 else d.year - 1


def parse_day(t):
    for f in ('%d/%m/%Y', '%d/%m/%y'):
        try:
            return dt.datetime.strptime(t.strip(), f).date()
        except ValueError:
            pass
    return None


def fd_fetch(season, div):
    code = f'{season % 100:02d}{(season + 1) % 100:02d}'
    last = None
    for host in ('https://www.football-data.co.uk', 'https://football-data.co.uk'):
        try:
            req = urllib.request.Request(f'{host}/mmz4281/{code}/{div}.csv', headers={'User-Agent': 'fefl-graphing (personal project)'})
            return urllib.request.urlopen(req, timeout=60).read().decode('utf-8-sig', 'replace')
        except Exception as e:
            last = e
    print('  could not get', season, div, last)
    return ''


def own_elo(names, getter=None):
    """Elo worked out from real results (football-data.co.uk, the same site the odds scraper already uses): last season's four divisions,
    then this season's, oldest game first. K 20, home advantage 60, bigger moves for bigger wins. Promoted and relegated clubs carry their rating."""
    getter = getter or fd_fetch
    y = season_start()
    start = {'E0': 1650, 'E1': 1500, 'E2': 1420, 'E3': 1350}
    games = []
    for sea in (y - 1, y):
        for div in ('E0', 'E1', 'E2', 'E3'):
            for r in csv.DictReader(io.StringIO(getter(sea, div))):
                try:
                    d = parse_day(r.get('Date', ''))
                    h, a = (r.get('HomeTeam') or '').strip(), (r.get('AwayTeam') or '').strip()
                    hg, ag = int(float(r['FTHG'])), int(float(r['FTAG']))
                except (KeyError, ValueError, TypeError):
                    continue
                if d and h and a:
                    games.append((d, div, h, a, hg, ag))
    games.sort(key=lambda g: g[0])
    elo = {}
    def key(raw):
        return match_club(raw, names) or EXTRA_NAME.get(norm(raw)) or raw
    for d, div, h, a, hg, ag in games:
        kh, ka = key(h), key(a)
        rh, ra = elo.setdefault(kh, start[div]), elo.setdefault(ka, start[div])
        we = 1 / (1 + 10 ** (-((rh - ra) + HOME_ADV) / 400))
        res = 1 if hg > ag else 0.5 if hg == ag else 0
        gd = abs(hg - ag)
        mult = 1 if gd <= 1 else 1.5 if gd == 2 else (11 + gd) / 8
        delta = 20 * mult * (res - we)
        elo[kh], elo[ka] = rh + delta, ra - delta
    return {c: round(elo[c], 1) for c in names if c in elo}


def main():
    args = sys.argv[1:]
    names = club_names()
    if not names:
        sys.exit('data/fefl-stats.json has no clubs yet: run the collector first')
    if '--file' in args:
        txt = open(args[args.index('--file') + 1], encoding='utf-8').read()
        day = 'file'
    else:
        day0 = dt.date.fromisoformat(args[args.index('--date') + 1]) if '--date' in args else dt.datetime.now(dt.timezone.utc).date()
        txt = None
        for back in range(4):  # today's file can be empty right after midnight, so step back a little
            day = (day0 - dt.timedelta(days=back)).isoformat()
            try:
                txt = fetch(day)
                if rows(txt):
                    break
            except Exception as e:
                print('  ', e)
        if not txt or not rows(txt):
            txt = None
            print('no Club Elo data downloaded')
    ratings, missing = build(txt, names) if txt else ({}, list(names))
    src = 'clubelo.com'
    print(f'matched {len(ratings)} of {len(names)} clubs from Club Elo')
    if len(ratings) < MIN_OK:   # Club Elo unreachable or names did not line up: work the ratings out from results instead
        print('Club Elo gave too little, building our own Elo from football-data.co.uk results')
        mine = own_elo(names)
        if len(mine) >= MIN_OK:
            ratings = mine
            src = 'own Elo from football-data.co.uk results'
        missing = [c for c in names if c not in ratings]
    if missing:
        print('no rating for:', ', '.join(missing))
    if len(ratings) < MIN_OK:
        sys.exit('too few clubs rated, not writing data/elo.json')
    out = {'updated': dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), 'source': src, 'day': day, 'hfa': HOME_ADV,
           'ratings': dict(sorted(ratings.items())), 'unmatched': missing}
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(out, f, indent=1, ensure_ascii=False)
    print('wrote', OUT)


if __name__ == '__main__':
    main()
