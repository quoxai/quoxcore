import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as v2Pose,renderRoady as v2Render,ROADY_CLIPS as v2Clips} from '../v2/character.mjs';

/**
 * Roady V3: companion pass on the approved V1 SVG. Idle and Journey are V2 exactly.
 * Adds 'attach' (notice, a raised-claw wave, settle; exact handoff to idle) and 'chart' (unroll the map, trace one
 * planned route with its milestones, point the way, roll it up). Chart has no blockage, detour or arrival flag:
 * those would claim plan facts the host never states. Pure functions of elapsed time.
 */
export const ATTACH_MS=3400,CHART_MS=7000;
export const ROADY_CLIPS=Object.freeze([...v2Clips,{id:'attach',title:'Notice · wave · settle',duration:ATTACH_MS},{id:'chart',title:'Chart the route',duration:CHART_MS}]);
export const STORY_DURATION=ATTACH_MS+CHART_MS;
const STILL=Object.freeze({attach:1500,chart:3600});
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
const rot=(x,y,cx,cy,a)=>[cx+(x-cx)*Math.cos(a)-(y-cy)*Math.sin(a),cy+(x-cx)*Math.sin(a)+(y-cy)*Math.cos(a)];
const REST=Object.freeze({head:0,pupil:0,near:0,far:0,tailX:0,tailY:0,streamer:0,armX:0,armY:0,open:0,route:0,marks:0});

/** One parameter set per instant. All zero is V2 idle at t=0, the rest pose. */
export function roadyParams(scene,t){
 if(scene==='attach'){
  // Notice: the head lifts and the eyes glance back at whoever arrived. Acknowledge: a nod and a raised-claw wave.
  // Settle: wings flex, scarf and tail land last.
  return {...REST,head:-.06*pulse(t,0,1400)+.06*pulse(t,1100,2600),pupil:-3*pulse(t,200,2400),
   armX:4*pulse(t,900,2600),armY:-12*pulse(t,900,2600),near:.10*pulse(t,1500,3100),far:-.08*pulse(t,1700,3300),
   tailX:4*pulse(t,1900,3400),tailY:-8*pulse(t,1900,3400),streamer:4*pulse(t,1600,3400)*Math.sin(t/300)};
 }
 if(scene==='chart'){
  const env=ease(t/900)*(1-ease((t-6000)/1000));
  return {...REST,head:.03*pulse(t,1800,4400)-.05*pulse(t,4300,5800),pupil:2*pulse(t,1500,4600),
   armX:5*env,armY:-6*pulse(t,3800,5400),near:.05*pulse(t,4200,6000),streamer:5*env*Math.sin(t/450),
   open:ease((t-500)/1600)*(1-ease((t-5200)/1500)),route:clamp((t-1800)/2400),marks:t<2000?0:Math.min(4,1+Math.floor((t-2000)/600))};
 }
 return REST;
}
const BOUNDS=Object.freeze({left:65,top:35,right:730,bottom:510});
function poseFromParams(rig,P){
 const head=(x,y)=>rot(x,y,355,235,P.head);
 // Same anatomy transforms as V2: shared head/eye joint, neck blended into the chest, rooted wings, root-weighted tail.
 const paths=rig.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){const q=head(x,y);if(p.id.endsWith('pupil'))q[0]+=P.pupil;return q;}
  if(p.group==='neck'){const w=clamp((285-y)/100),q=head(x,y);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-wing')return rot(x,y,318,267,P.near);
  if(p.group==='far-wing')return rot(x,y,391,282,P.far);
  if(p.group==='tail'){const w=clamp((300-x)/210);return [x+P.tailX*w,y+P.tailY*w];}
  if(p.id==='streamer'){const w=clamp((346-x)/135);return [x,y+w*P.streamer];}
  if(p.id==='point-arm'){const w=clamp((x-405)/95);return [x+P.armX*w,y+P.armY*w];}
  return [x,y];
 }))}));
 if(P.open>.001){
  // V2's map, planned route and milestones only. No blockage, detour, traveller or flag.
  const add=(id,rgb,poly,stroke=0,erase=false)=>paths.push({id,group:'roadmap',rgb,polygons:[poly],stroke,erase});
  const pt=(u,v)=>[453+u*P.open,320+u*.18+v];
  add('map-shadow',[8,13,25],[pt(0,-4),pt(256,-4),pt(256,111),pt(0,111)],0,true);
  add('unfurled-map',[229,213,164],[pt(0,0),pt(250,0),pt(250,104),pt(0,104)]);
  add('map-edge',[255,242,205],[pt(250,0),pt(250,104)],7);
  const route=[[15,75],[75,51],[140,67],[222,26]],count=P.route*(route.length-1);
  for(let i=0;i<route.length-1;i++){const f=clamp(count-i);if(f>0)add('planned-route'+i,[50,105,117],[pt(...route[i]),pt(route[i][0]+(route[i+1][0]-route[i][0])*f,route[i][1]+(route[i+1][1]-route[i][1])*f)],6);}
  for(let i=0;i<P.marks;i++){const [u,v]=route[i];add('milestone'+i,[37,104,118],[pt(u-6,v),pt(u,v-7),pt(u+6,v),pt(u,v+7)]);}
 }
 const byId=new Map(paths.map(p=>[p.id,p]));
 return {...rig,bounds:BOUNDS,paths,eyes:rig.eyes.map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)}))};
}
const NEW=new Set(['attach','chart']);
export function poseRig(rig,scene,ms){
 if(!NEW.has(scene))return v2Pose(rig,scene,ms);
 const d=scene==='attach'?ATTACH_MS:CHART_MS;
 if(ms>=d)return v2Pose(rig,'idle',ms-d);
 return poseFromParams(rig,roadyParams(scene,ms));
}
function caption(scene,t){
 if(scene==='attach')return t<1100?'Oh, hello there.':t<2600?'Roady waves you aboard.':'Ready for the next step.';
 return t<1800?'Unroll the map.':t<4400?'Trace the route. Mark the milestones.':t<5200?'That way.':'Roll it up. Onward.';
}
export function renderRoady(rig,scene='idle',ms=0,options={}){
 if(!ROADY_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!NEW.has(scene))return v2Render(rig,scene,ms,options);
 const d=scene==='attach'?ATTACH_MS:CHART_MS;
 if(!options.still&&ms>=d)return v2Render(rig,'idle',ms-d,options);
 // Still freezes every channel (head, pupils, wave, wings, tail, scarf, map, route) at one pose.
 const t=options.still?STILL[scene]:ms;
 return {...renderSvgRig(poseRig(rig,scene,t),options),scene,clip:scene,caption:caption(scene,t)};
}
/** Offline companion story: attach, then chart, then idle. Simulated; no QuoxPlan state. */
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderRoady(rig,'chart',0,options);
 return ms<ATTACH_MS?renderRoady(rig,'attach',ms,options):renderRoady(rig,'chart',ms-ATTACH_MS,options);
}
