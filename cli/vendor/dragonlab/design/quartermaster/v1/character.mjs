import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('./quartermaster-master.svg',import.meta.url),'utf8'));
const bounds={left:165,top:40,right:674,bottom:460};
export const clips=[
 {id:'attention',duration:5000,title:'Do pay attention. This is the important part.'},
 {id:'inspect',duration:5400,title:'A careful inspection before issue.'},
 {id:'demonstrate',duration:6200,title:'A small demonstration. Entirely under control.'},
 {id:'retrieve',duration:5200,title:'I will take that back now. Thank you.'},
 {id:'briefing',duration:4800,title:'A sharp suit for the mission briefing.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseQuartermaster(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.65;
 const h=pulse(t,500,700,d-1400,1300),env=Math.sin(Math.PI*t/d)**2;
 const notice=pulse(t,650,450,1800,800),after=pulse(t,2900,450,4100,900);
 const gaze=id==='inspect'?5*h:id==='demonstrate'?4*notice-3*after:id==='retrieve'?-4*h:-3*h;
 const tilt=k*(id==='inspect'?.07*h:id==='retrieve'?-.055*h:id==='demonstrate'?.035*notice:0);
 const head=p=>{const q=rotate(p,363,230,tilt);return [q[0],q[1]+(id==='inspect'?5*h:0)];};
 const handAngle=k*(id==='inspect'?-.20*h:id==='demonstrate'?-.18*h:id==='retrieve'?.25*h:0);
 const issue=p=>rotate(p,422,300,handAngle);
 const suit={
 'coat-back':[35,45,62],'left-coat':[44,56,76],'right-coat':[39,50,69],
 'shirt':[232,235,223],'left-lapel':[78,92,107],'right-lapel':[86,99,113],
 'pocket':[121,137,147],'buttons':[161,172,177],
 'near-sleeve':[58,71,89],'far-sleeve':[49,62,80]
 };
 const paths=master.paths.map(p=>({...p,rgb:id==='briefing'&&suit[p.id]?suit[p.id]:p.rgb,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='coat'&&id==='briefing')return [x,y>365?365+(y-365)*.55:y];
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil')){x+=gaze;y+=id==='inspect'?3*h:0;}
   if(p.id==='near-brow')y-=(id==='attention'?9:5)*h;
   if(p.id.startsWith('glasses-'))y+=(id==='attention'?5:0)*h;
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((280-y)/65);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='gadget'||p.group==='far-arm')return issue([x,y]);
  if(p.group==='near-arm')return rotate([x,y],330,300,k*(id==='attention'?1.28*h:id==='inspect'?.32*h:id==='retrieve'?.75*h:id==='briefing'?.55*h:.18*notice));
  if(p.group==='near-wing')return rotate([x,y],327,309,k*.02*env);
  if(p.group==='far-wing')return rotate([x,y],447,317,-k*.018*env);
  if(p.group==='tail'){const w=clamp((x-460)/160);return [x,y+4*k*w*env*Math.sin(t/950+w)];}
  return [x,y];
 }))}));
 const add=(id,poly,rgb,stroke=0)=>paths.push({id,group:'demo-effect',polygons:[poly],rgb,stroke,erase:false});
 if(id==='demonstrate'){
  const launch=pulse(t,1450,160,2150,350);
  if(launch>.01){
   const [cx,cy]=issue([524,292]),f=clamp((t-1450)/850),x=cx+75*f,y=cy-52*Math.sin(f*Math.PI*.7);
   add('gadget-demo-nose',[[x+8,y],[x-4,y-6],[x-4,y+6]],[242,194,106]);
   add('gadget-demo-body',[[x-4,y-4],[x-23,y-4],[x-23,y+4],[x-4,y+4]],[154,194,211]);
   add('gadget-demo-exhaust',[[x-23,y-3],[x-38-5*Math.sin(t/60),y],[x-23,y+3]],[255,149,65]);
  }
  const smoke=pulse(t,2100,300,3300,800);
  if(smoke>.02){
   for(let i=0;i<4;i++){const x=570+i*14,y=263-i*10-18*clamp((t-2100)/1500),r=(9+i*2)*smoke;add('smoke-'+i,Array.from({length:17},(_,j)=>{const a=j/16*Math.PI*2;return[x+Math.cos(a)*r,y+Math.sin(a)*r];}),[107+i*12,120+i*12,133+i*12]);}
  }
 }
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderQuartermaster(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseQuartermaster(o.still?2400:ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const quartermaster={id:'quartermaster',label:'Quartermaster',duration:STORY_DURATION,clips,render:renderQuartermaster};
