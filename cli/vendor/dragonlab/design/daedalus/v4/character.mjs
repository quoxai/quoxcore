import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as originalPose,renderDaedalus as originalRender,DAEDALUS_CLIPS as clips} from '../v2/character.mjs';
export const DAEDALUS_CLIPS=Object.freeze([...clips,{id:'repair',title:'Isolate. Replace. Resume.',duration:12000}]);
export const STORY_DURATION=15200;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
export function poseRig(rig,ms){
 if(ms>=12000)return originalPose(rig,'idle',ms-12000);
 const t=ms;
 if(t>=10000)return originalPose(rig,'starforge',8000+t-10000);
 const base=originalPose(rig,'starforge',3200);
 const out=ease((t-2000)/1800),insert=ease((t-4400)/1800);
 const paths=base.paths.filter(p=>p.group!=='effect').map(p=>({...p}));
 const slot=paths.find(p=>p.id==='component-right');
 const originalPolygons=slot.polygons;
 if(t>=1500){
  slot.id='quarantined-component';slot.rgb=[230,80,60];
  slot.polygons=originalPolygons.map(poly=>poly.map(([x,y])=>[x+34*out,y-66*out]));
  if(t>=4400){
   paths.push({...slot,id:'replacement-component',rgb:insert<1?[150,198,255]:[255,236,176],polygons:originalPolygons.map(poly=>poly.map(([x,y])=>[x+34*(1-insert),y+27*(1-insert)]))});
  }
  if(t>=9000){slot.rgb=slot.rgb.map(c=>Math.round(c*(1-ease((t-9000)/1000))));}
 }
 const guide=t>=2000&&t<6500?Math.sin(Math.PI*(t-2000)/4500)**2:0;
 for(const p of paths)if(p.group==='arms')p.polygons=p.polygons.map(poly=>poly.map(([x,y])=>{const w=Math.max(0,Math.min(1,(x-350)/110));return [x+10*guide*w,y-10*guide*w];}));
 const add=(id,rgb,polygons,stroke)=>paths.push({id,group:'effect',erase:false,rgb,polygons,stroke});
 // The deployment wave holds at the failed lower section until replacement seats.
 const y=t<1500?292+68*ease(t/1500):t<6500?360:360+28*ease((t-6500)/1800);
 if(t<8500)add('deployment-wave',t>=1500&&t<6500?[255,172,66]:[255,246,207],[[[577,y],[638,y]]],4);
 add('assembly-links',[220,195,139],[[[592,351],[592,344],[607,344]],...(t>=2000&&t<6200?[]:[[[607,344],[622,344],[622,351]]])],4);
 if(t>=1500&&t<9000){const x=622+34*out,cy=369-66*out;add('fault-cross',[255,100,70],[[[x-5,cy-5],[x+5,cy+5]],[[x+5,cy-5],[x-5,cy+5]]],3);}
 if(t>=8500){const r=5+6*Math.sin(Math.PI*(t-8500)/1500)**2;add('recovery-star',[255,239,180],[[[607-r,409],[607,409-r],[607+r,409],[607,409+r]]],0);}
 return {...base,paths};
}
export function renderDaedalus(rig,scene='idle',ms=0,options={}){
 if(scene!=='repair')return originalRender(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(ms>=12000&&!options.still)return originalRender(rig,'idle',ms-12000,options);
 const t=options.still?5000:ms;
 const caption=t<1500?'Deployment begins.':t<2000?'Fault found. Hold the wave.':t<4400?'Isolate the failed component.':t<6500?'Seat the replacement.':t<8500?'Resume from the held step.':t<10000?'Repair complete.':'Release and reset.';
 return {...renderSvgRig(poseRig(rig,t),options),scene,clip:scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderDaedalus(rig,'repair',5000,options);
 if(ms<3200)return renderDaedalus(rig,'starforge',ms,options);
 return renderDaedalus(rig,'repair',ms-3200,options);
}
