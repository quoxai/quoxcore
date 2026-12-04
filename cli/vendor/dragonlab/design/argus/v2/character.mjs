import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
export const ARGUS_CLIPS=Object.freeze([{id:'idle',title:'Quiet watch',duration:12000},{id:'attach',title:'Acknowledge',duration:3000},{id:'sweep',title:'Sweep the fleet',duration:10000},{id:'triage',title:'Focus the alert',duration:10000},{id:'inspect',title:'Inspect the change',duration:12000}]);
export const STORY_DURATION=35000;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
const sensors=['left-0','left-1','left-2','right-2','right-1','right-0'];
const xy=[[179,173],[157,236],[242,276],[514,276],[603,234],[574,170]];
export function poseRig(rig,scene,ms,{deck=false}={}){
 const duration=ARGUS_CLIPS.find(c=>c.id===scene).duration;
 if(scene!=='idle'&&ms>=duration)return poseRig(rig,'idle',ms-duration,{deck});
 const t=ms%duration,env=ease(t/1800)*(1-ease((t-duration+2200)/2200));
 const focus=['triage','inspect'].includes(scene)?env:0;
 const dx=7*focus+(scene==='sweep'?4*Math.sin(t/10000*Math.PI*2)*env:0),dy=scene==='attach'?5*pulse(t,0,3000):3*focus;
 const paths=rig.paths.map(p=>({...p,rgb:p.rgb&&[...p.rgb],polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes')return [x+dx,y+dy];
  if(p.group==='neck'){const w=Math.max(0,Math.min(1,(280-y)/80));return [x+dx*w,y+dy*w];}
  return [x,y];
 }))}));
 for(let i=0;i<sensors.length;i++){
  const [side,n]=sensors[i].split('-'),p=paths.find(p=>p.id===side+'-sensor-glow-'+n);
  let light=scene==='sweep'?pulse(t,600+i*1100,2600+i*1100):scene==='attach'?pulse(t,700+i*120,2500+i*50):scene==='idle'?pulse(t,1200+i*1400,2400+i*1400)*.45:focus*(i>=3?1:.15);
  p.rgb=[Math.round(65+93*light),Math.round(130+114*light),Math.round(153+86*light)];
 }
 const add=(id,c,poly,stroke=3)=>paths.push({id,group:'effect',rgb:c,polygons:[poly],stroke:stroke*env,erase:false});
 if(scene==='sweep'&&deck){
  for(let i=0;i<6;i++){
   const v=pulse(t,600+i*1100,2600+i*1100);if(v<.02)continue;
   const [x,y]=xy[i],r=24+14*v;
   add('scan-'+i,[77,Math.round(150+90*v),225],Array.from({length:20},(_,j)=>{const a=-Math.PI*.8+Math.PI*1.6*j/19;return [x+r*Math.cos(a),y+r*.65*Math.sin(a)];}),2);
  }
 }
 if(scene==='triage'&&env>0){
  const select=ease((t-3000)/2000),fade=1-select;
  for(let i=0;i<3;i++){
   const x=546+i*47,y=371-(i===1?17*select:0),r=(i===1?10:8*(.3+.7*fade))*env;
   add('alert-'+i,i===1?[255,185,68]:[Math.round(70*fade+20),Math.round(160*fade+35),Math.round(180*fade+40)],[[x-r,y],[x,y-r],[x+r,y],[x,y+r],[x-r,y]],3);
  }
  if(select>0){const x=593,y=354,r=20*select*env;add('focus-bracket',[255,203,103],[[x-r,y-10],[x-r,y+12],[x+r,y+12],[x+r,y-10]],3);}
 }
 if(scene==='inspect'&&env>0){
  const open=ease((t-600)/2000)*(1-ease((t-9800)/2200)),reveal=ease((t-3500)/1700),width=48*open;
  for(let i=0;i<2;i++){
   const x=534+i*71;
   add('file-'+i,[91,185,203],[[x,337],[x+width,337],[x+width,407],[x,407],[x,337]],3);
   for(let j=0;j<3;j++)add('line-'+i+'-'+j,i===1&&j===1&&reveal>0?[255,185,68]:[111,191,204],[[x+8*open,352+j*18],[x+(j===1&&i===1?38:31)*open,352+j*18]],i===1&&j===1?5:3);
  }
  if(reveal>0&&deck)add('changed-link',[255,185,68],[[582,370],[605,370]],3);
 }
 if(scene==='inspect')for(const p of paths)if(p.group==='effect')p.polygons=p.polygons.map(poly=>poly.map(([x,y])=>[x,372+(y-372)*env]));
 const map=new Map(paths.map(p=>[p.id,p]));
 return {...rig,paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
export function renderArgus(rig,scene='idle',ms=0,options={}){
 const c=ARGUS_CLIPS.find(c=>c.id===scene);if(!c)return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&scene!=='idle'&&ms>=c.duration)return renderArgus(rig,'idle',ms-c.duration,options);
 const t=options.still?({idle:0,attach:1400,sweep:4000,triage:6000,inspect:6500}[scene]):ms;
 const caption={idle:'Watching quietly.',attach:'Argus acknowledges you.',sweep:'Sweep · six watchful sensors.',triage:t<3000?'Triage · three incoming signals.':'Triage · focus the amber alert.',inspect:t<3500?'Inspect · unfold both file traces.':'Inspect · highlight the changed line.'}[scene];
 return {...renderSvgRig(poseRig(rig,scene,t,options),options),scene,clip:scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderArgus(rig,'inspect',6500,options);
 if(ms<3000)return renderArgus(rig,'attach',ms,options);
 if(ms<13000)return renderArgus(rig,'sweep',ms-3000,options);
 if(ms<23000)return renderArgus(rig,'triage',ms-13000,options);
 if(ms<35000)return renderArgus(rig,'inspect',ms-23000,options);
 return renderArgus(rig,'idle',ms-35000,options);
}
