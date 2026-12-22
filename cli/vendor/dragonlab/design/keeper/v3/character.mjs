import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as oldPose,renderKeeper as oldRender,KEEPER_CLIPS as clips} from '../v2/character.mjs';
export const KEEPER_CLIPS=Object.freeze([...clips,{id:'peek',title:'Just one little look',duration:10000}]);
export const STORY_DURATION=18000;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
export function poseRig(rig,scene,ms,options={}){
 if(scene!=='peek')return oldPose(rig,scene,ms,options);
 if(ms>=10000)return oldPose(rig,'idle',ms-10000,options);
 const open=ease((ms-1300)/2100)*(1-ease((ms-6400)/600));
 const glance=ease((ms-4400)/800)*(1-ease((ms-7400)/1800));
 const tilt=3*Math.sin(Math.PI*Math.min(1,ms/10000));
 const base=oldPose(rig,'idle',0,options),doorIds=new Set(['vault-door','vault-wheel','wheel-inner','wheel-hub','wheel-spokes']);
 const paths=[];
 for(const p of base.paths){
  if(p.id==='vault-door'&&open>0){
   // Contents are painted behind the hinged door, inside its dark recess.
   const x=520,y=350,r=15;
   paths.push({id:'treasure',group:'effect',rgb:[164,255,204],stroke:0,erase:false,polygons:[[[x-r,y],[x,y-26],[x+r,y],[x,y+26]]]});
   paths.push({id:'treasure-facet',group:'effect',rgb:[44,153,135],stroke:3,erase:false,polygons:[[[x,y-26],[x-4,y],[x,y+26]],[[x-r,y],[x+r,y]]]});
  }
  paths.push({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
   if(doorIds.has(p.id))return [477+(x-477)*(1-.9*open),y+((x-477)/68)*11*open];
   if(p.group==='head'||p.group==='eyes')return [x-(p.id.endsWith('-pupil')?5*glance:0),y+tilt];
   if(p.group==='neck')return [x,y+tilt*Math.max(0,Math.min(1,(290-y)/90))];
   return [x,y];
  }))});
 }
 const map=new Map(paths.map(p=>[p.id,p]));
 return {...base,paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
export function renderKeeper(rig,scene='idle',ms=0,options={}){
 if(scene!=='peek')return oldRender(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&ms>=10000)return oldRender(rig,'idle',ms-10000,options);
 const t=options.still?4800:ms;
 return {...renderSvgRig(poseRig(rig,scene,t,options),options),scene,clip:scene,caption:t<1300?'Promise you will only look.':t<4400?'Just a little peek...':t<6400?'You are looking rather closely.': 'That is quite enough looking.'};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderKeeper(rig,'peek',4800,options);
 return ms<10000?renderKeeper(rig,'peek',ms,options):renderKeeper(rig,'mine',ms-10000,options);
}
