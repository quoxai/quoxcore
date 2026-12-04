import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
export const STORY_DURATION=20000;
export const ROADY_CLIPS=Object.freeze([{id:'idle',title:'Ready for the next step',duration:8000},{id:'journey',title:'Chart · Blocked · Reroute · Arrive',duration:STORY_DURATION}]);
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const rot=(x,y,cx,cy,a)=>[cx+(x-cx)*Math.cos(a)-(y-cy)*Math.sin(a),cy+(x-cx)*Math.sin(a)+(y-cy)*Math.cos(a)];
export function poseRig(rig,scene,ms){
 if(scene==='journey'&&ms>=STORY_DURATION)return poseRig(rig,'idle',ms-STORY_DURATION);
 const t=ms,active=scene==='journey',env=active?ease(t/1400)*(1-ease((t-17500)/2500)):0;
 const open=active?ease((t-1300)/2000)*(1-ease((t-17000)/2300)):0;
 const blocked=active?ease((t-6300)/600)*(1-ease((t-10500)/1000)):0;
 const success=active?ease((t-13500)/1100)*(1-ease((t-17000)/1800)):0;
 const quiet=Math.sin(t/8000*Math.PI*2);
 const headAngle=active?(.09*blocked-.08*success+.025*Math.sin(t/700)*env):.018*quiet;
 const head=(x,y)=>rot(x,y,355,235,headAngle);
 const paths=rig.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   const q=head(x,y);if(p.id.endsWith('pupil'))q[0]+=active?(-5*success+2*blocked):1.5*quiet;return q;
  }
  if(p.group==='neck'){const w=clamp((285-y)/100),q=head(x,y);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-wing')return rot(x,y,318,267,.035*quiet+.14*success);
  if(p.group==='far-wing')return rot(x,y,391,282,-.025*quiet-.11*success);
  if(p.group==='tail'){const w=clamp((300-x)/210);return [x+8*w*quiet,y-12*w*quiet-10*w*success];}
  if(p.id==='streamer'){const w=clamp((346-x)/135);return [x,y+w*(4*quiet+5*env*Math.sin(t/450))];}
  if(p.id==='point-arm'){const w=clamp((x-405)/95);return [x+5*w*env,y+14*w*blocked-10*w*success];}
  return [x,y];
 }))}));
 const add=(id,rgb,poly,stroke=0,erase=false)=>paths.push({id,group:'roadmap',rgb,polygons:[poly],stroke,erase});
 const line=(id,rgb,a,b,w=5)=>add(id,rgb,[a,b],w);
 if(open>.001){
  const X=u=>453+u*open,Y=(u,v)=>320+u*.18+v;
  const pt=(u,v)=>[X(u),Y(u,v)];
  add('map-shadow',[8,13,25],[pt(0,-4),pt(256,-4),pt(256,111),pt(0,111)],0,true);
  add('unfurled-map',[229,213,164],[pt(0,0),pt(250,0),pt(250,104),pt(0,104)]);
  line('map-edge',[255,242,205],pt(250,0),pt(250,104),7);
  const route=[[15,75],[75,51],[140,67],[222,26]];
  const draw=(id,points,progress,rgb,w)=>{
   let count=clamp(progress)*(points.length-1);
   for(let i=0;i<points.length-1;i++){
    const f=clamp(count-i);if(f>0)line(id+i,rgb,pt(...points[i]),pt(points[i][0]+(points[i+1][0]-points[i][0])*f,points[i][1]+(points[i+1][1]-points[i][1])*f),w);
   }
  };
  draw('planned-route',route,(t-2800)/2700,[50,105,117],6);
  for(let i=0;i<route.length;i++)if(t>3200+i*700){const [u,v]=route[i];add('milestone'+i,[37,104,118],[pt(u-6,v),pt(u,v-7),pt(u+6,v),pt(u,v+7)]);}
  if(blocked>.01){const u=140,v=67;line('blocked-a',[199,58,40],pt(u-12*blocked,v-12*blocked),pt(u+12*blocked,v+12*blocked),8);line('blocked-b',[199,58,40],pt(u-12*blocked,v+12*blocked),pt(u+12*blocked,v-12*blocked),8);}
  const detour=[[75,51],[114,20],[168,13],[222,26]];
  if(t>9000)draw('detour',detour,(t-9000)/3500,[220,102,27],7);
  if(t>12300){
   const progress=clamp((t-12300)/2100)*(detour.length-1),i=Math.min(2,Math.floor(progress)),f=progress-i;
   const [u,v]=[detour[i][0]+(detour[i+1][0]-detour[i][0])*f,detour[i][1]+(detour[i+1][1]-detour[i][1])*f];
   add('traveller',[255,255,255],[pt(u-7,v),pt(u,v-8),pt(u+7,v),pt(u,v+8)]);
  }
  if(success>.001){
   const h=48*success;line('flagpole',[37,90,103],pt(222,26),pt(222,26-h),5);
   add('destination-flag',[238,104,35],[pt(222,26-h),pt(247,34-h+3*Math.sin(t/180)),pt(222,43-h)]);
  }
 }
 const byId=new Map(paths.map(p=>[p.id,p]));
 return {...rig,bounds:{left:65,top:35,right:730,bottom:510},paths,eyes:rig.eyes.map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)}))};
}
export function renderRoady(rig,scene='idle',ms=0,options={}){
 if(!ROADY_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&scene==='journey'&&ms>=STORY_DURATION)return renderRoady(rig,'idle',ms-STORY_DURATION,options);
 const t=options.still?(scene==='journey'?15000:0):ms;
 const caption=scene==='idle'?'Every goal needs a way forward.':t<2800?'First, let’s see where we’re going.':t<6300?'A destination. A few clear steps.':t<9000?'Ah. That route is blocked.':t<12300?'There’s another way around.':t<14500?'One step at a time.':t<17500?'Told you we’d find a way.':'Ready for the next adventure.';
 return {...renderSvgRig(poseRig(rig,scene,t),options),scene,clip:scene,caption};
}
export const renderStory=(rig,ms,options={})=>renderRoady(rig,'journey',ms,options);
