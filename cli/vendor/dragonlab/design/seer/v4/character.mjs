import {renderSeer as previous,SEER_CLIPS as previousClips} from '../v3/character.mjs';
import {flattenPath} from '../../stage3/svg-coverage.js';
import {renderSvgRig} from '../../../factory/svg-rig.mjs';
const TAU=2*Math.PI;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
export const SEER_CLIPS=[...previousClips,{id:'swim',title:'Swimming Eight · HI!',duration:11000}];
export const STORY_DURATION=11000;
export const arrivalDuration=deck=>deck?8500:5800;
const rest=flattenPath('M506 185 C500 225 565 245 576 280 C590 315 555 330 528 325 C460 345 370 285 286 300 C220 310 170 343 184 380 C200 430 280 439 357 420 C440 400 490 360 554 340 C600 324 635 349 650 376 C660 400 617 420 596 399 C586 389 593 381 603 377')[0];
let length=0;
const segments=rest.slice(1).map((b,i)=>{const a=rest[i],dx=b[0]-a[0],dy=b[1]-a[1],n=Math.hypot(dx,dy),s={a,dx,dy,n,start:length};length+=n;return s;}).filter(s=>s.n);
const cache=new WeakMap();
function bind(x,y){
 let distance=Infinity,binding;
 for(const s of segments){const u=Math.max(0,Math.min(1,((x-s.a[0])*s.dx+(y-s.a[1])*s.dy)/s.n**2));
 const px=s.a[0]+u*s.dx,py=s.a[1]+u*s.dy,d=(x-px)**2+(y-py)**2;
 if(d<distance){distance=d;binding={along:(s.start+u*s.n)/length,offset:((x-px)*-s.dy+(y-py)*s.dx)/s.n};}}
 return binding;
}
// Upright eight. Arc-length lookup makes skin sections travel at equal speed.
const track=Array.from({length:721},(_,i)=>{const a=i/720*TAU;return [390+100*Math.sin(2*a),277-81*Math.cos(a)];});
const lengths=[0];for(let i=1;i<track.length;i++)lengths.push(lengths.at(-1)+Math.hypot(track[i][0]-track[i-1][0],track[i][1]-track[i-1][1]));
function sample(u){
 const d=((u%1)+1)%1*lengths.at(-1);let lo=0,hi=720;
 while(hi-lo>1){const m=(lo+hi)>>1;if(lengths[m]<d)lo=m;else hi=m;}
 const f=(d-lengths[lo])/(lengths[hi]-lengths[lo]),a=track[lo],b=track[hi],n=Math.hypot(b[0]-a[0],b[1]-a[1]);
 return {x:a[0]+f*(b[0]-a[0]),y:a[1]+f*(b[1]-a[1]),nx:-(b[1]-a[1])/n,ny:(b[0]-a[0])/n};
}
export function swimRig(rig,ms,{deck=false,still=false}={}){
 const duration=arrivalDuration(deck),t=still?duration*.69:Math.min(ms,duration),u=t/duration;
 // Slow into a greeting at the top; settle with zero endpoint velocity.
 const amount=ease(u/.18)*(1-ease((u-.78)/.22));
 const phase=1-ease((u-.13)/.54),head=sample(phase);
 const angle=.13*Math.sin(TAU*phase),c=Math.cos(angle),s=Math.sin(angle);
 if(!cache.has(rig))cache.set(rig,rig.paths.map(p=>p.polygons.map(poly=>poly.map(([x,y])=>bind(x,y)))));
 const bindings=cache.get(rig);
 const paths=rig.paths.map((p,i)=>({...p,polygons:p.polygons.map((poly,j)=>poly.map(([x,y],k)=>{
  const b=bindings[i][j][k];let tx,ty;
  if(['head','eyes','whiskers'].includes(p.group)){
   tx=head.x+(x-506)*c-(y-185)*s;ty=head.y+(x-506)*s+(y-185)*c;
   if(p.group==='whiskers'){
    const root=p.id==='far-whisker'?619:592,w=ease((x-root)/85);
    ty+=7*w*Math.sin(TAU*phase-.8)*Math.sin(Math.PI*ease(u/.78));
   }
  }else{
   const q=sample(phase+b.along*.9);
   tx=q.x+q.nx*b.offset*.85;ty=q.y+q.ny*b.offset*.85;
   // Blend the neck root into the same rigid face transform.
   const root=1-ease(b.along/.055);
   tx=tx*(1-root)+(head.x+(x-506)*c-(y-185)*s)*root;
   ty=ty*(1-root)+(head.y+(x-506)*s+(y-185)*c)*root;
  }
  return [x+(tx-x)*amount,y+(ty-y)*amount];
 }))}));
 const byId=new Map(paths.map(p=>[p.id,p]));
 return {...rig,paths,eyes:rig.eyes.map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)})),flight:{amount,phase,head,u}};
}
export function renderSeer(rig,scene='swim',ms=0,options={}){
 if(scene!=='swim')return previous(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const end=arrivalDuration(options.deck);
 if(!options.still&&ms>=end)return previous(rig,'idle',ms-end,options);
 const posed=swimRig(rig,ms,options),r=renderSvgRig(posed,options),u=posed.flight.u;
 return {...r,scene:'swim',clip:'Swimming Eight · HI!',caption:u>=.67&&u<.83?'HI!':u<.67?'Following my own trail…':'Right here with you.',flight:posed.flight};
}
export function renderStory(rig,ms,options={}){return renderSeer(rig,'swim',ms,options);}
