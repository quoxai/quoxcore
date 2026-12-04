import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
export const JANUS_CLIPS=Object.freeze([{id:'idle',title:'Watch both sides',duration:12000},{id:'attach',title:'Two guardians acknowledge',duration:3000},{id:'threshold',title:'Open the threshold',duration:12000}]);
export const STORY_DURATION=15000;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
export function poseRig(rig,scene,ms,{deck=false}={}){
 if(scene==='threshold'&&ms>=12000)return poseRig(rig,'idle',ms-12000,{deck});
 if(scene==='attach'&&ms>=3000)return poseRig(rig,'idle',ms-3000,{deck});
 const t=ms%12000,active=scene==='threshold';
 const left=active?pulse(t,0,11500):scene==='attach'?pulse(t,0,2300):pulse(t,1000,5000);
 const right=active?pulse(t,700,11500):scene==='attach'?pulse(t,600,3000):pulse(t,6500,10500);
 const opening=active?ease((t-3000)/2200)*(1-ease((t-8500)/2500)):0;
 const move=(x,y,side,w=1)=>{const v=side==='left'?left:right,dir=side==='left'?1:-1;return [x+dir*(active?8:-3)*v*w,y+(active?6:3)*v*w];};
 const paths=rig.paths.filter(p=>p.group!=='threshold').map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='left-head'||p.group==='right-head')return move(x,y,p.group.split('-')[0]);
  if(p.group==='eyes')return move(x,y,p.id.split('-')[0]);
  if(p.group==='necks')return move(x,y,x<375?'left':'right',Math.max(0,Math.min(1,(280-y)/85)));
  if(p.group==='arms'){const w=Math.max(0,Math.min(1,(y-285)/45));return [x+(x<375?-1:1)*30*opening*w,y];}
  return [x,y];
 }))}));
 const add=(id,rgb,polygons,stroke=3,erase=false)=>paths.push({id,group:'effect',rgb,polygons,stroke,erase});
 const half=6+40*opening,top=294-14*opening,bottom=375+14*opening;
 add('gateway-void',[8,13,25],[[[375-half,top],[375+half,top],[375+half,bottom],[375-half,bottom]]],0,true);
 add('cyan-jamb',[111,233,235],[[[375-half,top],[375-half,bottom]]],4);
 add('amber-jamb',[246,188,106],[[[375+half,top],[375+half,bottom]]],4);
 if(opening>.01){
  add('gate-lintel',[147,191,209],[[[375-half,top],[375,top-8*opening],[375+half,top]],[[375-half,bottom],[375,bottom+8*opening],[375+half,bottom]]],3);
  if(deck)for(let i=1;i<=3;i++){
   const inset=i*7*opening,h=half-inset;
   add('passage-depth-'+i,[32+i*11,71+i*9,95+i*11],[[[375-h,top+inset],[375+h,top+inset],[375+h,bottom-inset],[375-h,bottom-inset],[375-h,top+inset]]],2);
  }
 }
 if(active&&t>800&&t<8300){
  const approach=ease((t-800)/1400),transit=ease((t-5500)/2200);
  const x=t<5500?275+40*approach:315+120*transit;
  const size=5*ease((t-800)/300)*(1-ease((t-7800)/500));
  const c=t<5500?[243,194,109]:[195,255,245];
  add('traveller',c,[[[x-size,335],[x,335-size],[x+size,335],[x,335+size]]],0);
 }
 const map=new Map(paths.map(p=>[p.id,p]));
 return {...rig,paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
export function renderJanus(rig,scene='idle',ms=0,options={}){
 if(!JANUS_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&scene==='threshold'&&ms>=12000)return renderJanus(rig,'idle',ms-12000,options);
 if(!options.still&&scene==='attach'&&ms>=3000)return renderJanus(rig,'idle',ms-3000,options);
 const t=options.still?({idle:0,attach:1500,threshold:6500}[scene]):ms;
 const caption=scene==='threshold'?(t<2200?'An arrival at the gate.':t<3000?'Wait at the threshold.':t<5500?'Both guardians attend. Open the way.':t<8300?'Pass through the gateway.':'Close the passage. Resume watch.'):scene==='attach'?'Both sides acknowledged.':'One watches each side.';
 return {...renderSvgRig(poseRig(rig,scene,t,options),options),scene,clip:scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderJanus(rig,'threshold',6500,options);
 return ms<3000?renderJanus(rig,'attach',ms,options):renderJanus(rig,'threshold',ms-3000,options);
}
