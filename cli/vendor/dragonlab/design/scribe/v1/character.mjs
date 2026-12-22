import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('./scribe-master.svg',import.meta.url),'utf8'));
const bounds={left:75,top:27,right:620,bottom:462};
export const clips=[{id:'consider',duration:4600,title:'The right word takes a moment.'},{id:'write',duration:5600,title:'A thought becomes a draft.'},{id:'correct',duration:5000,title:'One small correction. Nobody saw that.'},{id:'present',duration:4600,title:'Ready for your reading.'}];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseScribe(ms,options={}){
 const pos=locate(clips,ms,options.scene);if(!pos)return null;const {clip,t}=pos,id=clip.id,d=clip.duration,k=options.deck?1:.65;
 const h=pulse(t,450,700,d-1300,1200),env=Math.sin(Math.PI*t/d)**2;
 const write=id==='write'||id==='correct',scribble=write?h*Math.sin(t/140):0;
 const angle=k*(id==='consider'?.055*h:id==='present'?.065*h:-.075*h);
 const head=p=>{const q=rotate(p,375,225,angle);return [q[0],q[1]+(write?5*h:0)];};
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
 if(p.group==='head'||p.group==='eyes'){
  if(p.id.endsWith('-pupil')){x+=(write?-4:3)*h;y+=write?3*h:0;}
  if(p.id==='brow'&&id==='correct')y-=5*h;
  return head([x,y]);
 }
 if(p.group==='neck'){const q=head([x,y]),w=clamp((285-y)/70);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
 if(p.group==='tail'){const w=clamp((355-x)/190);return [x+w*k*(write?8*scribble:3*env*Math.sin(t/900)),y+w*k*(write?3*h*Math.sin(t/230):5*env*Math.sin(t/1000))];}
 if(p.group==='near-arm')return rotate([x,y],342,299,k*(id==='consider'?1.15*h:id==='present'?.65*h:.12*h));
 if(p.group==='far-arm')return rotate([x,y],421,303,-k*(id==='present'?.35*h:.08*env));
 if(p.group==='near-wing')return rotate([x,y],339,312,k*.025*env);
 if(p.group==='far-wing')return rotate([x,y],447,313,-k*.02*env);
 return [x,y];
 }))}));
 if(write&&h>.1){
  const add=(id,poly,rgb=[119,181,208],stroke=4)=>paths.push({id,group:'writing',polygons:[poly],rgb,stroke,erase:false});
  const progress=clamp((t-900)/2300);
  for(let i=0;i<3;i++){const f=clamp(progress*3-i);if(f>0)add('draft-'+i,[[90,416+i*13],[90+94*f,416+i*13-3*Math.sin(f*6)]]);}
  if(id==='correct'&&t>2000)add('strike',[[88,429],[186,425]],[233,166,107],4);
 }
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderScribe(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseScribe(o.still?2400:ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const scribe={id:'scribe',label:'Scribe',duration:STORY_DURATION,clips,render:renderScribe};
