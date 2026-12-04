import {renderSvgRig} from '../../../factory/svg-rig.mjs';
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
export const HYPERION_CLIPS=Object.freeze([
 {id:'idle',title:'Steady Company',duration:12000},
 {id:'attach',title:'At Your Service',duration:3400},
 {id:'curious',title:'Let Me Look',duration:2600},
 {id:'focus',title:'Careful Work',duration:2800},
 {id:'concerned',title:'Something Needs Care',duration:2600},
 {id:'proud',title:'A Job Well Done',duration:2600},
 {id:'standby',title:'Keeping Watch',duration:3000},
 {id:'cluster',title:'Cluster Forge',duration:4800,power:true},
]);
export const STORY=[['attach',3400],['idle',1800],['curious',2200],['focus',2200],['cluster',4800],['proud',2200],['concerned',2200],['standby',2200],['idle',3000]];
export const STORY_DURATION=STORY.reduce((n,b)=>n+b[1],0);
const captions={idle:'Steady company.',attach:'I am here.',curious:'Let me take a closer look.',focus:'One careful step at a time.',concerned:'This needs attention.',proud:'A satisfying result · expression demo',standby:'Keeping watch.',cluster:'Cluster Forge · visual demonstration'};
export function bodyPose(ms){const t=ms%12000;return {wing:.018*pulse(t,2200,5400),far:.012*pulse(t,2600,5800),tail:.65*pulse(t,5500,9500),nod:2*pulse(t,800,3700),turn:.012*pulse(t,800,3700)};}
function performance(scene,t){
 const base={gx:0,open:t%6000>4500&&t%6000<4680?.18:1};
 switch(scene){
 case 'curious':return {gx:-.65*ease(t/700),open:1.12};
 case 'focus':return {gx:.6,open:.65};
 case 'concerned':return {gx:.45*Math.sin(t/600),open:.85};
 case 'proud':return {gx:0,open:1.15};
 case 'standby':return {gx:0,open:.8};
 default:return base;
 }
}
const rot=(x,y,cx,cy,a)=>[cx+(x-cx)*Math.cos(a)-(y-cy)*Math.sin(a),cy+(x-cx)*Math.sin(a)+(y-cy)*Math.cos(a)];
export function poseRig(rig,pose,face){
 const paths=rig.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.id.endsWith('-eye-white')||p.id.endsWith('-pupil')){
   const cy=p.id.startsWith('far-')?141:145;y=cy+(y-cy)*face.open;
   if(p.id.endsWith('-pupil'))x+=face.gx*5;
  }
  if(p.group==='near-wing')return rot(x,y,420,293,pose.wing);
  if(p.group==='far-wing')return rot(x,y,294,294,-pose.far);
  if(p.group==='tail'){const w=ease((x-490)/210);return [x-4*pose.tail*w,y-5*pose.tail*w];}
  if(p.group==='head'||p.group==='eyes'){
   const w=p.id==='neck'||p.id==='throat'?ease((275-y)/85):1;
   const [rx,ry]=rot(x,y,330,255,pose.turn*w);return [rx,ry+pose.nod*w];
  }
  return [x,y];
 }))}));
 const byId=new Map(paths.map(p=>[p.id,p]));
 return {...rig,paths,eyes:rig.eyes.map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)}))};
}
function cluster(frame,t,mono){
 // Ordered points in the empty gap above the right shoulder, never over ink.
 const rows=frame.length,cols=frame[0].length;
 const nodes=[[.51,.22],[.57,.12],[.64,.22]],progress=ease(t/3300),fade=1-ease((t-3900)/900);let count=0;
 const put=(x,y,bright=false)=>{x=Math.round(x*cols);y=Math.round(y*rows);if(x<1||x>=cols-1||y<1||y>=rows-1||frame[y][x].ch!==' '||fade<.05)return;frame[y][x]={ch:bright?'⠿':'⠂',bg:null,rgb:mono?null:(bright?[246,247,255]:[104,211,229]).map(v=>Math.round(v*fade))};count++;};
 for(let i=0;i<3;i++)if(progress>(i+1)/8)put(...nodes[i],true);
 for(let e=0;e<3;e++){const a=nodes[e],b=nodes[(e+1)%3];for(let j=1;j<8;j++)if(progress>.45+(e+j/8)*.16)put(a[0]+(b[0]-a[0])*j/8,a[1]+(b[1]-a[1])*j/8);}
 return count;
}
export function renderHyperion(rig,scene='idle',ms=0,options={}){
 const clip=HYPERION_CLIPS.find(c=>c.id===scene);
 if(!clip)return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const t=options.still?(clip.power?clip.duration*.65:0):ms;
 let face=performance(scene,t),pose=bodyPose(options.motionTime??t);
 if(scene==='attach'){
  const duration=options.deck?4400:3400;
  if(t>=duration){pose=bodyPose(t-duration);face=performance('idle',t-duration);}
  else{const u=t/duration;pose={wing:.025*pulse(u,.15,.85),far:.018*pulse(u,.22,.92),tail:.55*pulse(u,.25,1),nod:4*pulse(u,.35,.9),turn:.016*pulse(u,0,.8)};face={gx:.5*pulse(u,0,.85),open:1+.1*pulse(u,.1,.85)};}
 }
 if(scene==='proud')pose={...pose,nod:pose.nod-2*pulse(t,0,2600)};
 if(options.still)pose={wing:0,far:0,tail:0,nod:0,turn:0};
 const posed=poseRig(rig,pose,face),r=renderSvgRig(posed,options);
 const effectCells=clip.power?cluster(r.frame,t,options.mono):0;
 return {...r,scene,clip:clip.title,caption:captions[scene],pose,face,effectCells,staticStudy:false};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 let t=options.still?0:Math.min(ms,STORY_DURATION-1);
 for(const [scene,duration]of STORY){if(t<duration)return renderHyperion(rig,scene,t,{...options,deck:false,motionTime:Math.max(0,ms-3400)});t-=duration;}
}
