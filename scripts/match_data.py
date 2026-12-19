#!/usr/bin/env python3
"""Match-data scraper for FEFL Graphing. Output: data/matches.json (never shown on the site; it feeds scripts/team_model.py).

Source: football-data.co.uk season files (free, public, published to be downloaded): one CSV per division per season with, for EVERY match,
the score, half-time score, shots, shots on target, corners, fouls, yellow and red cards, the referee and the bookmakers' odds
(1X2, over/under 2.5, Asian handicap; Pinnacle / market-average closing prices where the file has them).

  python scripts/match_data.py                  download this season and last season for the Championship, League One and League Two
  python scripts/match_data.py --dir some/dir   read saved files named E1_2627.csv instead of downloading (testing)

ACCURACY RULES (this file feeds the predictions, so nothing is guessed):
  * Every row is checked: a score outside 0-15, shots on target above shots, a card count above 8 and so on is dropped (the stat becomes empty, never a made-up number).
  * Club names are matched to the Fantasy EFL names with the same matcher the odds scraper uses. A row whose club cannot be matched is skipped and listed in the log.
  * A division is only accepted if at least 90% of its rows matched. Otherwise nothing from it is written.
  * Matches are only ever ADDED. The new download is merged into what is already stored (same date + home + away: the new row wins), so a truncated download, a
    temporary outage or a half-built file can never delete matches that were there before. If nothing could be downloaded the existing file is left untouched.
  * The file is written whole and renamed into place, so a reader never sees half of it.
"""
import csv, datetime as dt, io, json, os, sys, urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from odds_scrape import ALIAS, club_names, match_club, norm  # same club matching as the odds scraper
try:
    from elo_scrape import EXTRA  # football-data short names ('Sheffield Utd', "Nott'm Forest" ...)
except Exception:  # pragma: no cover
    EXTRA = {}

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'data', 'matches.json')
DIVS = ('E1', 'E2', 'E3')  # Championship, League One, League Two
HOSTS = ('https://www.football-data.co.uk', 'https://football-data.co.uk')
FD_ALIAS = {"nottm forest": 'Nottingham Forest', 'nott m forest': 'Nottingham Forest', 'sheffield utd': 'Sheffield United', 'sheffield weds': 'Sheffield Wednesday',
            'oxford': 'Oxford United', 'peterboro': 'Peterborough United', 'bristol rvs': 'Bristol Rovers', 'mk dons': 'MK Dons', 'milton keynes dons': 'MK Dons',
            'wimbledon': 'AFC Wimbledon', 'afc wimbledon': 'AFC Wimbledon', 'qpr': 'Queens Park Rangers', 'wolves': 'Wolverhampton Wanderers'}

# bookmaker prefixes, best first: closing prices are the sharpest, then market averages, then single bookmakers
TRIO = ('PSC', 'AvgC', 'B365C', 'MaxC', 'Avg', 'PS', 'B365', 'Max', 'BW', 'IW', 'WH', 'VC')
OVER = ('PC', 'AvgC', 'B365C', 'P', 'Avg', 'B365', 'Max', 'BbAv')


def season_code(y):
    return f'{y % 100:02d}{(y + 1) % 100:02d}'


def season_start(today=None):
    d = today or dt.datetime.now(dt.timezone.utc).date()
    return d.year if d.month >= 7 else d.year - 1


def download(y, div):
    last = None
    for host in HOSTS:
        for attempt in range(2):
            try:
                req = urllib.request.Request(f'{host}/mmz4281/{season_code(y)}/{div}.csv', headers={'User-Agent': 'fefl-graphing-match-data (personal project)'})
                return urllib.request.urlopen(req, timeout=45).read().decode('utf-8-sig', 'replace')
            except Exception as e:
                last = e
    print(f'  could not download {y}/{div}: {last}')
    return ''


def parse_day(t):
    for f in ('%d/%m/%Y', '%d/%m/%y'):
        try:
            return dt.datetime.strptime((t or '').strip(), f).date()
        except ValueError:
            pass
    return None


def fnum(r, k):
    try:
        v = (r.get(k) or '').strip()
        return float(v) if v else None
    except ValueError:
        return None


def inum(r, k, lo, hi):
    v = fnum(r, k)
    if v is None or v != int(v) or not (lo <= v <= hi):
        return None
    return int(v)


def devig3(r):
    for p in TRIO:
        h, d, a = fnum(r, p + 'H'), fnum(r, p + 'D'), fnum(r, p + 'A')
        if h and d and a and min(h, d, a) > 1.0:
            s = 1 / h + 1 / d + 1 / a
            return [round(1 / h / s, 4), round(1 / d / s, 4), round(1 / a / s, 4)], p
    return None, None


def devig_ou(r):
    for p in OVER:
        o, u = fnum(r, p + '>2.5'), fnum(r, p + '<2.5')
        if o and u and min(o, u) > 1.0:
            return round((1 / o) / (1 / o + 1 / u), 4)
    return None


def name_for(raw, names):
    n = norm(raw)
    for tbl in (FD_ALIAS, ALIAS, EXTRA):
        if n in tbl:
            t = tbl[n]
            return t if t in names else (match_club(t, names) or None)
    return match_club(raw, names)


def parse(text, y, div, names):
    """-> (rows, skipped_names, dropped_stats)"""
    rows, skipped, dropped = [], set(), 0
    start, end = dt.date(y, 7, 1), dt.date(y + 1, 7, 15)
    for r in csv.DictReader(io.StringIO(text)):
        d = parse_day(r.get('Date'))
        hg, ag = inum(r, 'FTHG', 0, 15), inum(r, 'FTAG', 0, 15)
        if not d or hg is None or ag is None or not (start <= d <= end):
            continue  # an unplayed or malformed row (fixtures are not results)
        h, a = name_for(r.get('HomeTeam', ''), names), name_for(r.get('AwayTeam', ''), names)
        if not h or not a or h == a:
            skipped.add(f"{r.get('HomeTeam')} v {r.get('AwayTeam')}")
            continue
        m = {'d': d.isoformat(), 'sea': y, 'div': div, 'h': h, 'a': a, 'hg': hg, 'ag': ag}
        hs, as_ = inum(r, 'HS', 0, 45), inum(r, 'AS', 0, 45)
        hst, ast = inum(r, 'HST', 0, 30), inum(r, 'AST', 0, 30)
        if None not in (hs, hst) and hst > hs: hs = hst = None; dropped += 1   # more on target than shots is a typo
        if None not in (as_, ast) and ast > as_: as_ = ast = None; dropped += 1
        if hst is not None and hst < hg and hs is not None: pass               # (goals can come from blocked/other shots in some feeds: keep)
        for k, v in (('hs', hs), ('as', as_), ('hst', hst), ('ast', ast), ('hc', inum(r, 'HC', 0, 25)), ('ac', inum(r, 'AC', 0, 25)),
                     ('hf', inum(r, 'HF', 0, 40)), ('af', inum(r, 'AF', 0, 40)), ('hy', inum(r, 'HY', 0, 8)), ('ay', inum(r, 'AY', 0, 8)),
                     ('hr', inum(r, 'HR', 0, 3)), ('ar', inum(r, 'AR', 0, 3)), ('hthg', inum(r, 'HTHG', 0, 10)), ('htag', inum(r, 'HTAG', 0, 10))):
            if v is not None:
                m[k] = v
        t = (r.get('Time') or '').strip()
        if len(t) == 5 and t[2] == ':': m['t'] = t
        if (r.get('Referee') or '').strip(): m['ref'] = r['Referee'].strip()
        mk, src = devig3(r)
        if mk: m['mk'] = mk; m['mks'] = src
        ov = devig_ou(r)
        if ov is not None: m['ov25'] = ov
        ah = fnum(r, 'AHh') if fnum(r, 'AHh') is not None else fnum(r, 'AHCh')
        if ah is not None: m['ah'] = ah
        rows.append(m)
    return rows, skipped, dropped


def key(m):
    return (m['d'], m['h'], m['a'])


def main():
    args = sys.argv[1:]
    names = club_names()
    if not names:
        sys.exit('data/fefl-stats.json has no clubs yet: run the collector first')
    folder = args[args.index('--dir') + 1] if '--dir' in args else None
    y0 = season_start()
    old = {}
    if os.path.exists(OUT):
        try:
            for m in json.load(open(OUT, encoding='utf-8')).get('matches', []):
                old[key(m)] = m
        except Exception as e:
            print('existing matches.json unreadable, rebuilding from scratch:', e)
    fresh, report = {}, []
    for y in (y0 - 1, y0):
        for div in DIVS:
            if folder:
                p = os.path.join(folder, f'{div}_{season_code(y)}.csv')
                txt = open(p, encoding='utf-8-sig').read() if os.path.exists(p) else ''
            else:
                txt = download(y, div)
            if not txt.strip():
                report.append(f'{y}/{div}: nothing downloaded (existing rows kept)')
                continue
            total = sum(1 for r in csv.DictReader(io.StringIO(txt)) if inum(r, 'FTHG', 0, 15) is not None and inum(r, 'FTAG', 0, 15) is not None)
            rows, skipped, dropped = parse(txt, y, div, names)
            ok = len(rows) >= 0.9 * total if total else False
            if skipped: print(f'  {y}/{div}: clubs not matched (add to FD_ALIAS): ' + '; '.join(sorted(skipped)))
            if not ok:
                report.append(f'{y}/{div}: only {len(rows)} of {total} rows matched, division REJECTED (existing rows kept)')
                continue
            for m in rows: fresh[key(m)] = m
            report.append(f'{y}/{div}: {len(rows)} matches' + (f', {dropped} impossible stat pairs dropped' if dropped else ''))
    print('\n'.join(report))
    if not fresh:
        print('Nothing new could be read; data/matches.json left exactly as it was.')
        return
    merged = {**old, **fresh}  # additive: nothing already stored is ever removed
    if old and len(merged) < len(old):  # cannot happen with a merge, kept as an explicit guard
        sys.exit('refusing to write: would lose matches')
    rows = sorted(merged.values(), key=lambda m: (m['d'], m['div'], m['h']))
    out = {'updated': dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), 'source': 'football-data.co.uk', 'count': len(rows), 'matches': rows}
    tmp = OUT + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(out, f, separators=(',', ':'), ensure_ascii=False)
    os.replace(tmp, OUT)
    print(f'wrote {len(rows)} matches ({len(rows) - len(old)} new) to {OUT}')


if __name__ == '__main__':
    main()
