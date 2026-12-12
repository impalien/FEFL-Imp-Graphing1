[README.md](https://github.com/user-attachments/files/36257675/README.md)
# FEFL-Imp-Graphing1
Here's the graphing tool to easily create useful scatter graphs for FEFL in minutes
# FEFL-Imp-Graphing1
Here's the graphing tool to easily create useful scatter graphs for FEFL in minutes

## Admin player scraper (search a player, scrape just him)
`worker/fefl-player.js` is a tiny Cloudflare Worker that reads the same public Fantasy EFL files as the collector and hands back **one** player.

1. Cloudflare dashboard > Workers & Pages > Create > Hello World > Edit code > paste `worker/fefl-player.js` > Deploy.
2. On the site, as admin: top-right account button > **Scrape a player** > paste the worker address > Save address.
3. Search a name or club, tap **Scrape**. The player is fixed on every device (it is shared state) until the collector's own export is newer than the scrape, then the collector value is used again.

## Club Elo (third opinion for fixture predictions)
`scripts/elo_scrape.py` (workflow `Club Elo ratings`, daily) writes `data/elo.json` from clubelo.com's free CSV API. The site turns the Elo gap plus home advantage into a win chance and nudges its expected goals a little (6%, up to 18% if it disagrees a lot). If `data/elo.json` does not exist yet the site simply ignores it. Run the workflow once by hand (Actions > Club Elo ratings > Run workflow) and check its log: it lists any club it could not match, and you can add an alias in `EXTRA`.

## Collector changes (Dec 2026)
- The export keeps every player Fantasy EFL still lists (before, a player with no appearances yet was dropped, so new signings and squad players were missing).
- Per-game stat lines use the last snapshot **before either club's next game** instead of a fixed kick-off + 4 hours, so late-posted stats are no longer frozen as zeros; the "before" snapshot may be up to 3 days old (a missed run no longer loses the game); a game is only frozen 45 minutes after it was first seen as finalised and only if it looks like a whole game (14+ appearances). Frozen rows that look thin are rebuilt automatically. No database migration is needed.
- More history is exported (last 6 rounds of per-game lines) and rebuilt for 21 days.
