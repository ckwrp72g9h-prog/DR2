// ---- Google map tiles, bent like the globe, drawn under the tile picker ----
(()=>{
const R=200,D=1.8,SEA=195,F=SEA*Math.sqrt(D*D-1),UNIT=.078,CX=175,CY=155,N=2048,FADE=2500,GREY=3500; // metres from the centre corner; R to UNIT must match globe.js and pickerMarkup
const API='https://tile.googleapis.com/',cache=new Map();
let session=null,made=null,oldGL=null;
const css=document.createElement('style');
css.textContent=`#journey-map.real{--land:transparent}
#journey-map.real .map-art{position:relative}
#journey-map.real .corner circle{fill-opacity:.35;stroke-opacity:.75;stroke-width:1.5}
#journey-map.real .corner.sel circle{fill-opacity:.65;stroke-opacity:1}
#journey-map.real path[stroke="#8ba18b"]{display:none}
.tile-canvas{position:absolute;pointer-events:none}
.tile-credit{position:absolute;left:0;bottom:0;max-width:75%;font:11px/1.3 Roboto,sans-serif;color:#1f1f1f;background:#ffffffd9;padding:2px 5px;z-index:1;pointer-events:none}`;
document.head.appendChild(css);
function getSession(){
  if(session&&made===S.key)return session;
  made=S.key;
  session=fetch(API+'v1/createSession?key='+encodeURIComponent(S.key),{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({mapType:'roadmap',language:'en-AU',region:'AU',scale:'scaleFactor2x',highDpi:true,styles:[{elementType:'labels',stylers:[{visibility:'off'}]}]})})
    .then(async r=>{const j=await r.json();if(!r.ok)throw new Error(j.error?.message||'request failed');return j.session;});
  session.catch(()=>{session=null;});
  return session;
}
// Flat distance from the middle for a screen distance: the inverse of globe.js's lens.
const unbend=rho=>R*(Math.asin(Math.min(1,rho*D/Math.hypot(F,rho)))-Math.atan(rho/F));
window.tileMap=async(box,home)=>{
  const svg=box.querySelector('svg.map-art');if(!svg)return;
  const canvas=document.createElement('canvas'),credit=document.createElement('div');
  canvas.className='tile-canvas';credit.className='tile-credit';box.prepend(canvas);box.append(credit);
  const fail=m=>{credit.textContent='Google map unavailable: '+m;};
  oldGL?.getExtension('WEBGL_lose_context')?.loseContext();
  const gl=oldGL=canvas.getContext('webgl');if(!gl)return fail('no WebGL');
  let token;try{token=await getSession();}catch(e){return fail(e.message);}
  const prog=gl.createProgram();
  for(const[type,src]of[[gl.VERTEX_SHADER,'attribute vec2 a;varying vec2 p;void main(){p=vec2(a.x,-a.y)*200.;gl_Position=vec4(a,0,1);}'],
    [gl.FRAGMENT_SHADER,`precision highp float;varying vec2 p;uniform sampler2D map;uniform vec2 home,pan;uniform float k,zoom;
    void main(){float r=length(p);if(r>${SEA}.)discard;
    float d=${R}.*(asin(min(1.,r*${D}/length(vec2(${F},r))))-atan(r/${F}));
    vec2 flatOff=r>0.?p/r*d:vec2(0);vec2 q=flatOff/zoom-pan;
    gl_FragColor=mix(texture2D(map,(home+q*k)/${N}.),vec4(.72,.73,.72,1),smoothstep(${FADE}.,${GREY}.,length(q)/${UNIT}));}`]]){
    const s=gl.createShader(type);gl.shaderSource(s,src);gl.compileShader(s);gl.attachShader(prog,s);
  }
  gl.linkProgram(prog);if(!gl.getProgramParameter(prog,gl.LINK_STATUS))return fail('this phone could not run the map effect');
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);
  const a=gl.getAttribLocation(prog,'a');gl.enableVertexAttribArray(a);gl.vertexAttribPointer(a,2,gl.FLOAT,false,0,0);
  gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
  for(const[k,v]of[[gl.TEXTURE_MIN_FILTER,gl.LINEAR],[gl.TEXTURE_WRAP_S,gl.REPEAT],[gl.TEXTURE_WRAP_T,gl.REPEAT]])gl.texParameteri(gl.TEXTURE_2D,k,v);
  const U=Object.fromEntries(['home','pan','k','zoom'].map(n=>[n,gl.getUniformLocation(prog,n)]));
  const blank=new Uint8Array(512*512*4),corners=[...svg.querySelectorAll('.corner')];
  const put=(slot,img)=>{const x=slot%8*512,y=Math.floor(slot/8)*512;
    if(img)gl.texSubImage2D(gl.TEXTURE_2D,0,x,y,gl.RGBA,gl.UNSIGNED_BYTE,img);
    else gl.texSubImage2D(gl.TEXTURE_2D,0,x,y,512,512,gl.RGBA,gl.UNSIGNED_BYTE,blank);};
  let level=0,queued=0,slots=[];
  const queue=()=>{queued||=requestAnimationFrame(draw);};
  function place(){
    const r=svg.getBoundingClientRect(),o=box.getBoundingClientRect(),side=Math.min(r.width,r.height),px=Math.round(side*Math.min(2,devicePixelRatio||1));
    Object.assign(canvas.style,{width:side+'px',height:side+'px',left:r.left-o.left+(r.width-side)/2+'px',top:r.top-o.top+(r.height-side)/2+'px'});
    if(canvas.width!==px){canvas.width=canvas.height=px;gl.viewport(0,0,px,px);}
    draw();
  }
  // Read the globe's pan and zoom back from where it has put two corners.
  function view(){
    const pts=[];
    for(const el of corners){
      const g=el.parentNode,t=/translate\(([-\d.e]+) ([-\d.e]+)\)/.exec(g.getAttribute('transform')||'');
      if(!t||g.style.display==='none')continue;
      const x=t[1]-CX,y=t[2]-CY,rho=Math.hypot(x,y),f=rho?unbend(rho)/rho:0,c=el.querySelector('circle');
      pts.push({fx:x*f,fy:y*f,ax:+c.getAttribute('cx'),ay:+c.getAttribute('cy')});
    }
    if(pts.length<2)return null;
    const[p,q]=[pts[0],pts[pts.length-1]],zoom=Math.hypot(p.fx-q.fx,p.fy-q.fy)/Math.hypot(p.ax-q.ax,p.ay-q.ay);
    return{zoom,pan:[p.fx/zoom+CX-p.ax,p.fy/zoom+CY-p.ay]};
  }
  function draw(){
    cancelAnimationFrame(queued);queued=0;if(!canvas.isConnected)return;
    const v=view();if(!v)return;
    // web-mercator pixels at the tile zoom that suits the view
    const z=15+Math.round(Math.log2(v.zoom)),world=256*2**z,lat=home.lat*Math.PI/180;
    const hx=(home.lng+180)/360*world,hy=(.5-Math.log(Math.tan(Math.PI/4+lat/2))/(2*Math.PI))*world;
    const k=world/(40075017*Math.cos(lat))/UNIT;
    const mx=hx-v.pan[0]*k,my=hy-v.pan[1]*k,reach=R*Math.acos(1/D)/v.zoom*k;
    // a new tile zoom starts with an empty texture
    if(z!==level){level=z;slots=[];gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,N*2,N*2,0,gl.RGBA,gl.UNSIGNED_BYTE,null);attribute(z);}
    let budget=3;   // tile uploads per frame, to avoid stalls
    for(let x=Math.floor((mx-reach)/256);x<=Math.floor((mx+reach)/256);x++)for(let y=Math.floor((my-reach)/256);y<=Math.floor((my+reach)/256);y++){
      // tiles wholly in the grey are never seen, so are not loaded
      if(Math.hypot(Math.max(x*256-hx,0,hx-(x+1)*256),Math.max(y*256-hy,0,hy-(y+1)*256))>GREY*UNIT*k)continue;
      const id=z+'/'+x+'/'+y;let t=cache.get(id);
      if(!t){
        t=new Image();t.crossOrigin='anonymous';t.waiting=new Set();cache.set(id,t);
        t.onload=()=>t.decode().catch(()=>{}).then(()=>{t.ready=true;t.waiting.forEach(f=>f());t.waiting.clear();});
        t.onerror=()=>{cache.delete(id);fail('tiles did not load. Check Map Tiles API is enabled for your key.');};
        t.src=API+'v1/2dtiles/'+id+'?session='+token+'&key='+encodeURIComponent(S.key);
      }
      const slot=((y%8+8)%8)*8+(x%8+8)%8;
      let held=slots[slot];
      if(held?.id!==id){held=slots[slot]={id,done:false};put(slot);}
      if(held.done)continue;
      if(!t.ready)t.waiting.add(queue);
      else if(budget){budget--;put(slot,t);held.done=true;box.classList.add('real');}
      else queue();
    }
    gl.uniform2f(U.home,hx%N,hy%N);gl.uniform2f(U.pan,...v.pan);
    gl.uniform1f(U.k,k);gl.uniform1f(U.zoom,v.zoom);gl.drawArrays(gl.TRIANGLES,0,3);
  }
  // Google's credit for the area, shown flat outside the bend.
  async function attribute(z){
    const dLat=.04,dLng=.05;credit.textContent='Google Maps';
    try{
      const j=await(await fetch(API+'tile/v1/viewport?session='+token+'&key='+encodeURIComponent(S.key)+'&zoom='+z+'&north='+(home.lat+dLat)+'&south='+(home.lat-dLat)+'&east='+(home.lng+dLng)+'&west='+(home.lng-dLng))).json();
      if(j.copyright)credit.textContent='Google Maps · '+j.copyright;
    }catch(e){}
  }
  new MutationObserver(draw).observe(svg,{subtree:true,attributes:true,attributeFilter:['transform']});
  const sizes=new ResizeObserver(place);sizes.observe(svg);sizes.observe(box);
  place();
};
})();
