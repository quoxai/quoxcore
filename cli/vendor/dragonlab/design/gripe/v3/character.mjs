import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('../v1/gripe-master.svg',import.meta.url),'utf8'));
const bounds={left:100,top:43,right:696,bottom:443};
export const clips=[
 {id:'idle',duration:3200,title:'The long-suffering wait'},
 {id:'scrutinise',duration:4400,title:'Is this really the best we can do?'},
 {id:'reject',duration:4600,title:'Rejected. Next.'},
 {id:'disdain',duration:4000,title:'A small, disappointed head shake'},
 {id:'shrug',duration:4400,title:'An elaborate lack of enthusiasm'},
 {id:'settle',duration:3400,title:'Fine. I will be here.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseGripe(ms,options={}){
 const position=locate(clips,ms,options.scene);if(!position)return null;
 const {clip,t}=position,id=clip.id,d=clip.duration;
 const envelope=Math.sin(Math.PI*t/d)**2;
 const deck=options.deck===true?1:.7;
 const inspect=id==='scrutinise'?pulse(t,300,850,2650,1400):id==='reject'?pulse(t,350,600,2040,890):0;
 const flick=id==='reject'?pulse(t,1510,190,2090,680):0;
 const nudge=id==='reject'?pulse(t,1535,360,2940,870):0;
 const dismiss=id==='reject'?pulse(t,1800,220,3050,650):0;
 const shrug=id==='shrug'?pulse(t,500,750,2600,1300):0;
 const shake=id==='disdain'?Math.sin(6*Math.PI*t/d)*envelope:0;
 const sigh=id==='settle'?envelope:0;
 const angle=.085*inspect+.065*deck*shake-.035*shrug+.025*sigh;
 const head=p=>{const q=rotate(p,385,236,angle);return [q[0]+3*deck*shrug,q[1]-4*deck*shrug];};
 const arm=p=>rotate(p,423,295,-.12*flick-.15*deck*shrug);
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id==='raised-brow')y-=inspect*(8+6*clamp((x-400)/65))+7*shrug;
   if(p.id==='nostril'||p.id==='scrunch')y-=3*inspect+2*shrug;
   if(p.group==='eyes'){
    y=182+(y-182)*(1-.16*inspect-.10*shrug);
    if(p.id==='near-pupil'){x-=9*dismiss+5*shrug;y-=2*shrug;}
   }
   if(p.id==='ear')[x,y]=rotate([x,y],346,171,.05*deck*shake);
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((283-y)/95);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='forearm')return arm([x,y]);
  if(p.group==='wrist')return arm(rotate([x,y],512,309,-.82*flick-.22*deck*shrug));
  if(p.group==='slip'){const q=rotate([x,y],610,336,.32*nudge);return [q[0]-14+50*nudge,q[1]-7-9*nudge];}
  if(p.group==='near-wing')return rotate([x,y],325,290,.065*deck*shrug+.018*deck*envelope);
  if(p.group==='far-wing')return rotate([x,y],373,269,-.065*deck*shrug);
  if(p.group==='tail'){const w=clamp((337-x)/220);return [x,y+w*(5*deck*Math.sin(2*Math.PI*t/d)*envelope+4*sigh)];}
  if(['body-mass','chest','chest-lines'].includes(p.id))y-=2.5*envelope*clamp((410-y)/150);
  return [x,y];
 }))}));
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderGripe(ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const pose=poseGripe(options.still?1130:ms,options);if(!pose)return {ok:false,code:'INVALID_SCENE'};
 return {...renderSvgRig(pose,options),scene:pose.scene,caption:pose.caption};
}
export const gripe={id:'gripe',label:'Gripe',duration:STORY_DURATION,clips,render:renderGripe};
