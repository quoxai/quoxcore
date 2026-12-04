import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
export const DAEDALUS_CLIPS=Object.freeze([{id:'idle',title:'Architect at Rest',duration:12000},{id:'attach',title:'Open the Workshop',duration:3000},{id:'starforge',title:'Starforge',duration:10000}]);
export const STORY_DURATION=15000;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
export function poseRig(rig,scene,ms){
 const t=scene==='attach'?ms:ms%(scene==='starforge'?10000:12000);
 const active=scene==='starforge',gather=active?ease((t-1000)/2200)*(1-ease((t-8000)/2000)):0;
 const gesture=active?pulse(t,300,4300):scene==='attach'?pulse(t,300,2300):.2*pulse(t,2000,6500);
 const paths=rig.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.id==='component-left')return [x+29*gather,y+5*gather];
  if(p.id==='component-right')return [x-37*gather,y-10*gather];
  if(p.group==='head'||p.group==='eyes')return [x+3*gesture,y+6*gesture];
  if(p.group==='neck'){const w=Math.max(0,Math.min(1,(290-y)/90));return [x+3*gesture*w,y+6*gesture*w];}
  if(p.group==='arms'){const w=Math.max(0,Math.min(1,(x-350)/110));return [x+12*gesture*w,y+(y<290?8:-8)*gesture*w];}
  if(p.group==='tail'){const w=Math.max(0,Math.min(1,(300-x)/210));return [x,y-5*gesture*w*w];}
  return [x,y];
 }))}));
 const stages=['assembly-top','component-left','component-right'];
 for(let i=0;i<stages.length;i++){
  const p=paths.find(p=>p.id===stages[i]);
  const lit=active?ease((t-3600-i*650)/450)*(1-ease((t-7300)/700)):0;
  p.rgb=[Math.round(p.rgb[0]+(255-p.rgb[0])*lit),Math.round(p.rgb[1]+(239-p.rgb[1])*lit),Math.round(p.rgb[2]+(180-p.rgb[2])*lit)];
  p.stroke+=2*lit;
 }
 if(active&&t>3200&&t<8000){
  const alpha=ease((t-3200)/400)*(1-ease((t-7400)/600));
  paths.push({id:'assembly-links',group:'effect',erase:false,stroke:4,rgb:[Math.round(240*alpha),Math.round(210*alpha),Math.round(140*alpha)],polygons:[[[592,351],[592,344],[607,344],[622,344],[622,351]]]});
  if(t>=3600&&t<6000){const u=(t-3600)/2400,y=292+96*u;
   paths.push({id:'deployment-wave',group:'effect',erase:false,stroke:4,rgb:[255,248,218],polygons:[[[577,y],[638,y]]]});
  }
  if(t>=6000&&t<7400){const r=4+10*pulse(t,6000,7400);paths.push({id:'completion-star',group:'effect',erase:false,stroke:0,rgb:[255,239,180],polygons:[[[607-r,402],[604,399],[607,402-r],[610,399],[607+r,402],[610,405],[607,402+r],[604,405]]]});}
 }
 const map=new Map(paths.map(p=>[p.id,p]));return {...rig,paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
export function renderDaedalus(rig,scene='idle',ms=0,options={}){
 if(!DAEDALUS_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(scene==='attach'&&ms>=3000&&!options.still)return renderDaedalus(rig,'idle',ms-3000,options);
 const t=options.still?({idle:4000,attach:1400,starforge:4800}[scene]):ms;
 const q=t%10000;
 const caption=scene==='starforge'?(q<3200?'Draw the pieces together.':q<6000?'Lock the structure. Sweep the light.':q<8000?'Starforge complete.':'Release and reset.'):scene==='attach'?'The workshop opens.':'Imagine. Assemble. Deploy.';
 return {...renderSvgRig(poseRig(rig,scene,t),options),clip:scene,scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderDaedalus(rig,'starforge',4800,options);
 return ms<3000?renderDaedalus(rig,'attach',ms,options):ms<13000?renderDaedalus(rig,'starforge',ms-3000,options):renderDaedalus(rig,'idle',ms-13000,options);
}
