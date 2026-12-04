import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
export const STORY_DURATION=20000;
export const WEAVER_CLIPS=Object.freeze([{id:'idle',title:'Ready to weave',duration:8000},{id:'weave',title:'Weave · Untangle · Run',duration:STORY_DURATION}]);
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const rot=(x,y,cx,cy,a)=>[cx+(x-cx)*Math.cos(a)-(y-cy)*Math.sin(a),cy+(x-cx)*Math.sin(a)+(y-cy)*Math.cos(a)];
export function poseRig(rig,scene,ms){
 if(scene==='weave'&&ms>=STORY_DURATION)return poseRig(rig,'idle',ms-STORY_DURATION);
 const active=scene==='weave',t=ms,env=active?ease(t/1600)*(1-ease((t-17000)/3000)):0;
 const time=active?t*(1-ease((t-17000)/3000)):t,quiet=Math.sin(time/8000*Math.PI*2);
 const knot=active?ease((t-6500)/900)*(1-ease((t-10000)/2200)):0;
 const work=env*(.5+.5*Math.sin(t/700));
 const arm=(x,y,near)=>{const w=clamp((x-(near?310:366))/(near?90:70));return [x+w*8*work,y+w*(near?18*env+7*work:-22*env-9*work)];};
 const head=(x,y)=>rot(x,y,327,222,.055*knot-.025*env+.012*quiet);
 const paths=rig.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){const q=head(x,y);if(p.id.endsWith('pupil'))q[0]+=env*(t>14500?-2:1);return q;}
  if(p.group==='neck'){const w=clamp((252-y)/75),q=head(x,y);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='arms')return arm(x,y,p.id.startsWith('near'));
  if(p.group==='near-wing')return rot(x,y,282,261,.025*quiet+.035*env);
  if(p.group==='far-wing')return rot(x,y,355,268,-.018*quiet);
  if(p.group==='tail'){const w=clamp((290-x)/200);return [x,y-8*w*quiet];}
  return [x,y];
 }))}));
 const add=(id,rgb,poly,stroke=0)=>paths.push({id,group:'threads',rgb,polygons:[poly],stroke,erase:false});
 const circle=(id,x,y,r,c,w=0)=>add(id,c,Array.from({length:33},(_,i)=>{const a=i/32*Math.PI*2;return[x+r*Math.cos(a),y+r*Math.sin(a)];}),w);
 const open=active?ease((t-1200)/2600)*(1-ease((t-17200)/2400)):0;
 if(open>.001){
  const near=arm(408,305,true),far=arm(447,290,false),join=[548,287],out=[640,287];
  const makeThread=(start,side)=>Array.from({length:41},(_,i)=>{const u=i/40*open;return [start[0]+(join[0]-start[0])*u+Math.sin(u*Math.PI*4)*14*knot*Math.sin(u*Math.PI),start[1]+(join[1]-start[1])*u+side*(25*Math.sin(u*Math.PI)+22*knot*Math.sin(u*Math.PI*4))];});
  const a=makeThread(far,-1),b=makeThread(near,1);
  add('far-thread',[101,225,214],a,4);add('near-thread',[255,174,108],b,4);
  add('output-thread',[215,153,243],[join,[join[0]+(out[0]-join[0])*open,287]],4);
  for(const [id,x,y]of [['join',548,287],['out',640,287]]){
   if(open>.85){circle('node-'+id,x,y,12,[203,156,231],4);}
  }
  if(knot>.05)circle('knot',499,289,15*knot,[245,127,166],4);
  if(t>12500&&t<17000){
   const u=clamp((t-12500)/3300),branch=u<.65;
   const poly=b,index=Math.min(39,Math.floor(u/.65*40));
   const point=branch?poly[index]:[548+(640-548)*(u-.65)/.35,287];
   circle('run-spark',point[0],point[1],6,[255,252,219]);
   if(u>.65)circle('join-lit',548,287,15,[117,242,212],4);
   if(u>.98)circle('output-lit',640,287,18,[117,242,212],5);
  }
 }
 const map=new Map(paths.map(p=>[p.id,p]));return {...rig,paths,bounds:{left:65,top:35,right:675,bottom:450},eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
export function renderWeaver(rig,scene='idle',ms=0,options={}){
 if(!WEAVER_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(scene==='weave'&&!options.still&&ms>=STORY_DURATION)return renderWeaver(rig,'idle',ms-STORY_DURATION,options);
 const t=options.still?(scene==='weave'?14500:0):ms;
 const caption=scene==='idle'?'A little order. A little magic.':t<6500?'Draw the threads together.':t<10000?'Oh. A little knot.':t<12500?'Patience. Separate the strands.':t<16000?'Now, let it flow.':t<17500?'Beautiful. It runs.':'Ready for the next idea.';
 return {...renderSvgRig(poseRig(rig,scene,t),options),scene,clip:scene,caption};
}
export const renderStory=(rig,ms,options={})=>renderWeaver(rig,'weave',ms,options);
