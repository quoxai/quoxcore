import {renderSvgRig} from '../../../factory/svg-rig.mjs';
export const VULCAN_CLIPS=Object.freeze([{id:'idle',title:'Banked Furnace',duration:6000},{id:'fire',title:'Fire and Brimstone',duration:6000}]);
export const STORY_DURATION=12000;
export function poseRig(rig,scene,ms){
 const t=ms%6000,heat=(1-Math.cos(t/6000*Math.PI*2))/2;
 const paths=rig.paths.map(p=>({...p,rgb:p.id.includes('lava')||p.id.includes('heat')||p.id.includes('crack')||p.id==='hot-billet'||p.id==='hammer-seam'?[255,Math.round(100+95*heat),Math.round(25+30*heat)]:p.rgb}));
 // Fixed camera includes the complete mouth-to-forge flame envelope.
 if(scene==='fire'){
  const power=Math.sin(Math.PI*t/6000)**2;
  if(power>.02){
   const flame=(id,rgb,points)=>({id,group:'fire',rgb,stroke:0,erase:false,polygons:[points]});
   // Authored muzzle already faces right/down toward the workpiece.
   const tip=[468+153*power,194+113*power],cx=468+87*power,cy=194+57*power;
   paths.push(flame('fire-outer',[255,85,20],[[458,187],[cx,cy-23*power],[tip[0]-9*power,tip[1]-34*power],tip,[tip[0]-45*power,tip[1]-12*power],[cx-13*power,cy+19*power],[458,201]]));
   paths.push(flame('fire-heart',[255,220,92],[[458,192],[cx,cy-5*power],[tip[0]-8*power,tip[1]-6*power],[cx-5*power,cy+7*power],[458,198]]));
   for(let i=0;i<4;i++){
    const phase=(t/1100+i/4)%1,x=595+(i-1.5)*18+phase*12,y=304-phase*64;
    const s=2+2*power;paths.push(flame('brimstone-'+i,[255,211,67],[[x,y-s],[x+s,y],[x,y+s],[x-s,y]]));
   }
  }
 }
 return {...rig,paths};
}
export function renderVulcan(rig,scene='idle',ms=0,options={}){
 if(!VULCAN_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const r=renderSvgRig(poseRig(rig,scene,options.still?3000:ms),options);
 return {...r,scene,clip:scene,caption:scene==='fire'?'Fire and brimstone.':'The furnace waits.'};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const t=options.still?9000:ms%STORY_DURATION;
 return renderVulcan(rig,t<6000?'idle':'fire',t%6000,options);
}
