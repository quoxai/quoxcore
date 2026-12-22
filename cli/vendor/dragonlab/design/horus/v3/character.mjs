import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
export const STORY_DURATION=22000;
export const HORUS_CLIPS=Object.freeze([{id:'idle',title:'Watchful stillness',duration:10000},{id:'witness',title:'Observe · Inspect · Witness',duration:STORY_DURATION}]);
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<a||t>b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
const rot=(x,y,cx,cy,a)=>[cx+(x-cx)*Math.cos(a)-(y-cy)*Math.sin(a),cy+(x-cx)*Math.sin(a)+(y-cy)*Math.cos(a)];
export function poseRig(rig,scene,ms){
 if(scene==='witness'&&ms>=STORY_DURATION)return poseRig(rig,'idle',ms-STORY_DURATION);
 const active=scene==='witness',t=ms,quiet=Math.sin(t/10000*Math.PI*2);
 const env=active?ease(t/1200)*(1-ease((t-19500)/2500)):0;
 const tilt=active?(.11*pulse(t,600,2600)-.09*pulse(t,2800,4400)+.07*pulse(t,10500,13000)):.014*quiet;
 const inspect=active?ease((t-4500)/1200)*(1-ease((t-19000)/2000)):0;
 const seal=active?ease((t-14500)/1800)*(1-ease((t-19000)/2000)):0;
 const head=(x,y)=>rot(x,y,362,207,tilt);
 const paths=rig.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){const q=head(x,y);if(p.id.endsWith('pupil'))q[0]+=active?2*env-4*pulse(t,16500,19500):quiet;return q;}
  if(p.group==='neck'){const w=clamp((250-y)/95),q=head(x,y);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-wing')return rot(x,y,320,278,.018*quiet+.10*seal);
  if(p.group==='far-wing')return rot(x,y,386,286,-.015*quiet-.08*seal);
  if(p.group==='tail'){const w=clamp((304-x)/225);return [x+4*w*quiet,y-7*w*quiet-6*w*seal];}
  return [x,y];
 }))}));
 const add=(id,rgb,poly,stroke=0,erase=false)=>paths.push({id,group:'vision',rgb,polygons:[poly],stroke,erase});
 const line=(id,rgb,a,b,w=4)=>add(id,rgb,[a,b],w);
 const ellipse=(id,cx,cy,rx,ry,rgb,w=0)=>add(id,rgb,Array.from({length:49},(_,i)=>{const a=i/48*Math.PI*2;return [cx+rx*Math.cos(a),cy+ry*Math.sin(a)];}),w);
 if(inspect>.001){
  // A distinct projected eye above a small spatial model, clear of beak and wings.
  const cx=660,cy=151,rx=88*inspect,ry=35*inspect;
  const eye=[];for(let i=0;i<=20;i++){const u=i/20;eye.push([cx-rx+2*rx*u,cy-ry*Math.sin(Math.PI*u)]);}for(let i=20;i>=0;i--){const u=i/20;eye.push([cx-rx+2*rx*u,cy+ry*Math.sin(Math.PI*u)]);}
  add('projected-eye',[238,193,78],eye,5);
  const scan=t<13000?Math.sin((t-5700)/1800)*30:15;
  ellipse('vision-iris',cx+scan*inspect,cy,12*inspect,22*inspect,[98,224,224],4);
  ellipse('vision-pupil',cx+scan*inspect,cy,4*inspect,11*inspect,[255,246,190]);
  // Ground plane and three differently sized towers.
  const rise=ease((t-6000)/1400)*inspect;
  if(rise>.001){
   add('spatial-plane',[54,115,133],[[571,365],[684,338],[759,377],[642,414],[571,365]],3);
   const blocks=[[595,359,39],[649,371,63],[706,374,47]];
   blocks.forEach(([x,y,h],i)=>{
    h*=rise;const colour=i===1&&t>11000?[240,135,53]:[64,159,182];
    add('tower'+i,colour,[[x,y],[x,y-h],[x+17,y-h-7],[x+34,y-h+3],[x+34,y+3],[x+17,y+10],[x,y]],4);
    line('tower-ridge'+i,colour,[x+17,y-h-7],[x+17,y+10],3);
    line('tower-roof'+i,colour,[x,y-h],[x+17,y-h+3],3);
   });
   if(t>7500&&t<14300){
    const target=t<11000?595+111*clamp((t-7500)/3500):666;
    line('scan-ray',[68,138,154],[cx+scan,cy+27],[target,310],2);
    ellipse('scan-foot',target,379,19,8,[82,194,205],3);
   }
   if(seal>.001){
    const count=Math.max(2,Math.floor(48*seal));
    add('evidence-ring',[255,211,99],Array.from({length:count+1},(_,i)=>{const a=-Math.PI/2+i/48*Math.PI*2;return [666+40*Math.cos(a),342+47*Math.sin(a)];}),5);
    if(seal>.95){
     add('witness-seal',[241,196,78],[[666,390],[682,399],[682,417],[666,426],[650,417],[650,399],[666,390]],4);
     add('seal-check',[255,250,220],[[657,406],[664,414],[676,399]],4);
    }
   }
  }
 }
 const map=new Map(paths.map(p=>[p.id,p]));
 return {...rig,bounds:{left:55,top:15,right:785,bottom:465},paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
export function renderHorus(rig,scene='idle',ms=0,options={}){
 if(!HORUS_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&scene==='witness'&&ms>=STORY_DURATION)return renderHorus(rig,'idle',ms-STORY_DURATION,options);
 const t=options.still?(scene==='witness'?17000:0):ms;
 const caption=scene==='idle'?'Nothing passes unseen.':t<4500?'Something deserves a closer look.':t<7500?'Bring the scene into view.':t<11000?'Observe the whole.':t<14500?'There. One thing has changed.':t<19000?'Seen. Examined. Witnessed.':'Return to watch.';
 return {...renderSvgRig(poseRig(rig,scene,t),options),scene,clip:scene,caption};
}
export const renderStory=(rig,ms,options={})=>renderHorus(rig,'witness',ms,options);
