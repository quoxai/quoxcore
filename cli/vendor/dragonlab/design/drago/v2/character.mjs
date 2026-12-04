import {renderSvgRig} from '../../../factory/svg-rig.mjs';
import {poseDrago} from '../v1/character.mjs';
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
export const DRAGO_CLIPS=Object.freeze([
 {id:'idle',title:'Keeping Watch',duration:14000},
 {id:'attach',title:'The Guardian Arrives',duration:3800},
 {id:'active',title:'Locked On',duration:3600},
 {id:'inspect',title:'Closer Inspection',duration:3800},
 {id:'guard',title:'Hold the Line',duration:4200,power:true},
 {id:'concerned',title:'Needs Attention',duration:3200},
 {id:'acknowledge',title:'Understood',duration:2800},
 {id:'standby',title:'Awaiting You',duration:3200}
]);
export const STORY=[['attach',3800],['idle',2400],['inspect',3800],['active',3600],['guard',4200],['concerned',3200],['acknowledge',2800],['standby',3200],['idle',2500]];
export const STORY_DURATION=STORY.reduce((n,b)=>n+b[1],0);
const captions={idle:'On guard.',attach:'At your side.',active:'Active expression study.',inspect:'Inspection expression study.',guard:'Shield-forward visual study.',concerned:'Concern expression study.',acknowledge:'Acknowledgement expression study.',standby:'Waiting expression study.'};
export function bodyPose(ms){const t=ms%14000;return {
 breath:1.8*pulse(t,500,6500),wing:.025*pulse(t,3000,6500),far:.019*pulse(t,3500,7000),tail:1.1*pulse(t,7500,12000),
 turn:.009*pulse(t,900,3800),nod:1.8*pulse(t,900,3800),shield:0,grip:0,gaze:0,glare:false,eye:1
};}
function performance(scene,ms,options){
 const t=options.still?0:ms;
 let pose=bodyPose(options.still?0:(options.motionTime??t));
 if(scene==='attach'){
  const duration=options.deck?4800:3800;
  if(t>=duration)return bodyPose(t-duration);
  const u=t/duration;
  pose={...bodyPose(0),gaze:.6*pulse(u,0,.55),turn:-.015*pulse(u,.1,.7),nod:5*pulse(u,.32,.9),
   wing:.06*pulse(u,.16,.8),far:.045*pulse(u,.23,.88),shield:.65*pulse(u,.3,.86),grip:pulse(u,.3,.86),tail:pulse(u,.45,1),glare:u>.32&&u<.67};
 }
 if(scene==='active')pose={...pose,glare:true,nod:pose.nod+3,grip:.7,gaze:.2};
 if(scene==='inspect')pose={...pose,gaze:.8*Math.sin(t/1100),turn:pose.turn+.018*Math.sin(t/1100),nod:pose.nod+1};
 if(scene==='guard'){const p=options.still?1:pulse(t,0,4200);pose={...pose,glare:true,shield:p,grip:p,wing:pose.wing+.045*p,far:pose.far+.035*p,nod:pose.nod+5*p};}
 if(scene==='concerned')pose={...pose,turn:pose.turn-.022,nod:pose.nod+2,gaze:-.5,eye:1.08};
 if(scene==='acknowledge')pose={...pose,nod:pose.nod+6*pulse(t,300,2100),eye:1.05};
 if(scene==='standby')pose={...pose,gaze:-.65,turn:pose.turn-.012,eye:.9};
 if(options.still)pose={...pose,breath:0,wing:0,far:0,tail:0,nod:0,turn:0,gaze:0};
 return pose;
}
const rotate=(x,y,cx,cy,a)=>[cx+(x-cx)*Math.cos(a)-(y-cy)*Math.sin(a),cy+(x-cx)*Math.sin(a)+(y-cy)*Math.cos(a)];
export function poseRig(rig,pose){
 const source=poseDrago(rig,pose.glare?'active':'idle');
 const paths=source.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.id.endsWith('-eye-white')||p.id.endsWith('-pupil')){
   y=127+(y-127)*pose.eye;
   if(p.id.endsWith('-pupil'))x+=pose.gaze*3;
  }
  if(p.group==='head'||p.group==='eyes'){
   const v=rotate(x,y,385,190,pose.turn);return [v[0],v[1]+pose.nod-pose.breath];
  }
  if(['neck','throat','throat-plates','spine'].includes(p.id)){
   const w=ease((290-y)/100),v=rotate(x,y,385,190,pose.turn*w);return [v[0],v[1]+(pose.nod-pose.breath)*w];
  }
  if(p.group==='wings'){
   const right=x>400,a=right?-pose.far:pose.wing;return rotate(x,y,right?455:335,290,a);
  }
  if(p.group==='tail'){
   // Pin the upper-right attachment. Distal coil gathers inward with a small settling recoil.
   const w=ease((y-360)/55)*ease((610-x)/160),recoil=pose.tail-.24*pose.tail*pose.tail;
   return [x+(390-x)*.025*w*recoil,y-5*w*recoil];
  }
  if(p.group==='shield')return [390+(x-390)*(1+.06*pose.shield),350+(y-350)*(1+.06*pose.shield)-9*pose.shield-pose.breath*.3];
  if(p.group==='hands'){
   const w=ease((y-270)/40);return [x+(x<390?2:-2)*pose.grip*w+(x-390)*.06*pose.shield*w,y-(9*pose.shield+pose.breath*.3)*w];
  }
  return [x,y];
 }))}));
 const byId=new Map(paths.map(p=>[p.id,p]));
 return {...source,paths,bounds:{left:rig.bounds.left-10,top:rig.bounds.top-10,right:rig.bounds.right+10,bottom:rig.bounds.bottom+6},
 eyes:source.eyes.map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)}))};
}
export function renderDrago(rig,scene='idle',ms=0,options={}){
 const clip=DRAGO_CLIPS.find(c=>c.id===scene);
 if(!clip)return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const pose=performance(scene,ms,options),posed=poseRig(rig,pose),r=renderSvgRig(posed,options);
 // A local shield glow, never a claim about security posture or real authorisation.
 if(scene==='guard'&&!options.mono){const brightness=options.still?.9:pulse(ms,0,4200);for(const row of r.frame)for(const cell of row)if(cell.rgb&&cell.rgb[0]===255&&cell.rgb[1]===112){cell.rgb=[255,Math.round(112+70*brightness),Math.round(88+50*brightness)];}}
 return {...r,scene,clip:clip.title,caption:captions[scene],pose,staticStudy:false};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 let t=options.still?0:Math.min(ms,STORY_DURATION-1);
 for(const [scene,duration]of STORY){if(t<duration)return renderDrago(rig,scene,t,{...options,deck:false,motionTime:Math.max(0,ms-3800)});t-=duration;}
}
