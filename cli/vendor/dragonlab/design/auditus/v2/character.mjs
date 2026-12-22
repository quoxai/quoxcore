import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('../v1/auditus-master.svg',import.meta.url),'utf8'));
const bounds={left:165,top:43,right:588,bottom:452};
export const clips=[
 {id:'inspect',duration:5500,title:'Inspect the chain, one link at a time.'},
 {id:'question',duration:5000,title:'That link deserves another look.'},
 {id:'report',duration:5500,title:'Explain what the evidence supports.'},
 {id:'settle',duration:4000,title:'A considered pause.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseAuditus(ms,options={}){
 const pos=locate(clips,ms,options.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,deck=options.deck?1:.6,env=Math.sin(Math.PI*t/d)**2;
 const hold=pulse(t,500,900,d-1600,1450);
 const tilt=id==='inspect'?-.075*hold:id==='question'?.06*hold:id==='report'?-.02*hold:.025*env*Math.sin(t/650);
 const head=p=>rotate(p,385,212,deck*tilt);
 const paths=master.paths.map(p=>{
  let rgb=p.rgb;
  if(p.id.startsWith('chain-link-')){
   const i=Number(p.id.split('-').at(-1));
   const light=id==='inspect'?pulse(t,700+i*650,400,1150+i*650,650):id==='question'&&i===2?hold:0;
   const target=id==='question'?[230,185,106]:[83,222,240];rgb=rgb.map((v,k)=>Math.round(v+(target[k]-v)*light));
  }
  return {...p,rgb,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
   if(p.group==='head'||p.group==='eyes'){
    if(p.id.endsWith('-pupil'))x+=(id==='inspect'?-4:id==='question'?-2:2)*hold;
    if(p.id==='brow')y-=(id==='question'?8:id==='report'?3:0)*hold;
    return head([x,y]);
   }
   if(p.group==='neck'){const q=head([x,y]),w=clamp((290-y)/100);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
   if(p.group==='tail'||p.group==='tail-links'){const w=clamp((365-x)/190);return [x,y+3*deck*w*env*Math.sin(t/950+w)];}
   if(p.group==='arms'&&p.id.startsWith('left-'))return rotate([x,y],345,300,(id==='report'?.17:.065)*deck*hold);
   if(p.group==='arms'&&p.id.startsWith('right-'))return rotate([x,y],423,302,id==='report'?-.10*deck*hold:0);
   if(p.group==='near-wing')return rotate([x,y],339,326,id==='report'?.055*deck*hold:0);
   return [x,y];
  }))};
 });
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderAuditus(ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const pose=poseAuditus(options.still?2400:ms,options);if(!pose)return {ok:false,code:'INVALID_SCENE'};
 return {...renderSvgRig(pose,options),scene:pose.scene,caption:pose.caption};
}
export const auditus={id:'auditus',label:'Auditus',duration:STORY_DURATION,clips,render:renderAuditus};
