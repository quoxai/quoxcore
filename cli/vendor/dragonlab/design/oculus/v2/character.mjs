import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('../v1/oculus-master.svg',import.meta.url),'utf8'));
const bounds={left:140,top:23,right:610,bottom:447};
export const clips=[
 {id:'watch',duration:3600,title:'Quietly watching'},
 {id:'scan',duration:4600,title:'Checking across the sessions'},
 {id:'notice',duration:3600,title:'One thing needs your attention'},
 {id:'indicate',duration:4800,title:'This one is waiting on you'},
 {id:'listen',duration:4200,title:'Listening, then a small acknowledgement'},
 {id:'settle',duration:3600,title:'Returning to watch'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseOculus(ms,options={}){
 const position=locate(clips,ms,options.scene);if(!position)return null;
 const {clip,t}=position,id=clip.id,d=clip.duration;
 const envelope=Math.sin(Math.PI*t/d)**2,deck=options.deck===true?1:.65;
 const attention=['notice','indicate','listen'].includes(id)?pulse(t,300,700,d-1100,1000):0;
 const scan=id==='scan'?Math.sin(2*Math.PI*t/d)*envelope:0;
 const indicate=id==='indicate'?pulse(t,1050,850,3000,1300):0;
 const nod=id==='listen'?pulse(t,1500,350,2050,700):0;
 const unfurl=id==='settle'?envelope:0;
 const angle=-.065*attention+.08*deck*scan+.065*nod;
 const head=p=>{const q=rotate(p,385,232,angle);return [q[0]+7*deck*attention,q[1]-2*attention+3*nod];};
 const gaze=6*scan-4*attention;
 // A partial eyelid dip keeps the compact negative-space pupil legible.
 const lid=id==='watch'?pulse(t,1650,160,1830,210):0;
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.startsWith('brow-'))y-=4*attention;
   if(p.group==='eyes'){
    y=173+(y-173)*(1-.45*lid);
    if(p.id.endsWith('-pupil'))x+=gaze;
   }
   if(p.id==='near-ear')[x,y]=rotate([x,y],461,166,-.08*attention);
   if(p.id==='far-ear')[x,y]=rotate([x,y],341,167,.06*attention);
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((291-y)/95);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='far-wing')return rotate([x,y],443,314,-.18*deck*indicate+.07*deck*unfurl);
  if(p.group==='near-wing')return rotate([x,y],340,320,.06*deck*attention-.065*deck*unfurl);
  if(p.group==='tail'){const w=clamp((353-x)/190);return [x+3*deck*unfurl*w,y+6*deck*w*Math.sin(2*Math.PI*t/d)*envelope];}
  if(['body-mass','breast','breast-seams'].includes(p.id))y-=3*envelope*clamp((410-y)/155);
  return [x,y];
 }))}));
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderOculus(ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const pose=poseOculus(options.still?1200:ms,options);if(!pose)return {ok:false,code:'INVALID_SCENE'};
 return {...renderSvgRig(pose,options),scene:pose.scene,caption:pose.caption};
}
export const oculus={id:'oculus',label:'Oculus',duration:STORY_DURATION,clips,render:renderOculus};
