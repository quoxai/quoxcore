import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
// Approved V2 nose and original anatomy; this pass changes performance only.
const master=parseSvgRig(readFileSync(new URL('../v2/scout-master.svg',import.meta.url),'utf8'));
const bounds={left:165,top:36,right:701,bottom:454};
export const clips=[
 {id:'listen',duration:5600,title:'Listen left. Listen right. There it is.'},
 {id:'sift',duration:5800,title:'The source says this. The claim says that.'},
 {id:'challenge',duration:5400,title:'Really? Show me the evidence.'},
 {id:'trace',duration:6000,title:'Follow the thread. Slowly.'},
 {id:'doubletake',duration:5000,title:'Wait. Did that actually say what I think it said?'},
 {id:'mark',duration:5200,title:'This is the part worth your attention.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseScout(ms,options={}){
 const pos=locate(clips,ms,options.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,deck=options.deck?1:.62;
 const env=Math.sin(Math.PI*t/d)**2,hold=pulse(t,450,650,d-1500,1400);
 const a=pulse(t,450,350,1500,450),b=pulse(t,1900,350,3000,500),c=pulse(t,3450,350,d-1000,750);
 const nod=pulse(t,2000,180,2260,300)-pulse(t,2520,180,2780,350);
 const blink=pulse(t,3200,100,3300,180);
 let gaze=0,gazeY=0,tilt=0,dx=0,dy=0,ear=0,arm=0,wrist=0,brow=0,squint=0;
 if(id==='listen'){
  gaze=-5*a+5*b-2*c;tilt=-.065*a+.055*b;ear=-.20*a+.14*b-.12*c;dy=-3*c;brow=2*c;
 }else if(id==='sift'){
  gaze=-4*a+4*b-3*c;gazeY=3*hold;tilt=-.08*hold;dx=-7*hold;dy=7*hold;ear=.06*hold;arm=.22*hold+.10*b;brow=4*b;squint=.20*b;
 }else if(id==='challenge'){
  gaze=3*hold;tilt=.075*hold+.055*nod;ear=.12*hold;arm=.26*hold;wrist=-.30*b;brow=11*hold;squint=.27*hold;
 }else if(id==='trace'){
  gaze=-5*a-2*b+3*c;gazeY=-3*a+3*c;tilt=-.035*a+.045*c;dx=-4*hold;ear=-.10*a+.07*c;arm=.55*a+.85*b+.70*c;wrist=.14*a-.22*c;brow=3*a;
 }else if(id==='doubletake'){
  gaze=-4*a+5*b-4*c;tilt=-.035*a+.11*b-.04*c;dx=4*b;dy=-4*b;ear=-.17*b;arm=.12*b;brow=12*b;squint=.15*c;
 }else{
  gaze=-4*hold+3*c;tilt=-.045*hold+.035*nod;dx=-3*hold;ear=-.14*hold;arm=.95*hold;wrist=-.24*b;brow=3*hold;
 }
 const head=point=>{const q=rotate(point,350,225,tilt*deck);return [q[0]+dx*deck,q[1]+dy*deck];};
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'||p.group==='ear'){
   if(p.id.endsWith('-pupil')){x+=gaze;y+=gazeY;}
   if(p.id==='near-brow')y-=brow;
   if(p.id==='far-brow'&&id==='doubletake')y-=brow*.35;
   if(p.id.endsWith('-eye-white')||p.id.endsWith('-pupil')){
    const centre=p.id.startsWith('far-')?177:182;
    y=centre+(y-centre)*(1-Math.min(.44,(p.id.startsWith('far-')?.18:.34)*blink+(p.id.startsWith('near-')?squint:0)));
   }
   if(p.group==='ear'){const q=rotate([x,y],388,154,ear*deck);x=q[0];y=q[1];}
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((290-y)/70);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-arm'){
   if(p.id==='near-hand'||p.id==='near-claws'){const q=rotate([x,y],286,394,wrist*deck);x=q[0];y=q[1];}
   return rotate([x,y],334,304,arm*deck);
  }
  if(p.group==='far-arm')return rotate([x,y],379,302,-deck*.06*hold);
  if(p.group==='tail'){const w=clamp((x-470)/170);return [x,y+deck*w*env*(id==='doubletake'?11:7)*Math.sin(t/850+w*2)];}
  if(p.group==='scarf'){const w=clamp((x-383)/60);return [x,y+deck*w*6*env*Math.sin((t-180)/620)];}
  if(p.group==='near-wing')return rotate([x,y],425,322,deck*env*(id==='doubletake'?.05:.025)*Math.sin(t/1250));
  if(p.group==='far-wing')return rotate([x,y],449,305,-deck*.025*env);
  return [x,y];
 }))}));
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderScout(ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const pose=poseScout(options.still?2400:ms,options);if(!pose)return {ok:false,code:'INVALID_SCENE'};
 return {...renderSvgRig(pose,options),scene:pose.scene,caption:pose.caption};
}
export const scout={id:'scout',label:'Scout',duration:STORY_DURATION,clips,render:renderScout};
