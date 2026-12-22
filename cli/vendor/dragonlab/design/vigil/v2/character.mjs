import {poseVigil as legacyPose,clips as legacyClips} from '../v1/character.mjs';
import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {pulse,rotate} from '../../acting/v1/pose.mjs';
import {vigilView} from './activity.mjs';
import {fixture} from './fixtures.mjs';
export const eventClips=[
 {id:'checking',duration:4600,title:'Check in progress.'},
 {id:'healthy',duration:4600,title:'All supplied monitors are up.'},
 {id:'degraded',duration:5000,title:'A monitor needs attention.'},
 {id:'outage',duration:6000,title:'Monitors down. Stay alert.'},
 {id:'notify',duration:5200,title:'Notification delivery failed.'},
 {id:'recovered',duration:5600,title:'Up again, confirmed by a new event.'},
 {id:'stale',duration:4600,title:'Feed stale. Do not assume all clear.'},
 {id:'maintenance',duration:4600,title:'Maintenance. Monitoring is not an all-clear.'},
];
export const clips=[...eventClips,...legacyClips];
export const STORY_DURATION=eventClips.reduce((n,c)=>n+c.duration,0);
const lampCenters=[[282,277],[293,319],[306,361]];
const palette={unknown:[105,119,144],healthy:[72,224,164],checking:[67,200,255],degraded:[255,193,71],outage:[255,81,83],maintenance:[174,140,248],pending:[255,193,71],delivered:[72,224,164],failed:[255,81,83],live:[67,200,255],stale:[105,119,144]};
function locate(ms,scene){if(scene!=='story')return {clip:clips.find(c=>c.id===scene),time:ms};let time=ms%STORY_DURATION;for(const clip of eventClips){if(time<clip.duration)return{clip,time};time-=clip.duration;}}
function lamps(view,t){
 const values=[view.phase==='checking'?'checking':view.feed!=='live'?(view.health==='outage'?'outage':'unknown'):view.health,view.feed,view.notification];
 return values.map((v,i)=>({state:v,rgb:palette[v]||palette.unknown,bright:i===0&&view.phase==='checking'?.55+.45*Math.sin(t/350)**2:v==='outage'||v==='failed'?.60+.40*Math.sin(t/300)**2:1}));
}
function poseModel(view,ms,o={}){
 const phase=view.phase,map={unknown:'watch',checking:'listen',healthy:'watch',degraded:'lock',outage:'reveal',notify:'listen',recovered:'reveal',stale:'watch',maintenance:'watch'};
 const legacy=o.legacyScene||map[phase]||'watch',d=legacyClips.find(c=>c.id===legacy).duration;
 const t=o.still?2800:ms%d;
 let pose=legacyPose(t,{...o,scene:legacy});
 // Live status holds its alert posture rather than dropping to neutral at a loop seam.
 if(!o.legacyScene&&(phase==='outage'||phase==='degraded'))pose=legacyPose(o.still?2800:1800+(ms%1400)*.45,{...o,scene:legacy});
 const ptime=!o.legacyScene&&(phase==='outage'||phase==='degraded')?(o.still?2800:1800+(ms%1400)*.45):t;
 const unfold=legacy==='reveal'?pulse(ptime,600,800,d-1500,1400):0,k=o.deck?1:.65;
 const centres=lampCenters.map(([x,y])=>{const w=Math.max(0,Math.min(1,(340-x)/90));return [x-74*k*w*unfold,y-12*k*w*unfold];});
 const status=lamps(view,o.still?2800:ms),paths=[...pose.paths];
 const disc=(id,cx,cy,r,rgb)=>({id,group:'status-lights',polygons:[Array.from({length:17},(_,j)=>{const a=j/16*Math.PI*2;return[cx+Math.cos(a)*r,cy+Math.sin(a)*r];})],rgb,stroke:0,erase:false});
 centres.forEach(([x,y],i)=>{paths.push(disc('status-rim-'+i,x,y,10,[8,13,25]));paths.push(disc('status-light-'+i,x,y,6.8,status[i].rgb.map(v=>Math.round(v*status[i].bright))));});
 if(!o.legacyScene&&phase==='notify'){
  const h=Math.sin(Math.PI*(ms%2000)/2000)**2;
  for(const p of paths)if(p.group==='ear')p.polygons=p.polygons.map(poly=>poly.map(point=>rotate(point,423,164,(o.deck?1:.65)*.08*h)));
 }
 const c=view.counts,caption=`${view.demo?'DEMO':'EVENT DATA'} · ${view.phase.toUpperCase()} · ${c.down}/${view.total} down · feed ${view.feed} · notify ${view.notification}`;
 return {...pose,paths,status,centres,view,caption,scene:phase};
}
function raster(p,o){
 const r=renderSvgRig({...p,paths:p.paths.filter(p=>p.polygons.length),eyes:p.eyes.filter((e,i)=>p.eyeOpen[i]>=.18)},o);
 r.metrics.pupilDots={far:r.metrics.pupilDots.far||0,near:r.metrics.pupilDots.near||0};
 // Status bulbs own their terminal cell, just as eye white owns an eye cell.
 r.metrics.statusCells=[];
 p.centres.forEach(([x,y],i)=>{const dx=Math.round(r.geometry.ox+x*r.geometry.scale),dy=Math.round(r.geometry.oy+y*r.geometry.scale),cx=Math.floor(dx/2),cy=Math.floor(dy/4),cell=r.frame[cy]?.[cx];if(!cell)return;r.metrics.statusCells.push({col:cx,row:cy,state:p.status[i].state});const bits=[[1,8],[2,16],[4,32],[64,128]],old=cell.ch===' '?0:cell.ch.codePointAt(0)-0x2800;cell.ch=String.fromCodePoint(0x2800+(old|bits[dy%4][dx%2]));cell.rgb=o.mono?null:p.status[i].rgb.map(v=>Math.round(v*p.status[i].bright));});
 return {...r,scene:p.scene,caption:p.caption,eyeOpen:p.eyeOpen,status:p.status,view:p.view};
}
export function renderVigilState(state,now,o={}){
 const view=vigilView(state,now),t=o.still?2800:Math.max(0,now-state.changed);
 return raster(poseModel(view,t,o),o);
}
export function poseVigil(ms,o={}){
 const pos=locate(o.still?2800:ms,o.scene||'story');if(!pos?.clip)return null;
 const isLegacy=legacyClips.some(c=>c.id===pos.clip.id),state=fixture(isLegacy?'stale':pos.clip.id);
 const view=vigilView(state,state.received+100);
 return poseModel(view,o.still?2800:pos.time,{...o,legacyScene:isLegacy?pos.clip.id:null});
}
export function renderVigil(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseVigil(ms,o);return p?raster(p,o):{ok:false,code:'INVALID_SCENE'};}
export const vigil={id:'vigil',label:'Vigil',duration:STORY_DURATION,clips,render:renderVigil};
