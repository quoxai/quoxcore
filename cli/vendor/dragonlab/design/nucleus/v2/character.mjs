import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
import {buildProjection} from './projection.mjs';
const master=parseSvgRig(readFileSync(new URL('./nucleus-master.svg',import.meta.url),'utf8'));
const bounds={left:80,top:15,right:718,bottom:458};
export const clips=[
 {id:'survey',duration:5200,title:'Reading the territory.'},
 {id:'unfold',duration:10000,title:'Core, orbit, code graph. Sketch.'},
 {id:'atomic',duration:8200,title:'A repository in orbit. Sketch.'},
 {id:'trace',duration:7200,title:'Follow the dependency. Sketch.'},
 {id:'focus',duration:6200,title:'One location, then the explanation.'},
 {id:'gap',duration:5800,title:'The index has a gap. Rehearsal.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseNucleus(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.64;
 const h=pulse(t,500,850,d-1650,1250),env=pulse(t,650,950,d-1500,1100);
 const a=pulse(t,1000,650,2350,750),b=pulse(t,2850,600,d-1900,1200);
 const headAngle=k*(id==='survey'?-.05*a+.045*b:id==='gap'?-.085*h:id==='focus'?.07*h:.025*h);
 const head=point=>rotate(point,337,240,headAngle);
 const gaze=id==='survey'?-4*a+4*b:id==='gap'?-3*h:3*h;
 const near=k*((id==='unfold'||id==='atomic')?-.27*h:id==='trace'?-.34*h:id==='focus'?-.22*h:id==='gap'?.14*h:-.05*env);
 const far=k*((id==='unfold'||id==='atomic')?-.32*h:id==='gap'?.29*h:-.04*env);
 const nearWing=-k*((id==='unfold'||id==='atomic')?.10*env:.018*env),farWing=k*((id==='unfold'||id==='atomic')?.08*env:.015*env);
 const tailPoint=([x,y])=>{const w=clamp((325-x)/190);return[x+3*k*w*env,y+5*k*w*env*Math.sin(t/1100+w*1.7)];};
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil'))x+=gaze;
   if(p.id==='near-brow'&&id==='gap')y-=7*h;
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((282-y)/65);return[x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-arm')return rotate([x,y],340,343,near);
  if(p.group==='far-arm')return rotate([x,y],352,303,far);
  if(p.group==='near-wing')return rotate([x,y],302,303,nearWing);
  if(p.group==='far-wing')return rotate([x,y],374,292,farWing);
  if(p.group==='core-links'){
   const left=p.id==='core-link-near',w=left?clamp((316-x)/37):clamp((x-341)/61);
   const q=left?rotate([x,y],302,303,nearWing):rotate([x,y],374,292,farWing);
   return[x+(q[0]-x)*w,y+(q[1]-y)*w];
  }
  if(p.group==='tail')return tailPoint([x,y]);
  return[x,y];
 }))}));
 // Optical energy is a visual metaphor. No repository query or evidence result is simulated as fact.
 const heat=(id==='unfold'||id==='atomic')?pulse(t,700,800,d-2400,1100):id==='trace'?.55*env:.15*env;
 for(const p of paths){
  if(p.id==='repo-core'||p.id==='core-facet')p.rgb=p.rgb.map((v,i)=>Math.round(v+(255-v)*heat*(i===0?.65:.35)));
  if((id==='unfold'||id==='atomic')&&['wing-route','far-route','wing-node-a','wing-node-b','core-link-near','core-link-far'].includes(p.id)){
   const wave=pulse(t,1550,600,4800,1000);p.rgb=p.rgb.map((v,i)=>Math.round(v+([204,255,244][i]-v)*wave));
  }
  if((id==='unfold'||id==='atomic')&&['upper-plane','far-face'].includes(p.id)){
   const wave=pulse(t,1750,900,4800,1000);p.rgb=p.rgb.map((v,i)=>Math.round(v+([199,151,246][i]-v)*wave*.45));
  }
 }
 const projection=buildProjection(t,{scene:id,duration:d,origin:rotate([473,286],340,343,near)});
 paths.push(...projection.paths);
 return{...rebuild(master,paths,bounds),scene:id,caption:clip.title,projection:{mode:projection.mode,expansion:projection.expansion}};
}
export function renderNucleus(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseNucleus(o.still?3200:ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const nucleus={id:'nucleus',label:'Nucleus',duration:STORY_DURATION,clips,render:renderNucleus};
