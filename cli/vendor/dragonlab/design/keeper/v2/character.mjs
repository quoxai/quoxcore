import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
export const KEEPER_CLIPS=Object.freeze([{id:'idle',title:'Guard the precious things',duration:10000},{id:'attach',title:'A cautious welcome',duration:3000},{id:'rewind',title:'Recover what was lost',duration:10000},{id:'seal',title:'Lock it safely away',duration:8000},{id:'mine',title:'You may look. Only look.',duration:8000}]);
export const STORY_DURATION=29000;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
export function poseRig(rig,scene,ms,{deck=false}={}){
 const d=KEEPER_CLIPS.find(c=>c.id===scene).duration;
 if(scene!=='idle'&&ms>=d)return poseRig(rig,'idle',ms-d,{deck});
 const t=ms%d,env=ease(t/1200)*(1-ease((t-d+1800)/1800));
 const hug=scene==='mine'?ease((t-900)/1500)*(1-ease((t-5700)/2300)):0;
 const dx=-5*hug,dy=scene==='attach'?5*pulse(t,0,3000):scene==='seal'?4*pulse(t,4300,7000):2*hug;
 const wheel=scene==='seal'?Math.PI*2*ease((t-900)/3300):scene==='rewind'?-Math.PI*2*ease((t-1700)/4500):0;
 const paths=rig.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.id==='wheel-spokes'){const a=x-511,b=y-350;return [511+a*Math.cos(wheel)-b*Math.sin(wheel),350+a*Math.sin(wheel)+b*Math.cos(wheel)];}
  if(p.group==='vault')return [x-30*hug,y-5*hug];
  if(p.group==='arms'){const w=Math.max(0,Math.min(1,(x-385)/75));return [x-30*hug*w,y-5*hug*w];}
  if(p.group==='head'||p.group==='eyes')return [x+dx-(p.id.endsWith('-pupil')?4*hug:0),y+dy];
  if(p.group==='neck'){const w=Math.max(0,Math.min(1,(290-y)/90));return [x+dx*w,y+dy*w];}
  return [x,y];
 }))}));
 // Wheel spokes share the prop translation even during the protective hug.
 const spokes=paths.find(p=>p.id==='wheel-spokes');spokes.polygons=spokes.polygons.map(poly=>poly.map(([x,y])=>[x-30*hug,y-5*hug]));
 const add=(id,c,poly,stroke=0)=>paths.push({id,group:'effect',rgb:c,polygons:[poly],stroke,erase:false});
 if(scene==='rewind'){
  const appear=ease((t-400)/800),gather=ease((t-2200)/3000),store=ease((t-6500)/1600),fade=1-ease((t-7700)/700);
  const origins=[[510,165],[598,190],[625,252],[534,245]],ends=[[557,211],[573,211],[573,227],[557,227]];
  if(appear*fade>.001)for(let i=0;i<4;i++){
   const [sx,sy]=origins[i],[ex,ey]=ends[i];
   const x=(sx+(ex-sx)*gather)*(1-store)+511*store,y=(sy+(ey-sy)*gather)* (1-store)+350*store;
   const r=7*appear*fade;
   add('fragment-'+i,[122,240,193],[[x-r,y-r],[x+r,y-r],[x+r,y+r],[x-r,y+r]]);
  }
  if(gather>.999&&store<1){
   const x=565*(1-store)+511*store,y=219*(1-store)+350*store,r=24*(1-store);
   add('restored-frame',[218,255,222],[[x-r,y-r],[x+r,y-r],[x+r,y+r],[x-r,y+r],[x-r,y-r]],3*(1-store));
  }
  if(deck&&t>1300&&t<6500){
   const e=pulse(t,1300,6500),r=37+8*e;
   add('rewind-arc',[78,171,151],Array.from({length:25},(_,i)=>{const a=-i/24*Math.PI*1.6;return [565+r*Math.cos(a),219+r*Math.sin(a)];}),3*e);
  }
 }
 if(scene==='seal'&&t>4200&&t<6800){const e=pulse(t,4200,6800);add('seal-glint',[185,255,214],[[511-9*e,350],[511,350-12*e],[511+9*e,350],[511,350+12*e]]);}
 const map=new Map(paths.map(p=>[p.id,p]));
 return {...rig,bounds:{...rig.bounds,right:640},paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
export function renderKeeper(rig,scene='idle',ms=0,options={}){
 const c=KEEPER_CLIPS.find(c=>c.id===scene);if(!c)return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&scene!=='idle'&&ms>=c.duration)return renderKeeper(rig,'idle',ms-c.duration,options);
 const t=options.still?({idle:0,attach:1400,rewind:5500,seal:5000,mine:3500}[scene]):ms;
 const caption={idle:'Nothing precious gets lost.',attach:'You can look. Carefully.',rewind:t<2200?'Lost pieces. Still recoverable.':t<6500?'Rewind · put the pieces back together.':'Recovered. Back into safe keeping.',seal:'One turn. Safely tucked away.',mine:'Mine. You were only looking, right?'}[scene];
 return {...renderSvgRig(poseRig(rig,scene,t,options),options),scene,clip:scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderKeeper(rig,'mine',3500,options);
 return ms<3000?renderKeeper(rig,'attach',ms,options):ms<13000?renderKeeper(rig,'rewind',ms-3000,options):ms<21000?renderKeeper(rig,'seal',ms-13000,options):renderKeeper(rig,'mine',ms-21000,options);
}
