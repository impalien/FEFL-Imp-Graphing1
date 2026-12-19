#!/usr/bin/env python3
"""Team model for FEFL Graphing: turns every stat we can get into a score prediction for every upcoming fixture, and PROVES how good it is.

Inputs (all produced by other jobs, nothing is typed in by hand):
  data/matches.json      every EFL result of this and last season with shots, shots on target, corners, fouls, cards and the bookmakers' odds (scripts/match_data.py)
  data/fefl-stats.json   the club list and the fixture list from Fantasy EFL (the collector)
  data/odds.json         the bookmakers' prices for the games still to come (scripts/odds_scrape.py)

What it builds (all in log expected goals, so the parts multiply like the rest of the site's model):
  1. GOALS RATING   attack and defence strength of every club per division, from goals, time-weighted (recent games count more), shrunk towards the league average.
  2. SHOT RATING    the same, but from an expected-goals proxy built from shots on target and other shots (calibrated on this very data). Shots are far less lucky than goals,
                    so this rating settles faster: it is the early-warning signal for a team that is better or worse than its results.
  3. FORM           the last five games against what the ratings expected (shrunk hard, so one freak result does not swing a prediction).
  4. HOME/AWAY      how much better or worse each club really is at home and away than its overall rating says (shrunk hard).
  5. MARKET         what the betting market implies for the fixture (devigged 1X2 plus over/under 2.5, solved for expected goals).
The weights between these parts are NOT guessed. They are chosen by a walk-forward backtest: for every week of both seasons the model is refitted using only games
before that week, predicts the next week, and the settings with the lowest ranked probability score win. The result (and how it compares with the bookmakers and with a
no-skill baseline) is written to data/model-report.json so the quality of the predictions can be checked, not just claimed.

Outputs: data/predictions.json (one entry per upcoming fixture), data/team-ratings.json (every club's numbers), data/model-report.json (the proof).

  python scripts/team_model.py              full run, with the backtest
  python scripts/team_model.py --fast       skip the backtest and reuse the last saved settings (quick)
"""
import datetime as dt, itertools, json, math, os, re, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
D = lambda n: os.path.join(ROOT, 'data', n)
RHO = -0.08            # Dixon-Coles low-score correction (same value the site uses)
NG = 11                # goals considered per side
COMP = {10: 'E1', 11: 'E2', 12: 'E3'}


# ---------------------------------------------------------------- scoring maths
def pmf(l):
    l = min(max(l, 0.03), 7.0)
    p, q = [], math.exp(-l)
    for i in range(NG):
        p.append(q); q *= l / (i + 1)
    return p


def grid(lh, la):
    ph, pa = pmf(lh), pmf(la)
    m = [[ph[i] * pa[j] for j in range(NG)] for i in range(NG)]
    m[0][0] *= 1 - lh * la * RHO
    m[0][1] *= 1 + lh * RHO
    m[1][0] *= 1 + la * RHO
    m[1][1] *= 1 - RHO
    t = sum(map(sum, m))
    return [[x / t for x in r] for r in m]


def outcome(lh, la):
    """-> (pH, pD, pA, pOver2.5) quickly (used inside the market solver and the backtest). Same numbers as grid(), without building the grid."""
    ph, pa = pmf(lh), pmf(la)
    cum, c = [], 0.0
    for q in pa:
        c += q; cum.append(c)
    h0 = sum(ph[i] * cum[i - 1] for i in range(1, NG))
    d0 = sum(ph[i] * pa[i] for i in range(NG))
    o0 = 1 - (ph[0] * (pa[0] + pa[1] + pa[2]) + ph[1] * (pa[0] + pa[1]) + ph[2] * pa[0])
    d00, d01 = ph[0] * pa[0] * (-lh * la * RHO), ph[0] * pa[1] * (lh * RHO)
    d10, d11 = ph[1] * pa[0] * (la * RHO), ph[1] * pa[1] * (-RHO)
    t = 1 + d00 + d01 + d10 + d11
    h, d = (h0 + d10) / t, (d0 + d00 + d11) / t
    return h, d, 1 - h - d, o0 / t


def full(lh, la):
    m = grid(lh, la)
    h = d = o15 = o25 = o35 = bt = 0.0
    best = (0, 0, -1.0)
    for i in range(NG):
        for j in range(NG):
            q = m[i][j]
            if i > j: h += q
            elif i == j: d += q
            s = i + j
            if s > 1: o15 += q
            if s > 2: o25 += q
            if s > 3: o35 += q
            if i and j: bt += q
            if q > best[2]: best = (i, j, q)
    cs_h = sum(m[i][0] for i in range(NG))      # the home side keeps a clean sheet when the away side scores 0
    cs_a = sum(m[0][j] for j in range(NG))
    return {'ph': h, 'pd': d, 'pa': 1 - h - d, 'o15': o15, 'o25': o25, 'o35': o35, 'btts': bt, 'csh': cs_h, 'csa': cs_a, 'score': [best[0], best[1]], 'sp': best[2]}


def rps(p, r):
    """Ranked probability score for a 1X2 forecast p=(H,D,A) and result r in 0,1,2 (lower is better)."""
    o = [1.0 if r == 0 else 0.0, 1.0 if r == 1 else 0.0, 1.0 if r == 2 else 0.0]
    c1, c2 = p[0] - o[0], p[0] + p[1] - o[0] - o[1]
    return (c1 * c1 + c2 * c2) / 2


def logloss(p, r):
    return -math.log(max(1e-6, p[r]))


def solve_market(p3, pov=None):
    """Expected goals (home, away) whose Poisson/Dixon-Coles match probabilities reproduce the market's 1X2 (and over 2.5 when we have it)."""
    target = p3[0] - p3[2]

    def share(total):
        lo, hi = 0.05, 0.95
        for _ in range(14):
            s = (lo + hi) / 2
            h, d, a, _o = outcome(total * s, total * (1 - s))
            if h - a < target: lo = s
            else: hi = s
        return (lo + hi) / 2

    lo, hi = 0.9, 5.2
    for _ in range(14):
        t = (lo + hi) / 2
        s = share(t)
        h, d, a, o = outcome(t * s, t * (1 - s))
        # more goals -> more over-2.5 and (at fixed supremacy) fewer draws
        v, tv = (o, pov) if pov is not None else (-d, -p3[1])
        if v < tv: lo = t
        else: hi = t
    t = (lo + hi) / 2
    s = share(t)
    return t * s, t * (1 - s)


# ---------------------------------------------------------------- ratings
def xg_coeffs(ms):
    """goals ~ a * shots_on_target + b * other_shots, by least squares on both sides of every match that has shot data."""
    sxx = sxy = syy = sgx = sgy = 0.0
    n = 0
    for m in ms:
        for sot, sh, g in ((m.get('hst'), m.get('hs'), m['hg']), (m.get('ast'), m.get('as'), m['ag'])):
            if sot is None or sh is None: continue
            x, y = sot, sh - sot
            sxx += x * x; sxy += x * y; syy += y * y; sgx += x * g; sgy += y * g; n += 1
    if n < 60: return None
    det = sxx * syy - sxy * sxy
    if abs(det) < 1e-9: return None
    a = (sgx * syy - sgy * sxy) / det
    b = (sgy * sxx - sgx * sxy) / det
    return (min(max(a, 0.12), 0.45), min(max(b, 0.0), 0.12))


def fit_div(ms, asof, hl, kind, xc, K=5.0, iters=45):
    """Time-weighted attack/defence ratings for ONE division from the matches before `asof` (an ordinal day)."""
    data = []
    for m in ms:
        age = asof - m['o']
        if age <= 0: continue
        if kind == 'g':
            yh, ya = m['hg'], m['ag']
        else:
            if xc is None or m.get('hst') is None or m.get('ast') is None or m.get('hs') is None or m.get('as') is None: continue
            yh = xc[0] * m['hst'] + xc[1] * (m['hs'] - m['hst'])
            ya = xc[0] * m['ast'] + xc[1] * (m['as'] - m['ast'])
        data.append((0.5 ** (age / hl), m['h'], m['a'], yh, ya, m['o']))
    if len(data) < 40: return None
    W = sum(x[0] for x in data)
    mu0 = sum(x[0] * (x[3] + x[4]) for x in data) / (2 * W)
    mu = sum(x[0] * x[4] for x in data) / W
    hfa = max(0.9, sum(x[0] * x[3] for x in data) / max(1e-9, sum(x[0] * x[4] for x in data)))
    teams = sorted({x[1] for x in data} | {x[2] for x in data})
    att = {t: 1.0 for t in teams}; de = {t: 1.0 for t in teams}
    for _ in range(iters):
        num = {t: K * mu0 for t in teams}; den = {t: K * mu0 for t in teams}
        for w, h, a, yh, ya, _o in data:
            num[h] += w * yh; den[h] += w * mu * hfa * de[a]
            num[a] += w * ya; den[a] += w * mu * de[h]
        att = {t: num[t] / den[t] for t in teams}
        num = {t: K * mu0 for t in teams}; den = {t: K * mu0 for t in teams}
        for w, h, a, yh, ya, _o in data:
            num[h] += w * ya; den[h] += w * mu * att[a]
            num[a] += w * yh; den[a] += w * mu * hfa * att[h]
        de = {t: num[t] / den[t] for t in teams}
        ma = sum(att.values()) / len(att); md = sum(de.values()) / len(de)
        att = {t: v / ma for t, v in att.items()}; de = {t: v / md for t, v in de.items()}
        hfa = sum(w * yh for w, h, a, yh, ya, o in data) / sum(w * mu * att[h] * de[a] for w, h, a, yh, ya, o in data)
        mu = sum(w * ya for w, h, a, yh, ya, o in data) / sum(w * att[a] * de[h] for w, h, a, yh, ya, o in data)
    # home/away split ratios and recent form, both shrunk towards 1 (pseudo-games at the league average)
    Ks, Kf = 8.0, 6.0
    N = {t: [Ks * mu0] * 4 for t in teams}; Dn = {t: [Ks * mu0] * 4 for t in teams}
    last = {t: [] for t in teams}
    for w, h, a, yh, ya, o in sorted(data, key=lambda x: x[5]):
        eh, ea = mu * hfa * att[h] * de[a], mu * att[a] * de[h]
        N[h][0] += w * yh; Dn[h][0] += w * eh      # home attack
        N[a][1] += w * ya; Dn[a][1] += w * ea      # away attack
        N[h][2] += w * ya; Dn[h][2] += w * ea      # home defence (goals conceded at home)
        N[a][3] += w * yh; Dn[a][3] += w * eh      # away defence
        last[h].append((yh, eh, ya, ea)); last[a].append((ya, ea, yh, eh))
    ratios = {t: [N[t][i] / Dn[t][i] for i in range(4)] for t in teams}
    form = {}
    for t in teams:
        L = last[t][-5:]
        fa = (sum(x[0] for x in L) + Kf * mu0) / (sum(x[1] for x in L) + Kf * mu0)
        fd = (sum(x[2] for x in L) + Kf * mu0) / (sum(x[3] for x in L) + Kf * mu0)
        form[t] = (fa, fd)
    cnt = {t: 0 for t in teams}; wt = {t: 0.0 for t in teams}
    for w, h, a, *_ in data:
        cnt[h] += 1; cnt[a] += 1; wt[h] += w; wt[a] += w
    return {'att': att, 'de': de, 'mu': mu, 'hfa': hfa, 'mu0': mu0, 'ratio': ratios, 'form': form, 'cnt': cnt, 'wt': wt}


def lam(model, h, a, f, s):
    """Expected goals (home, away) from one fitted model with form exponent f and split exponent s. None if a club is unknown to it."""
    if model is None or h not in model['att'] or a not in model['att']: return None
    lh = model['mu'] * model['hfa'] * model['att'][h] * model['de'][a]
    la = model['mu'] * model['att'][a] * model['de'][h]
    if s:
        rh, ra = model['ratio'][h], model['ratio'][a]
        lh *= (rh[0] * ra[3]) ** s; la *= (ra[1] * rh[2]) ** s
    if f:
        fh, fa = model['form'][h], model['form'][a]
        lh *= (fh[0] * fa[1]) ** f; la *= (fa[0] * fh[1]) ** f
    return lh, la


def combine(g, x, ws, mk=None, wm=0.0):
    """Log-space blend: goals model and shot model by `ws`, then with the market by `wm`."""
    if g is None and x is None: return None
    if g is None: base = x
    elif x is None: base = g
    else: base = tuple(math.exp((1 - ws) * math.log(g[i]) + ws * math.log(x[i])) for i in (0, 1))
    if mk is not None and wm > 0:
        base = tuple(math.exp((1 - wm) * math.log(base[i]) + wm * math.log(mk[i])) for i in (0, 1))
    return tuple(min(6.0, max(0.12, v)) for v in base)


# ---------------------------------------------------------------- data
def load_matches():
    try:
        raw = json.load(open(D('matches.json'), encoding='utf-8'))['matches']
    except Exception as e:
        sys.exit(f'data/matches.json missing or unreadable ({e}): run scripts/match_data.py first')
    out = []
    for m in raw:
        try:
            m['o'] = dt.date.fromisoformat(m['d']).toordinal()
            out.append(m)
        except Exception:
            continue
    out.sort(key=lambda m: m['o'])
    return out


def result(m):
    return 0 if m['hg'] > m['ag'] else 1 if m['hg'] == m['ag'] else 2


def backtest(ms, quick=False):
    """Walk-forward test. Returns (best settings, report)."""
    by_div = {d: [m for m in ms if m['div'] == d] for d in ('E1', 'E2', 'E3')}
    first, last = ms[0]['o'], ms[-1]['o']
    HLS = (60, 120, 240) if not quick else (120,)
    cache = {}  # (hl, refit day, div) -> (goals model, shot model)
    days = []
    r = first + 70
    while r <= last:
        days.append(r); r += 7
    ev = []  # evaluation rows
    for R in days:
        week = [m for m in ms if R <= m['o'] < R + 7]
        if not week: continue
        for hl in HLS:
            for dv in by_div:
                tr = [m for m in by_div[dv] if m['o'] < R]
                xc = xg_coeffs(tr)
                cache[(hl, R, dv)] = (fit_div(tr, R, hl, 'g', None), fit_div(tr, R, hl, 'x', xc))
        for m in week:
            ev.append((R, m))
    configs = list(itertools.product(HLS, (0.0, 0.4, 0.7), (0.0, 0.5), (0.0, 0.5)))
    # market lambdas once per match
    mk = {}
    for R, m in ev:
        if m.get('mk'):
            try: mk[id(m)] = solve_market(m['mk'], m.get('ov25'))
            except Exception: pass
    scores = {}
    rows_ok = 0
    for cfg in configs:
        hl, ws, f, s = cfg
        sr = sl = n = 0
        for R, m in ev:
            g, x = cache[(hl, R, m['div'])]
            if g is None or g['cnt'].get(m['h'], 0) < 6 or g['cnt'].get(m['a'], 0) < 6: continue
            L = combine(lam(g, m['h'], m['a'], f, s), lam(x, m['h'], m['a'], f, s), ws)
            if L is None: continue
            p = outcome(*L)[:3]
            sr += rps(p, result(m)); sl += logloss(p, result(m)); n += 1
        if n: scores[cfg] = (sr / n, sl / n, n)
    if not scores:
        return None, {'note': 'not enough matches to backtest yet'}
    best = min(scores, key=lambda c: (round(scores[c][0], 5), c))
    hl, ws, f, s = best
    # blend weight with the market, only on matches that have market prices
    wms = [i / 10 for i in range(0, 11)]
    wsum = {w: [0.0, 0.0, 0] for w in wms}
    mk_only = [0.0, 0.0, 0]; model_only = [0.0, 0.0, 0]; base = [0.0, 0.0, 0]
    tot_err = [0.0, 0.0]
    cal = [[0.0, 0.0, 0] for _ in range(10)]
    ou = [0.0, 0.0, 0]
    for R, m in ev:
        g, x = cache[(hl, R, m['div'])]
        if g is None or g['cnt'].get(m['h'], 0) < 6 or g['cnt'].get(m['a'], 0) < 6: continue
        M = combine(lam(g, m['h'], m['a'], f, s), lam(x, m['h'], m['a'], f, s), ws)
        if M is None: continue
        r = result(m)
        pm = outcome(*M)
        model_only[0] += rps(pm[:3], r); model_only[1] += logloss(pm[:3], r); model_only[2] += 1
        # no-skill baseline: this division's average home/draw/away split of the games before this week
        past = [q for q in by_div[m['div']] if q['o'] < R]
        if past:
            c = [sum(1 for q in past if result(q) == k) / len(past) for k in range(3)]
            base[0] += rps(c, r); base[1] += logloss(c, r); base[2] += 1
        tot_err[0] += abs((M[0] + M[1]) - (m['hg'] + m['ag'])); tot_err[1] += 1
        b = min(9, int(pm[0] * 10)); cal[b][0] += pm[0]; cal[b][1] += 1.0 if r == 0 else 0.0; cal[b][2] += 1
        ou[0] += (pm[3] - (1.0 if m['hg'] + m['ag'] > 2 else 0.0)) ** 2; ou[2] += 1
        K = mk.get(id(m))
        if K:
            pk = outcome(*K)[:3]
            mk_only[0] += rps(pk, r); mk_only[1] += logloss(pk, r); mk_only[2] += 1
            for w in wms:
                L = combine(lam(g, m['h'], m['a'], f, s), lam(x, m['h'], m['a'], f, s), ws, K, w)
                pw = outcome(*L)[:3]
                wsum[w][0] += rps(pw, r); wsum[w][1] += logloss(pw, r); wsum[w][2] += 1
    wm = 0.5
    if wsum[0.0][2] >= 150:
        wm = min(wms, key=lambda w: (round(wsum[w][0], 6), w)) if wsum[0.0][2] else 0.5
    avg = lambda a: None if not a[2] else {'rps': round(a[0] / a[2], 4), 'logloss': round(a[1] / a[2], 4), 'n': a[2]}
    rep = {
        'evaluated': model_only[2], 'weeks': len(days),
        'chosen': {'halfLifeDays': hl, 'shotWeight': ws, 'formExponent': f, 'splitExponent': s, 'marketWeight': wm},
        'model': avg(model_only), 'market': avg(mk_only), 'baseline': avg(base),
        'blendWithMarket': avg(wsum[wm]) if wsum[wm][2] else None,
        'meanAbsErrorTotalGoals': round(tot_err[0] / tot_err[1], 3) if tot_err[1] else None,
        'over25Brier': round(ou[0] / ou[2], 4) if ou[2] else None,
        'calibrationHomeWin': [{'bin': f'{i * 10}-{i * 10 + 10}%', 'predicted': round(c[0] / c[2], 3), 'actual': round(c[1] / c[2], 3), 'n': c[2]} for i, c in enumerate(cal) if c[2] >= 8],
        'allConfigs': [{'halfLife': c[0], 'shotWeight': c[1], 'form': c[2], 'split': c[3], 'rps': round(v[0], 4), 'logloss': round(v[1], 4), 'n': v[2]} for c, v in sorted(scores.items(), key=lambda kv: kv[1][0])[:12]],
    }
    return {'hl': hl, 'ws': ws, 'f': f, 's': s, 'wm': wm}, rep


# ---------------------------------------------------------------- team stats and outputs
def team_stats(ms, season):
    cur = [m for m in ms if m['sea'] == season]
    T = {}
    for m in cur:
        for side, t in (('h', m['h']), ('a', m['a'])):
            o = 'a' if side == 'h' else 'h'
            r = T.setdefault(t, {'n': 0, 'gf': 0, 'ga': 0, 'pts': 0, 'cs': 0, 'btts': 0, 'o25': 0, 'sf': 0, 'sa': 0, 'sotf': 0, 'sota': 0, 'cf': 0, 'ca': 0, 'ff': 0, 'fa': 0, 'yc': 0, 'rc': 0, 'ns': 0, 'nc': 0, 'nf': 0, 'ny': 0,
                                'hn': 0, 'hgf': 0, 'hga': 0, 'an': 0, 'agf': 0, 'aga': 0, 'seq': []})
            gf, ga = m[side + 'g'], m[o + 'g']
            r['n'] += 1; r['gf'] += gf; r['ga'] += ga
            r['pts'] += 3 if gf > ga else 1 if gf == ga else 0
            r['cs'] += ga == 0; r['btts'] += gf > 0 and ga > 0; r['o25'] += gf + ga > 2
            r['seq'].append((m['o'], 'W' if gf > ga else 'D' if gf == ga else 'L'))
            k = 'h' if side == 'h' else 'a'
            r[k + 'n'] += 1; r[k + 'gf'] += gf; r[k + 'ga'] += ga
            if m.get(side + 's') is not None and m.get(o + 's') is not None:
                r['ns'] += 1; r['sf'] += m[side + 's']; r['sa'] += m[o + 's']
                if m.get(side + 'st') is not None and m.get(o + 'st') is not None:
                    r['sotf'] += m[side + 'st']; r['sota'] += m[o + 'st']
            if m.get(side + 'c') is not None and m.get(o + 'c') is not None:
                r['nc'] += 1; r['cf'] += m[side + 'c']; r['ca'] += m[o + 'c']
            if m.get(side + 'f') is not None and m.get(o + 'f') is not None:
                r['nf'] += 1; r['ff'] += m[side + 'f']; r['fa'] += m[o + 'f']
            if m.get(side + 'y') is not None:
                r['ny'] += 1; r['yc'] += m[side + 'y']; r['rc'] += m.get(side + 'r') or 0
    out = {}
    for t, r in T.items():
        r['seq'].sort()
        pg = lambda v, n: round(v / n, 2) if n else None
        out[t] = {'n': r['n'], 'gf': pg(r['gf'], r['n']), 'ga': pg(r['ga'], r['n']), 'ppg': pg(r['pts'], r['n']), 'cs': pg(r['cs'], r['n']), 'btts': pg(r['btts'], r['n']), 'o25': pg(r['o25'], r['n']),
                  'sf': pg(r['sf'], r['ns']), 'sa': pg(r['sa'], r['ns']), 'sotf': pg(r['sotf'], r['ns']), 'sota': pg(r['sota'], r['ns']), 'cf': pg(r['cf'], r['nc']), 'ca': pg(r['ca'], r['nc']),
                  'ff': pg(r['ff'], r['nf']), 'fa': pg(r['fa'], r['nf']), 'yc': pg(r['yc'], r['ny']), 'rc': pg(r['rc'], r['ny']),
                  'hgf': pg(r['hgf'], r['hn']), 'hga': pg(r['hga'], r['hn']), 'agf': pg(r['agf'], r['an']), 'aga': pg(r['aga'], r['an']),
                  'last5': ''.join(x[1] for x in r['seq'][-5:]), 'lastDay': dt.date.fromordinal(r['seq'][-1][0]).isoformat() if r['seq'] else None}
    return out


def final_status(s):
    s = str(s or '').lower()
    return any(k in s for k in ('complete', 'final', 'full', 'postpon', 'cancel', 'abandon', 'void'))


def main():
    quick = '--fast' in sys.argv
    ms = load_matches()
    if len(ms) < 200: sys.exit(f'only {len(ms)} matches stored; need 200+ before the model is useful')
    try:
        st = json.load(open(D('fefl-stats.json'), encoding='utf-8'))
    except Exception as e:
        sys.exit(f'data/fefl-stats.json unreadable: {e}')
    clubs = {c['id']: c for c in st['clubs']}
    comp_of = {c['name']: COMP.get(c['comp']) for c in st['clubs']}
    # ---- settings: backtest (or the last saved ones)
    prev = {}
    try: prev = json.load(open(D('model-report.json'), encoding='utf-8'))
    except Exception: pass
    cfg, rep = (None, {})
    if not quick: cfg, rep = backtest(ms)
    elif prev.get('chosen'):
        c = prev['chosen']; cfg = {'hl': c['halfLifeDays'], 'ws': c['shotWeight'], 'f': c['formExponent'], 's': c['splitExponent'], 'wm': c['marketWeight']}; rep = prev
    if not cfg:
        cfg = {'hl': 120, 'ws': 0.4, 'f': 0.5, 's': 0.0, 'wm': 0.5}
        rep = rep or {'note': 'default settings (backtest had too little data)'}
    print('settings:', cfg)
    today = dt.datetime.now(dt.timezone.utc).date()
    asof = today.toordinal() + 1
    sea = max(m['sea'] for m in ms)
    MODELS = {}

    def models_at(day):
        """The three divisions' fitted models using ONLY matches before `day` (so a game that has been played is predicted as it looked BEFORE kick-off)."""
        if day not in MODELS:
            out = {}
            for dv in ('E1', 'E2', 'E3'):
                rows = [m for m in ms if m['div'] == dv]
                xc = xg_coeffs([m for m in rows if m['o'] < day])
                out[dv] = (fit_div(rows, day, cfg['hl'], 'g', None), fit_div(rows, day, cfg['hl'], 'x', xc), xc)
            MODELS[day] = out
        return MODELS[day]
    models = models_at(asof)
    played = {}
    for m in ms: played[(m['d'], m['h'], m['a'])] = m
    # ---- market prices for the games still to come
    odds = {}
    try:
        for o in json.load(open(D('odds.json'), encoding='utf-8')).get('fixtures', []):
            odds.setdefault((o['h'], o['a']), []).append(o)
    except Exception:
        pass
    # ---- predictions for every unfinished fixture in the next ~6 weeks
    preds, now = [], dt.datetime.now(dt.timezone.utc)
    last_played = {}
    for m in ms:
        for t in (m['h'], m['a']): last_played[t] = max(last_played.get(t, 0), m['o'])
    for gw in st['fx']:
        for f in gw['g']:
            fid, hid, aid, ko, status = f[0], f[1], f[2], f[3], f[4]
            if not ko: continue
            kd = dt.datetime.fromisoformat(ko.replace('Z', '+00:00'))
            done = bool(re.search('complete|final|full', str(status or ''), re.I))
            if final_status(status) and not done: continue                       # postponed / cancelled: nothing to predict
            if done and not (now - dt.timedelta(days=16) <= kd < now): continue  # finished games are kept for two weeks so Wrapped can compare "what the model said" with what happened
            if not done and (kd < now - dt.timedelta(hours=4) or kd > now + dt.timedelta(days=45)): continue
            if hid not in clubs or aid not in clubs: continue
            h, a = clubs[hid]['name'], clubs[aid]['name']
            dv = comp_of.get(h)
            if not dv or comp_of.get(a) != dv: continue
            g, x, xc = (models_at(kd.date().toordinal()) if done else models)[dv]
            Lg, Lx = lam(g, h, a, cfg['f'], cfg['s']), lam(x, h, a, cfg['f'], cfg['s'])
            mk = None
            for o in odds.get((h, a), []):
                try:
                    if o.get('date') and abs((dt.date.fromisoformat(o['date']) - kd.date()).days) > 1: continue
                    mk = solve_market([o['ph'], o['pd'], o['pa']], o.get('ov25'))
                except Exception:
                    pass
                if mk: break
            if mk is None and done:  # a finished game: the market's closing price for it is in the results file
                pm = played.get((kd.date().isoformat(), h, a)) or played.get(((kd - dt.timedelta(days=1)).date().isoformat(), h, a)) or played.get(((kd + dt.timedelta(days=1)).date().isoformat(), h, a))
                if pm and pm.get('mk'):
                    try: mk = solve_market(pm['mk'], pm.get('ov25'))
                    except Exception: pass
            M = combine(Lg, Lx, cfg['ws'], mk, cfg['wm'])
            if M is None: continue
            F = full(*M)
            comps = [v for v in (Lg, Lx, mk) if v]
            spread = max((abs(math.log(c[i] / M[i])) for c in comps for i in (0, 1)), default=0.0)
            nh, na = (g['cnt'].get(h, 0) if g else 0), (g['cnt'].get(a, 0) if g else 0)
            cf = 35 + min(25, (min(nh, na) / 20) * 25) + (20 if mk else 0) + (10 if Lx else 0) + (10 if spread < 0.12 else 5 if spread < 0.25 else 0)
            rest = lambda t: (dt.datetime.fromisoformat(ko.replace('Z', '+00:00')).date().toordinal() - last_played[t]) if t in last_played else None
            preds.append({'id': fid, 'gw': gw['n'], 'h': h, 'a': a, 'ko': ko, 'lh': round(M[0], 3), 'la': round(M[1], 3),
                          'ph': round(F['ph'], 4), 'pd': round(F['pd'], 4), 'pa': round(F['pa'], 4), 'csh': round(F['csh'], 4), 'csa': round(F['csa'], 4),
                          'btts': round(F['btts'], 4), 'o15': round(F['o15'], 4), 'o25': round(F['o25'], 4), 'o35': round(F['o35'], 4), 'score': F['score'],
                          'parts': {'goals': [round(v, 3) for v in Lg] if Lg else None, 'shots': [round(v, 3) for v in Lx] if Lx else None, 'market': [round(v, 3) for v in mk] if mk else None},
                          'form': [round(g['form'][h][0], 3) if g and h in g['form'] else None, round(g['form'][a][0], 3) if g and a in g['form'] else None],
                          'past': 1 if done else 0, 'n': [nh, na], 'cf': int(min(100, round(cf))), 'spread': round(spread, 3), 'rest': [rest(h), rest(a)]})
    preds.sort(key=lambda p: (p['ko'], p['id']))
    stamp = now.strftime('%Y-%m-%dT%H:%M:%SZ')
    # ---- team ratings file
    ts = team_stats(ms, sea)
    ratings = {}
    for c in st['clubs']:
        dv = COMP.get(c['comp']); name = c['name']
        g, x, _ = models.get(dv, (None, None, None))
        r = dict(ts.get(name, {}))
        r['div'] = dv
        if g and name in g['att']:
            r.update({'att': round(g['att'][name], 3), 'def': round(g['de'][name], 3), 'hfa': round(g['hfa'], 3), 'mu': round(g['mu'], 3), 'form': [round(v, 3) for v in g['form'][name]]})
        if x and name in x['att']:
            r.update({'xatt': round(x['att'][name], 3), 'xdef': round(x['de'][name], 3)})
        if name in last_played: r['rest'] = today.toordinal() - last_played[name]
        ratings[name] = r
    def dump(name, obj):
        p = D(name); tmp = p + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as fh: json.dump(obj, fh, separators=(',', ':'), ensure_ascii=False)
        os.replace(tmp, p)
    if not preds and not quick and os.path.exists(D('predictions.json')):
        print('no upcoming fixtures found; predictions.json left as it was')
    else:
        dump('predictions.json', {'updated': stamp, 'settings': cfg, 'matches': len(ms), 'lastMatch': dt.date.fromordinal(ms[-1]['o']).isoformat(), 'fixtures': preds})
    dump('team-ratings.json', {'updated': stamp, 'season': sea, 'settings': cfg, 'teams': ratings})
    rep = dict(rep); rep['updated'] = stamp; rep['matches'] = len(ms); rep['predictions'] = len(preds)
    dump('model-report.json', rep)
    print(f'wrote {len(preds)} predictions, {len(ratings)} club ratings')
    if rep.get('model'):
        print('backtest model   :', rep['model']); print('backtest market  :', rep.get('market')); print('backtest baseline:', rep.get('baseline')); print('blend with market:', rep.get('blendWithMarket'))


if __name__ == '__main__':
    main()
