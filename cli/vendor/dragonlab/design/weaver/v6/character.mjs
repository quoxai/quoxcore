import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as v5Pose,renderWeaver as v5Render,WEAVER_CLIPS as v5Clips} from '../v5/character.mjs';

/**
 * Weaver V6: companion pass on the approved V3 SVG. Idle, Weave and Repair are V4/V5 exactly.
 * Adds 'attach' (notice, open hands in greeting, settle; exact handoff to idle) and 'thread' (both hands draw
 * turquoise and amber threads into one join and an output, then let them go). Thread has no knot, no run spark and
 * no lit output: those would claim a fault or a successful run the host never states. Pure functions of elapsed time.
 */
export const ATTACH_MS=3200,THREAD_MS=7000;
export const WEAVER_CLIPS=Object.freeze([...v5Clips,{id:'attach',title:'Notice · open hands · settle',duration:ATTACH_MS},{id:'thread',title:'Draw the threads together',duration:THREAD_MS}]);
export const STORY_DURATION=ATTACH_MS+THREAD_MS;
const STILL=Object.freeze({attach:1500,thread:3600});
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
const rot=(x,y,cx,cy,a)=>[cx+(x-cx)*Math.cos(a)-(y-cy)*Math.sin(a),cy+(x-cx)*Math.sin(a)+(y-cy)*Math.cos(a)];
const REST=Object.freeze({head:0,pupil:0,env:0,work:0,near:0,far:0,tail:0,open:0});

/** One parameter set per instant. All zero is V4 idle at t=0, the rest pose. */
export function weaverParams(scene,t){
 if(scene==='attach'){
  // Notice: the head lifts and the eyes glance at whoever arrived. Acknowledge: a nod while both hands open a little.
  // Settle: wings ease back and the tail curls last.
  return {...REST,head:-.04*pulse(t,0,1400)+.035*pulse(t,1100,2500),pupil:-2*pulse(t,200,2300),
   env:.45*pulse(t,800,2500),work:.3*pulse(t,900,2400),near:.05*pulse(t,1300,2900),far:-.03*pulse(t,1500,3000),tail:pulse(t,1800,ATTACH_MS)};
 }
 if(scene==='thread'){
  const env=ease(t/900)*(1-ease((t-5800)/1200));
  return {...REST,head:-.025*env,pupil:env,env,work:env*(.5+.5*Math.sin(t/700)),near:.035*env,
   open:ease((t-600)/2000)*(1-ease((t-4900)/1500))};
 }
 return REST;
}
const BOUNDS=Object.freeze({left:65,top:35,right:675,bottom:450});
function poseFromParams(rig,P){
 // Same anatomy transforms as V4: arms deform from fixed shoulder roots; face, horns and eyes share one head joint.
 const arm=(x,y,near)=>{const w=clamp((x-(near?310:366))/(near?90:70));return [x+w*8*P.work,y+w*(near?18*P.env+7*P.work:-22*P.env-9*P.work)];};
 const head=(x,y)=>rot(x,y,327,222,P.head);
 const paths=rig.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){const q=head(x,y);if(p.id.endsWith('pupil'))q[0]+=P.pupil;return q;}
  if(p.group==='neck'){const w=clamp((252-y)/75),q=head(x,y);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='arms')return arm(x,y,p.id.startsWith('near'));
  if(p.group==='near-wing')return rot(x,y,282,261,P.near);
  if(p.group==='far-wing')return rot(x,y,355,268,P.far);
  if(p.group==='tail'){const w=clamp((290-x)/200);return [x,y-8*w*P.tail];}
  return [x,y];
 }))}));
 if(P.open>.001){
  // V4's thread drawing with the knot term at zero: threads leave the posed hands, meet at one join, run to the output.
  const add=(id,rgb,poly,stroke=0)=>paths.push({id,group:'threads',rgb,polygons:[poly],stroke,erase:false});
  const circle=(id,x,y,r,c,w=0)=>add(id,c,Array.from({length:33},(_,i)=>{const a=i/32*Math.PI*2;return[x+r*Math.cos(a),y+r*Math.sin(a)];}),w);
  const near=arm(408,305,true),far=arm(447,290,false),join=[548,287],out=[640,287];
  const thread=(start,side)=>Array.from({length:41},(_,i)=>{const u=i/40*P.open;return [start[0]+(join[0]-start[0])*u,start[1]+(join[1]-start[1])*u+side*25*Math.sin(u*Math.PI)];});
  add('far-thread',[101,225,214],thread(far,-1),4);add('near-thread',[255,174,108],thread(near,1),4);
  add('output-thread',[215,153,243],[join,[join[0]+(out[0]-join[0])*P.open,287]],4);
  if(P.open>.85){circle('node-join',548,287,12,[203,156,231],4);circle('node-out',640,287,12,[203,156,231],4);}
 }
 const map=new Map(paths.map(p=>[p.id,p]));
 return {...rig,paths,bounds:BOUNDS,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
const NEW=new Set(['attach','thread']);
export function poseRig(rig,scene,ms){
 if(!NEW.has(scene))return v5Pose(rig,scene,ms);
 const d=scene==='attach'?ATTACH_MS:THREAD_MS;
 if(ms>=d)return v5Pose(rig,'idle',ms-d);
 return poseFromParams(rig,weaverParams(scene,ms));
}
function caption(scene,t){
 if(scene==='attach')return t<1100?'Oh. Hello.':t<2500?'Weaver opens her hands to you.':'A little order. A little magic.';
 return t<2600?'Draw the threads together.':t<4900?'One join. One way out.':'Let the threads go.';
}
export function renderWeaver(rig,scene='idle',ms=0,options={}){
 if(!WEAVER_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!NEW.has(scene))return v5Render(rig,scene,ms,options);
 const d=scene==='attach'?ATTACH_MS:THREAD_MS;
 if(!options.still&&ms>=d)return v5Render(rig,'idle',ms-d,options);
 // Still freezes every channel (head, pupils, hands, wings, tail, threads) at one pose.
 const t=options.still?STILL[scene]:ms;
 return {...renderSvgRig(poseRig(rig,scene,t),options),scene,clip:scene,caption:caption(scene,t)};
}
/** Offline companion story: attach, then thread, then idle. Simulated; no QuoxFlow state. */
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderWeaver(rig,'thread',0,options);
 return ms<ATTACH_MS?renderWeaver(rig,'attach',ms,options):renderWeaver(rig,'thread',ms-ATTACH_MS,options);
}
