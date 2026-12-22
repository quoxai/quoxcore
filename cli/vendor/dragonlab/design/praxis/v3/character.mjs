import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,ease,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('../v2/praxis-master.svg',import.meta.url),'utf8'));
const bounds={left:133,top:13,right:628,bottom:453};
export const clips=[
 {id:'consider',duration:5200,title:'Consider every direction.'},
 {id:'present',duration:5200,title:'Here is the case. The decision is yours.'},
 {id:'await',duration:5600,title:'Take your time. He is trying to.'},
 {id:'proposal',duration:7600,title:'Gather the pieces. Make the case. Present it.'},
];
const everyday=clips.slice(0,3);
export const STORY_DURATION=everyday.reduce((n,c)=>n+c.duration,0);
const stillTimes={consider:1600,present:2600,await:2800,proposal:3900};
export function posePraxis(ms,options={}){
 const scene=options.scene||'story';
 const position=locate(scene==='story'?everyday:clips,ms,scene);if(!position)return null;
 const {clip,t}=position,id=clip.id,d=clip.duration,deck=options.deck?1:.65;
 const env=Math.sin(Math.PI*t/d)**2;
 const hold=pulse(t,450,1000,d-1600,1450);
 const gaze=id==='consider'?4*env*Math.sin(t/650):id==='await'?1.5*hold:0;
 const tilt=id==='consider'?.035*deck*env*Math.sin(t/1000):-.025*deck*hold;
 const opening=.77+(id==='consider'?.12:id==='await'?.16:.23)*hold;
 const armAmount=id==='consider'?0:id==='present'?.13:id==='await'?.055:.1;
 const head=p=>rotate(p,390,218,tilt);
 const hand=p=>{const q=rotate(p,438,295,-armAmount*deck*hold);return [q[0]+6*deck*hold,q[1]];};
 const propVisible=id==='proposal'?pulse(t,450,500,6100,1000):0;
 const fold=id==='proposal'?ease((t-2700)/700):0;
 const paths=master.paths.filter(p=>p.group!=='proposal'||id==='proposal'&&fold>0&&propVisible>0).map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='frill')return head([390+(x-390)*opening,151+(y-151)*opening]);
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil'))x+=gaze;
   if(p.id==='left-brow')y-=(id==='await'?8:3)*hold;
   if(p.id==='right-brow')y-=2*hold;
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((283-y)/70);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='right-arm')return hand([x,y]);
  if(p.group==='proposal')return hand([539+(x-539)*fold*propVisible,270+(y-270)*propVisible]);
  if(p.group==='tail'){
   const w=clamp((343-x)/200),follow=id==='consider'?Math.sin(t/650-.5):Math.sin(t/1100+w*2);
   return [x+3*deck*w*env*follow,y+6*deck*w*env*follow];
  }
  return [x,y];
 }))}));
 if(id==='proposal'&&propVisible>0&&fold<1){
  const starts=[[590,225],[568,356],[478,232]];
  const fragments=starts.map(([sx,sy],i)=>{
   const gather=ease((t-550-i*280)/1550),scale=propVisible*(1-fold);
   const cx=sx+(539-sx)*gather,cy=sy+(270-sy)*gather;
   const points=[[-13,-17],[10,-17],[14,-11],[14,17],[-13,17]].map(([x,y])=>hand([cx+x*scale,cy+y*scale]));
   return {id:'proposal-fragment-'+i,group:'proposal',polygons:[points],rgb:[[246,239,209],[224,235,240],[244,218,129]][i],stroke:0,erase:false};
  });
  // Keep fingers in front of the gathered pieces.
  const armIndex=paths.findIndex(p=>p.group==='right-arm');paths.splice(armIndex,0,...fragments);
 }
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderPraxis(ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const selected=options.scene||'story',frozenScene=selected==='story'?'consider':selected;
 const pose=posePraxis(options.still?(stillTimes[frozenScene]??0):ms,options);if(!pose)return {ok:false,code:'INVALID_SCENE'};
 return {...renderSvgRig(pose,options),scene:pose.scene,caption:pose.caption};
}
export const praxis={id:'praxis',label:'Praxis',duration:STORY_DURATION,clips,render:renderPraxis};
