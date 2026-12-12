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
HOME_ADV = 60             # Elo points for playing at home (lower leagues sit below the top-flight figure)
EXTRA = {'sheffield utd': 'Sheffield United', 'forest': 'Nottingham Forest', 'nottm forest': 'Nottingham Forest', 'nott m forest': 'Nottingham Forest',
         'preston': 'Preston North End', 'bristol rvs': 'Bristol Rovers', 'sheffield weds': 'Sheffield Wednesday', 'sheffield wed': 'Sheffield Wednesday',
         'oxford': 'Oxford United', 'stoke': 'Stoke City', 'hull': 'Hull City', 'derby': 'Derby County', 'swansea': 'Swansea City', 'cardiff': 'Cardiff City',
         'coventry': 'Coventry City', 'leicester': 'Leicester City', 'norwich': 'Norwich City', 'luton': 'Luton Town', 'ipswich': 'Ipswich Town',
         'huddersfield': 'Huddersfield Town', 'wycombe': 'Wycombe Wanderers', 'lincoln': 'Lincoln City', 'exeter': 'Exeter City', 'bradford': 'Bradford City',
         'barnet': 'Barnet', 'colchester': 'Colchester United', 'crewe': 'Crewe Alexandra', 'port vale': 'Port Vale', 'mk dons': 'MK Dons', 'wimbledon': 'AFC Wimbledon'}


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
        if not txt:
            sys.exit('no Club Elo data downloaded')
    ratings, missing = build(txt, names)
    print(f'matched {len(ratings)} of {len(names)} clubs')
    if missing:
        print('no Club Elo rating for:', ', '.join(missing), '(add an alias in scripts/elo_scrape.py EXTRA if the club is in the file under another name)')
    if len(ratings) < 60:
        sys.exit('too few clubs matched, not writing data/elo.json')
    out = {'updated': dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), 'source': 'clubelo.com', 'day': day, 'hfa': HOME_ADV,
           'ratings': dict(sorted(ratings.items())), 'unmatched': missing}
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(out, f, indent=1, ensure_ascii=False)
    print('wrote', OUT)


if __name__ == '__main__':
    main()
