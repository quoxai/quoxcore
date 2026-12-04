import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as v4Pose,JANUS_CLIPS,ATTACH_MS,GRANT_MS,DENY_MS,HOLD_ENTER_MS,HOLD_LOOP_MS,STORY_DURATION,janusParams,BAR_Y} from '../v4/character.mjs';
export {JANUS_CLIPS,ATTACH_MS,GRANT_MS,DENY_MS,HOLD_ENTER_MS,HOLD_LOOP_MS,STORY_DURATION,janusParams,BAR_Y};

/**
 * Janus V5: the APPROVED V1 look (design/janus/v1/janus-master.svg: anatomy, curled horns, palette,
 * face) driven by V4's acting (attach, idle, hold, grant, threshold, deny). Load it with the V1 master.
 * V4 acted on V3's lower ram horns, which the owner never approved; V5 drops them.
 * V4's camera bounds already equal the V1 master's ink bounds, so framing is V1's.
 * One visual repair: V2 to V4 replaced V1's authored closed seam (an 18-wide dark stroke between the
 * two jambs) with a narrower erased doorway. V5 puts V1's seam back, following the doorway's top and
 * bottom, so the rest pose is cell-for-cell V1 and the opened doorway still erases over it.
 * Pure functions of elapsed time. Renderers draw; the host supplies approval state.
 */
const STILL=Object.freeze({idle:0,attach:1500,threshold:6500,hold:3000,grant:700,deny:2600});
const V1_SEAM={id:'closed-seam-dark',group:'threshold',rgb:[8,13,25],stroke:18,erase:true};

function restoreV1Seam(posed){
 const at=posed.paths.findIndex(p=>p.id==='gateway-void');
 if(at<0)return posed;
 const ys=posed.paths[at].polygons[0].map(([,y])=>y),top=Math.min(...ys),bottom=Math.max(...ys);
 const paths=[...posed.paths.slice(0,at),{...V1_SEAM,polygons:[[[375,top],[375,bottom]]]},...posed.paths.slice(at)];
 return {...posed,paths};
}
export function poseRig(rig,scene,ms,options={}){return restoreV1Seam(v4Pose(rig,scene,ms,options));}

function caption(scene,t){
 if(scene==='attach')return t<900?'Someone at the gate.':t<2300?'Both faces acknowledge you.':'Settle. Watch both ways.';
 if(scene==='hold')return t<HOLD_ENTER_MS?'Shut the gate.':'Gate held until you decide.';
 if(scene==='grant')return 'Approved. Unbar the gate.';
 if(scene==='deny')return t<700?'Face the gate.':t<2600?'Bar the way.':t<4400?'Turned back.':'Resume watch.';
 if(scene==='threshold')return t<2200?'An arrival at the gate.':t<3000?'Wait at the threshold.':t<5500?'Both guardians attend. Open the way.':t<8300?'Pass through the gateway.':'Close the passage. Resume watch.';
 return 'One watches each side.';
}
const ENDS={attach:ATTACH_MS,grant:GRANT_MS,deny:DENY_MS,threshold:12000};
export function renderJanus(rig,scene='idle',ms=0,options={}){
 if(!JANUS_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 // Still freezes every channel (heads, pupils, cloak, keystone, bars, traveller) at one pose.
 let t=options.still?STILL[scene]:ms;
 // Clips that hand off to idle continue on idle's clock.
 if(ENDS[scene]&&t>=ENDS[scene]){t-=ENDS[scene];scene='idle';}
 return {...renderSvgRig(poseRig(rig,scene,t,options),options),scene,clip:scene,caption:caption(scene,t)};
}
/** Offline story: attach, a pending approval holds the gate, approval unbars it, a traveller passes, then a denial. Simulated; no host state. */
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderJanus(rig,'hold',0,options);
 const holdEnd=ATTACH_MS+HOLD_ENTER_MS+HOLD_LOOP_MS,grantEnd=holdEnd+GRANT_MS,openEnd=grantEnd+12000;
 if(ms<ATTACH_MS)return renderJanus(rig,'attach',ms,options);
 if(ms<holdEnd)return renderJanus(rig,'hold',ms-ATTACH_MS,options);
 if(ms<grantEnd)return renderJanus(rig,'grant',ms-holdEnd,options);
 if(ms<openEnd)return renderJanus(rig,'threshold',ms-grantEnd,options);
 return renderJanus(rig,'deny',Math.min(ms-openEnd,DENY_MS-1),options);
}
