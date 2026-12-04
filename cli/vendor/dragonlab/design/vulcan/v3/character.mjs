import {renderSvgRig} from '../../../factory/svg-rig.mjs';
import {poseRig as thermalPose} from '../v1/character.mjs';
import {poseRig as forgePose,renderVulcan as previous,VULCAN_CLIPS as oldClips} from '../v2/character.mjs';
export const VULCAN_CLIPS=Object.freeze([{id:'attach',title:'The Smith Arrives',duration:3600},...oldClips.map(c=>c.id==='idle'?{...c,duration:12000}:c)]);
export const STORY_DURATION=15600;
const pulse=(t,start,end)=>t<=start||t>=end?0:Math.sin(Math.PI*(t-start)/(end-start))**2;
export function poseRig(rig,scene,ms){
 const t=scene==='forge'?ms%9000:scene==='idle'?ms%12000:ms;
 let base=scene==='forge'?forgePose(rig,t):thermalPose(rig,scene==='fire'?'fire':'idle',scene==='attach'?0:t);
 // Keep mouth and target locked while emitting fire. Move only after it dies down.
 const nod=scene==='attach'?pulse(t,300,1900):scene==='forge'?pulse(t,3800,4900):scene==='idle'?.22*pulse(t,2200,5200):0;
 const follow=scene==='attach'?pulse(t,900,3200):scene==='forge'?pulse(t,4200,6800):scene==='idle'?.35*pulse(t,3100,7800):0;
 const salute=scene==='attach'?-.13*pulse(t,1100,2900):0,c=Math.cos(salute),s=Math.sin(salute);
 const tools=new Set(['hammer-handle','hammer-head','hammer-face','hammer-seam','grip']);
 const paths=base.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes')return [x+4*nod,y+10*nod];
  if(p.group==='neck'){const w=Math.max(0,Math.min(1,(270-y)/65));return [x+4*nod*w,y+10*nod*w];}
  if(p.group==='wings'){const w=Math.max(0,Math.min(1,(310-y)/170));return [x+7*follow*w,y+5*follow*w];}
  if(p.group==='tail'){const w=Math.max(0,Math.min(1,(270-x)/190));return [x,y-9*follow*w*w];}
  if(tools.has(p.id)&&salute)return [478+(x-478)*c-(y-275)*s,275+(x-478)*s+(y-275)*c];
  return [x,y];
 }))}));
 const byId=new Map(paths.map(p=>[p.id,p]));
 const eyes=rig.eyes.map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)}));
 return {...base,paths,eyes};
}
export function renderVulcan(rig,scene='idle',ms=0,options={}){
 if(!VULCAN_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(scene==='attach'&&ms>=3600&&!options.still)return renderVulcan(rig,'idle',ms-3600,options);
 const t=options.still?({attach:1400,idle:4000,forge:4350,fire:3000}[scene]):ms;
 const caption=scene==='attach'?'A nod from the forge.':scene==='idle'?'The furnace waits.':previous(rig,scene,t,options).caption;
 return {...renderSvgRig(poseRig(rig,scene,t),options),clip:scene,scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderVulcan(rig,'forge',4350,options);
 if(ms<3600)return renderVulcan(rig,'attach',ms,options);
 if(ms<12600)return renderVulcan(rig,'forge',ms-3600,options);
 return renderVulcan(rig,'idle',ms-12600,options);
}
