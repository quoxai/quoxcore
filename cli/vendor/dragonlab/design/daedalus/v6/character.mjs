import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as forgePose} from '../v2/character.mjs';
import {renderDaedalus as previousRender,DAEDALUS_CLIPS as clips} from '../v5/character.mjs';

/**
 * Daedalus V6: companion power. Anatomy is the approved V3 SVG, untouched; every V2-V5 clip is unchanged.
 * Adds 'assemble', the V2 Starforge choreography without its completion star: the pieces gather, link and
 * are swept by light, then release. A companion plays it while the host reports work in progress, so it must
 * not announce a finished deployment. Pure function of elapsed time; the host supplies every fact.
 */
export const ASSEMBLE_MS=10000;
export const DAEDALUS_CLIPS=Object.freeze([...clips,{id:'assemble',title:'Starforge, no verdict',duration:ASSEMBLE_MS}]);
export const STORY_DURATION=3000+ASSEMBLE_MS;
export function poseAssemble(rig,t){
 if(t>=ASSEMBLE_MS)return forgePose(rig,'idle',t-ASSEMBLE_MS);
 const base=forgePose(rig,'starforge',t);
 return {...base,paths:base.paths.filter(p=>p.id!=='completion-star')};
}
export function renderDaedalus(rig,scene='idle',ms=0,options={}){
 if(scene!=='assemble')return previousRender(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(ms>=ASSEMBLE_MS&&!options.still)return previousRender(rig,'idle',ms-ASSEMBLE_MS,options);
 // Still freezes every channel (gesture, components, links, wave) at the Starforge still pose.
 const t=options.still?4800:ms;
 const caption=t<3200?'Draw the pieces together.':t<8000?'Lock the structure. Sweep the light.':'Release and reset.';
 return {...renderSvgRig(poseAssemble(rig,t),options),scene,clip:scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderDaedalus(rig,'assemble',4800,options);
 return ms<3000?renderDaedalus(rig,'attach',ms,options):renderDaedalus(rig,'assemble',ms-3000,options);
}
