import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as v3Pose,renderJanus as v3Render} from '../v3/character.mjs';

/**
 * Janus V4: gate acting on the approved V1 body and the V3 horns (review pending).
 * Idle and Threshold are V3 exactly. V4 adds a compact attach entrance (notice, acknowledge,
 * settle), Hold (gate shut and barred while the host reports a pending approval) and Deny
 * (an offline performance: a traveller is turned back from a barred gate).
 * Pure functions of elapsed time. Renderers draw; the host supplies approval state.
 */
export const JANUS_CLIPS=Object.freeze([
 {id:'idle',title:'Watch both sides',duration:12000},
 {id:'attach',title:'Notice, acknowledge, settle',duration:3600},
 {id:'threshold',title:'Open the threshold',duration:12000},
 {id:'hold',title:'Hold the gate',duration:9200},
 {id:'grant',title:'Unbar and open',duration:1400},
 {id:'deny',title:'Turn back at the gate',duration:6400},
]);
export const ATTACH_MS=3600,HOLD_ENTER_MS=1200,HOLD_LOOP_MS=8000,GRANT_MS=1400,DENY_MS=6400;
export const STORY_DURATION=ATTACH_MS+HOLD_ENTER_MS+HOLD_LOOP_MS+GRANT_MS+12000+DENY_MS;
const STILL=Object.freeze({idle:0,attach:1500,threshold:6500,hold:3000,grant:700,deny:2600});
// V3 camera, held fixed for every V4 clip so nothing in the frame breathes.
const framed=rig=>({...rig,bounds:{left:110.7777777777778,top:64.82150205761317,right:607,bottom:445}});
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
const mix=(a,b,k)=>a+(b-a)*k;

/** One posed parameter set; every V4 clip is a timeline of these. Rest = V3 idle at t=0. */
const REST=Object.freeze({lx:0,ly:0,rx:0,ry:0,lg:0,rg:0,cloak:0,door:0,drop:0,glow:0,key:0,flash:0,traveller:null});
export function janusParams(scene,t){
 if(scene==='attach'){
  // Notice: the outer (cyan, left) face lifts first, the inner (amber, right) one follows.
  const lift=-4*pulse(t,0,1700),liftR=-4*pulse(t,250,1950);
  // Acknowledge: both faces dip toward the gate together and glance back at whoever arrived.
  const nod=pulse(t,900,2700),look=ease((t-350)/550)*(1-ease((t-2300)/900));
  return {...REST,lx:7*nod,ly:lift+7*nod,rx:-7*nod,ry:liftR+7*nod,lg:7*look,rg:-7*look,
   // Cloak tips follow the nod late and settle last; the keystone answers the nod.
   cloak:-5*pulse(t,1250,3500),glow:pulse(t,900,2900),key:pulse(t,1000,3100)};
 }
 if(scene==='hold'){
  // The doorway darkens, then the portcullis drops from the lintel: the gate visibly closes.
  const shut=ease(t/HOLD_ENTER_MS),drop=ease((t-200)/(HOLD_ENTER_MS-200));
  const u=Math.max(0,t-HOLD_ENTER_MS)%HOLD_LOOP_MS;
  // Patient watch while shut: one face keeps the gate, the other checks the fleet, then they swap.
  const outL=pulse(u,600,3400),outR=pulse(u,4600,7400),breathe=Math.sin(Math.PI*u/HOLD_LOOP_MS)**2;
  return {...REST,lx:10*shut-6*outL,ly:7*shut+breathe,rx:-10*shut+6*outR,ry:7*shut+breathe,
   lg:7*shut*(1-outL)-3*outL,rg:-7*shut*(1-outR)+3*outR,door:shut,drop,glow:.5*shut,key:shut};
 }
 if(scene==='grant'){
  // Starts from the shut Hold pose (loop phase zero): portcullis rises first, then the doorway and faces return to rest.
  const k=1-ease(t/GRANT_MS),up=1-ease(t/(GRANT_MS*.6));
  return {...REST,lx:10*k,ly:7*k,rx:-10*k,ry:7*k,lg:7*k,rg:-7*k,door:k,drop:up,glow:.5*k+.5*pulse(t,0,GRANT_MS),key:k};
 }
 if(scene==='deny'){
  const turn=ease(t/700)*(1-ease((t-4600)/1400));
  // The portcullis slams, the bars flash when the traveller meets them, and it is turned back.
  const drop=ease((t-500)/350)*(1-ease((t-4400)/1100)),flash=pulse(t,1850,2750),rear=-4*pulse(t,1850,3000);
  let traveller=null;
  if(t>300&&t<4400){
   const stop=375-(6+12*turn)-19,x=t<1900?mix(232,stop,ease((t-300)/1600)):t<2500?stop:mix(stop,232,ease((t-2500)/1600));
   const size=11*ease((t-300)/300)*(1-ease((t-3800)/600));
   traveller={x,size,rgb:t<2500?[243,194,109]:[226,120,96]};
  }
  return {...REST,lx:10*turn,ly:7*turn+rear,rx:-10*turn,ry:7*turn+rear,lg:7*turn,rg:-7*turn,door:turn,drop,glow:turn,key:turn,flash,traveller};
 }
 return REST;
}
export const BAR_Y=Object.freeze([308,330,352]);
function poseFromParams(rig,p,{deck=false}={}){
 const moveHead=(x,y,side)=>side==='left'?[x+p.lx,y+p.ly]:[x+p.rx,y+p.ry];
 const paths=rig.paths.filter(q=>q.group!=='threshold').map(q=>({...q,polygons:q.polygons.map(poly=>poly.map(([x,y])=>{
  if(q.group==='left-head'||q.group==='right-head')return moveHead(x,y,q.group.split('-')[0]);
  if(q.group==='eyes'){
   const side=q.id.split('-')[0],[hx,hy]=moveHead(x,y,side);
   // Gaze: only the pupil slides, staying inside the white. Positive = toward the gate.
   return q.id.endsWith('-pupil')?[hx+(side==='left'?p.lg:p.rg),hy]:[hx,hy];
  }
  // Blend the neck into the chest so the faces never detach from the body.
  if(q.group==='necks'){const w=clamp((280-y)/85),side=x<375?'left':'right',[hx,hy]=moveHead(x,y,side);return [mix(x,hx,w),mix(y,hy,w)];}
  // Cloak roots pinned at the shoulders; distal tips lift with distance.
  if(q.group==='wings'){const w=clamp(Math.abs(x-375)/230);return [x,y+p.cloak*w];}
  return [x,y];
 }))}));
 const add=(id,rgb,polygons,stroke=3,erase=false)=>paths.push({id,group:'effect',rgb,polygons,stroke,erase});
 const lerp=(a,b,k)=>a.map((v,i)=>Math.round(mix(v,b[i],k)));
 // At rest these three paths are exactly V3's closed seam.
 const half=6+12*p.door,top=294-8*p.door,bottom=375+3*p.door;
 add('gateway-void',[8,13,25],[[[375-half,top],[375+half,top],[375+half,bottom],[375-half,bottom]]],0,true);
 add('cyan-jamb',lerp([111,233,235],[190,255,252],p.glow),[[[375-half,top],[375-half,bottom]]],4);
 add('amber-jamb',lerp([246,188,106],[255,226,160],p.glow),[[[375+half,top],[375+half,bottom]]],4);
 if(p.drop>.02){
  // Portcullis: the lattice slides down from the lintel; only bars already inside the doorway are drawn.
  const fall=(1-p.drop)*(BAR_Y[2]-top+6),rgb=lerp([232,238,240],[255,138,100],p.flash);
  BAR_Y.forEach((y0,i)=>{const y=y0-fall;if(y<top+4)return;
   add('gate-bar-'+i+'-gap',[8,13,25],[[[375-half+3,y-5],[375+half-3,y-5],[375+half-3,y+5],[375-half+3,y+5]]],0,true);
   add('gate-bar-'+i,rgb,[[[375-half+3,y],[375+half-3,y]]],6);});
 }
 if(p.key>.05){
  // Keystone: the gate's own mark, a wedge on an erased halo just above the doorway.
  const k=p.key,w=6+6*k,h=16*k,y=top-3;
  add('keystone-halo',[8,13,25],[[[375-w-4,y-h-4],[375+w+4,y-h-4],[375+w*.55+3,y+2],[375-w*.55-3,y+2]]],0,true);
  add('keystone',lerp([150,160,170],[246,226,170],k),[[[375-w,y-h],[375+w,y-h],[375+w*.55,y],[375-w*.55,y]]],0);
 }
 if(p.traveller&&p.traveller.size>.5){
  const {x,size,rgb}=p.traveller,y=335,d=size+5;
  add('traveller-halo',[8,13,25],[[[x-d,y],[x,y-d],[x+d,y],[x,y+d]]],0,true);
  add('traveller',rgb,[[[x-size,y],[x,y-size],[x+size,y],[x,y+size]]],0);
 }
 const map=new Map(paths.map(q=>[q.id,q]));
 return {...rig,paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}

const V4_SCENES=new Set(['attach','hold','grant','deny']);
export function poseRig(rig,scene,ms,options={}){
 if(!V4_SCENES.has(scene))return v3Pose(rig,scene,ms,options);
 if(scene==='attach'&&ms>=ATTACH_MS)return v3Pose(rig,'idle',ms-ATTACH_MS,options);
 if(scene==='grant'&&ms>=GRANT_MS)return v3Pose(rig,'idle',ms-GRANT_MS,options);
 if(scene==='deny'&&ms>=DENY_MS)return v3Pose(rig,'idle',ms-DENY_MS,options);
 return poseFromParams(framed(rig),janusParams(scene,ms),options);
}
function caption(scene,t){
 if(scene==='attach')return t<900?'Someone at the gate.':t<2300?'Both faces acknowledge you.':'Settle. Watch both ways.';
 if(scene==='hold')return t<HOLD_ENTER_MS?'Shut the gate.':'Gate held until you decide.';
 if(scene==='grant')return 'Approved. Unbar the gate.';
 if(scene==='deny')return t<700?'Face the gate.':t<2600?'Bar the way.':t<4400?'Turned back.':'Resume watch.';
 return '';
}
export function renderJanus(rig,scene='idle',ms=0,options={}){
 if(!JANUS_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!V4_SCENES.has(scene))return v3Render(rig,scene,ms,options);
 // Still freezes every channel (heads, pupils, cloak, keystone, bars, traveller) at one pose.
 const t=options.still?STILL[scene]:ms;
 if(scene==='attach'&&t>=ATTACH_MS)return v3Render(rig,'idle',t-ATTACH_MS,options);
 if(scene==='grant'&&t>=GRANT_MS)return v3Render(rig,'idle',t-GRANT_MS,options);
 if(scene==='deny'&&t>=DENY_MS)return v3Render(rig,'idle',t-DENY_MS,options);
 return {...renderSvgRig(poseRig(rig,scene,t,options),options),scene,clip:scene,caption:caption(scene,t)};
}
/** Offline story: attach, a pending approval holds the gate, approval unbars it, a traveller passes, then a denial. Simulated; no host state. */
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderJanus(rig,'hold',0,options);
 const holdEnd=ATTACH_MS+HOLD_ENTER_MS+HOLD_LOOP_MS,grantEnd=holdEnd+GRANT_MS,openEnd=grantEnd+12000;
 if(ms<ATTACH_MS)return renderJanus(rig,'attach',ms,options);
 if(ms<holdEnd)return renderJanus(rig,'hold',ms-ATTACH_MS,options);
 if(ms<grantEnd)return renderJanus(rig,'grant',ms-holdEnd,options);
 if(ms<openEnd)return renderJanus(rig,'threshold',ms-grantEnd,options);
 return renderJanus(rig,'deny',Math.min(ms-openEnd,DENY_MS-1),options);
}
