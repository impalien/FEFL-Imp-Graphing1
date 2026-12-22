"""Minutes played, automatically, from ESPN's free public match data. Names, clubs and every other stat come from Fantasy EFL.
Writes data/players.json. The first run backfills the season; later runs only read newly finished games."""
import json, re, time, datetime as dt, unicodedata, urllib.request, pathlib
FEFL='https://fantasy.efl.com/json/fantasy/'; ESPN='https://site.api.espn.com/apis/site/v2/sports/soccer/'
OUT=pathlib.Path('data/players.json')

def get(url):
    for i in range(4):
        u=url.replace('//site.api.espn','//site.web.api.espn') if i%2 else url
        try:
            with urllib.request.urlopen(urllib.request.Request(u,headers={'User-Agent':'Mozilla/5.0','Accept':'application/json'}),timeout=20) as r: return json.load(r)
        except Exception:
            if i==3: raise
            time.sleep(2*(i+1))

def norm(s):
    s=unicodedata.normalize('NFD',str(s or '')).encode('ascii','ignore').decode().lower()
    return ' '.join(re.sub(r'[^a-z ]',' ',s.replace('-',' ')).split())
def core(s): return ' '.join(w for w in norm(s).split() if w not in {'afc','fc','the','town','city','united','utd','athletic','rovers','wanderers','albion','county'})

ALIAS={'milton keynes dons':'mk dons','mk dons':'milton keynes dons','wolverhampton wanderers':'wolves','west bromwich albion':'west brom'}

def club(team,squads):
    names=[team.get('displayName'),team.get('shortDisplayName'),team.get('location')]
    names+=[ALIAS.get(norm(n)) for n in names]
    for f in (norm,core):
        hit=[s for s in squads if {f(s.get('name')),f(s.get('shortName'))}&{f(n) for n in names if n}-{''}]
        if len(hit)==1: return hit[0]['id']

def player(name,pool):
    n=norm(name); last=n.split()[-1] if n else ''
    full=lambda p:norm(f"{p.get('firstName','')} {p.get('lastName','')}")
    sur=[p for p in pool if norm(p.get('lastName') or p.get('displayName')).split()[-1:]==[last]]
    for hit in ([p for p in pool if n in (full(p),norm(p.get('displayName')))],
                [p for p in sur if full(p)[:1]==n[:1]], sur):
        if len(hit)==1: return hit[0]

def minutes(summary):
    """{espn team id: (team, {name: [minutes,goals,assists,saves,yellow,red]})}, or None if the line-ups are not complete yet."""
    out={}; on={}; who={}
    for side in summary.get('rosters') or []:
        t=side['team']; roster=side.get('roster') or []
        if sum(bool(x.get('starter')) for x in roster)!=11: return None
        out[t['id']]=(t,{})
        for x in roster:
            a=x['athlete']; st={s.get('name'):int(s.get('value') or 0) for s in x.get('stats') or []}
            who[a['id']]=(t['id'],a['displayName'],[st.get(k,0) for k in ('totalGoals','goalAssists','saves','yellowCards','redCards')])
            if x.get('starter'): on[a['id']]=0
    if len(out)!=2: return None
    played={}
    for e in summary.get('keyEvents') or []:
        kind=((e.get('type') or {}).get('text') or '').lower()
        m=re.match(r'\d+',(e.get('clock') or {}).get('displayValue') or '')
        if not m: continue
        m=min(int(m[0]),90); ids=[p['athlete']['id'] for p in e.get('participants') or [] if p.get('athlete')]
        if 'substitution' in kind:
            off=[i for i in ids if i in on]; new=[i for i in ids if i not in on]   # order-independent
            for i in off[:1]: played[i]=m-on.pop(i)
            for i in new[:1]: on[i]=m
        elif 'red' in kind:
            for i in ids[:1]:
                if i in on: played[i]=m-on.pop(i)
    for i,start in on.items(): played[i]=90-start
    for i,m in played.items():
        if i in who: out[who[i][0]][1][who[i][1]]=[max(1,m),*who[i][2]]
    return out

def main():
    squads=get(FEFL+'squads.json'); people=get(FEFL+'players.json'); rounds=get(FEFL+'rounds.json')
    old=json.loads(OUT.read_text()) if OUT.exists() else {}
    mine=old.get('source')=='espn+fefl2'
    done=set(old.get('done',[])) if mine else set()
    mins={p['id']:p['m'] for p in old.get('players',[])} if mine else {}
    last={p['id']:p.get('last',[]) for p in old.get('players',[])} if mine else {}
    games={s['id']:(old.get('teams',{}).get(s['name'],{}).get('n',0) if mine else 0) for s in squads}
    start=min(g['date'] for r in rounds for g in r.get('games',[]))[:10]
    day=dt.date.fromisoformat(start); today=dt.date.today(); total=new=0; missed=set()
    while day<=today:
        end=min(day+dt.timedelta(days=27),today)
        for lg in ('eng.2','eng.3','eng.4'):
            for e in sorted(get(f'{ESPN}{lg}/scoreboard?dates={day:%Y%m%d}-{end:%Y%m%d}&limit=500').get('events',[]),key=lambda e:e['date']):
                if not e['status']['type'].get('completed'): continue
                total+=1
                if e['id'] in done: continue
                try: res=minutes(get(f"{ESPN}{lg}/summary?event={e['id']}"))
                except Exception as x: print('skip',e['id'],x); continue
                if not res: continue
                ids=[club(team,squads) for team,_ in res.values()]
                if not all(ids):   # never half-add a match: it is retried next run
                    missed.update(t.get('displayName') for t,_ in res.values() if not club(t,squads)); continue
                score={x['team']['id']:int(x.get('score') or 0) for x in e['competitions'][0]['competitors']}
                for c,(tid,(team,names)) in zip(ids,res.items()):
                    against=sum(v for k,v in score.items() if k!=tid); played=set(); date=e['date'][:10]
                    games[c]+=1; pool=[p for p in people if p['squadId']==c]
                    for name,m in names.items():
                        p=player(name,pool)
                        if not p: missed.add(name); continue
                        k=str(p['id']); played.add(k); mins[k]=mins.get(k,0)+m[0]
                        last[k]=(last.get(k,[])+[[date,*m,0,against]])[-8:]
                    # a game missed (benched, injured, left out) counts as 0 minutes, so expected minutes react to it
                    for p in pool:
                        k=str(p['id'])
                        if k in mins and k not in played: last[k]=(last.get(k,[])+[[date,0,0,0,0,0,0,0,against]])[-8:]
                done.add(e['id']); new+=1
        day=end+dt.timedelta(days=1)
    if missed: print('not matched:',sorted(filter(None,missed))[:60])
    if not new: return print('no new matches')
    if not mine and len(done)<0.8*total: raise SystemExit(f'only {len(done)}/{total} read: keeping the old file')
    K=dict(g='goalsScored',a='assists',sot='shotsOnTarget',kp='keyPasses',tk='tackles',int='interceptions',blk='blocks',clr='clearances',sv='saves')
    name={s['id']:s['name'] for s in squads}
    rows=[dict(id=str(p['id']),n=p.get('displayName') or f"{p.get('firstName','')} {p.get('lastName','')}".strip(),t=name.get(p['squadId']),
               pos=p.get('position'),apps=p.get('appearances',0),m=mins[str(p['id'])],last=last.get(str(p['id']),[]),**{k:p.get(v,0) for k,v in K.items()})
          for p in people if str(p['id']) in mins]
    teams={name[c]:dict(n=n,cn=n,clr=sum(p.get('clearances',0) or 0 for p in people if p['squadId']==c)) for c,n in games.items()}
    OUT.write_text(json.dumps(dict(updated=dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds'),season=old.get('season',int(start[:4])),
        source='espn+fefl2',matches_total=total,matches_done=len(done),complete=len(done)==total,done=sorted(done),teams=teams,players=rows),separators=(',',':')))
    print(f'{new} new, {len(done)}/{total} matches, {len(rows)} players')

if __name__=='__main__': main()
