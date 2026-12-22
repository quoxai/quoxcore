import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {renderHorus as normalRender,poseRig as normalPose} from '../v3/character.mjs';
import {renderHorus as heroRender,poseRig as heroPose,HORUS_CLIPS,STORY_DURATION} from '../v4/character.mjs';
export {HORUS_CLIPS,STORY_DURATION};
export const usesTallStage=options=>options.deck===true&&(options.rows??11)>=30;
export function poseRig(rig,scene,ms,options={}){
 if(scene!=='hero')return normalPose(rig,scene,ms);
 const r=heroPose(rig,'hero',ms);
 if(usesTallStage(options))return r;
 const eyeIds=new Set(['great-eye','great-iris','great-pupil','eye-sweep','eye-tear']);
 const paths=r.paths.filter(p=>!p.id.startsWith('light-spark')).map(p=>eyeIds.has(p.id)?{...p,stroke:p.stroke*.75,polygons:p.polygons.map(poly=>poly.map(([x,y])=>[660+(x-395)*.45,106+(y+51)*.6]))}:p);
 return {...r,paths,bounds:{left:55,top:15,right:785,bottom:465}};
}
export function renderHorus(rig,scene='idle',ms=0,options={}){
 if(scene!=='hero')return normalRender(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const t=options.still?10500:ms;
 const prior=heroRender(rig,'hero',t,options);
 return {...renderSvgRig(poseRig(rig,'hero',t,options),options),scene,clip:scene,caption:prior.caption};
}
export const renderStory=(rig,ms,options={})=>renderHorus(rig,'hero',ms,options);
