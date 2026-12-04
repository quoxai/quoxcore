import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as forgePose} from '../v2/character.mjs';
import {renderDaedalus as previousRender,DAEDALUS_CLIPS as clips} from '../v4/character.mjs';
export const DAEDALUS_CLIPS=Object.freeze([...clips,{id:'rollback',title:'Rewind to the checkpoint',duration:12000}]);
export const STORY_DURATION=15200;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
const gold=[255,236,176],blue=[139,193,255],red=[248,100,76];
const mix=(a,b,u)=>a.map((c,i)=>Math.round(c+(b[i]-c)*u));
const components=new Set(['assembly-top','component-left','component-right']);

export function poseRollback(rig,t){
 if(t>=12000)return forgePose(rig,'idle',t-12000);
 if(t>=10000)return forgePose(rig,'starforge',t-2000);
 // Reverse authored construction, hold its checkpoint, then rebuild.
 const clock=t<1800?3200:t<4800?3200-2200*ease((t-1800)/3000):t<6200?1000:t<9000?1000+2200*ease((t-6200)/2800):3200+4800*ease((t-9000)/1000);
 const base=forgePose(rig,'starforge',clock);
 const paths=base.paths.filter(p=>p.group!=='effect').map(p=>({...p}));
 const ready=ease((t-8800)/400)*(1-ease((t-9600)/400));
 for(const p of paths)if(components.has(p.id)){
  const original=rig.paths.find(q=>q.id===p.id).rgb;
  const color=t<1800?mix(original,red,ease(t/700)):t<4800?red:t<6200?mix(red,blue,ease((t-4800)/800)):mix(blue,gold,ease((t-6200)/2800));
  p.rgb=t>9600?mix(color,original,ease((t-9600)/400)):color;
  p.stroke+=2*ready;
 }
 const add=(id,rgb,polygons,stroke=3)=>paths.push({id,group:'effect',erase:false,rgb,polygons,stroke});
 if(t>=1800&&t<6200){
  const growth=ease((t-1800)/500)*(1-ease((t-5700)/500));
  const theta=-(t-1800)/4400*Math.PI*4;
  for(let j=0;j<2;j++){
   const a=theta+j*Math.PI,points=[];
   for(let i=0;i<=20;i++){const q=a+i/20*1.8;points.push([607+59*growth*Math.cos(q),350+66*growth*Math.sin(q)]);}
   add('rewind-arc-'+j,gold,[points],3);
   const [x,y]=points[0],dx=Math.sin(a),dy=-Math.cos(a);
   add('rewind-arrow-'+j,gold,[[[x+7*dx,y+7*dy],[x-5*dx-5*dy,y-5*dy+5*dx],[x-5*dx+5*dy,y-5*dy-5*dx]]],0);
  }
  const y=388-96*ease((t-1800)/3000);
  add('reverse-wave',gold,[[[551,y],[668,y]]],4);
 }
 if(t>=4800&&t<9000){
  const glow=ease((t-4800)/600)*(1-ease((t-8500)/500));
  if(glow>.01)add('checkpoint',[120,180,245],[[[548,402],[548,414],[667,414],[667,402]]],3*glow);
 }
 if(t>=6200&&t<9000){
  const y=292+96*ease((t-6200)/2800);
  add('verify-wave',gold,[[[551,y],[668,y]]],4);
 }
 if(t>=9000&&t<10000){
  const s=Math.sin(Math.PI*(t-9000)/1000);
  if(s>.01)add('checkpoint-confirmed',gold,[[[592,401],[602,411],[624,389]]],5*s);
 }
 return {...base,paths};
}

export function renderDaedalus(rig,scene='idle',ms=0,options={}){
 if(scene!=='rollback')return previousRender(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(ms>=12000&&!options.still)return previousRender(rig,'idle',ms-12000,options);
 const t=options.still?3500:ms;
 const caption=t<1800?'Bad release. Stop deployment.':t<4800?'Rewind the assembly.':t<6200?'Recover the saved blueprint.':t<9000?'Rebuild. Verify each layer.':t<10000?'Checkpoint restored.':'Release and reset.';
 return {...renderSvgRig(poseRollback(rig,t),options),scene,clip:scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderDaedalus(rig,'rollback',3500,options);
 return ms<3200?renderDaedalus(rig,'starforge',ms,options):renderDaedalus(rig,'rollback',ms-3200,options);
}
