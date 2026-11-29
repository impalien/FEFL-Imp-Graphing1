// Prints 1 if a game window is open (30 min before kick-off to 8 h after), else 0. Needs no install: reads the published stats file.
import fs from 'node:fs';
try {
  const d = JSON.parse(fs.readFileSync('data/fefl-stats.json', 'utf8'));
  const now = Date.now(), H = 36e5;
  const kicks = (d.fx || []).flatMap((r) => r.g || []).map((g) => g[3] && new Date(g[3]).getTime()).filter(Boolean);
  console.log(kicks.some((k) => now >= k - 0.5 * H && now <= k + 8 * H) ? '1' : '0');
} catch { console.log('1'); } // no data yet: be safe and run
