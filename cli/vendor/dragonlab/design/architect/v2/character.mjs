import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
export const ARCHITECT_CLIPS=Object.freeze([
 {id:'idle',title:'Considering possibilities',duration:12000},
 {id:'attach',title:'A first thought',duration:3000},
 {id:'design',title:'Grand Design',duration:12000},
 {id:'rethink',title:'Fold a possibility',duration:10000}
]);
export const STORY_DURATION=15000;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
const mix=(a,b,u)=>a.map((c,i)=>Math.round(c+(b[i]-c)*u));

export function poseRig(rig,scene,ms,{deck=false}={}){
 if(scene==='design'&&ms>=12000)return poseRig(rig,'idle',ms-12000,{deck});
 if(scene==='attach'&&ms>=3000)return poseRig(rig,'idle',ms-3000,{deck});

 if(scene==='rethink'){
  if(ms>=10000)return poseRig(rig,'idle',ms-10000,{deck});
  if(ms>=8000)return poseRig(rig,'design',10000+ms-8000,{deck});
  const base=poseRig(rig,'design',5200+4800*ease((ms-7400)/600),{deck});
  const fold=pulse(ms,900,7400),angle=Math.PI*fold;
  const paths=base.paths.filter(p=>p.id!=='design-ribs').map(p=>{
   if(p.id!=='grand-arch')return p;
   return {...p,rgb:mix(p.rgb,[246,220,255],fold),polygons:p.polygons.map((poly,i)=>i<2?poly:poly.map(([x,y])=>[617+(x-617)*Math.cos(angle),y+8*Math.sin(angle)]))};
  });
  return {...base,paths};
 }
 const active=scene==='design',t=active?ms:ms%12000;
 const attention=active?pulse(t,0,11500):scene==='attach'?pulse(t,0,3000):.22*pulse(t,1500,7500);
 const lift=active?ease((t-1800)/2600)*(1-ease((t-9500)/2500)):0;
 const plane=ease((t-700)/1700)*(1-ease((t-10500)/1500));
 const height=ease((t-2400)/2800)*(1-ease((t-10000)/1600));
 const turn=.65*pulse(t,5200,8000);
 const paths=[];
 for(const p of rig.paths){
  if(p.group==='design')continue;
  const q={...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
   if(p.group==='head'||p.group==='eyes')return [x+3*attention,y+5*attention];
   if(p.group==='neck'){const w=Math.max(0,Math.min(1,(305-y)/105));return [x+3*attention*w,y+5*attention*w];}
   if(p.group==='arms'){const w=Math.max(0,Math.min(1,(x-360)/170));return [x+7*attention*w,y+(y<300?-19*lift:6*lift)*w];}
   if(p.group==='tail'){const w=Math.max(0,(260-x)/210);return [x,y-3*attention*w*w];}
   return [x,y];
  }))};
  paths.push(q);
 }
 const seed=rig.paths.find(p=>p.id==='seed');
 const seedTravel=active?plane:0;
 paths.push({...seed,polygons:seed.polygons.map(poly=>poly.map(([x,y])=>[x+68*seedTravel,y+121*seedTravel]))});
 if(active&&plane>.002){
  const draft=rig.paths.find(p=>p.id==='draft-plane');
  paths.push({...draft,polygons:draft.polygons.map(poly=>poly.map(([x,y])=>[616+(x-616)*plane,354+(y-354)*plane]))});
  if(height>.002)for(const id of deck?['grand-arch','design-ribs']:['grand-arch']){
   const p=rig.paths.find(p=>p.id===id);
   const light=pulse(t,id==='grand-arch'?7900:8500,id==='grand-arch'?9900:10500);
   paths.push({...p,rgb:mix(p.rgb,[255,243,225],light),polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
    const base=354+.12*(x-616),yy=base+(y-base)*height;
    return [616+(x-616)*Math.cos(turn)+(yy-330)*Math.sin(turn)*.25,yy];
   }))});
  }
  if(t>=8000&&t<10000){
   // Light travels along the completed design, never outside its reserved space.
   const u=(t-8000)/2000,x=563+120*u,y=354-74*Math.sin(Math.PI*u);
   paths.push({id:'travelling-light',group:'effect',rgb:[255,244,230],stroke:0,erase:false,polygons:[[[x-4,y],[x,y-5],[x+4,y],[x,y+5]]]});
  }
 }
 const map=new Map(paths.map(p=>[p.id,p]));
 return {...rig,paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
export function renderArchitect(rig,scene='idle',ms=0,options={}){
 if(!ARCHITECT_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&scene==='rethink'&&ms>=10000)return renderArchitect(rig,'idle',ms-10000,options);
 if(!options.still&&scene==='design'&&ms>=12000)return renderArchitect(rig,'idle',ms-12000,options);
 if(!options.still&&scene==='attach'&&ms>=3000)return renderArchitect(rig,'idle',ms-3000,options);
 const t=options.still?({idle:0,attach:1500,design:6500,rethink:4200}[scene]):ms;
 const caption=scene==='rethink'?(t<900?'Hold the design.':t<4200?'Fold a possibility through itself.':t<7400?'Consider it from the other side.':t<8000?'The shape of an idea.':'Fold the thought away.'):scene==='design'?(t<700?'A single possibility.':t<2400?'Stretch a plane of light.':t<5200?'Lift the Grand Design.':t<8000?'Turn it. Consider every angle.':t<10000?'Illuminate the connections.':'Fold the thought away.'):scene==='attach'?'An idea takes shape.':'Imagine. Shape. Illuminate.';
 return {...renderSvgRig(poseRig(rig,scene,t,options),options),clip:scene,scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderArchitect(rig,'design',6500,options);
 return ms<3000?renderArchitect(rig,'attach',ms,options):renderArchitect(rig,'design',ms-3000,options);
}
