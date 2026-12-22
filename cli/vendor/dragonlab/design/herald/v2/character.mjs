import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
// Preserve the user-approved presenter silhouette and palette verbatim.
const master=parseSvgRig(readFileSync(new URL('../v1/herald-master.svg',import.meta.url),'utf8'));
const bounds={left:163,top:20,right:690,bottom:470};
export const clips=[
 {id:'compose',duration:5400,title:'A line, a pause, a better line. Still a draft.'},
 {id:'rehearse',duration:6200,title:'Headline. Explanation. A well-timed pause.'},
 {id:'cue',duration:5200,title:'An off-camera cue. One moment, please.'},
 {id:'present',duration:5600,title:'Your draft, with a little presentation.'},
 {id:'wait',duration:5800,title:'Ready when you are. The owner has the final say.'},
 {id:'signoff',duration:5200,title:'And back to you. Rehearsal complete.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseHerald(ms,options={}){
 const pos=locate(clips,ms,options.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,deck=options.deck?1:.62;
 const env=Math.sin(Math.PI*t/d)**2,hold=pulse(t,500,700,d-1500,1400);
 const a=pulse(t,500,300,1600,450),b=pulse(t,2200,300,3400,450),c=pulse(t,3900,300,d-1000,700);
 const blink=pulse(t,1800,90,1870,180);
 let tilt=0,lift=0,gaze=0,gazeY=0,near=0,far=0,wrist=0,voice=0,wing=0,brow=0;
 if(id==='compose'){
  gaze=-4*a+3*b-2*c;gazeY=3*hold;tilt=-.055*hold;near=-.22*a+.18*b;brow=4*b;
 }else if(id==='rehearse'){
  const phrases=a+b*.8+c*.6;
  voice=phrases*(.35+.65*Math.sin(t/175)**2);gaze=-2*a+2*b;tilt=.035*a-.035*b+.025*c;lift=5*hold;
  near=.15*a+.50*b+.25*c;far=-.20*a-.10*b;wrist=.17*b;wing=.10*hold;brow=3*a;
 }else if(id==='cue'){
  gaze=5*hold;tilt=-.07*hold;lift=2*hold;near=1.48*hold;wrist=-.10*b;brow=8*hold;
 }else if(id==='present'){
  gaze=-3*a+3*b;tilt=.065*hold;lift=4*hold;near=.82*hold;far=-.38*hold;wrist=.25*a-.14*b;wing=.065*hold;brow=3*hold;
 }else if(id==='wait'){
  gaze=5*a-4*b+3*c;tilt=-.045*hold;lift=2*hold;near=.45*a+.24*b+.40*c;wrist=-.20*b;brow=8*b;
 }else{
  const bow=pulse(t,900,550,1900,850),wave=pulse(t,2300,450,3500,900);
  gaze=-2*bow+3*wave;tilt=-.09*bow+.045*wave;lift=-7*bow;near=.85*wave;wrist=.25*wave*Math.sin((t-2300)/160);far=-.12*bow;wing=.025*hold;brow=3*wave;
 }
 const head=point=>{const q=rotate(point,380,226,tilt*deck);return [q[0],q[1]-lift*deck];};
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil')){x+=gaze;y+=gazeY;}
   if(p.id==='right-brow')y-=brow;
   if(p.id.endsWith('-eye-white')||p.id.endsWith('-pupil'))y=174+(y-174)*(1-.35*blink);
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((280-y)/60);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='ruff'){const w=clamp((y-245)/50);return [x+(x-380)*w*deck*.035*voice,y+w*deck*3*voice];}
  if(p.group==='near-arm'){
   if(p.id==='near-hand'||p.id==='finger-cuts'){const q=rotate([x,y],271,342,wrist*deck);x=q[0];y=q[1];}
   return rotate([x,y],338,300,near*deck);
  }
  if(p.group==='far-arm')return rotate([x,y],429,297,far*deck);
  if(p.group==='near-wing')return rotate([x,y],332,313,deck*(wing+.012*env*Math.sin(t/1000)));
  if(p.group==='far-wing')return rotate([x,y],454,303,-deck*(wing*.7+.01*env*Math.sin((t-250)/1100)));
  if(p.group==='tail'){const w=clamp((x-465)/160);return [x,y+deck*w*env*(id==='wait'?9:5)*Math.sin((t-200)/850+w)];}
  return [x,y];
 }))}));
 // Intermittent mouth shapes leave real pauses between rehearsal phrases.
 if(voice>.015){
  const mouth=paths.find(p=>p.id==='mouth');mouth.stroke=0;
  mouth.polygons=[[[345,219],[378,224],[412,217],[401,219+19*voice],[380,226+18*voice],[356,222+12*voice]].map(head)];
 }
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderHerald(ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const pose=poseHerald(options.still?2600:ms,options);if(!pose)return {ok:false,code:'INVALID_SCENE'};
 return {...renderSvgRig(pose,options),scene:pose.scene,caption:pose.caption};
}
export const herald={id:'herald',label:'Herald',duration:STORY_DURATION,clips,render:renderHerald};
