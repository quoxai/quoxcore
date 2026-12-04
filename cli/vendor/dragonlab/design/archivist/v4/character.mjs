import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as previousPose,renderArchivist as previousRender,ARCHIVIST_CLIPS as clips} from '../v3/character.mjs';
export const ARCHIVIST_CLIPS=Object.freeze([...clips,{id:'cross-reference',title:'Connect two memories',duration:10000}]);
export const STORY_DURATION=13000;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
export function poseCrossReference(rig,t,options={}){
 if(t>=10000)return previousPose(rig,'idle',t-10000,options);
 const base=previousPose(rig,'recall',t,options);
 const paths=base.paths.filter(p=>p.group!=='memory'&&p.group!=='effect');
 const add=(id,rgb,polygons,stroke=3)=>paths.push({id,group:'effect',rgb,polygons,stroke,erase:false});
 const rise=ease((t-600)/2200),returning=1-ease((t-8000)/2000),lift=rise*returning;
 const y=354-85*lift,r=15*lift;
 if(lift>.002){
  for(const [id,x,c]of [['left',526,[99,239,215]],['right',630,[209,155,255]]]){
   add(id+'-memory',c,[[[x-r,y],[x,y-r],[x+r,y],[x,y+r],[x-r,y]]],4);
   if(options.deck)add(id+'-page-thread',c,[[[x,348],[x-6,320],[x,y+r]]],2);
  }
  const connect=ease((t-3000)/1700);
  const curve=u=>[541+74*u,y-29*Math.sin(Math.PI*u)*returning];
  if(connect>.002){
   const points=Array.from({length:25},(_,i)=>curve(connect*i/24));
   add('reference-thread',[93,180,201],[points],options.deck?3:4);
   if(t>=4900&&t<7600){
    const u=ease((t-4900)/2700),[x,cy]=curve(u);
    add('reference-pulse',[235,255,243],[[[x-4,cy],[x,cy-6],[x+4,cy],[x,cy+6]]],0);
   }
   if(t>=7600&&t<8000){
    for(const x of [526,630])add('linked-glint-'+x,[224,255,241],[[[x-4,y],[x,y-5],[x+4,y],[x,y+5]]],0);
   }
  }
 }
 return {...base,paths};
}
export function renderArchivist(rig,scene='idle',ms=0,options={}){
 if(scene!=='cross-reference')return previousRender(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(ms>=10000&&!options.still)return previousRender(rig,'idle',ms-10000,options);
 const t=options.still?6200:ms;
 const caption=t<2800?'Bring two memories into view.':t<4900?'Trace the connection.':t<7600?'Follow the reference.':t<8000?'Two memories, one connection.':'Return both to the pages.';
 return {...renderSvgRig(poseCrossReference(rig,t,options),options),scene,clip:scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderArchivist(rig,'cross-reference',6200,options);
 return ms<3000?renderArchivist(rig,'attach',ms,options):renderArchivist(rig,'cross-reference',ms-3000,options);
}
