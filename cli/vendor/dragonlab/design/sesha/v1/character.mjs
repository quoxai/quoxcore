import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('./sesha-master.svg',import.meta.url),'utf8'));
const bounds={left:155,top:24,right:685,bottom:456};
function relayPoint(progress){
 const curves=[[[389,363],[445,397],[521,419],[588,385]],[[588,385],[646,353],[650,288],[607,253]],[[607,253],[566,228],[522,247],[518,280]]];
 const segment=Math.min(2,Math.floor(progress*3)),u=progress*3-segment,v=1-u,[a,b,c,d]=curves[segment];
 return [0,1].map(i=>v*v*v*a[i]+3*v*v*u*b[i]+3*v*u*u*c[i]+u*u*u*d[i]);
}
export const clips=[
 {id:'here',duration:4800,title:'Sesha here.'},
 {id:'listen',duration:6200,title:'Go on. I am listening.'},
 {id:'relay',duration:6600,title:'Message relay rehearsal.'},
 {id:'waiting',duration:5800,title:'That session needs your attention. Demo.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseSesha(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.64;
 const h=pulse(t,450,800,d-1700,1250),a=pulse(t,1000,600,2400,800),b=pulse(t,2700,550,4000,1000);
 const env=pulse(t,500,800,d-1400,1000);
 const angle=k*(id==='listen'?-.095*h:id==='here'?.065*h:id==='waiting'?.07*h:-.045*a+.04*b);
 const head=point=>rotate(point,334,241,angle);
 const gaze=id==='relay'?4*a-4*b:id==='listen'?-3*h:id==='waiting'?5*h:2*h;
 const near=k*(id==='listen'?1.15*h:id==='here'?.55*h:id==='relay'?.70*a-.13*b:.20*h);
 const far=k*(id==='relay'?-.58*b:id==='waiting'?-.54*h:-.08*env);
 const tailPoint=([x,y])=>{const w=clamp((x-400)/170);return [x-3*k*w*env,y+6*k*w*env*Math.sin(t/900+w*2)];};
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil'))x+=gaze;
   if(p.id==='near-brow'&&id==='waiting')y-=6*h;
   // Listening fins lean toward the sound, with their roots pinned.
   if(p.id.startsWith('near-ear')){const w=clamp((190-y)/95);x-=7*k*w*h;}
   if(p.id.startsWith('far-ear')){const w=clamp((178-y)/90);x-=4*k*w*env;}
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((287-y)/62);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-arm')return rotate([x,y],313,299,near);
  if(p.group==='far-arm')return rotate([x,y],367,301,far);
  if(p.group==='tail')return tailPoint([x,y]);
  return [x,y];
 }))}));
 // A small travelling glint only recolours existing tail ink; it is not session telemetry.
 if(id==='relay'){
  const progress=clamp((t-1600)/2400),intensity=pulse(t,1500,250,3750,450);
  if(intensity>.01){
   const [x,y]=relayPoint(progress),poly=[[-12,-9],[4,-12],[14,0],[3,11],[-12,9]].map(([dx,dy])=>tailPoint([x+dx,y+dy]));
   for(const tint of ['coil','coil-lit','coil-belly'])paths.push({id:'relay-glint-'+tint,group:'effect',polygons:[poly],rgb:[255,244,206],stroke:0,erase:false,tint});
  }
 }
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderSesha(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseSesha(o.still?2600:ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const sesha={id:'sesha',label:'Sesha',duration:STORY_DURATION,clips,render:renderSesha};
