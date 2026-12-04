import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
export const ARCHIVIST_CLIPS=Object.freeze([{id:'idle',title:'Quiet reading',duration:12000},{id:'attach',title:'Look up from the pages',duration:3000},{id:'recall',title:'Recall a memory',duration:10000}]);
export const STORY_DURATION=13000;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
export function poseRig(rig,scene,ms,{deck=false}={}){
 if(scene==='recall'&&ms>=10000)return poseRig(rig,'idle',ms-10000,{deck});
 if(scene==='attach'&&ms>=3000)return poseRig(rig,'idle',ms-3000,{deck});
 const active=scene==='recall',t=ms%12000;
 const lean=active?pulse(t,0,10000):scene==='attach'?-pulse(t,0,3000):.18*pulse(t,1000,7000);
 const lift=active?ease((t-1200)/2500)*(1-ease((t-7600)/2400)):0;
 const paths=rig.paths.filter(p=>p.group!=='memory').map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(['head','eyes','glasses'].includes(p.group))return [x+4*lean,y+5*lean];
  if(p.group==='neck'){const w=Math.max(0,Math.min(1,(290-y)/85));return [x+4*lean*w,y+5*lean*w];}
  if(p.group==='arms'){const w=Math.max(0,Math.min(1,(x-380)/105));return [x+4*lean*w,y-10*lift*w];}
  if(p.group==='tail'){const w=Math.max(0,(220-x)/160);return [x,y-3*lean*w*w];}
  return [x,y];
 }))}));
 const add=(id,rgb,polygons,stroke=3)=>paths.push({id,group:'effect',rgb,polygons,stroke,erase:false});
 if(active&&t>500&&t<2300){
  const u=(t-500)/1800,x=567-95*Math.cos(Math.PI*u),y=350-42*Math.sin(Math.PI*u);
  add('turning-page',[255,235,182],[[[567,350],[x,y],[x+5,y+38],[567,404]]],3);
 }
 if(active&&lift>.003){
  const cy=350-76*lift,scale=.35+.65*lift;
  const source=rig.paths.find(p=>p.id==='memory-shard');
  paths.push({...source,polygons:source.polygons.map(poly=>poly.map(([x,y])=>[578+(x-578)*scale,cy+(y-277)*scale]))});
  add('recall-thread',[63,181,168],[[[574,339],[565,325],[578,cy+23*scale]]],3);
  if(deck){
   const unfold=18*pulse(t,3500,7900);
   for(const side of [-1,1]){
    const x=578+side*(26+unfold),y=cy+20;
    add('memory-fragment-'+side,[77,211,204],[[[x-7,y],[x,y-9],[x+7,y],[x,y+9],[x-7,y]]],3);
    add('memory-link-'+side,[51,125,132],[[[578+side*18,cy+4],[x,y]]],2);
   }
  }
  const glint=pulse(t,4400,7100);
  if(glint>.01)add('memory-heart',[211,255,243],[[[578-4*glint,cy],[578,cy-6*glint],[578+4*glint,cy],[578,cy+6*glint]]],0);
 }
 const map=new Map(paths.map(p=>[p.id,p]));
 return {...rig,paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
export function renderArchivist(rig,scene='idle',ms=0,options={}){
 if(!ARCHIVIST_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&scene==='recall'&&ms>=10000)return renderArchivist(rig,'idle',ms-10000,options);
 if(!options.still&&scene==='attach'&&ms>=3000)return renderArchivist(rig,'idle',ms-3000,options);
 const t=options.still?({idle:0,attach:1500,recall:5500}[scene]):ms;
 const caption=scene==='recall'?(t<1200?'Find the page.':t<3700?'Draw the memory into the light.':t<7600?'A remembered connection.':'Return it safely to the pages.'):scene==='attach'?'A moment away from the book.':'Remember. Connect. Preserve.';
 return {...renderSvgRig(poseRig(rig,scene,t,options),options),scene,clip:scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderArchivist(rig,'recall',5500,options);
 return ms<3000?renderArchivist(rig,'attach',ms,options):renderArchivist(rig,'recall',ms-3000,options);
}
