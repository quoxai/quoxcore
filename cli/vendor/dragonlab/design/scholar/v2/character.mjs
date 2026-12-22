import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate,ease} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('./scholar-master.svg',import.meta.url),'utf8'));
const bounds={left:145,top:28,right:700,bottom:458};
export const clips=[
 {id:'consider',duration:5200,title:'Frame the question.'},
 {id:'research',duration:7600,title:'Follow a source. Sketch.'},
 {id:'compare',duration:8200,title:'Compare the sources. Sketch.'},
 {id:'qualify',duration:5600,title:'Qualify the conclusion.'},
 {id:'settle',duration:5800,title:'Return the findings.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
function sourceCard(paths,name,cx,cy,w,h,open,rgb,reading=0){
 if(open<.025)return;
 const top=cy-h*open/2,bottom=cy+h*open/2,left=cx-w/2,right=cx+w/2;
 const add=(id,p,c,erase=false)=>paths.push({id:name+'-'+id,group:'sources',polygons:[p],rgb:c,stroke:0,erase});
 add('shadow',[[left-4,top+8],[right+2,top+2],[right+5,bottom],[left+1,bottom+7]],[34,117,164]);
 add('sheet',[[left,top],[right-10,top-4],[right,top+10],[right-2,bottom],[left+8,bottom+4],[left,bottom-8]],rgb);
 add('curl',[[right-10,top-4],[right,top+10],[right-13,top+13],[right-18,top+5]],[255,212,87]);
 if(open>.55){
  for(let i=0;i<3;i++){const y=top+25+i*19;add('line-'+i,[[left+13,y],[right-14-i*5,y-2],[right-14-i*5,y+3],[left+13,y+5]],[8,13,25],true);}
  if(open>.92){const y=top+14+(h-35)*reading;add('reading-tab',[[left+3,y],[left+10,y],[left+10,y+11],[left+3,y+11]],[255,191,62]);}
  add('notch',[[left+14,bottom-19],[left+25,bottom-19],[left+25,bottom-10],[left+14,bottom-10]],[255,215,85]);
 }
}
export function poseScholar(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.65;
 const h=pulse(t,550,850,d-1700,1200),env=pulse(t,650,1000,d-1500,1000);
 const a=pulse(t,1000,600,2400,800),b=pulse(t,3200,650,d-1800,1100);
 const angle=k*(id==='consider'?-.055*h:id==='qualify'?.06*h:id==='compare'?-.025*a+.035*b:.025*h);
 const head=p=>rotate(p,373,237,angle);
 const near=k*(id==='consider'?.92*h:id==='qualify'?.30*h:.16*env);
 const far=k*(id==='research'?-.20*h:id==='compare'?-.15*a-.22*b:id==='settle'?.09*h:-.04*env);
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil'))x+=(id==='consider'?-3:id==='compare'?3*a-2*b:3)*h;
   if(p.id==='near-brow')y-=(id==='qualify'?7:2)*h;
   return head([x,y]);
  }
  if(p.group==='neck'){
   if(p.id.startsWith('collar'))return[x,y];
   const q=head([x,y]),w=clamp((282-y)/66);return[x+(q[0]-x)*w,y+(q[1]-y)*w];
  }
  if(p.group==='near-arm')return rotate([x,y],333,307,near);
  if(p.group==='far-arm')return rotate([x,y],402,312,far);
  if(p.group==='near-wing')return rotate([x,y],320,310,-k*.018*env);
  if(p.group==='far-wing')return rotate([x,y],402,303,k*.018*env);
  if(p.group==='tail'){const w=clamp((325-x)/150);return[x,y+4*k*w*env*Math.sin(t/1300+w*2)];}
  return[x,y];
 }))}));
 const open=pulse(t,1100,1000,d-1900,1100),rise=ease((t-1100)/1700);
 if(id==='research')sourceCard(paths,'source-a',588,358-92*rise,76,100,open,[210,250,245],ease((t-2200)/2400));
 if(id==='compare'){
  const drift=8*b;
  sourceCard(paths,'source-a',558-drift,350-100*rise,58,86,open,[159,234,245],ease((t-2100)/1600));
  sourceCard(paths,'source-b',645-drift,377-68*rise,56,88,pulse(t,2200,1000,d-1900,1100),[255,234,153],ease((t-3400)/1700));
 }
 if(id==='settle')sourceCard(paths,'findings',588,263+82*ease((t-2200)/1900),70,92,pulse(t,650,700,3500,1100),[231,255,238]);
 return{...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderScholar(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseScholar(o.still?3200:ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const scholar={id:'scholar',label:'Scholar',duration:STORY_DURATION,clips,render:renderScholar};
