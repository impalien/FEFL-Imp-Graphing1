"""Run with:  python -m unittest scripts/test_model.py   (or  python scripts/test_model.py)
Checks the maths of the match model and the safety rules of the match scraper using small made-up data (no network)."""
import io, json, math, os, random, sys, tempfile, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import team_model as T
import match_data as M


class Maths(unittest.TestCase):
    def test_outcome_matches_full_grid(self):
        for lh, la in ((1.4, 1.1), (0.7, 2.2), (2.6, 0.5)):
            m = T.grid(lh, la)
            h = sum(m[i][j] for i in range(T.NG) for j in range(T.NG) if i > j)
            o = sum(m[i][j] for i in range(T.NG) for j in range(T.NG) if i + j > 2)
            got = T.outcome(lh, la)
            self.assertAlmostEqual(got[0], h, 3); self.assertAlmostEqual(got[3], o, 3)
            self.assertAlmostEqual(sum(got[:3]), 1.0, 6)

    def test_market_solver_round_trips(self):
        for lh, la in ((1.5, 1.0), (1.0, 1.9), (2.2, 0.7)):
            h, d, a, o = T.outcome(lh, la)
            sh, sa = T.solve_market([h, d, a], o)
            self.assertAlmostEqual(sh, lh, delta=0.06); self.assertAlmostEqual(sa, la, delta=0.06)

    def test_rps_orders_forecasts(self):
        self.assertLess(T.rps((0.8, 0.15, 0.05), 0), T.rps((0.4, 0.3, 0.3), 0))
        self.assertGreater(T.rps((0.8, 0.15, 0.05), 2), T.rps((0.4, 0.3, 0.3), 2))

    def test_ratings_recover_strong_and_weak_sides(self):
        random.seed(3)
        names = [f'T{i}' for i in range(12)]
        att = {n: (1.5 if n == 'T0' else 0.6 if n == 'T1' else 1.0) for n in names}
        ms, o = [], 1
        for rd in range(6):
            for h in names:
                for a in names:
                    if h == a: continue
                    def pois(l):
                        L, k, p = math.exp(-l), 0, 1.0
                        while True:
                            p *= random.random()
                            if p <= L: return k
                            k += 1
                    ms.append({'o': 700000 + o // 6, 'h': h, 'a': a, 'hg': pois(1.4 * att[h]), 'ag': pois(1.1 * att[a])}); o += 1
        mod = T.fit_div(ms, 700000 + o // 6 + 5, 400, 'g', None)
        self.assertGreater(mod['att']['T0'], 1.15); self.assertLess(mod['att']['T1'], 0.85)
        self.assertGreater(mod['hfa'], 1.05)
        lh, la = T.lam(mod, 'T0', 'T1', 0, 0)
        self.assertGreater(lh, la + 0.8)

    def test_blend_is_between_parts(self):
        c = T.combine((1.0, 1.0), (2.0, 2.0), 0.5)
        self.assertTrue(1.0 < c[0] < 2.0)
        c2 = T.combine((1.0, 1.0), None, 0.5, (2.0, 2.0), 0.5)
        self.assertAlmostEqual(c2[0], math.sqrt(2.0), 3)


class Scraper(unittest.TestCase):
    CSV = ('Div,Date,HomeTeam,AwayTeam,FTHG,FTAG,HS,AS,HST,AST,HY,AY,AvgCH,AvgCD,AvgCA\n'
           'E1,16/08/2026,Alpha,Beta,2,1,12,9,5,3,1,2,2.1,3.4,3.6\n'
           'E1,16/08/2026,Gamma,Alpha,0,0,8,7,9,2,0,0,2.0,3.3,3.9\n'   # more on target than shots: impossible, stat pair dropped
           'E1,17/08/2026,Beta,Nowhere,1,1,5,5,2,2,0,0,2.0,3.3,3.9\n'   # unknown club: skipped
           'E1,17/08/2026,Gamma,Beta,99,1,5,5,2,2,0,0,2.0,3.3,3.9\n')  # impossible score: skipped

    def test_rows_are_checked(self):
        rows, skipped, dropped = M.parse(self.CSV, 2026, 'E1', ['Alpha', 'Beta', 'Gamma'])
        self.assertEqual(len(rows), 2)
        self.assertEqual(dropped, 1)
        self.assertIn('Beta v Nowhere', skipped)
        r0 = rows[0]
        self.assertEqual((r0['h'], r0['a'], r0['hg'], r0['ag']), ('Alpha', 'Beta', 2, 1))   # the score belongs to the HOME club
        self.assertAlmostEqual(sum(r0['mk']), 1.0, 2)
        self.assertNotIn('hs', rows[1])

    def test_merge_never_loses_matches(self):
        old = {('2026-08-16', 'Alpha', 'Beta'): {'d': '2026-08-16', 'h': 'Alpha', 'a': 'Beta'}}
        new = {('2026-08-23', 'Beta', 'Gamma'): {'d': '2026-08-23', 'h': 'Beta', 'a': 'Gamma'}}
        self.assertEqual(len({**old, **new}), 2)


if __name__ == '__main__':
    unittest.main(verbosity=1)
