import {turnHead} from './profile.mjs';
import {renderDrago as renderV2,poseRig,bodyPose,DRAGO_CLIPS as V2_CLIPS} from '../v2/character.mjs';
import {renderSvgRig} from '../../../factory/svg-rig.mjs';
import {flattenPath} from '../../stage3/svg-coverage.js';
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const envelope=(t,a,b,c,d)=>ease((t-a)/(b-a))*(1-ease((t-c)/(d-c)));
export const FIRE_DURATION=6800;
export const DRAGO_CLIPS=Object.freeze([...V2_CLIPS,{id:'fire',title:'Scoped Inferno',duration:FIRE_DURATION,power:true}]);
export const STORY=[['attach',3800],['idle',1400],['fire',FIRE_DURATION],['idle',2400]];
export const STORY_DURATION=STORY.reduce((n,b)=>n+b[1],0);
const path=(id,d,rgb,stroke=0)=>({id,group:'fire-effect',polygons:flattenPath(d),rgb,stroke,erase:rgb.every((v,i)=>v===[8,13,25][i])});
const point=([x,y])=>`${x.toFixed(3)} ${y.toFixed(3)}`;
export function fireRig(rig,ms,options={}){
 const t=options.still?3000:ms;
 const aim=envelope(t,0,900,5600,FIRE_DURATION),blast=envelope(t,1200,1700,4300,4800),embers=envelope(t,4400,4700,5200,5600);
 const pose={...bodyPose(0),glare:aim>.2,grip:aim,shield:.25*aim,nod:2*aim,gaze:.5*aim,turn:.018*aim,wing:.012*aim,far:0};
 const posed=poseRig(rig,pose);
 // Lower the right sail so the line of fire clears its claw and membrane.
 let paths=posed.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>p.group==='wings'&&x>400?[x,y+28*aim*ease((300-y)/160)]:[x,y]))}));
 const turn=ease(Math.max(0,Math.min(1,(t-180)/720)))*(1-ease((t-5600)/1200));
 paths=turnHead(paths,turn);
 const mouth=[419+(502-419)*turn,169+(124-169)*turn],target=[650,57],dx=target[0]-mouth[0],dy=target[1]-mouth[1],length=Math.hypot(dx,dy),normal=[-dy/length,dx/length];
 if(aim>.02){
  // A visible target box describes the animation's scope; it is not an approval badge.
  const c=blast>.1?[255,116,56]:[210,148,92];
  paths.push(path('scope-brackets','M 634 24 L 619 24 L 619 39 M 665 24 L 681 24 L 681 39 M 619 75 L 619 91 L 635 91 M 665 91 L 681 91 L 681 75',c,5));
  paths.push(path('scope-target','M 650 44 L 663 57 L 650 70 L 637 57 Z',[255,185,94],3));
 }
 if(blast>.01){
  const reach=ease((t-1200)/500),tip=[mouth[0]+dx*reach,mouth[1]+dy*reach];
  const flame=(id,width,rgb,phase)=>{
   const sides=[[],[]];
   for(let i=0;i<=24;i++){
    const u=i/24,x=mouth[0]+(tip[0]-mouth[0])*u,y=mouth[1]+(tip[1]-mouth[1])*u;
    const rip=.70+.30*Math.sin(u*33-t*.025+phase),w=(2+width*Math.sin(Math.PI*u*.76))*blast*rip;
    for(let side=0;side<2;side++){const s=side?1:-1;sides[side].push([x+normal[0]*w*s,y+normal[1]*w*s]);}
   }
   paths.push(path(id,'M '+[...sides[0],...sides[1].reverse()].map(point).join(' L ')+' Z',rgb));
  };
  flame('fire-outer',20,[235,48,30],0);flame('fire-orange',13,[255,116,30],.5);flame('fire-gold',7,[255,211,70],1);flame('fire-core',2.5,[255,249,215],1.4);
  if(reach>.95){
   // Impact burst remains wholly within the target's fixed box.
   const ring=[];for(let j=0;j<20;j++){const a=j*Math.PI/10,r=(j%2?9:19+4*Math.sin(t*.03+j))*blast;ring.push([650+Math.cos(a)*r,57+Math.sin(a)*r]);}
   paths.push(path('fire-impact','M '+ring.map(point).join(' L ')+' Z',[255,176,45]));
   paths.push(path('fire-impact-core','M 650 48 L 658 57 L 650 66 L 642 57 Z',[255,249,215]));
  }
 }
 if(embers>.01)for(let i=0;i<7;i++){
  const age=clamp((t-4400)/1200),x=632+i*5,y=45+((i*13)%22)+age*10;
  paths.push(path('fire-ember-'+i,`M ${x} ${y} L ${x+2} ${y} L ${x+2} ${y+3} L ${x} ${y+3} Z`,[255,Math.round(110+80*embers),35]));
 }
 const byId=new Map(paths.map(p=>[p.id,p]));
 return {rig:{...posed,paths,eyes:posed.eyes.filter(e=>turn<.95||e.name!=='far').map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)}))},pose,phase:t<1200?'Aim':t<4800?'Directed fire':t<5600?'Embers':'Settle',blast,aim,mouth,target};
}
export function renderDrago(rig,scene='idle',ms=0,options={}){
 if(scene!=='fire')return renderV2(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&ms>=FIRE_DURATION)return renderV2(rig,'idle',ms-FIRE_DURATION,options);
 const f=fireRig(rig,ms,options),r=renderSvgRig(f.rig,options);
 return {...r,scene,clip:'Scoped Inferno',caption:`${f.phase} · visual rehearsal`,pose:f.pose,phase:f.phase,blast:f.blast,mouth:f.mouth,target:f.target,staticStudy:false};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 let t=options.still?0:Math.min(ms,STORY_DURATION-1);
 for(const [scene,duration]of STORY){if(t<duration)return renderDrago(rig,scene,t,{...options,deck:false,motionTime:Math.max(0,ms-3800)});t-=duration;}
}
