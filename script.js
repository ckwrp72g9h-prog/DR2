/* Dead Reckoning, one file, hosted on GitHub Pages.
   Rounds: pin, zone or hidden destination; optional Street View finish and detours; journeys of several legs and a walk home.
   Score: distance error, x late factor, x detour misses, plus under-time and perfect bonuses. Values are in CFG; Settings overrides them.
   State: localStorage "deadreckoning.v1". Services: Maps JavaScript (+ map ID to rotate with names hidden),
   Maps Embed, Street View Static, Routes, Elevation; OpenStreetMap via Overpass. One referrer-restricted key.
   Decisions, known issues, setup and the test checklist are in the Build 25 handoff PDF. */
/* ---------- config (all tuning values live here) ---------- */
// Gameplay values a future settings panel can change (read at time of use).
const CFG={
  lineM:10,perfectM:10,perfectBonus:.1,
  parMult:.9, timeBonus:.1, bothBonus:.25, // par tightening; bonus for under par; for perfect and under par (not added to the others)
  // Street View: line across the road, each way
  arriveM:25,                      // full marks within this distance
  zoneFrac:.2, zoneMinM:100,       // zone radius: share of leg distance, with a minimum
  zoneOffsetFrac:.4,               // how far the target can sit from the zone centre
  walkMps:1.2, climbM:7,            // walking speed; extra metres of effort per metre climbed
  limitFactor:2, latePenalty:.5, mPerPt:5, t1:500, t2:1000, t3:2000,
  detourN:2, detourR:40, detourOff:.2, detourCost:.2,
  svM:50, breakM:20,                          // Street View unlocks inside this distance
  panoM:40,
  gridStepM:500, gridZoneM:150,   // grid spacing; zone radius round a chosen corner                        // a destination may move this far to sit on Street View imagery
  homeArriveM:30, homeAccM:30,     // walk home finishes itself: distance and GPS accuracy needed
  lightRedM:150, lightGreenM:75,   // light: red beyond the first, green inside the second, else orange
  blinkFastMs:350, blinkSlowMs:1800, blinkSolidM:12 // under about 3 flashes a second
};
const TIERS=[{m:500,name:'Short'},{m:1000,name:'Medium'},{m:2000,name:'Long'}];
const maxFor=D=>Math.round(D/CFG.mPerPt);   // max points: 1 per 5 m of straight-line distance
const parFor=D=>Math.round(Math.max(120,Math.round(D*1.3/CFG.walkMps/60)*60)*CFG.parMult); // par seconds: 1.3x detour at 1.2 m/s
const roundCfg=()=>({latePenalty:CFG.latePenalty,detourCost:CFG.detourCost,timeBonus:CFG.timeBonus,bothBonus:CFG.bothBonus}); // fixed when a round starts
const timeMult=(t,par,limit,pen)=>t<=par?1:Math.max(1-pen,1-pen*(t-par)/(limit-par)); // bonuses for being under par are added in finish()
const WEDGE_HALF_DEG=45;           // journey legs: each direction option is a 90 degree wedge (axis plus or minus this)
const ORIGIN_MIN_M=100;            // within this of the origin, "closer" and "around" have no meaning
const CORR_MIN_M=150;              // ground within this distance of the walked trail counts as explored
const CORR_MAX_M=300;              // the distance widens by CORR_GAP_FRAC x the length of an untracked gap, up to this
const CORR_GAP_FRAC=.15;
const OVERLAP_WARN=.5;             // warn when the chosen "around" side is more than this fraction explored
const FIX_OK_ACC_M=65;             // a fix must be this accurate to change stage
const FIX_MAX_ACC_M=100;           // fixes worse than this are ignored entirely
const FIX_STALE_MS=30000;          // stage changes ignore fixes older than this
const LIVE_STALE_MS=15000;         // the live distance shows "..." if the fix is older than this
const GAP_MS=60000;                // a pause in tracking longer than this is drawn dotted on the result map
const DECL=12.7;                   // magnetic declination for Sydney, degrees east (drifts slowly)
const KEY='deadreckoning.v1';
const BUILD='25';

/* ---------- helpers ---------- */
const $=s=>document.querySelector(s);
const rad=d=>d*Math.PI/180;
function dist(a,b){const R=6371000,x=Math.sin(rad(b.lat-a.lat)/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(rad(b.lng-a.lng)/2)**2;return 2*R*Math.asin(Math.sqrt(x));}
function dest(p,brg,d){const R=6371000,k=d/R,a=rad(p.lat),o=rad(p.lng);const a2=Math.asin(Math.sin(a)*Math.cos(k)+Math.cos(a)*Math.sin(k)*Math.cos(brg));const o2=o+Math.atan2(Math.sin(brg)*Math.sin(k)*Math.cos(a),Math.cos(k)-Math.sin(a)*Math.sin(a2));return{lat:a2*180/Math.PI,lng:o2*180/Math.PI};}
const fix=p=>({lat:p.coords.latitude,lng:p.coords.longitude,acc:p.coords.accuracy,t:Date.now()});
const km=m=>m>=1000?(m/1000).toFixed(2)+' km':Math.round(m)+' m';
const fmt=s=>{const h=Math.floor(s/3600),m=Math.floor(s%3600/60),r=s%60;return(h?h+':'+String(m).padStart(2,'0'):m)+':'+String(r).padStart(2,'0');};
function show(id){document.querySelectorAll('.screen').forEach(e=>e.classList.toggle('on',e.id===id));window.scrollTo(0,0);}

let S={active:null,history:[]};
try{S=JSON.parse(localStorage.getItem(KEY))||S;}catch(e){}
S.labels=S.labels!==false;S.mode=S.mode||'classic';S.guide=S.guide||'number';S.key=S.key||'';S.sv=S.sv??S.mode==='staged';S.dest=S.dest||(S.mode==='staged'?'zone':'pin');S.det=!!S.det;S.timed=S.timed??true;S.cfg=S.cfg||{};if(!S.gmaps){S.gmaps=1;S.labels=false;}delete S.cartoKey;S.history=S.history||[];S.journey=S.journey||null;
if(S.guide==='frozen')S.guide='number';if(S.custom?.guide==='frozen')S.custom.guide='number';
const save=()=>{try{localStorage.setItem(KEY,JSON.stringify(S));}catch(e){}};

/* ---------- location ---------- */
function getFix(){return new Promise((res,rej)=>{
  if(!navigator.geolocation)return rej(new Error('This browser has no location support.'));
  let best=null,done=false,id=null;const t0=Date.now();
  const end=(f,e)=>{if(done)return;done=true;if(id!==null)navigator.geolocation.clearWatch(id);f?res(f):rej(e);};
  id=navigator.geolocation.watchPosition(p=>{const f=fix(p);if(!best||f.acc<best.acc)best=f;if(best.acc<=25||Date.now()-t0>12000)end(best);},e=>end(best,e),{enableHighAccuracy:true,maximumAge:0,timeout:15000});
  setTimeout(()=>end(best,new Error('No GPS fix. Move somewhere with a clearer sky view and try again.')),15000);
});}

/* ---------- journey: wedges and explored ground ---------- */
// JOURNEY-BLOCK-START
const angDiff=(a,b)=>Math.abs(((a-b)%360+540)%360-180);   // smallest angle between two bearings, degrees
const toXY=(p,o)=>({x:rad(p.lng-o.lng)*Math.cos(rad(o.lat))*6371000,y:rad(p.lat-o.lat)*6371000}); // metres east/north of o
function segDist(p,a,b){
  const dx=b.x-a.x,dy=b.y-a.y,l2=dx*dx+dy*dy;
  let t=l2?((p.x-a.x)*dx+(p.y-a.y)*dy)/l2:0;t=Math.max(0,Math.min(1,t));
  return Math.hypot(p.x-(a.x+t*dx),p.y-(a.y+t*dy));
}
// Every walked segment of the journey so far, in metres around ref, with its corridor radius.
// Fixes are joined by straight lines within a leg only; a stretch with no tracking (screen off) gets a wider corridor.
function trailSegs(ref){
  const segs=[];
  for(const leg of S.journey.legs){
    const P=leg.path;
    if(P.length===1){const a=toXY(P[0],ref);segs.push({a,b:a,w:CORR_MIN_M});}
    for(let i=1;i<P.length;i++){
      const u=P[i-1],v=P[i],len=dist(u,v),lost=(v.t-u.t)>GAP_MS&&len>40; // same test as the dotted lines on the result map
      segs.push({a:toXY(u,ref),b:toXY(v,ref),w:lost?Math.min(CORR_MAX_M,CORR_MIN_M+CORR_GAP_FRAC*len):CORR_MIN_M});
    }
  }
  return segs;
}
const isCovered=(p,segs)=>segs.some(g=>segDist(p,g.a,g.b)<=g.w);
// "Around": sample each side wedge at half, three-quarters and full leg distance, and choose the less-covered side.
// Left = counterclockwise around the origin, right = clockwise (facing away from the origin).
function pickSide(D,b0,segs){
  const score=axis=>{let n=0,c=0;for(const f of[.5,.75,1])for(const off of[-40,-20,0,20,40]){const b=rad(axis+off),r=f*D;n++;if(isCovered({x:r*Math.sin(b),y:r*Math.cos(b)},segs))c++;}return c/n;};
  const L=score(b0-90),R=score(b0+90);
  const side=L===R?(Math.random()<.5?'left':'right'):(L<R?'left':'right');
  return{side,ov:Math.min(L,R),other:side==='left'?'right':'left'};
}
// JOURNEY-BLOCK-END

/* ---------- target picking (snaps to walkable OpenStreetMap nodes) ---------- */
const OVERPASS=['https://overpass-api.de/api/interpreter','https://overpass.private.coffee/api/interpreter','https://overpass.openstreetmap.fr/api/interpreter','https://maps.mail.ru/osm/tools/overpass/api/interpreter','https://overpass.kumi.systems/api/interpreter'];
async function overpass(q){
  const errs=[],end=Date.now()+20000;
  for(const url of OVERPASS){
    if(end-Date.now()<1000)break;
    const host=new URL(url).hostname;
    const c=new AbortController();const to=setTimeout(()=>c.abort(),Math.min(12000,end-Date.now()));
    try{
      const r=await fetch(url,{method:'POST',body:'data='+encodeURIComponent(q),headers:{'Content-Type':'application/x-www-form-urlencoded'},signal:c.signal});
      const t=await r.text();
      if(!r.ok)throw new Error('status '+r.status);
      let j;try{j=JSON.parse(t);}catch(e){throw new Error('not JSON: '+t.slice(0,80).replace(/\s+/g,' '));}
      if(j.remark&&!(j.elements&&j.elements.length))throw new Error(j.remark.slice(0,80));
      return j;
    }catch(e){errs.push(host+': '+(e.name==='AbortError'?'timed out':e.message));}
    finally{clearTimeout(to);}
  }
  throw new Error('OpenStreetMap data servers failed. '+errs.join(' | '));
}
// Returns the panorama's own position and id, or null if there is none. Throws if it cannot be checked.
// Road direction at a panorama, or null at junctions and where unclear (scored from the point).
async function roadDir(pano){
  try{
    await loadMaps();await google.maps.importLibrary('streetView');
    const{data}=await new google.maps.StreetViewService().getPanorama({pano});
    const h=data.links.map(l=>l.heading);
    return h.length===1||(h.length===2&&Math.abs((h[0]-h[1]+360)%360-180)<=35)?h[0]:null;
  }catch(e){return null;}
}
async function panoAt(p){
  let j;
  try{j=await(await fetch('https://maps.googleapis.com/maps/api/streetview/metadata?location='+p.lat+','+p.lng+'&radius='+CFG.panoM+'&source=outdoor&key='+encodeURIComponent(S.key))).json();}
  catch(e){throw new Error('Could not check Street View coverage. Check your connection and try again.');}
  if(j.status==='ZERO_RESULTS')return null;
  if(j.status!=='OK')throw new Error('Could not check Street View coverage ('+j.status+'). Enable the Street View Static API for your key.');
  if(!/^©\s*(\d{4}\s*)?Google\b/.test(j.copyright||''))return null;
  return{lat:j.location.lat,lng:j.location.lng,pano:j.pano_id};
}
const PATHS='[highway~"^(footway|pedestrian|residential|living_street|path|tertiary|unclassified|cycleway)$"][access!~"private|no"]';
let usedFallback=false;
// Nearest walkable spot to each raw point (or null): OpenStreetMap, else the end of a Google walking route.
async function snap(s,raw,around,max){
  if(!usedFallback)try{
    const j=await overpass('[out:json][timeout:25];('+raw.map(p=>`way(around:${around},${p.lat},${p.lng})${PATHS};`).join('')+');out geom;');
    const pts=(j.elements||[]).flatMap(w=>(w.geometry||[]).filter(Boolean).map(g=>({lat:g.lat,lng:g.lon})));
    return raw.map(c=>{let best=null,bd=max;for(const p of pts){const d=dist(c,p);if(d<bd){bd=d;best=p;}}return best;});
  }catch(e){usedFallback=true;}
  return Promise.all(raw.map(async c=>{const r=await route(s,c),q=r&&r.path[r.path.length-1];return q&&dist(c,q)<max?q:null;}));
}
// Street View spots must be where a walking route ends. If Routes itself fails, the check is skipped.
async function reachable(s,q){
  try{const r=await route(s,q);return!!r&&dist(r.path[r.path.length-1],q)<=30;}catch(e){return true;}
}
// spec (journey legs only): {axis, accept(node), covered(node)}. axis = wedge centre bearing in degrees (null = any direction).
// Returns {p, overlapped} or null. overlapped=true means only already-explored ground was found.
async function pickTarget(s,D,streetView,spec){
  spec=spec||{};
  const tries=streetView||spec.axis!=null?3:2;
  const fits=p=>{const d=dist(s,p);return d>D*.75&&d<D*1.25&&(!spec.accept||spec.accept(p));};
  const usable=async p=>{
    if(!streetView)return p;
    const q=await panoAt(p);
    return q&&fits(q)&&await reachable(s,q)?q:null;
  };
  let fallback=null;
  for(let attempt=0;attempt<tries;attempt++){  // automatic redraws before giving up
    const cands=Array.from({length:10},()=>dest(s,spec.axis!=null?rad(spec.axis+(Math.random()*2-1)*(WEDGE_HALF_DEG-5)):Math.random()*2*Math.PI,D));
    const ok=streetView?cands:(await snap(s,cands,120,200)).filter(p=>p&&fits(p));
    for(const p of spec.covered?ok.filter(p=>!spec.covered(p)):ok){const q=await usable(p);if(q&&(!spec.covered||!spec.covered(q)))return{p:q,overlapped:false};}
    if(!fallback&&spec.covered)for(const p of ok){const q=await usable(p);if(q){fallback=q;break;}}
  }
  return fallback?{p:fallback,overlapped:true}:null;
}

/* ---------- maps ---------- */
const ll=p=>({lat:p.lat,lng:p.lng});   // Google rejects points with extra properties
async function mkMap(id){
  await loadMaps();await google.maps.importLibrary('maps');
  const el=$('#'+id);el.innerHTML='';
  // Vector maps ignore JSON styles, so hidden names need a map ID styled in Google Cloud. Without one, use raster.
  const o={center:{lat:0,lng:0},zoom:15,disableDefaultUI:true,clickableIcons:false,gestureHandling:'greedy'};
  if(canTurn()){Object.assign(o,{renderingType:'VECTOR',headingInteractionEnabled:true,tiltInteractionEnabled:false});if(!S.labels)o.mapId=S.mapId;}
  else Object.assign(o,{renderingType:'RASTER',styles:[{elementType:'labels',stylers:[{visibility:'off'}]}]});
  return new google.maps.Map(el,o);
}
const canTurn=()=>!!(S.labels||S.mapId);
function pin(m,p,cls,label){
  const o=new google.maps.OverlayView(),d=document.createElement('div');
  d.style.position='absolute';d.innerHTML=`<div class="pin ${cls}">${label?`<i>${label}</i>`:''}</div>`;
  o.onAdd=()=>o.getPanes().floatPane.appendChild(d);
  o.draw=()=>{const q=o.getProjection().fromLatLngToDivPixel(new google.maps.LatLng(p.lat,p.lng));d.style.left=q.x+'px';d.style.top=q.y+'px';};
  o.onRemove=()=>d.remove();o.setMap(m);return o;
}
const circle=(m,c,radius,w,op,color='#D4147A')=>new google.maps.Circle({map:m,center:ll(c),radius,strokeColor:color,strokeWeight:w,fillColor:color,fillOpacity:op,clickable:false});
const line=(m,u,v,color,w,dash)=>new google.maps.Polyline({map:m,path:[ll(u),ll(v)],strokeColor:color,strokeWeight:w,strokeOpacity:dash?0:1,
  icons:dash?[{icon:{path:'M 0,-1 0,1',strokeOpacity:1,scale:w},offset:'0',repeat:dash}]:[]});
function fit(m,pts,pad){const b=new google.maps.LatLngBounds();pts.forEach(p=>b.extend(ll(p)));m.fitBounds(b,pad);}
let gm=null,rm=null;

/* ---------- walking estimate (Routes and Elevation) ---------- */
let estErr='';
// Walking route: null if there is none, throws if the request fails.
const memo=new Map(),spot=(...p)=>[S.key,...p].map(q=>q.lat!=null?q.lat.toFixed(5)+','+q.lng.toFixed(5):q).join('|');
function route(a,b,via=[]){
  const k=spot(a,b,...via);
  if(!memo.has(k)){const p=askRoute(a,b,via);memo.set(k,p);p.catch(()=>memo.delete(k));}
  return memo.get(k);
}
async function askRoute(a,b,via){
  const at=p=>({location:{latLng:{latitude:p.lat,longitude:p.lng}}});
  const res=await fetch('https://routes.googleapis.com/directions/v2:computeRoutes',{method:'POST',signal:AbortSignal.timeout(8000),
    headers:{'Content-Type':'application/json','X-Goog-Api-Key':S.key,'X-Goog-FieldMask':'routes.distanceMeters,routes.polyline'},
    body:JSON.stringify({origin:at(a),destination:at(b),intermediates:via.map(at),travelMode:'WALK',polylineEncoding:'GEO_JSON_LINESTRING'})});
  const j=await res.json();
  if(!res.ok)throw new Error(j.error?j.error.message:'request failed');
  const r=j.routes&&j.routes[0];
  return r?{m:r.distanceMeters,path:r.polyline.geoJsonLinestring.coordinates.map(c=>({lat:c[1],lng:c[0]}))}:null;
}
async function walkEst(a,b,via=[]){
  estErr='';
  const k='e'+spot(a,b,...via);if(memo.has(k))return memo.get(k);
  let m,path;
  try{
    const r=await route(a,b,via);if(!r)throw new Error('no route');
    ({m,path}=r);
  }catch(e){estErr='Routes API: '+e.message;return null;}
  let up=0;
  try{
    await loadMaps();
    const lib=await google.maps.importLibrary('elevation'),step=Math.ceil(path.length/500);
    const res=await new lib.ElevationService().getElevationAlongPath({path:path.filter((p,i)=>i%step===0||i===path.length-1),samples:Math.min(256,Math.ceil(m/30)+2)});
    res.results.forEach((x,i,all)=>{if(i)up+=Math.max(0,x.elevation-all[i-1].elevation);});
  }catch(e){estErr='Elevation API: '+e.message;}
  if(!estErr)memo.set(k,{m,up});
  return{m,up};
}
async function plan(a,b,D,via){
  const w=await walkEst(a,b,via);
  if(!w)return{par:parFor(D),max:maxFor(D)};
  const effort=w.m+w.up*CFG.climbM;
  const raw=Math.max(120,Math.round(effort/CFG.walkMps/60)*60); // raw: walking time before the multiplier
  return{par:Math.round(raw*CFG.parMult),raw,max:maxFor(effort),m:w.m};
}

/* ---------- options, settings, detours ---------- */
// [key, label, step, unit]; a % unit means the stored share is shown times 100
const GROUPS=[['Zone',0,[['zoneFrac','Size, of distance',5,'%'],['zoneMinM','Smallest size',10,'m'],['zoneOffsetFrac','Off-centre, of radius',5,'%']]],
['Detours',0,[['detourN','How many',1,''],['detourR','Radius',5,'m'],['detourOff','Sideways offset',5,'%'],['detourCost','Cost of a miss',5,'%']]],
['Light',1,[['lightRedM','Red beyond',10,'m'],['lightGreenM','Green within',5,'m'],['blinkFastMs','Fast flash',50,'ms'],['blinkSlowMs','Slow flash',100,'ms'],['blinkSolidM','Solid within',1,'m']]],
['Street View',1,[['svM','Opens within',5,'m'],['lineM','Road line, each way',1,'m'],['perfectM','Perfect within',1,'m'],['perfectBonus','Perfect bonus',5,'%']]],
['Finishing',1,[['breakM','Break circle radius',5,'m'],['arriveM','Full marks within, no Street View',5,'m'],['homeArriveM','Home finishes within',5,'m'],['homeAccM','Home GPS accuracy',5,'m']]],
['Time and points',0,[['parMult','Time multiplier',5,'%'],['timeBonus','Under-time bonus',5,'%'],['bothBonus','Perfect and under time',5,'%'],['walkMps','Walking speed',.1,'m/s'],['climbM','Effort per metre climbed',1,'m'],['limitFactor','Time limit, × par',.5,''],['latePenalty','Largest late penalty',5,'%'],['mPerPt','Metres per point',1,'m']]],
['Distances',0,[['t1','Short',100,'m'],['t2','Medium',100,'m'],['t3','Long',100,'m'],['panoM','Imagery search radius',5,'m']]]];
const FLD=Object.fromEntries(GROUPS.flatMap(g=>g[2]).map(x=>[x[0],x]));
const DEF={...CFG},ZERO=['lineM','perfectBonus','timeBonus','bothBonus','zoneFrac','zoneOffsetFrac','detourOff','detourCost','climbM','latePenalty','detourN'];
const PRESET={classic:{dest:'pin',sv:false,det:false,timed:true},staged:{dest:'zone',sv:true,det:false,timed:true}};
function applyCfg(){Object.assign(CFG,DEF,S.cfg);TIERS.forEach((t,i)=>t.m=CFG['t'+(i+1)]);}
function setVal(k,v){
  v=+v.toFixed(4);
  if(!(v>=0&&(v>0||ZERO.includes(k)))||(k==='limitFactor'&&v<=1)||(k==='detourN'&&(v>6||v%1))||(k==='lightGreenM'&&v>CFG.lightRedM)||(k==='lightRedM'&&v<CFG.lightGreenM))return;
  if(v===DEF[k])delete S.cfg[k];else S.cfg[k]=v;
  applyCfg();save();
}
const scale=k=>FLD[k][3]==='%'?100:1;
function stepRow(k){
  const[,n,,u]=FLD[k],chg=k in S.cfg;
  return`<div class="row${chg?' chg':''}" data-k="${k}"><span>${n}${chg?' <button class="quiet" data-d="0" aria-label="Reset">↺</button>':''}</span><div class="step"><button data-d="-1" aria-label="Less">−</button><input type="number" inputmode="decimal" aria-label="${n}" value="${+(CFG[k]*scale(k)).toFixed(2)}"><button data-d="1" aria-label="More">+</button><small>${u}</small></div></div>`;
}
function renderFields(){
  const open=[...($('#fields').querySelectorAll?.('details[open]')??[])].map(d=>d.dataset.g);
  $('#fields').innerHTML=GROUPS.map(([g,now,list])=>`<details data-g="${g}"${open.includes(g)?' open':''}><summary>${g} <small>${now?'applies now':'next round'}</small></summary>${list.map(x=>stepRow(x[0])).join('')}</details>`).join('');
}
function renderOpts(){
  const seg=(k,n,o)=>`<p class="lab">${n}</p><div class="seg">${o.map(([v,t])=>`<button data-k="${k}" data-v="${v}" class="${S[k]===v?'on':''}" aria-pressed="${S[k]===v}">${t}</button>`).join('')}</div>`;
  const sw=(k,n)=>`<div class="row"><span>${n}</span><button class="sw" role="switch" aria-label="${n}" aria-checked="${!!S[k]}" data-k="${k}"></button></div>`;
  $('#opts').innerHTML=seg('dest','Destination on the map',[['pin','Pin'],['zone','Zone'],['none','Hidden']])
    +(S.dest==='pin'?'':seg('guide','Guidance',[['number','Number'],['light','Light'],['none','None']]))
    +sw('sv','Street View finish')+sw('det','Detours')+(S.det?stepRow('detourN'):'')+sw('timed','Time limit')+sw('labels','Street names');
}
function renderMode(){
  const m=Object.keys(PRESET).find(k=>Object.entries(PRESET[k]).every(([a,v])=>S[a]===v)&&(k==='classic'||S.guide!=='none'))||'custom';
  document.querySelectorAll('#seg button').forEach(b=>b.classList.toggle('on',b.dataset.mode===m));
  $('#setupOpen').textContent=[{pin:'Pin',zone:'Zone',none:'Hidden destination'}[S.dest],S.dest!=='pin'&&{number:'Number',light:'Light',none:'No guidance'}[S.guide],S.sv&&'Street View',S.det&&CFG.detourN+' detours'].filter(Boolean).join(', ')+'  ›';
  // the key box sits on Home until a key is saved
  const box=$('#keyBox');$(S.key?'#keySlot':'#keyHome').appendChild?.(box);if(!S.key)box.open=true;
}
const openSetup=()=>{renderOpts();show('setup');};
const goHome=()=>{renderHome();show('home');};
function onStep(e,again){
  const row=e.target.closest('[data-k]'),d=e.target.dataset.d;if(d===undefined||!row)return false;
  const k=row.dataset.k;setVal(k,d==='0'?DEF[k]:CFG[k]+d*FLD[k][2]/scale(k));again();return true;
}
$('#fields').onclick=e=>{onStep(e,renderFields);};
$('#fields').onchange=e=>{const k=e.target.closest('[data-k]').dataset.k;setVal(k,parseFloat(e.target.value)/scale(k));renderFields();};
$('#opts').onclick=e=>{
  if(onStep(e,renderOpts))return;
  const b=e.target.closest('button');if(!b)return;
  const k=b.dataset.k;S[k]=b.dataset.v??!S[k];
  S.custom={dest:S.dest,guide:S.guide,sv:S.sv,det:S.det,timed:S.timed,labels:S.labels};save();renderOpts();
};
$('#opts').onchange=e=>{setVal('detourN',parseFloat(e.target.value));renderOpts();};
$('#seg').onclick=e=>{
  const m=e.target.closest('button')?.dataset.mode;if(!m)return;
  if(m==='custom'){Object.assign(S,S.custom);save();openSetup();return;}
  Object.assign(S,PRESET[m]);if(S.guide==='none')S.guide='number';save();renderHome();
};
$('#setupOpen').onclick=openSetup;$('#setupDone').onclick=goHome;
$('#setOpen').onclick=()=>{renderFields();show('settings');};
$('#setBack').onclick=goHome;
$('#setReset').onclick=()=>{S.cfg={};applyCfg();save();renderFields();};

async function makeDetours(s,end,zone){
  if(!S.det||!CFG.detourN)return[];
  const L=dist(s,end),span=Math.max(0,L-(zone?zone+CFG.detourR:0)),b=rad(bearing(s,end)),out=[];
  const raw=Array.from({length:CFG.detourN},(_,i)=>dest(dest(s,b,span*(i+1)/(CFG.detourN+1)),b+(i%2?-1:1)*Math.PI/2,L*CFG.detourOff));
  const spots=await snap(s,raw,150,150);
  return spots.filter(q=>q&&(!zone||dist(q,end)>zone+CFG.detourR)).map(q=>({...q,r:CFG.detourR,hit:false}));
}
function detText(){
  const a=S.active,d=a&&a.det||[],skipped=d.filter(x=>x.skip).length;
  $('#detStat').textContent=d.length?'Detours achieved: '+d.filter(x=>x.hit).length+' of '+d.length+(skipped?' · '+skipped+' skipped':''):'';
  $('#skipBtn').hidden=!(a&&a.stage===1&&a.dest==='none'&&!a.noGuide&&d.some(x=>!x.hit&&!x.skip));
  if(gm&&a&&a.stage===1){detLayer.forEach(o=>o.setMap(null));detLayer=paintDetours(gm,d);}
}
let detLayer=[];
const skipRest=a=>(a.det||[]).forEach(x=>{if(!x.hit)x.skip=true;});
// In play: green dot = achieved, red = next, grey = later, grey with red X = skipped. Final map: no red or X.
function paintDetours(m,det,final){
  const next=det.find(x=>!x.hit&&!x.skip),out=[],RED='#D32F2F';
  det.forEach((x,i)=>{
    if(x.hit){out.push(pin(m,x,'p-done'));return;}
    const isNext=!final&&x===next;
    out.push(circle(m,x,x.r,2,isNext?.2:.35,isNext?RED:'#8A9390'));
    if(!final&&x.skip)[45,135].forEach(d=>out.push(line(m,dest(x,rad(d),x.r),dest(x,rad(d+180),x.r),RED,4)));
    else out.push(pin(m,x,'p-zone',i+1));
  });
  return out;
}
$('#skipBtn').onclick=()=>{
  const a=S.active;if(!a||!confirm('Skip the remaining detours? Each one costs points.'))return;
  skipRest(a);save();detText();checkStage();
};

/* ---------- compass ---------- */
const PTS=['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
const pt=d=>PTS[Math.round(d/22.5)%16];
function bearing(a,b){const y=Math.sin(rad(b.lng-a.lng))*Math.cos(rad(b.lat)),x=Math.cos(rad(a.lat))*Math.sin(rad(b.lat))-Math.sin(rad(a.lat))*Math.cos(rad(b.lat))*Math.cos(rad(b.lng-a.lng));return(Math.atan2(y,x)*180/Math.PI+360)%360;}
let heading=null,compassOn=false,lastBeta=null,pano=null,panoOK=false,panoFor=null,lockOn=true,mapsReady=null,mapsKey=null,tpano=null,testOn=false;
// All compass users read the eased heading. Changes under 2 degrees are treated as sensor noise.
let goalH=null,goalB=null,easedAt=0;
const swing=(a,b)=>((b-a+540)%360)-180;
const pointed=()=>{updateDial();syncPano();syncTest();syncMap();};
function aim(h,b){
  if(goalH==null){heading=goalH=h;lastBeta=goalB=b;pointed();requestAnimationFrame(ease);return;}
  if(Math.abs(swing(goalH,h))>=2)goalH=h;
  if(b!=null&&(goalB==null||Math.abs(b-goalB)>=2))goalB=b;
}
function ease(t){
  const k=1-Math.exp(-Math.min(100,t-easedAt)/150);easedAt=t;
  if(lastBeta==null)lastBeta=goalB;
  const dh=swing(heading,goalH),db=goalB==null?0:goalB-lastBeta;
  if(Math.abs(dh)>.1||Math.abs(db)>.1){heading=(heading+dh*k+360)%360;if(db)lastBeta+=db*k;pointed();}
  requestAnimationFrame(ease);
}
function listenCompass(){
  if(compassOn)return;compassOn=true;$('#compassBtn').hidden=true;renderLock();
  window.addEventListener('deviceorientation',e=>{
    let h=e.webkitCompassHeading;
    if(h==null&&e.absolute&&e.alpha!=null)h=360-e.alpha;
    if(h==null)return;
    aim((h+DECL+360)%360,e.beta);
  });
}
function askCompass(){
  if(window.DeviceOrientationEvent&&DeviceOrientationEvent.requestPermission){
    return DeviceOrientationEvent.requestPermission().then(r=>{if(r==='granted'){compassErr='';listenCompass();}else compassErr='compass refused';followLabel();}).catch(()=>{compassErr='compass blocked';followLabel();});
  }
  listenCompass();
}
$('#compassBtn').onclick=askCompass;
const GUIDES=['number','light'];
const GUIDE_NAME={number:'Distance number',light:'Blinking light'};
let blinkTimer=null,curDist=null;
function liveTarget(){const a=S.active;return a&&a.last?{brg:bearing(a.last,a.target),d:dist(a.last,a.target),fresh:Date.now()-a.last.t<LIVE_STALE_MS}:null;}
function updateDial(){
  if(S.active?.brk){renderBreak();return;}
  const a=S.active;if(!a||a.stage<2)return;
  const lt=liveTarget(),brg=lt&&lt.brg;
  if(brg==null)return;
  const off=heading==null;
  $('#north').hidden=!off;
  $('#needle').style.transform='rotate('+(off?brg:brg-heading)+'deg)';
  $('#hdg').textContent=off?'Compass is off, so the needle is drawn with north at the top.':'You face '+Math.round(heading)+'° '+pt(heading)+'.';
}
function updateReadout(){
  const a=S.active;if(!a||a.stage<2)return;
  const lt=liveTarget();
  curDist=lt&&lt.fresh?lt.d:null;
  $('#dist').hidden=S.guide!=='number';
  $('#light').hidden=S.guide!=='light';
  if(S.guide==='number')$('#dist').textContent=curDist==null?'…':(curDist<15?'under 15 m':(Math.round(curDist/5)*5)+' m');
  updateDial();
}
function restartBlink(){clearTimeout(blinkTimer);blinkLoop();}
function blinkLoop(){          // slow when far, faster when close, solid inside about 12 m
  const a=S.active,el=$('#light');
  if(!a||a.stage<2||S.guide!=='light'){el.classList.remove('on');return;}
  el.style.setProperty('--c',curDist==null?'#5E6B68':curDist>CFG.lightRedM?'#D7261E':curDist>=CFG.lightGreenM?'#F28C00':'#1E9E4A');
  if(curDist!=null&&curDist<=CFG.blinkSolidM){el.classList.add('on');blinkTimer=setTimeout(blinkLoop,400);return;}
  const far=Math.max(120,a.zone),t=curDist==null?1:Math.min(1,Math.max(0,(curDist-CFG.blinkSolidM)/(far-CFG.blinkSolidM)));
  el.classList.add('on');setTimeout(()=>el.classList.remove('on'),110);
  blinkTimer=setTimeout(blinkLoop,CFG.blinkFastMs+t*(CFG.blinkSlowMs-CFG.blinkFastMs));
}

/* ---------- Street View that follows the compass (Maps JavaScript API) ---------- */
const embedSrc=(key,p)=>'https://www.google.com/maps/embed/v1/streetview?key='+encodeURIComponent(key)+(p.pano?'&pano='+p.pano:'&location='+p.lat+','+p.lng)+'&fov=100';
function loadMaps(){
  if(mapsReady)return mapsReady;
  mapsReady=new Promise((res,rej)=>{
    mapsKey=S.key;
    window.gm_authFailure=()=>{useEmbed('(Standard view: the Maps JavaScript API is not enabled for your key.)');if(testOn)testFallback('The Maps JavaScript API is not enabled for this key.');};
    window.__mapsInit=()=>res();
    const sc=document.createElement('script');
    sc.src='https://maps.googleapis.com/maps/api/js?key='+encodeURIComponent(S.key)+'&callback=__mapsInit&loading=async';
    sc.onerror=()=>rej(new Error('load failed'));
    document.head.appendChild(sc);
    setTimeout(()=>rej(new Error('timed out')),12000);
  });
  mapsReady.catch(()=>{mapsReady=null;});
  return mapsReady;
}
function useEmbed(note){
  const a=S.active;if(!a||!S.key||a.stage!==3)return;
  panoOK=false;$('#svPano').style.display='none';
  $('#sv').style.display='block';$('#sv').setAttribute('src',embedSrc(S.key,a.target));
  if(note)$('#svNote').textContent+=' '+note;
  renderLock();
}
async function showPano(a){
  try{
    await loadMaps();
    const lib=google.maps.importLibrary?await google.maps.importLibrary('streetView'):google.maps;
    const r=await new lib.StreetViewService().getPanorama(a.target.pano?{pano:a.target.pano}:{location:{lat:a.target.lat,lng:a.target.lng},radius:CFG.panoM,source:'outdoor'});
    if(S.active!==a)return;
    $('#sv').style.display='none';$('#svPano').style.display='block';
    pano=new lib.StreetViewPanorama($('#svPano'),{
      pano:r.data.location.pano,pov:{heading:heading||0,pitch:0},
      disableDefaultUI:true,showRoadLabels:S.labels,clickToGo:false,linksControl:false,addressControl:false,
      fullscreenControl:false,motionTracking:false,motionTrackingControl:false,zoomControl:false,panControl:false
    });
    panoOK=true;syncPano();renderLock();
  }catch(e){if(S.active===a)useEmbed('(Standard view, no compass lock: '+(e&&e.message?e.message:'Maps JavaScript API unavailable')+'. Enable the Maps JavaScript API for your key.)');}
}
function syncPano(){
  if(!pano||!panoOK||!lockOn||heading==null)return;
  const pitch=lastBeta==null?0:Math.max(-85,Math.min(85,lastBeta-90));
  pano.setPov({heading,pitch});
}
function renderLock(){
  const b=$('#lockBtn');b.hidden=!panoOK;
  b.textContent=!compassOn?'Enable compass so the view follows you':'Compass lock: '+(lockOn?'on':'off')+' (tap to change)';
}
$('#lockBtn').onclick=()=>{if(!compassOn){askCompass();return;}lockOn=!lockOn;renderLock();};

/* ---------- game ---------- */
let watchId=null,timer=null,finishing=false;

/* ---------- the grid: 500 m triangles, anchored once and saved. Corners are axial (q,r); r runs south ---------- */
const DIRS=[[1,0],[1,-1],[0,-1],[-1,0],[-1,1],[0,1]],DIR_NAME=['east','north-east','north-west','west','south-west','south-east'];
const ROW=Math.sqrt(3)/2;
function cornerAt(q,r){
  const h=CFG.gridStepM,e=h*(q+r/2),n=-h*r*ROW,deg=180/Math.PI/6371000;
  return{lat:S.grid.lat+n*deg,lng:S.grid.lng+e*deg/Math.cos(rad(S.grid.lat))};
}
function nearestCorner(p){
  const v=toXY(p,S.grid),r=-v.y/(CFG.gridStepM*ROW),q=v.x/CFG.gridStepM-r/2;
  let a=Math.round(q),b=Math.round(r),c=Math.round(-q-r);
  const da=Math.abs(a-q),db=Math.abs(b-r),dc=Math.abs(c+q+r);
  if(da>db&&da>dc)a=-b-c;else if(db>dc)b=-a-c;
  return{q:a,r:b};
}
let tilePos=null,tileHome=null,tile=null;
const tileName=n=>n<2?'500 m':(n/2)+' km';
function pickerMarkup(){
  const px=(q,r)=>({x:175+39*(q+r/2),y:155+39*r*ROW});
  let lines='',dots='';
  for(const[q,r]of DIRS){const e=px(q*4,r*4);lines+=`<path d="M175 155L${e.x} ${e.y}" class="route-line"/>`;}
  for(let q=-4;q<=4;q++)for(let r=-4;r<=4;r++){
    const n=Math.max(Math.abs(q),Math.abs(r),Math.abs(q+r));if(n>4)continue;
    const p=px(q,r),text=`<text x="${p.x}" y="${p.y+4}" text-anchor="middle" font-size="11" font-weight="700" fill="#20372e">${n||''}</text>`;
    if(n&&(!q||!r||!(q+r)))dots+=`<g class="corner" role="button" tabindex="0" data-q="${q}" data-r="${r}" aria-label="${tileName(n)} ${DIR_NAME[DIRS.findIndex(d=>d[0]*n===q&&d[1]*n===r)]}" style="cursor:pointer"><circle cx="${p.x}" cy="${p.y}" r="15" fill="#fff" stroke="#a34d32" stroke-width="2"/>${text}</g>`;
    else dots+=`<circle cx="${p.x}" cy="${p.y}" r="${n?15:5}" fill="#b9c4bb"/>${n?text:''}`;
  }
  const v=toXY(tilePos,S.grid),c=toXY(cornerAt(tileHome.q,tileHome.r),S.grid),x=175+(v.x-c.x)*.078,y=155-(v.y-c.y)*.078;
  return`<div class="map-heading"><div><strong>Choose a tile</strong><span class="map-subtitle">North is up. Numbers are 500 m steps. 🚶 is you.</span></div></div><svg class="map-art" viewBox="0 0 350 310" role="group" aria-label="Grid">${lines}${dots}<g class="here"><circle cx="${x}" cy="${y}" r="11" fill="#e3ad3c" stroke="#a34d32" stroke-width="2"/><text x="${x}" y="${y+4}" text-anchor="middle" font-size="12">🚶</text></g></svg>`;
}
function chooseTile(el){
  const q=+el.dataset.q,r=+el.dataset.r,c=cornerAt(tileHome.q+q,tileHome.r+r),d=dist(tilePos,c);
  tile=c;$('#tileErr').textContent='';$('#tileGo').disabled=false;
  document.querySelectorAll('.corner').forEach(x=>x.classList.toggle('sel',x===el));
  $('#tileInfo').textContent=el.getAttribute('aria-label')+'. The corner is '+km(d)+' from you. About '+maxFor(d)+' pts, par '+Math.round(parFor(d)/60)+' min.';
}
const locError=e=>e&&e.code===1?'Location is blocked. Go to Settings › Privacy › Location Services › Safari Websites and allow it.':(e.message||'Something went wrong.');
async function openTiles(){
  S.key=$('#key').value.trim();save();$('#err').textContent='';
  if(!S.key){$('#err').textContent='Add your Google key first. Open "Google Maps key" below and paste it in.';return;}
  show('busy');$('#busyMsg').textContent='Finding your location…';
  try{
    tilePos=await getFix();
    if(!S.grid){S.grid={lat:tilePos.lat,lng:tilePos.lng};save();}
    tileHome=nearestCorner(tilePos);tile=null;
    $('#tileGo').disabled=true;$('#tileErr').textContent='';$('#tileInfo').textContent='Tap a numbered corner.';
    show('tiles');
    const box=$('#journey-map');box.innerHTML=pickerMarkup();
    box.querySelectorAll('.corner').forEach(el=>{el.onclick=()=>chooseTile(el);el.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();chooseTile(el);}};});
  }catch(e){show('home');$('#err').textContent=locError(e);}
}
// A walkable spot within the zone radius of the corner, or null.
async function pickNear(s,c,streetView){
  const rad0=CFG.gridZoneM,fits=p=>dist(c,p)<=rad0&&dist(s,p)>100;
  for(let attempt=0;attempt<3;attempt++){
    const cands=Array.from({length:10},()=>dest(c,Math.random()*2*Math.PI,Math.sqrt(Math.random())*rad0));
    for(const p of streetView?cands:(await snap(s,cands,120,200)).filter(p=>p&&fits(p))){
      if(!streetView)return p;
      const q=await panoAt(p);
      if(q&&fits(q)&&await reachable(s,q))return q;
    }
  }
  return null;
}
async function setOff(){
  const c=tile;if(!c)return;
  if(S.guide!=='none'&&S.dest!=='pin')askCompass();          // the permission prompt must start from the tap
  show('busy');$('#busyMsg').textContent='Finding your location…';
  try{
    const s=await getFix();
    $('#busyMsg').textContent='Choosing a destination…';
    usedFallback=false;
    const t=await pickNear(s,c,S.sv);
    if(!t)throw new Error('No walkable destination turned up near that corner. Try again or pick another tile.');
    await makeActive(s,t,{n:1,origin:{lat:s.lat,lng:s.lng}},true,c);
  }catch(e){S.active=null;save();show('tiles');$('#tileErr').textContent=locError(e);}
}
$('#tileGo').onclick=setOff;
$('#tileBack').onclick=()=>{renderHome();show('home');};
$('#gridReset').onclick=()=>{if(confirm('Reset the grid? It will be set again where you next choose a tile.')){delete S.grid;save();}};

// Every round, walk home included, is built here so none can miss a setting. o overrides the defaults.
function newRound(s,t,o){
  const a={cfg:roundCfg(),fb:false,mode:'classic',dest:'pin',sv:false,timed:S.timed,noGuide:false,det:[],stage:1,zc:null,
    ...o,start:{lat:s.lat,lng:s.lng},target:t,startedAt:Date.now(),path:[s],last:s};
  a.limit=a.timed?a.par*CFG.limitFactor:1e9;
  return a;
}

async function makeActive(s,t,j,fresh,corner){
  const D=dist(s,t);
  const zone=corner?CFG.gridZoneM:Math.max(CFG.zoneMinM,Math.round(D*CFG.zoneFrac)),zc=corner||(S.dest!=='pin'?dest(t,Math.random()*2*Math.PI,Math.random()*Math.max(0,Math.min(CFG.zoneOffsetFrac*zone,zone-CFG.svM-10))):t);
  if(S.sv&&t.pano)t.road=await roadDir(t.pano);
  const det=await makeDetours(s,zc||t,S.dest==='zone'?zone:0),{par,max,m}=await plan(s,t,D,det);
  if(fresh)S.journey={origin:j.origin,legs:[]};
  S.active=newRound(s,t,{fb:usedFallback,mode:S.dest==='pin'?'classic':'staged',dest:S.dest,sv:S.sv,noGuide:S.guide==='none',det,zone,zc,D,m,max,par,j});
  save();enterGame();
}

/* ---------- journey legs after the first ---------- */
async function beginLeg(dir,D){
  const J=S.journey,staged=S.sv;
  if(!J||!J.legs.length)return;
  $('#nextErr').textContent='';
  if(!S.key){$('#nextErr').textContent='A Google key is needed. Add it on the home screen.';return;}
  if(S.guide!=='none'&&S.dest!=='pin')askCompass();                      // the permission prompt must start from the tap
  show('busy');$('#busyMsg').textContent='Finding your location…';
  try{
    const s=await getFix(),O=J.origin,dO=dist(O,s),b0=bearing(O,s),inside=dO<ORIGIN_MIN_M;
    if(inside&&dir!=='further')throw new Error('You are within '+ORIGIN_MIN_M+' m of the start, so only Further makes sense.');
    if(dir==='closer'&&D>=dO)throw new Error('You are only '+km(dO)+' from the start, so a '+km(D)+' leg cannot get closer. Pick a shorter distance.');
    $('#busyMsg').textContent='Choosing a destination…';
    usedFallback=false;
    const segs=dir==='around'?trailSegs(s):null;
    const mk=(axis,radial)=>({
      axis,
      accept:n=>(axis==null||angDiff(bearing(s,n),axis)<=WEDGE_HALF_DEG)&&(!radial||(radial==='out'?dist(O,n)>dO:dist(O,n)<dO)),
      covered:segs?n=>isCovered(toXY(n,s),segs):null
    });
    let res=null,side=null,note='';
    if(dir==='around'){
      const sd=pickSide(D,b0,segs),axisOf=x=>b0+(x==='left'?-90:90);
      const r1=await pickTarget(s,D,staged,mk(axisOf(sd.side),null));
      if(r1&&!r1.overlapped){res=r1;side=sd.side;}
      else{
        const r2=await pickTarget(s,D,staged,mk(axisOf(sd.other),null));
        if(r2&&!r2.overlapped){res=r2;side=sd.other;note='No new ground turned up on the less-covered side, so this leg goes the other way.';}
        else if(r1){res=r1;side=sd.side;}
        else if(r2){res=r2;side=sd.other;}
      }
      if(res&&res.overlapped)note=side!==sd.side?'No destination turned up on the less-covered side, so this leg goes the other way, over some ground you have already covered.':(sd.ov>OVERLAP_WARN?'Both sides overlap ground you have already covered, so this leg takes the less-covered side.':'Some overlap with ground you have already covered was unavoidable on this leg.');
    }else{
      res=await pickTarget(s,D,staged,dir==='further'?mk(inside?null:b0,'out'):mk(b0+180,'in'));
    }
    if(!res)throw new Error('No walkable destination turned up '+(dir==='around'?'around the start':dir==='closer'?'closer to the start':'further out')+' at that distance. Try another direction or distance.');
    await makeActive(s,res.p,{n:J.legs.length+1,origin:O,dir,side,note});
  }catch(e){
    S.active=null;save();show('next');
    $('#nextErr').textContent=e&&e.code===1?'Location is blocked. Go to Settings › Privacy › Location Services › Safari Websites and allow it.':(e.message||'Something went wrong.');
  }
}
let jDir=null;
function showNext(){
  const J=S.journey;if(!J||!J.legs.length)return;
  const last=J.legs[J.legs.length-1],dO=dist(J.origin,last.end),inside=dO<ORIGIN_MIN_M;
  jDir=null;$('#nextErr').textContent='';
  $('#nextInfo').innerHTML='Leg '+(J.legs.length+1)+'. Your last leg ended '+(inside?'at the start':'<b>'+km(dO)+' '+pt(bearing(J.origin,last.end))+'</b> of the start')+'.<br>'+(inside?'':'<span id="backT">Estimating the walk back…</span><br>')+'Choose a direction, then a distance. The leg begins from wherever you are standing.';
  document.querySelectorAll('#dirSeg button').forEach(b=>{b.classList.remove('on');b.disabled=inside&&b.dataset.dir!=='further';});
  const near=dO<=TIERS[0].m,cl=$('#dirSeg [data-dir=closer]');cl.disabled=inside||near;cl.querySelector('span').textContent=near?'Too close to home':'Back toward the start';
  $('#nextTiers').innerHTML=TIERS.map(t=>`<button class="tier" data-m="${t.m}"><b>${t.name} · ${km(t.m)}</b><span>about ${maxFor(t.m)} pts · par ${Math.round(parFor(t.m)/60)} min</span></button>`).join('');
  document.querySelectorAll('#nextTiers .tier').forEach(b=>b.onclick=()=>{if(!jDir){$('#nextErr').textContent='Choose a direction first.';return;}beginLeg(jDir,+b.dataset.m);});
  $('#nextHome').hidden=dO<60;
  if(!inside)plan(last.end,J.origin,dO).then(p=>{const el=$('#backT');if(el)el.innerHTML='Walking back is '+(p.m?'<b>'+km(p.m)+'</b>, ':'')+'about <b>'+Math.round((p.raw||p.par/CFG.parMult)/60)+' min</b>'+(estErr.startsWith('Routes')?' (rough estimate).':' (Google Maps).');});
  $('#nextHome').onclick=()=>beginHome({j:{origin:J.origin}});
  show('next');
}
$('#dirSeg').onclick=e=>{const b=e.target.closest('button');if(!b||b.disabled)return;jDir=b.dataset.dir;$('#nextErr').textContent='';document.querySelectorAll('#dirSeg button').forEach(x=>x.classList.toggle('on',x===b));
  const J=S.journey,dO=dist(J.origin,J.legs[J.legs.length-1].end);
  document.querySelectorAll('#nextTiers .tier').forEach(t=>t.disabled=jDir==='closer'&&+t.dataset.m>=dO);};
$('#nextBack').onclick=()=>{renderHome();show('home');};
$('#contBtn').onclick=showNext;
$('#nextBtn').onclick=showNext;

function fitStart(){
  const a=S.active;if(!a||!gm)return;
  const area=a.mode==='staged'&&a.zc&&a.dest!=='none';
  fit(gm,[a.start,...(a.det||[]),...(a.dest==='none'?[]:area?[0,90,180,270].map(d=>dest(a.zc,rad(d),a.zone)):[a.target])],40);
}
let shownRound=null,brkFix=null;
function showBreak(){
  clearInterval(timer);clearTimeout(blinkTimer);stopWatch();brkFix=null;
  const a=S.active;$('#bClock').textContent=fmt(Math.floor((a.brk.at-a.startedAt)/1000));
  show('brk');renderBreak();
  if(!navigator.geolocation)return;
  watchId=navigator.geolocation.watchPosition(p=>{const f=fix(p);if(f.acc<=FIX_MAX_ACC_M){brkFix=f;renderBreak();}},()=>{brkFix=null;renderBreak();},{enableHighAccuracy:true,maximumAge:0});
}
const inCircle=()=>!!(brkFix&&S.active?.brk&&dist(brkFix,S.active.brk)<=S.active.brk.r);
function renderBreak(){
  const b=S.active?.brk;if(!b)return;const inside=inCircle();
  $('#bWhere').textContent=!brkFix?'Finding you…':inside?'You are in the circle':km(dist(brkFix,b))+' to the circle';
  $('#bAcc').textContent='Circle radius '+b.r+' m'+(brkFix?' · GPS ±'+Math.round(brkFix.acc)+' m':'');
  $('#bResume').disabled=!inside;$('#bResume').style.opacity=inside?1:.4;
  $('#bEnd').hidden=inside;
  $('#bDial').style.display=brkFix&&!inside?'block':'none';$('#bCompass').hidden=compassOn;$('#bNorth').hidden=heading!=null;
  if(brkFix)$('#bNeedle').style.transform='rotate('+(bearing(brkFix,b)-(heading||0))+'deg)';
  if(heading==null&&brkFix)$('#bAcc').textContent+=' · North is at the top until the compass is on';
}
$('#bCompass').onclick=askCompass;
$('#brkBtn').onclick=async()=>{
  const a=S.active;if(!a||a.brk||finishing)return;
  askCompass();
  if(!confirm('Stand clear of the road first. The break circle is set where you are now.'))return;
  const at=Date.now(),btn=$('#brkBtn');btn.disabled=true;
  let f=null;try{f=await getFix();}catch(e){}
  btn.disabled=false;
  if(S.active!==a||a.brk||finishing)return;
  if(!f||f.acc>FIX_MAX_ACC_M){alert('No accurate GPS fix, so the break did not start. Try again.');return;}
  a.last=f;a.path.push(f);a.brk={lat:f.lat,lng:f.lng,r:CFG.breakM,at};save();showBreak();
};
$('#bResume').onclick=()=>{
  const a=S.active;if(!a||!inCircle())return;
  const old=a.startedAt;a.startedAt+=Date.now()-a.brk.at;delete a.brk;
  a.last=brkFix;a.path.push(brkFix);save();
  if(shownRound!==a){enterGame();return;}
  if(panoFor===old)panoFor=a.startedAt;
  show('game');setStage(a.stage);startWatch();timer=setInterval(tick,500);tick();checkStage();
};
$('#bEnd').onclick=()=>{
  if(!confirm('End this journey? Finished legs stay in your history. This unfinished one is dropped.'))return;
  stopWatch();S.active=null;S.journey=null;save();renderHome();show('home');
};
function enterGame(){
  const a=S.active;show('game');
  if(a.home)a.stage=2;
  if(a.brk){showBreak();return;}
  shownRound=a;
  $('#logBtn').textContent=a.home?'Finish here instead':'Log my position';
  $('#lockNote').textContent=a.home?'This ends by itself when you get home. If your phone was locked, open it on arrival.':'You can lock your phone while you walk. Open it to check, and tap Log when you arrive.';
  panoFor=null;pano=null;panoOK=false;
  $('#svPano').innerHTML='';$('#svPano').style.display='none';$('#sv').style.display='block';$('#sv').removeAttribute('src');
  const legLbl=a.j&&a.j.n>1?'Leg '+a.j.n+' · '+({closer:'Closer',further:'Further',around:'Around ('+(a.j.side==='left'?'counterclockwise':'clockwise')+')'}[a.j.dir])+' · ':'';
  $('#gMax').textContent=(a.home?'Walk home · ':legLbl)+a.max+' pts max';
  const ln=$('#legNote');ln.textContent=[a.j&&a.j.note,a.fb&&'OpenStreetMap was unavailable, so Google chose the spots. Expect fewer park paths.'].filter(Boolean).join(' ');ln.hidden=!ln.textContent;
  $('#gDist').textContent=(a.m?km(a.m)+' walk':km(a.D)+' straight')+' · par '+fmt(a.par);
  setStage(a.stage);
  gm=null;$('#gmap').innerHTML='';setFollow(false);
  if(a.stage===1)drawStart(a);
  detText();
  startWatch();
  clearInterval(timer);timer=setInterval(tick,500);tick();checkStage();
}
async function drawStart(a){
  try{
    const m=await mkMap('gmap');if(S.active!==a)return;gm=m;
    pin(m,a.start,'p-start','Start');
    detLayer=paintDetours(m,a.det||[]);
    if(a.dest==='none'){}else if(a.mode==='staged'&&a.zc){circle(m,a.zc,a.zone,2,.15);pin(m,a.zc,'p-zone','Destination area');}
    else pin(m,a.target,'p-target','Destination');
    fitStart();
  }catch(e){$('#gmap').textContent='The map could not load ('+e.message+'). Check your connection and key, then reload.';}
}
$('#resetView').onclick=fitStart;
let follow=false,touching=0,twist=null,compassErr='';
function followLabel(){$('#followBtn').textContent='Follow compass: '+(!follow?'off':heading!=null?'on · '+Math.round(heading)+'°':compassErr||'waiting for compass');}
function syncMap(){
  if(!follow||!gm||heading==null||!S.active||S.active.stage!==1||touching)return;
  followLabel();
  gm.moveCamera({heading});
}
function setFollow(v){follow=v;touching=0;followLabel();}
$('#followBtn').onclick=()=>{setFollow(!follow);if(follow){askCompass();syncMap();}};
$('#northBtn').onclick=()=>{setFollow(false);if(gm)gm.setHeading(0);};
// A two-finger twist (not a plain pinch) turns compass following off.
['touchstart','touchend','touchcancel'].forEach(n=>$('#gmap').addEventListener(n,e=>{touching=e.touches.length;if(!touching)syncMap();},{passive:true,capture:true}));
const fingers=t=>Math.atan2(t[1].clientY-t[0].clientY,t[1].clientX-t[0].clientX)*180/Math.PI;
$('#gmap').addEventListener('touchstart',e=>{twist=e.touches.length===2?fingers(e.touches):null;},{passive:true,capture:true});
$('#gmap').addEventListener('touchmove',e=>{if(follow&&twist!=null&&e.touches.length===2&&Math.abs((fingers(e.touches)-twist+540)%360-180)>10)setFollow(false);},{passive:true,capture:true});

function setStage(n){
  const a=S.active;
  $('#gmap').style.display=n===1?'block':'none';
  $('#dr').style.display=(n===2||n===3)?'flex':'none';
  $('#dr').classList.toggle('compact',n===3);
  $('#svBox').style.display=n===3?'flex':'none';
  $('#resetView').hidden=n!==1;$('#rot').hidden=n!==1||!canTurn();$('#noTurn').hidden=n!==1||canTurn();
  if(n>=2){
    $('#drText').innerHTML=(a.home?'Walking home. There is no map.':'In the zone. The map is locked.')+'<br>The arrow points at the destination.';
    $('#readout').style.display='flex';
    $('#compassBtn').hidden=compassOn;
    $('#guideBtn').textContent='Display: '+GUIDE_NAME[S.guide]+' (tap to change)';
    if(a.noGuide&&!a.home){$('#readout').style.display='none';$('#guideBtn').hidden=true;$('#dr').style.display='none';}else $('#guideBtn').hidden=false;
    const none=a.home&&S.guide==='none';
    $('.dial').style.display=$('#hdg').style.display=none?'none':'';
    if(none){$('#drText').textContent='Walking home. There is no map or guidance.';$('#readout').style.display='none';$('#guideBtn').hidden=$('#compassBtn').hidden=true;}
    updateReadout();restartBlink();
  }
  if(n===3){
    const where=a.home?'where you started':'the destination';
    $('#svNote').textContent=S.key?'Within about '+CFG.svM+' m. This is the view from '+where+'. Find where it matches.':'Add your Google key on the home screen to see Street View.';
    if(S.key&&panoFor!==a.startedAt){panoFor=a.startedAt;showPano(a);}
    renderLock();
  }
}

function checkStage(){
  const a=S.active;if(!a||a.last.acc>FIX_OK_ACC_M||Date.now()-a.last.t>LIVE_STALE_MS)return;
  const d=dist(a.last,a.target);
  if(a.home){if(a.last.acc<=CFG.homeAccM&&d<=CFG.homeArriveM)finish('arrived');return;}
  const det=a.det||[],i=det.findIndex(x=>!x.hit&&!x.skip&&dist(a.last,x)<=x.r);
  if(i>=0){det.forEach((x,k)=>{if(k<i&&!x.hit)x.skip=true;});det[i].hit=true;save();detText();}
  const sv=a.sv,kind=a.dest;
  if(a.stage===1&&!a.noGuide&&(kind==='zone'?dist(a.last,a.zc)<=a.zone:kind==='none'&&det.every(x=>x.hit||x.skip))){skipRest(a);a.stage=2;save();setStage(2);detText();return;}
  if(sv&&a.stage<3&&d<=CFG.svM){skipRest(a);a.stage=3;save();setStage(3);detText();}
}

function tick(){
  const a=S.active;if(!a)return;
  const el=Math.floor((Date.now()-a.startedAt)/1000);
  $('#clock').textContent=fmt(el);$('#clock').classList.toggle('low',el>a.par);
  if(el>=a.limit)finish('timeout');
}

function startWatch(){
  stopWatch();
  if(!navigator.geolocation)return;
  watchId=navigator.geolocation.watchPosition(p=>{
    const a=S.active;if(!a)return;const f=fix(p);$('#gps').textContent='GPS ±'+Math.round(f.acc)+' m';if(f.acc>FIX_MAX_ACC_M)return;
    a.last=f;const lp=a.path[a.path.length-1];
    if(dist(lp,f)>8||f.t-lp.t>15000)a.path.push(f);
    save();checkStage();updateReadout();
  },()=>{},{enableHighAccuracy:true,maximumAge:0});
}
function stopWatch(){if(watchId!==null){navigator.geolocation.clearWatch(watchId);watchId=null;}}
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState!=='visible'||!S.active)return;
  if(S.active.brk)showBreak();else{startWatch();tick();}
});

$('#logBtn').onclick=()=>{if(confirm('Log your position now and end this round?'))finish('manual');};

async function finish(reason){
  if(finishing||!S.active)return;finishing=true;
  const a=S.active;clearInterval(timer);
  show('busy');$('#busyMsg').textContent='Logging your position…';
  const at=Date.now();let stale=0;
  if(reason!=='arrived'){
    let f=null;try{f=await getFix();}catch(e){}
    if(f&&f.acc<=FIX_MAX_ACC_M)a.last=f;
    else if(a.last.acc>FIX_MAX_ACC_M||at-a.last.t>LIVE_STALE_MS){
      if(reason==='manual'){
        finishing=false;show('game');timer=setInterval(tick,500);
        alert('No accurate GPS fix, so nothing was logged. Move to a clearer spot and try again.');return;
      }
      stale=Math.max(1,Math.round((at-a.last.t)/60000));
    }
  }
  if(a.path[a.path.length-1]!==a.last)a.path.push(a.last);
  stopWatch();
  let E=dist(a.last,a.target);
  if(a.sv&&a.target.road!=null){const th=rad(bearing(a.target,a.last)-a.target.road);E=Math.hypot(E*Math.cos(th),Math.max(0,Math.abs(E*Math.sin(th))-CFG.lineM));}
  const perfect=!!a.sv&&!stale&&E<=CFG.perfectM;
  let byRoute=false;
  if(reason!=='arrived'&&E>(a.sv?CFG.perfectM:CFG.arriveM))try{const w=await route(a.last,a.target);if(w){E=Math.max(E,w.m-(a.sv&&a.target.road!=null?CFG.lineM:0));byRoute=true;}}catch(e){}
  const used=Math.min(a.limit,Math.round((at-a.startedAt)/1000));
  const base=reason==='arrived'||E<=(a.sv?CFG.perfectM:CFG.arriveM)?a.max:Math.max(0,a.max-E*a.max/(a.m||a.D));
  skipRest(a);
  const c={...CFG,...a.cfg};
  const missed=(a.det||[]).filter(x=>!x.hit).length,keep=Math.max(0,1-c.detourCost*missed);
  const mult=a.timed===false?1:timeMult(used,a.par,a.limit,c.latePenalty);
  const s0=Math.round(base*mult*keep),under=a.timed!==false&&!stale&&used<=a.par&&(!a.home||reason==='arrived'),rate=perfect&&under?c.bothBonus:perfect?c.perfectBonus:under?c.timeBonus:0,bonus=Math.round(s0*rate);
  const r={...a,byRoute,end:a.last,E,used,mult,score:s0+bonus,bonus,rate,perfect,under,lineM:CFG.lineM,full:Math.round(base*mult),missed,reason,stale,finishedAt:at};
  if(a.home&&S.journey){r.trail=S.journey.legs;r.jid=S.journey.id;S.journey=null;}
  const id=(a.home?r.jid:S.journey&&(S.journey.id=S.journey.id||a.startedAt))||a.startedAt;
  let h=S.history.find(x=>x.legs&&x.id===id);
  if(h)S.history.splice(S.history.indexOf(h),1);else h={id,legs:[]};
  let walked=0,kept=[];
  a.path.forEach((q,i)=>{if(i)walked+=dist(a.path[i-1],q);if(!i||i===a.path.length-1||dist(kept[kept.length-1],q)>=10)kept.push({lat:+q.lat.toFixed(5),lng:+q.lng.toFixed(5),t:q.t});});
  h.legs.push({home:!!a.home,score:r.score,max:r.max,E,used,dist:walked,path:kept,target:ll(a.target),det:(a.det||[]).map(x=>({lat:x.lat,lng:x.lng,r:x.r,hit:x.hit}))});
  h.finishedAt=at;S.history.unshift(h);S.history=S.history.slice(0,50);
    if(a.j&&!a.home&&S.journey)S.journey.legs.push({path:a.path.map(p=>({lat:+p.lat.toFixed(5),lng:+p.lng.toFixed(5),t:p.t})),end:{lat:a.last.lat,lng:a.last.lng}}); // the journey keeps every leg's trail
  S.active=null;save();
  finishing=false;showResult(r);
}

async function drawResult(r,segs){
  rm=null;$('#rmap').innerHTML='';
  try{
    const m=await mkMap('rmap');if(lastResult!==r)return;rm=m;
    const J=S.journey,prev=r.home?(r.trail||[]):(r.j&&J)?J.legs.slice(0,r.j.n-1):[];
    prev.forEach((l,i)=>{for(let k=1;k<l.path.length;k++){const u=l.path[k-1],v=l.path[k],lost=(v.t-u.t)>GAP_MS&&dist(u,v)>40;line(m,u,v,lost?'#5E6B68':'#8FB0A3',lost?2:3,lost&&'10px');}pin(m,l.end,'p-origin','Leg '+(i+1));});
    if(prev.length&&!r.home)pin(m,r.j.origin,'p-origin','Origin');
    segs.forEach(({u,v,lost})=>line(m,u,v,lost?'#5E6B68':'#2F5D4C',lost?3:4,lost&&'10px'));
    line(m,r.end,r.target,'#D4147A',2,'12px');
    if(r.mode==='staged'&&r.zc&&!r.home)circle(m,r.zc,r.zone,1,.1);
    paintDetours(m,r.det||[],true);
    if(r.sv&&r.target.road!=null&&r.lineM)line(m,dest(r.target,rad(r.target.road+90),r.lineM),dest(r.target,rad(r.target.road-90),r.lineM),'#D4147A',5);
    if(!r.home)pin(m,r.start,'p-start','Start');
    pin(m,r.target,'p-target',r.home?'Home':'Destination');
    pin(m,r.end,'p-end','You');
    fit(m,[r.start,r.target,r.end,...r.path,...prev.flatMap(l=>l.path)],50);
  }catch(e){$('#rmap').textContent='The map could not load, but your score is saved.';}
}

const homeOf=r=>(r.j&&r.j.origin&&!r.home)?r.j.origin:r.start;   // walking home in a journey means back to its origin
let lastResult=null;
function showResult(r){
  lastResult=r;show('result');
  const dh=dist(r.end,homeOf(r));
  $('#homeBtn').hidden=!!r.home||dh<60;$('#homeBtn').textContent='Walk home';
  if(!$('#homeBtn').hidden)walkText($('#homeBtn'),r.end,homeOf(r),d=>'Walk home · '+d);
  $('#nextBtn').hidden=!(r.j&&!r.home&&S.journey&&S.journey.legs.length>=r.j.n);
  const vis=['#nextBtn','#homeBtn','#again'].filter(id=>!$(id).hidden);
  ['#nextBtn','#homeBtn','#again'].forEach(id=>{$(id).className=id===vis[0]?'primary':'secondary';});
  $('#rScore').textContent=r.score;$('#rMax').textContent='/ '+r.max+(r.bonus?' + '+Math.round(r.rate*100)+'%':'');
  let gap=0;const segs=[];
  for(let i=1;i<r.path.length;i++){
    const u=r.path[i-1],v=r.path[i],lost=(v.t-u.t)>GAP_MS&&dist(u,v)>40;
    if(lost)gap+=(v.t-u.t)/1000;
    segs.push({u,v,lost});
  }
  drawResult(r,segs);
  const skips=(r.det||[]).map((x,i)=>x.hit?0:i+1).filter(Boolean),n=skips.length,lost=(r.full??r.score)-(r.score-(r.bonus||0));
  $('#rDet').innerHTML=n?'Without skips: <b>'+r.full+' pts</b>'+skips.map((num,k)=>'<br><span style="color:#D32F2F">Detour '+num+' skipped: −'+(Math.round(lost*(k+1)/n)-Math.round(lost*k/n))+' pts</span>').join(''):'';
  $('#rLine').innerHTML=(r.stale?'<b>No current GPS: scored from your position '+r.stale+' min before.</b> ':'')+(r.perfect?'<b>Perfect'+(r.under?' and under time':'')+'! Includes '+r.bonus+' bonus pts.</b> ':r.reason==='arrived'||(!r.sv&&r.E<=CFG.arriveM)?'<b>You arrived.</b> ':(r.reason==='timeout'?'<b>Time ran out.</b> ':''))
    +'Finished <b>'+km(r.E)+'</b>'+(r.byRoute?' walk':'')+' from '+(r.home?'home':'the destination')+' in '+fmt(r.used)
    +(r.mult<1?' (par '+fmt(r.par)+', time factor ×'+r.mult.toFixed(2)+')':r.under?' (par '+fmt(r.par)+')':'')+'.'
    +(r.under&&!r.perfect&&r.bonus?' <b>Under time: includes '+r.bonus+' bonus pts.</b>':'')
    +(gap>0?' Dotted lines are stretches the phone was not tracking, such as with the screen off.':'');
  if(r.home&&r.reason==='arrived')$('#rLine').textContent='You arrived home.'+(r.bonus?' Under time: includes '+r.bonus+' bonus pts.':'');
}

/* ---------- home ---------- */
function renderHome(){
  renderOpts();
  $('#build').textContent='Build '+BUILD;
  renderMode();
    $('#key').value=S.key||'';$('#mapId').value=S.mapId||'';
  const J=S.journey,cont=!!(J&&J.legs.length&&!S.active);
  $('#contBox').hidden=!cont;
  if(cont)$('#contBtn').textContent='Continue journey · leg '+(J.legs.length+1);
  if(cont)walkText($('#contBtn'),J.legs[J.legs.length-1].end,J.origin,d=>'Continue journey · leg '+(J.legs.length+1)+' · '+d+' walk to start');
  $('#tiers').innerHTML='<button class="primary" id="tilesBtn" type="button">Choose a tile</button>';
  $('#tilesBtn').onclick=openTiles;
  const h=$('#hist'),n=S.history.length;
  h.hidden=!n;
  h.innerHTML=n?`<h2>Total ${S.history.reduce((t,e)=>t+(e.legs?sum(e,'score'):e.score),0)} pts over ${n} journey${n>1?'s':''}</h2>`+S.history.slice(0,allHist?50:6).map((e,i)=>`<div data-i="${i}"><span>${day(e)} · ${e.legs?legCount(e)+' · '+km(sum(e,'dist'))+' · '+fmt(sum(e,'used'))+' ›':km(e.D)+' · earlier round'}</span><b>${e.legs?sum(e,'score'):e.score}</b></div>`).join('')+(n>6&&!allHist?'<button class="quiet" id="more">Show all</button>':''):'';
}
let allHist=false;
const sum=(e,k)=>Math.round(e.legs.reduce((t,l)=>t+l[k],0));
const day=e=>new Date(e.finishedAt).toLocaleDateString('en-AU',{day:'numeric',month:'short'});
const legCount=e=>{const n=e.legs.filter(l=>!l.home).length;return n+(n===1?' leg':' legs');};
const walkText=(el,a,b,f)=>{if(S.key)route(a,b).then(r=>{if(r)el.textContent=f(km(r.m));}).catch(()=>{});};
$('#hist').onclick=ev=>{
  if(ev.target.id==='more'){allHist=true;renderHome();return;}
  const row=ev.target.closest('[data-i]'),e=row&&S.history[row.dataset.i];if(e&&e.legs)showTrip(e);
};
$('#tBack').onclick=()=>{renderHome();show('home');};
async function showTrip(e){
  show('trip');
  $('#tHead').innerHTML=`<b>${day(e)} · ${sum(e,'score')} pts</b><br>${legCount(e)} · ${km(sum(e,'dist'))} · ${fmt(sum(e,'used'))}`;
  let n=0;const names=e.legs.map(l=>l.home?'Walk home':'Leg '+(++n));
  $('#tLegs').innerHTML=e.legs.map((l,i)=>`<div><span>${names[i]} · ${km(l.dist)} · ${fmt(l.used)}</span><b>${l.score}</b></div>`).join('');
  $('#tmap').innerHTML='';
  try{
    const m=await mkMap('tmap');
    e.legs.forEach((l,i)=>{
      for(let k=1;k<l.path.length;k++){const u=l.path[k-1],v=l.path[k],lost=(v.t-u.t)>GAP_MS&&dist(u,v)>40;line(m,u,v,l.home?'#8FB0A3':'#2F5D4C',lost?2:4,lost&&'10px');}
      paintDetours(m,l.det,true);
      if(!l.home)pin(m,l.target,'p-target');
      pin(m,l.path[l.path.length-1],'p-origin',names[i]);
    });
    pin(m,e.legs[0].path[0],'p-start','Start');
    fit(m,e.legs.flatMap(l=>[...l.path,l.target]),50);
  }catch(err){$('#tmap').textContent='The map could not load.';}
}
applyCfg();
async function beginHome(r){
  if(S.guide!=='none')askCompass();           // from the tap
  const back=document.querySelector('.screen.on').id;
  show('busy');$('#busyMsg').textContent='Finding your location…';
  try{
    const s=await getFix(),t=homeOf(r),D=dist(s,t);
    if(D<60)throw new Error('You are already within 60 m of where you started.');
    const{par,max,m}=await plan(s,t,D);
    S.active=newRound(s,{lat:t.lat,lng:t.lng},{mode:'staged',home:true,stage:2,zone:D,D:m||D,m,max,par});
    save();enterGame();
  }catch(e){
    show(back);
    alert(e&&e.code===1?'Location is blocked. Allow it in Settings › Privacy › Location Services › Safari Websites.':(e.message||'Something went wrong.'));
  }
}
$('#homeBtn').onclick=()=>beginHome(lastResult);
$('#guideBtn').onclick=()=>{S.guide=GUIDES[(GUIDES.indexOf(S.guide)+1)%GUIDES.length];save();if(S.active)setStage(S.active.stage);};
$('#mapId').oninput=e=>{S.mapId=e.target.value.trim();save();};
$('#key').oninput=e=>{S.key=e.target.value.trim();save();};
$('#quitBtn').onclick=()=>{
  if(!confirm('Abandon this round? It will not be scored.'))return;
  clearInterval(timer);clearTimeout(blinkTimer);stopWatch();
  S.active=null;save();renderHome();show('home');
};
const TEST_LOC={lat:-33.8975,lng:151.179}; // King St, Newtown
function testFallback(why){
  const f=$('#keyTest');$('#keyTestPano').hidden=true;tpano=null;
  f.hidden=false;f.src=embedSrc($('#key').value.trim(),TEST_LOC);
  $('#keyTestMsg').textContent='Standard view only, no compass lock. '+why;
}
function syncTest(){
  if(!tpano||heading==null)return;
  tpano.setPov({heading,pitch:lastBeta==null?0:Math.max(-85,Math.min(85,lastBeta-90))});
  $('#keyTestMsg').textContent='Compass lock working. You face '+Math.round(heading)+'° '+pt(heading)+'. Turn and tilt the phone: the view should follow.';
}
$('#testKey').onclick=async()=>{
  const k=$('#key').value.trim(),f=$('#keyTest'),box=$('#keyTestPano'),msg=$('#keyTestMsg');
  f.hidden=true;box.hidden=true;tpano=null;msg.textContent='';
  if(!k)return;
  testOn=true;$('#keyApiMsg').textContent='';
  const perm=askCompass();                 // must start from the tap (iOS motion permission)
  S.key=k;save();
  panoAt(TEST_LOC).then(()=>walkEst(TEST_LOC,dest(TEST_LOC,0,300))).then(()=>{$('#keyApiMsg').textContent=estErr;}).catch(e=>{$('#keyApiMsg').textContent=e.message;});
  if(mapsKey&&mapsKey!==k){testFallback('Reload the page to test a different key.');return;}
  msg.textContent='Loading Street View…';
  try{
    await Promise.resolve(perm);
    await loadMaps();
    const lib=google.maps.importLibrary?await google.maps.importLibrary('streetView'):google.maps;
    const r=await new lib.StreetViewService().getPanorama({location:TEST_LOC,radius:60,source:'outdoor'});
    box.hidden=false;
    tpano=new lib.StreetViewPanorama(box,{
      pano:r.data.location.pano,pov:{heading:heading||0,pitch:0},
      disableDefaultUI:true,showRoadLabels:S.labels,clickToGo:false,linksControl:false,addressControl:false,
      fullscreenControl:false,motionTracking:false,motionTrackingControl:false,zoomControl:false,panControl:false
    });
    msg.textContent=compassOn?(heading==null?'Street View works. Waiting for compass data…':''):'Street View works, but the compass is off. Allow motion access to test the lock.';
    syncTest();
  }catch(e){testFallback((e&&e.message?e.message:'Maps JavaScript API unavailable')+'. Enable the Maps JavaScript API for your key.');}
};
$('#again').onclick=()=>{renderHome();show('home');};

/* ---------- boot ---------- */
renderHome();
if(S.active){
  try{
    if(!S.active.brk&&Date.now()>S.active.startedAt+S.active.limit*1000)finish('timeout');
    else enterGame();
  }catch(e){S.active=null;save();show('home');$('#err').textContent='Could not resume the saved round ('+e.message+'). It has been cleared.';}
}
