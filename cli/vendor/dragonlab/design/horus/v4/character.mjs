import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as priorPose,renderHorus as priorRender,HORUS_CLIPS as priorClips} from '../v3/character.mjs';
export const STORY_DURATION=18000;
export const HORUS_CLIPS=Object.freeze([...priorClips,{id:'hero',title:'The All-Seeing Eye',duration:STORY_DURATION}]);
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const rot=(x,y,cx,cy,a)=>[cx+(x-cx)*Math.cos(a)-(y-cy)*Math.sin(a),cy+(x-cx)*Math.sin(a)+(y-cy)*Math.cos(a)];
const camera=r=>({...r,bounds:{left:40,top:-125,right:790,bottom:500}});
export function poseRig(rig,scene,ms){
 if(scene!=='hero')return camera(priorPose(rig,scene,ms));
 if(ms>=STORY_DURATION)return poseRig(rig,'idle',ms-STORY_DURATION);
 const t=ms,spread=ease((t-600)/2600)*(1-ease((t-14200)/3400));
 const open=ease((t-2900)/2400)*(1-ease((t-13700)/2700));
 const light=ease((t-6200)/3000)*(1-ease((t-13000)/2600));
 const idleTime=t*(1-ease((t-14200)/3800));
 const base=priorPose(rig,'idle',idleTime);
 const head=(x,y)=>rot(x,y,362,207,-.12*spread);
 const paths=base.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes')return head(x,y);
  if(p.group==='neck'){const w=clamp((250-y)/95),q=head(x,y);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-wing'){const q=rot(x,y,320,278,-.24*spread);return [320+(q[0]-320)*(1+.10*spread),q[1]];}
  if(p.group==='far-wing'){const q=rot(x,y,386,286,-.30*spread);return [386+(q[0]-386)*(1+.22*spread),q[1]];}
  if(p.group==='tail'){const w=clamp((304-x)/225);return [x,y-13*w*spread];}
  return [x,y];
 }))}));
 const effects=[];
 const add=(id,rgb,poly,stroke=0)=>effects.push({id,group:'hero-effect',rgb,polygons:[poly],stroke,erase:false});
 const line=(id,c,a,b,w=4)=>add(id,c,[a,b],w);
 const ring=(id,cx,cy,rx,ry,c,w=4)=>add(id,c,Array.from({length:65},(_,i)=>{const a=i/64*Math.PI*2;return[cx+rx*Math.cos(a),cy+ry*Math.sin(a)];}),w);
 if(open>.001){
  const cx=395,cy=-51,rx=190*open,ry=48*open;
  const eye=[];for(let i=0;i<=32;i++){const u=i/32;eye.push([cx-rx+2*rx*u,cy-ry*Math.sin(Math.PI*u)]);}for(let i=32;i>=0;i--){const u=i/32;eye.push([cx-rx+2*rx*u,cy+ry*Math.sin(Math.PI*u)]);}
  add('great-eye',[255,211,107],eye,7);
  const look=23*Math.sin((t-5200)/1600)*open;
  ring('great-iris',cx+look,cy,25*open,36*open,[87,216,220],6);
  ring('great-pupil',cx+look,cy,9*open,22*open,[255,249,218],0);
  // Egyptian-style sweep and descending tear are clear of the ivory horns.
  add('eye-sweep',[216,169,65],[[cx+rx,cy],[cx+rx+35*open,cy-18*open],[cx+rx+18*open,cy+10*open]],5);
  add('eye-tear',[216,169,65],[[cx+70*open,cy+43*open],[cx+78*open,cy+82*open],[cx+60*open,cy+94*open]],5);
  for(let i=0;i<5;i++){
   const x=570+i*39,y=391+(i%2)*36,h=(42+(i%3)*22)*open;
   const lit=clamp(light*5-i),c=lit>.2?[Math.round(65+181*lit),Math.round(125+83*lit),Math.round(152-53*lit)]:[44,88,117];
   add('city'+i,c,[[x,y],[x,y-h],[x+13,y-h-6],[x+26,y-h],[x+26,y],[x+13,y+7],[x,y]],4);
   line('city-spine'+i,c,[x+13,y-h-6],[x+13,y+7],3);
   if(lit>.1){
    const a=[cx+look+16,cy+36],b=[x+13,y-h-12];
    // A travelling spark conveys inspection without a solid beam across the face.
    const u=((t-6200)/1700-i*.16)%1;
    if(u>=0){const px=a[0]+(b[0]-a[0])*u,py=a[1]+(b[1]-a[1])*u;ring('light-spark'+i,px,py,3,5,[115,219,216],0);}
    ring('city-halo'+i,x+13,y+8,20,7,[214,174,75],3);
   }
  }
  line('city-ground',[52,111,130],[557,460],[766,460],3);
  if(light>.98){
   ring('witness-disc',665,266,24,24,[248,203,91],4);
   add('witness-check',[255,248,211],[[652,266],[661,277],[680,253]],5);
  }
 }
 const byId=new Map(paths.map(p=>[p.id,p]));
 return camera({...base,paths:[...effects,...paths],eyes:rig.eyes.map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)}))});
}
export function renderHorus(rig,scene='idle',ms=0,options={}){
 if(!HORUS_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(scene==='hero'&&!options.still&&ms>=STORY_DURATION)return renderHorus(rig,'idle',ms-STORY_DURATION,options);
 const t=options.still?(scene==='hero'?10500:scene==='witness'?17000:0):ms;
 const caption=scene==='hero'?(t<2900?'Rise. Open the wings.':t<6200?'The All-Seeing Eye awakens.':t<10000?'Let nothing remain unseen.':t<13700?'The whole scene. Witnessed.':'The eye closes. The watch remains.'):priorRender(rig,scene,t,options).caption;
 return {...renderSvgRig(poseRig(rig,scene,t),options),scene,clip:scene,caption};
}
export const renderStory=(rig,ms,options={})=>renderHorus(rig,'hero',ms,options);
