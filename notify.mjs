// Free notification sender. Runs in GitHub Actions. Compares the live player feed with the last run
// and sends one OneSignal push per event to people whose team contains that player.
import fs from 'node:fs';
const {ONESIGNAL_APP_ID:APP,ONESIGNAL_API_KEY:KEY,SITE_URL:SITE,FEED_URL:FEED}=process.env;
// CHECK ONCE: map these to the real field names in your feed (data/fefl-stats.json or players.json)
const F={id:'id',name:'name',pos:'position',goals:'goals',assists:'assists',conceded:'goalsConceded',cs:'cleanSheet',red:'redCards',yellow:'yellowCards',pens:'penaltiesSaved'};
const D=await (await fetch(FEED)).json(),G=Object.fromEntries((D.fx||[]).flatMap(r=>r.g||[]).map(g=>[g[0],[g[5],g[6],g[1],g[2]]])),cur=Object.fromEntries((D.players||[]).map(p=>[p[F.id],p]));
const file='data/notify-last.json',snap=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):null,prev=snap&&snap.p,pg=(snap&&snap.g)||{};
fs.mkdirSync('data',{recursive:true});fs.writeFileSync(file,JSON.stringify({p:cur,g:G}));
if(!prev)process.exit(0); // first run only records a baseline
const sn=p=>String(p[F.name]).split(' ').slice(-1)[0],up=(a,b,k)=>(b[F[k]]||0)>(a[F[k]]||0);
const send=async(msg,type,own,extra=[])=>{const filters=[{field:'tag',key:'p_'+own,relation:'exists'},{operator:'AND'},{field:'tag',key:'n_'+type,relation:'=',value:'1'}];
 for(const e of extra)filters.push({operator:'AND'},{field:'tag',key:'p_'+e,relation:'not_exists'});
 const post=f=>fetch('https://api.onesignal.com/notifications?c=push',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Key '+KEY},body:JSON.stringify({app_id:APP,target_channel:'push',filters:f,headings:{en:'FEFL Graphing'},contents:{en:msg},url:SITE})});
 await post(filters);
 await post([{field:'tag',key:'b_'+own,relation:'exists'},{operator:'AND'},{field:'tag',key:'p_'+own,relation:'not_exists'}])}; // bell on a player not in your team
for(const id in cur){const a=prev[id],b=cur[id];if(!a)continue;const d=b[F.pos];
 if(up(a,b,'goals')){ // a goal and an assist in the same run go out as ONE message
  const as=Object.keys(cur).find(k=>prev[k]&&up(prev[k],cur[k],'assists')&&k!=id);
  await send(sn(b)+' scored'+(as?' (assist: '+sn(cur[as])+')':''),'gl',id);
  if(as)await send(sn(cur[as])+' assisted '+sn(b),'as',as,[id])}
 else if(up(a,b,'assists')&&!Object.keys(cur).some(k=>prev[k]&&up(prev[k],cur[k],'goals')))await send(sn(b)+' assisted','as',id);
 if(up(a,b,'conceded')&&/^(GK|DEF)/i.test(d))await send('Goal conceded: '+sn(b)+' loses clean sheet points','gc',id);
 if(up(a,b,'red'))await send(sn(b)+' sent off','rc',id);
 if(up(a,b,'yellow'))await send(sn(b)+' booked','yc',id);
 if(up(a,b,'pens'))await send(sn(b)+' saved a penalty','pen',id)}

// Match bells: anyone who rang the bell on a fixture (tag m_<gameId>) hears every goal in it
const nm=i=>{const t=D.teams&&D.teams[i];return(t&&(t.name||t.tm||t))||'Team '+i};
for(const id in G){const a=pg[id],b=G[id];if(!a||b[0]==null||b[1]==null)continue;
 if(+b[0]+ +b[1]>(+a[0]||0)+(+a[1]||0))await fetch('https://api.onesignal.com/notifications?c=push',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Key '+KEY},body:JSON.stringify({app_id:APP,target_channel:'push',filters:[{field:'tag',key:'m_'+id,relation:'exists'}],headings:{en:'Goal'},contents:{en:nm(b[2])+' '+b[0]+' - '+b[1]+' '+nm(b[3])},url:SITE})})}
