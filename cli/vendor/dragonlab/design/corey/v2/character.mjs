import {corey as v1,poseCorey as poseV1,renderCorey as renderV1} from '../v1/character.mjs';
import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {locate,pulse,rotate,rebuild} from '../../acting/v1/pose.mjs';
import {inspectionState,inspectionGeometry,inspectionCaption} from './implants.mjs';
export const clips=[
 {id:'core',duration:6800,title:'Expose the core. Sketch.'},
 {id:'implants',duration:10800,title:'Inspect the cognitive implants. Sketch.'},
 {id:'trace',duration:10400,title:'Trace declared implant relationships. Sketch.'},
 {id:'unknown',duration:6800,title:'Unknown telemetry needs investigation. Rehearsal.'},
 {...v1.clips.find(c=>c.id==='reflect')},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseCorey(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id;
 if(id==='reflect')return poseV1(t,{...o,scene:'reflect'});
 const legacy=id==='core'?'wake':id==='unknown'?'consider':'inspect',duration=v1.clips.find(c=>c.id===legacy).duration;
 const base=poseV1(t/clip.duration*duration,{...o,scene:legacy});
 const env=pulse(t,550,900,clip.duration-1700,1000),k=o.deck?1:.65;
 const paths=base.paths.filter(p=>p.group!=='mirror').map(p=>p.group==='near-arm'?{...p,polygons:p.polygons.map(poly=>poly.map(q=>rotate(q,309,305,.78*k*env)))}:p);
 const state=inspectionState(t,id,clip.duration),geometry=inspectionGeometry(state),limbs=new Set(['near-arm','far-arm','eyes']);
 const under=paths.filter(p=>!limbs.has(p.group)),over=paths.filter(p=>limbs.has(p.group));
 return{...rebuild(base,[...under,...geometry.core,...geometry.projection,...over],base.bounds),scene:id,caption:inspectionCaption(state),inspection:state};
}
export function renderCorey(ms,o={}){
 if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};
 const time=o.still&&(!o.scene||o.scene==='story')?11300:ms;
 const pos=locate(clips,time,o.scene);if(!pos)return{ok:false,code:'INVALID_SCENE'};
 if(pos.clip.id==='reflect')return renderV1(pos.t,{...o,scene:'reflect'});
 const frozen={core:3200,implants:4500,trace:6200,unknown:3200}[pos.clip.id];
 const p=poseCorey(o.still?frozen:ms,{...o,scene:o.still?pos.clip.id:o.scene});
 return{...renderSvgRig(p,o),scene:p.scene,caption:p.caption};
}
export const corey={id:'corey',label:'Corey',duration:STORY_DURATION,clips,render:renderCorey};
