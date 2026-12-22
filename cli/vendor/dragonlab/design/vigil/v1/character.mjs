import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('./vigil-master.svg',import.meta.url),'utf8'));
const bounds={left:155,top:30,right:630,bottom:460};
export const clips=[
 {id:'watch',duration:6200,title:'Quiet does not mean absent.'},
 {id:'wake',duration:5600,title:'You thought I was asleep.'},
 {id:'listen',duration:5800,title:'The ear turns first. The eyes follow.'},
 {id:'reveal',duration:6400,title:'A slow opening. Still watching.'},
 {id:'lock',duration:5200,title:'Something changed. Attention fixed.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseVigil(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.65;
 const h=pulse(t,600,800,d-1500,1400),env=Math.sin(Math.PI*t/d)**2;
 const early=pulse(t,500,450,1800,900),late=pulse(t,1900,550,3500,1200);
 const gaze=id==='watch'?-3*early+3*late:id==='listen'?4*late:id==='lock'?-4*pulse(t,1050,180,3400,1300):id==='reveal'?2*h:0;
 const turn=k*(id==='listen'?.045*late:id==='lock'?-.045*h:id==='watch'?.018*env:0);
 const lift=k*(id==='lock'?4*h:id==='listen'?2*late:0);
 const head=p=>{const q=rotate(p,372,226,turn);return [q[0],q[1]-lift];};
 const unfold=id==='reveal'?h:0;
 const openness=id==='wake'?[0,pulse(t,1150,750,3650,1100)]:[1,1];
 const paths=master.paths.map(p=>{
  const eye=p.id.startsWith('far-')?0:1;
  if(id==='wake'&&p.group==='eyes'&&openness[eye]<.18)return {...p,polygons:[]};
  return {...p,rgb:p.id.endsWith('-inner')&&p.group.endsWith('wing')?p.rgb.map((v,i)=>Math.round(v+([42,110,132][i]-v)*unfold)):p.rgb,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
   if(p.group==='head'||p.group==='eyes'||p.group==='ear'){
    if(p.id.endsWith('-pupil'))x+=gaze;
    if(p.group==='eyes'&&id==='wake'){const cy=eye===0?175:174;y=cy+(y-cy)*openness[eye];}
    if(p.id==='near-brow'&&id==='lock')y-=4*h;
    if(p.group==='ear'){const q=rotate([x,y],423,164,k*(id==='listen'?-.18*early:id==='lock'?-.10*h:.025*env));x=q[0];y=q[1];}
    return head([x,y]);
   }
   if(p.group==='neck'){const q=head([x,y]),w=clamp((280-y)/65);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
   if(p.group==='near-wing'){
    const w=clamp((340-x)/90);return [x-74*k*w*unfold,y-12*k*w*unfold];
   }
   if(p.group==='far-wing'){
    const w=clamp((x-410)/80);return [x+54*k*w*unfold,y-8*k*w*unfold];
   }
   if(p.group==='tail'){const w=clamp((x-430)/130);return [x,y+3*k*w*env*Math.sin(t/1400+w)];}
   return [x,y];
  }))};
 });
 if(id==='wake')for(const[eye,cx,cy]of [[0,341,175],[1,394,174]])if(openness[eye]<.18){
  paths.push({id:'sleep-lid-'+eye,group:'lid',polygons:[[[cx-15,cy],[cx,cy+3],[cx+15,cy]].map(head)],rgb:[153,142,114],stroke:3,erase:false});
 }
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title,eyeOpen:openness};
}
export function renderVigil(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseVigil(o.still?2800:ms,o);if(!p)return{ok:false,code:'INVALID_SCENE'};const r=renderSvgRig({...p,paths:p.paths.filter(p=>p.polygons.length),eyes:p.eyes.filter((e,i)=>p.eyeOpen[i]>=.18)},o);r.metrics.pupilDots={far:r.metrics.pupilDots.far||0,near:r.metrics.pupilDots.near||0};return{...r,scene:p.scene,caption:p.caption,eyeOpen:p.eyeOpen};}
export const vigil={id:'vigil',label:'Vigil',duration:STORY_DURATION,clips,render:renderVigil};
