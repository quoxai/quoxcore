import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate,ease} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('./arbiter-master.svg',import.meta.url),'utf8'));
const bounds={left:80,top:8,right:620,bottom:466};
export const clips=[
 {id:'observe',duration:4800,title:'Show me the change.'},
 {id:'compare',duration:6800,title:'Old checks above; new checks below. Sketch.'},
 {id:'challenge',duration:10000,title:'Same wrong reply. Two checks. Sketch.'},
 {id:'verdict',duration:6200,title:'Name the gap. Return the evidence. Sketch.'},
 {id:'hold',duration:5400,title:'This needs a person. Rehearsal.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
const shoulder=[350,285],restElbow=[405,350],restWrist=[490,300],restGrip=[432,340],catchGrip=[535,335];
const L1=Math.hypot(55,65),L2=Math.hypot(85,-50);
const mix=(a,b,k)=>a.map((n,i)=>n+(b[i]-n)*k);
export function solveArm(grip){
 const wrist=[grip[0]-15,grip[1]+8],dx=wrist[0]-shoulder[0],dy=wrist[1]-shoulder[1],reach=Math.hypot(dx,dy);
 const cos=(L1*L1+reach*reach-L2*L2)/(2*L1*reach);
 const theta=Math.atan2(dy,dx)+Math.acos(Math.max(-1,Math.min(1,cos)));
 const elbow=[shoulder[0]+L1*Math.cos(theta),shoulder[1]+L1*Math.sin(theta)];
 return{wrist,elbow,reach,upperAngle:theta-Math.atan2(65,55),lowerAngle:Math.atan2(wrist[1]-elbow[1],wrist[0]-elbow[0])-Math.atan2(-50,85)};
}
export function reviewState(t,id,d){
 const env=pulse(t,550,700,d-1800,1100);
 let grip=restGrip,upper=null,lower=null,caught=false;
 if(id==='compare')grip=mix(restGrip,[449,303],env);
 if(id==='challenge'){
  const deploy=ease((t-3600)/1300)*(1-ease((t-7400)/1200));
  grip=mix(restGrip,catchGrip,deploy);
  const up=pulse(t,1300,400,3300,600),lo=pulse(t,4100,500,7800,700);
  if(up>.025)upper={center:[442+18*ease((t-1700)/700),240],size:14*up};
  if(lo>.025){caught=t>=6000;lower={center:caught?[...grip]:[442+93*ease((t-4200)/1800),335],size:14*lo};}
 }
 if(id==='verdict'){
  const deploy=pulse(t,650,1000,d-1800,1100);grip=mix(restGrip,catchGrip,deploy);
  if(deploy>.025){caught=true;lower={center:[...grip],size:14*deploy};}
 }
 return{grip,upper,lower,caught,gates:(id==='compare'||id==='challenge')?env:0};
}
function geometry(state){
 const paths=[];
 const add=(id,poly,rgb,erase=false)=>paths.push({id,group:'review',polygons:[poly],rgb,stroke:0,erase});
 if(state.gates>.025){
  for(const [name,cy,gap,rgb]of [['old',240,14,[176,197,207]],['new',335,38,[227,94,114]]]){
   const x=499,w=20*state.gates,top=cy-36,bottom=cy+36;
   add(name+'-top',[[x-w,top+10],[x-w*.75,top],[x+w*.8,top],[x+w,top+10],[x+w,cy-gap/2],[x-w,cy-gap/2]],rgb);
   add(name+'-bottom',[[x-w,cy+gap/2],[x+w,cy+gap/2],[x+w,bottom-9],[x+w*.75,bottom],[x-w*.85,bottom],[x-w,bottom-9]],rgb);
   add(name+'-edge',[[x-w*.8,top+8],[x-w*.55,top+4],[x-w*.55,cy-gap/2-4],[x-w*.8,cy-gap/2-4]],[248,240,218]);
  }
 }
 for(const [name,token]of [['old-token',state.upper],['new-token',state.lower]])if(token){
  const [x,y]=token.center,r=token.size;
  add(name,[[x-r,y-r],[x+r,y-r],[x+r,y+r],[x-r,y+r]],[255,55,88]);
  if(r>8)add(name+'-cut',[[x-4,y-5],[x+4,y-5],[x+4,y+5],[x-4,y+5]],[8,13,25],true);
 }
 return paths;
}
export function poseArbiter(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.65;
 const h=pulse(t,500,850,d-1600,1100),env=pulse(t,600,950,d-1500,1000);
 const catchBeat=id==='challenge'?pulse(t,5100,600,6900,1000):0;
 const angle=k*(id==='observe'?-.035*h:id==='compare'?.035*h:id==='challenge'?.04*catchBeat:id==='hold'?-.04*h:.025*h);
 const head=p=>rotate(p,303,238,angle);
 const near=k*(id==='hold'?-.65*h:id==='compare'?-.26*h:id==='verdict'?-.16*h:.08*env);
 const state=reviewState(t,id,d),arm=solveArm(state.grip);
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil'))x+=(id==='observe'?1:id==='hold'?-2:3)*h;
   if(p.id==='near-brow')y-=(id==='challenge'?5*catchBeat:id==='observe'?3*h:0);
   return head([x,y]);
  }
  if(p.group==='neck'){
   if(p.id.startsWith('collar'))return[x,y];
   const q=head([x,y]),w=clamp((285-y)/65);return[x+(q[0]-x)*w,y+(q[1]-y)*w];
  }
  if(p.group==='near-arm')return rotate([x,y],279,310,near);
  if(p.group==='far-upper')return rotate([x,y],...shoulder,arm.upperAngle);
  if(p.group==='far-forearm'){const q=rotate([x,y],...restElbow,arm.lowerAngle);return[q[0]+arm.elbow[0]-restElbow[0],q[1]+arm.elbow[1]-restElbow[1]];}
  if(p.group==='far-hand')return[x+arm.wrist[0]-restWrist[0],y+arm.wrist[1]-restWrist[1]];
  if(p.group==='near-wing')return rotate([x,y],269,310,-k*.018*env);
  if(p.group==='far-wing')return rotate([x,y],349,302,k*.015*env);
  if(p.group==='tail'){const w=clamp((280-x)/170);return[x,y+3*k*w*env*Math.sin(t/1400+w)];}
  return[x,y];
 }))}));
 const hand=paths.filter(p=>p.group==='far-hand'),under=paths.filter(p=>p.group!=='far-hand');
 return{...rebuild(master,[...under,...geometry(state),...hand],bounds),scene:id,caption:clip.title,state,arm};
}
export function renderArbiter(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseArbiter(o.still?(o.scene==='challenge'?6400:3200):ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const arbiter={id:'arbiter',label:'Arbiter',duration:STORY_DURATION,clips,render:renderArbiter};
