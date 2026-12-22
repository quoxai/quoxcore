import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('./concierge-master.svg',import.meta.url),'utf8'));
const bounds={left:90,top:25,right:680,bottom:465};
export const clips=[
 {id:'welcome',duration:5200,title:'A pleasure. How may I help?'},
 {id:'listen',duration:5600,title:'One moment. Let me understand.'},
 {id:'guide',duration:5400,title:'Allow me to show you the way.'},
 {id:'bow',duration:6200,title:'The courtesy is quite deliberate.'},
 {id:'await',duration:5200,title:'Your confirmation, whenever you are ready.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseConcierge(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.64;
 const h=pulse(t,450,850,d-1500,1400),env=Math.sin(Math.PI*t/d)**2;
 const a=pulse(t,600,450,1700,650),b=pulse(t,2300,450,3600,1000);
 const bow=id==='bow'?pulse(t,1000,1100,3200,1700):0;
 const angle=k*(id==='welcome'?.045*h:id==='listen'?-.06*h:id==='guide'?.055*h:id==='bow'?-.13*bow:-.03*h);
 const dx=k*(id==='bow'?-9*bow:0),dy=k*(id==='bow'?15*bow:id==='listen'?3*h:0);
 const head=point=>{const q=rotate(point,378,231,angle);return [q[0]+dx,q[1]+dy];};
 const gaze=id==='guide'?-5*a+2*b:id==='listen'?3*a-2*b:id==='await'?4*h:0;
 const near=k*(id==='welcome'?.58*h:id==='guide'?.91*h:id==='bow'?.45*bow:id==='await'?.36*h:.13*h);
 const far=-k*(id==='welcome'?.24*h:id==='guide'?.18*h:id==='bow'?.32*bow:.08*env);
 const wrist=k*(id==='guide'?.20*a-.12*b:id==='welcome'?.12*h:0);
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil')){x+=gaze;if(id==='bow')y+=2*bow;}
   if(p.id==='near-brow'&&id==='await')y-=5*h;
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((289-y)/75);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-arm'){
   if(p.id==='near-hand'||p.id==='near-fingers'){const q=rotate([x,y],269,340,wrist);x=q[0];y=q[1];}
   return rotate([x,y],348,304,near);
  }
  if(p.group==='far-arm')return rotate([x,y],425,304,far);
  if(p.group==='near-wing')return rotate([x,y],355,315,k*(.02*env+.035*bow));
  if(p.group==='far-wing')return rotate([x,y],433,302,-k*(.018*env+.025*bow));
  if(p.group==='tail'){
   const w=clamp((350-x)/210),ripple=k*w*env*Math.sin((t-200)/950+w*2);
   return [x+3*ripple,y+(id==='bow'?9:5)*ripple];
  }
  return [x,y];
 }))}));
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderConcierge(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseConcierge(o.still?2600:ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const concierge={id:'concierge',label:'Concierge',duration:STORY_DURATION,clips,render:renderConcierge};
