import {renderSvgRig} from '../../../factory/svg-rig.mjs';
import {renderVulcan as previous,poseRig as heatRig,VULCAN_CLIPS as previousClips} from '../v1/character.mjs';
export const VULCAN_CLIPS=Object.freeze([...previousClips,{id:'forge',title:'The Brimstone Forge',duration:9000}]);
export const STORY_DURATION=9000;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
export function hammerAngle(t){
 if(t<3000)return 0;
 if(t<3800)return -.15*ease((t-3000)/800);
 if(t<4200)return -.15+1.23*((t-3800)/400)**2;
 if(t<4480)return 1.08-.22*ease((t-4200)/280);
 if(t<4900)return .86+.09*ease((t-4480)/420);
 if(t<7000)return .95*(1-ease((t-4900)/2100));
 return 0;
}
export function poseRig(rig,ms){
 const t=ms%9000;
 const posed=heatRig(rig,t<3000?'fire':'idle',t<3000?t*2:0);
 const a=hammerAngle(t),c=Math.cos(a),s=Math.sin(a);
 const turn=([x,y])=>[478+(x-478)*c-(y-275)*s,275+(x-478)*s+(y-275)*c];
 const moving=new Set(['hammer-handle','hammer-head','hammer-face','hammer-seam','grip']);
 const paths=posed.paths.map(p=>moving.has(p.id)?{...p,polygons:p.polygons.map(poly=>poly.map(turn))}:p);
 const delta=t-4200;
 if(delta>=0&&delta<1000){
  const u=delta/1000;
  for(let i=0;i<9;i++){
   const vx=(i-4)*25,vy=-85-12*(i%3),x=625+vx*u,y=307+vy*u+72*u*u,r=3.5*(1-u)+.5;
   paths.push({id:'strike-spark-'+i,group:'sparks',stroke:0,erase:false,rgb:i%2?[255,233,143]:[255,154,34],polygons:[[[x-r,y],[x,y-r*1.8],[x+r,y],[x,y+r*1.8]]]});
  }
 }
 return {...posed,paths};
}
export function renderVulcan(rig,scene='idle',ms=0,options={}){
 if(scene!=='forge')return previous(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const t=options.still?4350:ms%9000;
 const caption=t<3000?'Heat the iron.':t<4200?'Raise the hammer.':t<4900?'Fire. Iron. Impact.':t<7000?'Let the sparks settle.':'Ready for the next forging.';
 return {...renderSvgRig(poseRig(rig,t),options),clip:scene,scene,caption};
}
export const renderStory=(rig,ms,options={})=>renderVulcan(rig,'forge',ms,options);
