#!/usr/bin/env python3
"""Betting-odds scraper for FEFL Graphing. Output: data/odds.json (never shown on the site).

Source: football-data.co.uk weekly fixtures.csv (free, public, meant to be downloaded).
It turns the 1X2 and over/under 2.5 odds into expected goals for each side (Poisson fit),
which index.html uses to nudge its own model a little (8%, up to 25% if they disagree a lot).

  python scripts/odds_scrape.py              download and write data/odds.json
  python scripts/odds_scrape.py --file x.csv use a saved CSV instead (testing)
"""
import csv, io, json, math, os, re, sys, urllib.request, datetime as dt

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'data', 'odds.json')
STATS = os.path.join(ROOT, 'data', 'fefl-stats.json')
URLS = ['https://www.football-data.co.uk/fixtures.csv', 'https://football-data.co.uk/fixtures.csv']
DIVS = {'E1', 'E2', 'E3'}  # Championship, League One, League Two
ALIAS = {'bristol rvs': 'Bristol Rovers', 'sheffield weds': 'Sheffield Wednesday', 'sheffield wed': 'Sheffield Wednesday',
         'wolves': 'Wolverhampton Wanderers', 'west brom': 'West Bromwich Albion', 'qpr': 'Queens Park Rangers',
         'milton keynes dons': 'MK Dons', 'mk dons': 'MK Dons', 'notts co': 'Notts County', 'wimbledon': 'AFC Wimbledon',
         'west ham': 'West Ham United', 'leyton orient': 'Leyton Orient', 'orient': 'Leyton Orient', 'stockport': 'Stockport County',
         'cambridge': 'Cambridge United', 'peterboro': 'Peterborough United', 'man utd': 'Manchester United'}
STOP = {'city', 'town', 'united', 'county', 'rovers', 'athletic', 'wanderers', 'albion', 'alexandra', 'stanley', 'argyle', 'afc', 'fc', 'the'}

def norm(s): return re.sub(r'[^a-z0-9 ]', '', s.lower().replace('&', 'and')).strip()
def core(s): return ' '.join(w for w in norm(s).split() if w not in STOP)

def club_names():
    try:
        return sorted({c['name'] for c in json.load(open(STATS, encoding='utf-8'))['clubs']})
    except Exception:
        return []

def match_club(raw, names):
    n = norm(raw)
    if n in ALIAS: return ALIAS[n]
    for c in names:
        if norm(c) == n: return c
    k = core(raw)
    hit = [c for c in names if core(c) == k] or [c for c in names if k and (core(c).startswith(k) or k.startswith(core(c)))]
    return hit[0] if len(hit) == 1 else None

def num(r, *keys):
    for k in keys:
        try:
            v = float((r.get(k) or '').strip())
            if v > 1: return v
        except ValueError:
            pass
    return None

def trio(r):
    for p in ('Avg', 'B365', 'Max', 'PS', 'BW', 'IW', 'WH', 'VC'):
        h, d, a = num(r, p + 'H'), num(r, p + 'D'), num(r, p + 'A')
        if h and d and a:
            s = 1 / h + 1 / d + 1 / a
            return (1 / h / s, 1 / d / s, 1 / a / s)
    return None

def over25(r):
    for p in ('Avg', 'B365', 'Max', 'P', 'BbAv'):
        o, u = num(r, p + '>2.5'), num(r, p + '<2.5')
        if o and u: return (1 / o) / (1 / o + 1 / u)
    return None

def pois(l, n=11):
    p, q = [], math.exp(-l)
    for i in range(n):
        p.append(q); q *= l / (i + 1)
    return p

def probs(lh, la):
    ph, pa = pois(lh), pois(la)
    w = d = o = 0.0
    for i in range(11):
        for j in range(11):
            q = ph[i] * pa[j]
            if i > j: w += q
            elif i == j: d += q
            if i + j > 2: o += q
    return w, d, 1 - w - d, o

def fit(t, ov):
    def err(lh, la):
        w, d, a, o = probs(lh, la)
        e = (w - t[0]) ** 2 + (d - t[1]) ** 2 + (a - t[2]) ** 2
        return e + ((o - ov) ** 2 if ov is not None else 0.02 * (lh + la - 2.65) ** 2)
    best = (9, 1.3, 1.1)
    for step, lo, hi in ((.1, .2, 4.0), (.02, None, None)):
        if lo is None: lo, hi = max(.1, best[1] - .12), best[1] + .12
        x = lo
        while x <= hi:
            y = lo if step == .1 else max(.1, best[2] - .12)
            ymax = hi if step == .1 else best[2] + .12
            while y <= ymax:
                e = err(x, y)
                if e < best[0]: best = (e, x, y)
                y += step
            x += step
    return best[1], best[2], best[0]

def load(path):
    if path:
        return open(path, encoding='utf-8-sig').read()
    last = None
    for u in URLS:
        try:
            req = urllib.request.Request(u, headers={'User-Agent': 'fefl-graphing-odds (personal project)'})
            return urllib.request.urlopen(req, timeout=30).read().decode('utf-8-sig', 'replace')
        except Exception as e:
            last = e
    raise SystemExit('could not download fixtures.csv: %s' % last)

def main():
    path = sys.argv[sys.argv.index('--file') + 1] if '--file' in sys.argv else None
    names = club_names()
    today = dt.date.today()
    out, skipped = [], []
    for r in csv.DictReader(io.StringIO(load(path))):
        if (r.get('Div') or '').strip() not in DIVS: continue
        h, a = match_club(r.get('HomeTeam', ''), names), match_club(r.get('AwayTeam', ''), names)
        if not h or not a:
            skipped.append('%s v %s' % (r.get('HomeTeam'), r.get('AwayTeam'))); continue
        t = trio(r)
        if not t: continue
        try:
            d = dt.datetime.strptime(r['Date'].strip(), '%d/%m/%Y' if len(r['Date'].strip()) > 8 else '%d/%m/%y').date()
        except Exception:
            d = None
        if d and d < today - dt.timedelta(days=1): continue
        ov = over25(r)
        lh, la, e = fit(t, ov)
        out.append({'h': h, 'a': a, 'date': d.isoformat() if d else None, 'div': r['Div'].strip(),
                    'ph': round(t[0], 3), 'pd': round(t[1], 3), 'pa': round(t[2], 3), 'ov25': None if ov is None else round(ov, 3),
                    'lh': round(lh, 2), 'la': round(la, 2), 'csh': round(math.exp(-la), 3), 'csa': round(math.exp(-lh), 3),
                    'fit': round(e, 5)})
    if skipped: print('Could not match club names (add them to ALIAS):', '; '.join(sorted(set(skipped))))
    if not out:
        print('No upcoming EFL fixtures with odds found; leaving data/odds.json as it was.'); return
    json.dump({'updated': dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds'), 'source': 'football-data.co.uk', 'fixtures': out},
              open(OUT, 'w', encoding='utf-8'), indent=1)
    print('wrote %d fixtures to %s' % (len(out), OUT))

if __name__ == '__main__':
    main()
