import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
import {assemblyState} from '../v1/assembly.mjs';
const master=parseSvgRig(readFileSync(new URL('./toolsmith-master.svg',import.meta.url),'utf8'));
const bounds={left:80,top:22,right:715,bottom:460};
export const clips=[
 {id:'ready',duration:4800,title:'What are we building?'},
 {id:'inspect',duration:5600,title:'Check the fit, then the details.'},
 {id:'assemble',duration:9000,title:'Five pieces, one package. Sketch.'},
 {id:'rework',duration:8200,title:'Wrong way round. Let me turn that.'},
 {id:'handoff',duration:6200,title:'A draft for your review. Rehearsal.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
const shoulder=[355,300],restElbow=[400,338];
const L1=Math.hypot(45,38),L2=Math.hypot(67,-45);
export function solveArm(grip){
 const wrist=[grip[0]-15,grip[1]+8],dx=wrist[0]-355,dy=wrist[1]-300,d=Math.hypot(dx,dy);
 const theta=Math.atan2(dy,dx)+Math.acos(Math.max(-1,Math.min(1,(L1*L1+d*d-L2*L2)/(2*L1*d))));
 const elbow=[355+L1*Math.cos(theta),300+L1*Math.sin(theta)];
 return{elbow,wrist,reach:d,upperAngle:theta-Math.atan2(38,45),lowerAngle:Math.atan2(wrist[1]-elbow[1],wrist[0]-elbow[0])-Math.atan2(-45,67)};
}
export function poseToolsmith(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.65;
 const h=pulse(t,500,800,d-1600,1200),env=pulse(t,600,900,d-1500,1100);
 const wrong=id==='rework'?pulse(t,1850,350,3250,700):0;
 const angle=k*(id==='inspect'?.07*h:id==='rework'?.08*wrong:id==='handoff'?-.035*h:.02*h);
 const head=p=>rotate(p,308,235,angle);
 const gaze=id==='rework'?5*h:id==='ready'?2*h:4*h;
 const near=k*(id==='ready'?-.34*h:id==='handoff'?-.26*h:id==='inspect'?-.14*h:-.12*h);
 const nearPoint=p=>rotate(p,277,315,near);
 const kit=assemblyState(t,{scene:id,duration:d,anchor:nearPoint([418,339])});
 const arm=solveArm(kit.farGrip);
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil'))x+=gaze;
   if(p.id==='near-brow')y-=7*wrong+(id==='ready'?3:0)*h;
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((279-y)/65);return[x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-arm')return nearPoint([x,y]);
  if(p.group==='far-upper')return rotate([x,y],...shoulder,arm.upperAngle);
  if(p.group==='far-forearm'){const q=rotate([x,y],...restElbow,arm.lowerAngle);return[q[0]+arm.elbow[0]-400,q[1]+arm.elbow[1]-338];}
  if(p.group==='far-hand')return[x+arm.wrist[0]-467,y+arm.wrist[1]-293];
  if(p.group==='near-wing')return rotate([x,y],268,311,-k*.025*env);
  if(p.group==='far-wing')return rotate([x,y],373,305,k*.035*env);
  if(p.group==='tail'){const w=clamp((260-x)/150);return[x,y+4*k*w*env*Math.sin(t/1100+w*2)];}
  return[x,y];
 }))}));
 // Paint the held package above its support, then the far fingers over the keyed piece.
 const hand=paths.filter(p=>p.group==='far-hand'),under=paths.filter(p=>p.group!=='far-hand');
 return{...rebuild(master,[...under,...kit.paths,...hand],bounds),scene:id,caption:clip.title,kit,arm};
}
export function renderToolsmith(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseToolsmith(o.still?3200:ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const toolsmith={id:'toolsmith',label:'Toolsmith',duration:STORY_DURATION,clips,render:renderToolsmith};
