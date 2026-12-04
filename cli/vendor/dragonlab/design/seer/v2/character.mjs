import {renderSvgRig} from '../../../factory/svg-rig.mjs';
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
export const SEER_CLIPS=[
 {id:'idle',title:'Quiet Watch',duration:14000},
 {id:'attach',title:'A Closer Look',duration:3400},
 {id:'curious',title:'Following a Detail',duration:3000},
 {id:'focus',title:'Reading the Pattern',duration:3000},
 {id:'concerned',title:'Something Does Not Fit',duration:3000},
 {id:'proud',title:'There It Is',duration:2800},
 {id:'standby',title:'Patient Company',duration:4000},
 {id:'pattern',title:'Pattern Sight',duration:5200,power:true},
];
export const STORY=[['attach',3400],['idle',2200],['curious',3000],['focus',2400],['pattern',5200],['proud',2800],['standby',3000]];
export const STORY_DURATION=STORY.reduce((s,b)=>s+b[1],0);
const captions={idle:'Quietly watching.',attach:'Let me look closer.',curious:'Something caught my eye.',focus:'Following the details.',concerned:'This needs another look.',proud:'There it is · expression study',standby:'Take your time.',pattern:'Pattern Sight · visual demonstration'};
export function bodyPose(ms){
 const t=ms%14000;
 return {turn:.018*pulse(t,800,4300)-.012*pulse(t,6500,9500),nod:2*pulse(t,1300,4600),coil:pulse(t,3200,8800),whisker:pulse(t,1600,5000)-.6*pulse(t,7300,10300)};
}
export function poseRig(rig,p,face){
 const paths=rig.paths.map(path=>({...path,polygons:path.polygons.map(poly=>poly.map(([sx,sy])=>{
  let x=sx,y=sy;
  if(path.id.endsWith('-eye-white')||path.id.endsWith('-pupil')){
   const cy=path.id.startsWith('near-')?146:143;
   y=cy+(y-cy)*face.open;
   if(path.id.endsWith('-pupil'))x+=face.gaze*4;
  }
  // The same spatial warp moves all anatomy, so neck, fins and feet stay joined.
  const upper=ease((310-sy)/110),a=p.turn*upper;
  const dx=x-520,dy=y-270;
  x=520+dx*Math.cos(a)-dy*Math.sin(a);y=270+dx*Math.sin(a)+dy*Math.cos(a)+p.nod*upper;
  // Compress inward instead of enlarging the envelope; leave the planted bottom still.
  const coil=ease((sy-275)/55)*(1-ease((sy-385)/40));
  x+=(395-sx)*.009*p.coil*coil;
  y-=2*p.coil*coil;
  if(path.group==='whiskers'){
   const root=path.id==='far-whisker'?619:592;
   const w=ease((sx-root)/90);y+=3*p.whisker*w;x-=1.5*Math.abs(p.whisker)*w;
  }
  return [x,y];
 }))}));
 const byId=new Map(paths.map(p=>[p.id,p]));
 return {...rig,paths,eyes:rig.eyes.map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)}))};
}
function expression(scene,t){
 const blink=pulse(t%7000,5400,5620);
 switch(scene){
 case 'curious':return {gaze:.7*ease(t/700),open:1.07};
 case 'focus':return {gaze:.35,open:.72};
 case 'concerned':return {gaze:-.35,open:.88};
 case 'proud':return {gaze:0,open:1.1};
 case 'standby':return {gaze:0,open:.85};
 case 'pattern':return {gaze:-.65*ease(t/900),open:1};
 default:return {gaze:.25*Math.sin(t/2300),open:1-.65*blink};
 }
}
function pattern(frame,t,mono){
 const h=frame.length,w=frame[0].length,nodes=[[.14,.28],[.24,.18],[.34,.29],[.40,.40]];
 const progress=ease(t/3400),fade=1-ease((t-4300)/900);let count=0;
 const put=(x,y,bright)=>{x=Math.round(x*w);y=Math.round(y*h);if(x<1||x>=w-1||y<1||y>=h-1||fade<.05||frame[y][x].ch!==' ')return;frame[y][x]={ch:bright?'⠿':'⠂',bg:null,rgb:mono?null:(bright?[255,235,156]:[229,186,83]).map(n=>Math.round(n*fade))};count++;};
 for(let i=0;i<nodes.length;i++)if(progress>(i+1)*.09)put(...nodes[i],true);
 for(let i=0;i<3;i++)for(let j=1;j<8;j++)if(progress>.42+(i+j/8)*.18){const a=nodes[i],b=nodes[i+1];put(a[0]+(b[0]-a[0])*j/8,a[1]+(b[1]-a[1])*j/8,false);}
 return count;
}
export function renderSeer(rig,scene='idle',ms=0,options={}){
 const clip=SEER_CLIPS.find(c=>c.id===scene);
 if(!clip)return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const t=options.still?(clip.power?3300:0):ms;
 let face=expression(scene,t),pose=bodyPose(options.motionTime??t);
 if(scene==='attach'){
  const duration=options.deck?4400:3400;
  if(t>=duration){pose=bodyPose(t-duration);face=expression('idle',t-duration);}
  else{const u=t/duration;pose={turn:-.02*pulse(u,.1,.8),nod:3*pulse(u,.25,.9),coil:.8*pulse(u,.35,1),whisker:pulse(u,.3,.95)};face={gaze:-.5*pulse(u,0,.85),open:1};}
 }
 if(scene==='proud')pose={...pose,nod:pose.nod-1.5*pulse(t,0,2800)};
 if(options.still)pose={turn:0,nod:0,coil:0,whisker:0};
 const r=renderSvgRig(poseRig(rig,pose,face),options);
 const effectCells=clip.power?pattern(r.frame,t,options.mono):0;
 return {...r,scene,clip:clip.title,caption:captions[scene],pose,face,effectCells};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 let t=options.still?0:Math.min(ms,STORY_DURATION-1);
 for(const [scene,duration] of STORY){if(t<duration)return renderSeer(rig,scene,t,{...options,deck:false,motionTime:Math.max(0,ms-3400)});t-=duration;}
}
