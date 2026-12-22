import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as priorPose,renderKeeper as priorRender,KEEPER_CLIPS as clips} from '../v3/character.mjs';
export const KEEPER_CLIPS=Object.freeze([...clips,{id:'patrol',title:'Watch the perimeter',duration:12000},{id:'flex',title:'Stretch the guardian wings',duration:8000},{id:'guard',title:'Fire beyond the vault',duration:12000}]);
export const STORY_DURATION=32000;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
const rot=(x,y,cx,cy,a)=>[cx+(x-cx)*Math.cos(a)-(y-cy)*Math.sin(a),cy+(x-cx)*Math.sin(a)+(y-cy)*Math.cos(a)];
const camera=rig=>({...rig,bounds:{left:45,top:35,right:750,bottom:450}});
export function poseRig(rig,scene,ms,options={}){
 const fresh=['idle','patrol','flex','guard'].includes(scene);
 if(!fresh){const r=priorPose(rig,scene,ms,options);return camera(r);}
 const duration=KEEPER_CLIPS.find(c=>c.id===scene).duration;
 if(scene!=='idle'&&ms>=duration)return poseRig(rig,'idle',ms-duration,options);
 const t=ms%duration,e=ease(t/1600)*(1-ease((t-duration+2400)/2400));
 const turn=scene==='guard'?ease((t-900)/1600)*(1-ease((t-8200)/2500)):0;
 const quiet=scene==='idle'?.2:1;
 const flex=scene==='flex'?pulse(t,600,7000):scene==='guard'?.75*e:.18*e;
 const scan=scene==='patrol'?Math.sin(t/12000*Math.PI*2)*e:0;
 const base=priorPose(rig,scene==='guard'?'mine':'idle',scene==='guard'?t*8000/12000:0,options);
 const head=(x,y)=>{const q=rot(x,y,350,240,-.24*turn+.07*scan);return [q[0]+Math.max(0,x-390)*.28*turn,q[1]-4*e];};
 const paths=base.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes')return head(x,y);
  if(p.group==='neck'){const w=Math.max(0,Math.min(1,(290-y)/105)),q=head(x,y);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-wing')return rot(x,y,298,277,.28*flex);
  if(p.group==='far-wing')return rot(x,y,378,295,-.18*flex);
  if(p.group==='tail'){const w=Math.max(0,Math.min(1,(276-x)/195));return [x+22*e*w*quiet,y-(20+12*Math.sin(t/1000))*e*w*quiet];}
  return [x,y];
 }))}));
 const add=(id,rgb,poly,stroke=0,erase=false)=>paths.push({id,group:'guard-effect',rgb,polygons:[poly],stroke,erase});
 if(scene==='guard'){
  const breathe=ease((t-3100)/600)*(1-ease((t-7000)/1000));
  if(breathe>.001){
   const mouth=paths.find(p=>p.id==='mouth').polygons[0].at(-1);
   add('open-jaw',[8,13,25],[[424,200],[451,198],[453,217],[426,220]].map(([x,y])=>head(x,y)),0,true);
   const [x,y]=mouth,len=(205+12*Math.sin(t/95))*breathe,w=(22+6*Math.sin(t/77))*breathe;
   const point=(u,v)=>[x+u,y-.22*u+v];
   add('guard-flame',[245,142,32],[point(0,-6),point(len*.4,-w*.6),point(len*.83,-w),point(len*.73,-3),point(len,0),point(len*.76,w*.55),point(len*.91,w),point(len*.45,w*.7),point(0,6)]);
   add('gold-fire',[255,218,83],[point(0,-3),point(len*.42,-w*.3),point(len*.77,-w*.15),point(len*.55,w*.25),point(len*.72,w*.5),point(0,4)]);
   add('white-fire-core',[255,247,194],[point(0,-2),point(len*.43,0),point(len*.2,4),point(0,3)]);
  }
 }
 const map=new Map(paths.map(p=>[p.id,p]));return camera({...base,paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))});
}
export function renderKeeper(rig,scene='idle',ms=0,options={}){
 const clip=KEEPER_CLIPS.find(c=>c.id===scene);if(!clip)return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&scene!=='idle'&&ms>=clip.duration)return renderKeeper(rig,'idle',ms-clip.duration,options);
 const fresh=['patrol','flex','guard'].includes(scene);
 const t=options.still?(fresh?{patrol:3500,flex:3600,guard:5000}[scene]:{idle:0,attach:1400,rewind:5500,seal:5000,mine:3500,peek:4800}[scene]):ms;
 const caption=fresh?{patrol:'Eyes out. Treasure safe.',flex:'A guardian needs to stretch.',guard:t<3100?'Draw it close. Face the threat.':t<8000?'Keep your distance.': 'Back to watch. Nothing lost.'}[scene]:priorRender(rig,scene,t,options).caption;
 return {...renderSvgRig(poseRig(rig,scene,t,options),options),scene,clip:scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderKeeper(rig,'guard',5000,options);
 return ms<12000?renderKeeper(rig,'patrol',ms,options):ms<20000?renderKeeper(rig,'flex',ms-12000,options):renderKeeper(rig,'guard',ms-20000,options);
}
