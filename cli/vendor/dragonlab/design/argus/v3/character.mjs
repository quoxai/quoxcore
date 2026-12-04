import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as oldPose,renderArgus as oldRender,ARGUS_CLIPS as oldClips} from '../v2/character.mjs';
export const ARGUS_CLIPS=Object.freeze([...oldClips,{id:'tongue',title:'Cheeky little blep',duration:3500},{id:'wazuh',title:'Claws up, let loose',duration:6500},{id:'fire',title:'A forward cyan puff',duration:5000}]);
export const STORY_DURATION=15000;
const framed=rig=>({...rig,bounds:{...rig.bounds,top:50}});
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
const env=(t,d)=>ease(t/800)*(1-ease((t-d+1200)/1200));
const rotate=(x,y,cx,cy,a)=>[cx+(x-cx)*Math.cos(a)-(y-cy)*Math.sin(a),cy+(x-cx)*Math.sin(a)+(y-cy)*Math.cos(a)];
export function poseRig(rig,scene,ms,options={}){
 rig=framed(rig);
 if(!['tongue','wazuh','fire'].includes(scene))return oldPose(rig,scene,ms,options);
 const d=ARGUS_CLIPS.find(c=>c.id===scene).duration;if(ms>=d)return oldPose(rig,'idle',ms-d,options);
 const e=env(ms,d),shake=scene==='wazuh'?.13*Math.sin(ms/150)*e:scene==='tongue'?.07*e:0;
 const head=(x,y)=>rotate(x,y,375,258,shake);
 const arms=(x,y)=>{const left=x<375;return rotate(x,y,left?342:411,332,(left?1:-1)*2.55*e);};
 const base=oldPose(rig,'idle',0,options);
 const paths=base.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes')return head(x,y);
  if(p.group==='neck'){const w=Math.max(0,Math.min(1,(282-y)/75));return rotate(x,y,375,258,shake*w);}
  if(scene==='wazuh'&&(p.id==='forelegs'||p.id==='claws'))return arms(x,y);
  return [x,y];
 }))}));
 if(scene==='wazuh'&&e>0){
  const arms=paths.filter(p=>p.id==='forelegs'||p.id==='claws');
  for(const p of arms)paths.splice(paths.indexOf(p),1);
  for(const p of arms){paths.push({...p,id:p.id+'-rim',rgb:[8,13,25],erase:true,stroke:7*e});paths.push({...p,rgb:p.id==='forelegs'?p.rgb.map((v,i)=>Math.round(v+([135,190,204][i]-v)*e)):p.rgb});}
 }
 const add=(id,rgb,poly,stroke=0,erase=false)=>paths.push({id,group:'personality',rgb,polygons:[poly],stroke,erase});
 // The mouth remains the emission origin: forward-facing puff toward the viewer.
 const mouth=poly=>poly.map(([x,y])=>head(x,y));
 if(e>.001){
  add('open-mouth',[8,13,25],mouth([[352,229],[375,225],[400,229],[394,229+19*e],[375,233+22*e],[356,229+19*e]]),0,true);
  if(scene==='tongue'||scene==='wazuh'){
   const poke=scene==='tongue'?e:e*.65;
   add('tongue',[244,113,151],mouth([[368,237],[382,237],[384,240+28*poke],[377,248+28*poke],[368,245+28*poke]]));
   add('tongue-crease',[139,46,88],mouth([[376,243],[377,249+17*poke]]),2*poke);
  }
 }
 if(scene==='fire'){
  const breath=ease((ms-1100)/400)*(1-ease((ms-3100)/900));
  if(breath>.001){
   const y=240,len=95*breath,w=(24+6*Math.sin(ms/85))*breath;
   add('cyan-flame',[30,168,223],[[365,y],[385,y],[392+w,y+len*.7],[380+w,y+len*.55],[389+w*.6,y+len],[375,y+len*.8],[362-w*.6,y+len],[367-w,y+len*.6],[358-w,y+len*.73]]);
   add('flame-heart',[179,255,244],[[370,y],[381,y],[389+w*.3,y+len*.65],[376,y+len*.48],[364-w*.2,y+len*.7]]);
  }
 }
 const map=new Map(paths.map(p=>[p.id,p]));
 return {...base,paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
export function renderArgus(rig,scene='idle',ms=0,options={}){
 rig=framed(rig);
 if(!['tongue','wazuh','fire'].includes(scene))return oldRender(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const d=ARGUS_CLIPS.find(c=>c.id===scene).duration;
 if(!options.still&&ms>=d)return oldRender(rig,'idle',ms-d,options);
 const t=options.still?({tongue:1600,wazuh:2200,fire:2400}[scene]):ms;
 return {...renderSvgRig(poseRig(rig,scene,t,options),options),scene,clip:scene,caption:{tongue:'A tiny breach of decorum.',wazuh:'Claws up. Absolutely no indoor voice.',fire:'One small puff. Feeling better.'}[scene]};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderArgus(rig,'wazuh',2200,options);
 return ms<3500?renderArgus(rig,'tongue',ms,options):ms<10000?renderArgus(rig,'wazuh',ms-3500,options):renderArgus(rig,'fire',ms-10000,options);
}
