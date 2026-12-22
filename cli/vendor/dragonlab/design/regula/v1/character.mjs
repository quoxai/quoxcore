import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('./regula-master.svg',import.meta.url),'utf8'));
const bounds={left:148,top:16,right:605,bottom:457};
export const clips=[
 {id:'attention',duration:5000,title:'Let us look at this carefully.'},
 {id:'inspect',duration:5800,title:'First, what depends on it?'},
 {id:'explain',duration:6400,title:'There are a few details to walk through.'},
 {id:'confirm',duration:6800,title:'Pause here. Your confirmation comes first.'},
 {id:'consider',duration:5600,title:'A moment to consider the consequences.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseRegula(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.65;
 const h=pulse(t,500,850,d-1600,1200),env=pulse(t,600,900,d-1500,1100);
 const a=pulse(t,950,500,2100,700),b=pulse(t,2800,600,4100,900);
 const angle=k*(id==='inspect'?.075*h:id==='consider'?-.065*h:id==='confirm'?-.025*h:id==='explain'?.035*a-.02*b:.02*h);
 const head=point=>{const q=rotate(point,337,230,angle);return[q[0],q[1]+(id==='inspect'?5*h:0)];};
 const gaze=id==='inspect'?4*a-2*b:id==='explain'?4*a+1*b:id==='confirm'?-2*h:id==='consider'?-4*h:2*h;
 const near=k*(id==='confirm'?1.06*h:id==='consider'?1.25*h:id==='explain'?.24*h:id==='attention'?.40*h:.12*h);
 const far=k*(id==='explain'?-.47*a-.22*b:id==='inspect'?-.24*h:id==='confirm'?.12*h:-.06*env);
 const wing=k*(id==='explain'?.14*env:id==='inspect'?.05*h:.018*env);
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil'))x+=gaze;
   if(p.id==='near-brow')y-=(id==='confirm'?7:id==='consider'?5:2)*h;
   return head([x,y]);
  }
  if(p.group==='neck'){
   // Keep the ornamental collar rooted to the chest.
   if(p.id.startsWith('collar-'))return[x,y];
   const q=head([x,y]),w=clamp((276-y)/67);return[x+(q[0]-x)*w,y+(q[1]-y)*w];
  }
  if(p.group==='near-arm')return rotate([x,y],321,295,near);
  if(p.group==='far-arm')return rotate([x,y],363,302,far);
  if(p.group==='near-wing')return rotate([x,y],309,303,-k*.018*env);
  if(p.group==='far-wing')return rotate([x,y],379,293,wing);
  if(p.group==='tail'){const w=clamp((x-380)/175);return[x,y+4*k*w*env*Math.sin(t/1200+w*2)];}
  return[x,y];
 }))}));
 return{...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderRegula(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseRegula(o.still?2700:ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const regula={id:'regula',label:'Regula',duration:STORY_DURATION,clips,render:renderRegula};
