import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as previousPose,renderQuoxperticus as previous,QUOXPERTICUS_CLIPS as clips} from '../v3/character.mjs';
export const QUOXPERTICUS_CLIPS=Object.freeze([...clips,{id:'orchestrate',title:'Fleet Conductor',duration:10000}]);
export const STORY_DURATION=13000;
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const fit=rig=>({...rig,bounds:{left:12,top:0,right:790,bottom:460}});
export function poseRig(rig,ms,{deck=false}={}){
 const t=ms%10000,energy=ease(t/1400)*(1-ease((t-7800)/2200));
 const base=previousPose(fit(rig),'idle',t);
 const beat=energy*(.75+.25*Math.sin(t/380));
 const paths=base.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.id==='near-arm'||p.id==='finger-claws'&&x>350||p.id==='arm-scales'&&x>350){const w=clamp((450-x)/70);return [x+14*energy*w,y-65*beat*w];}
  return [x,y];
 }))}));
 const back=[],front=[];
 const shape=(list,id,rgb,points,stroke=0)=>list.push({id,group:'orchestration',rgb,polygons:[points],stroke,erase:false});
 const light=(v)=>[Math.round(160+95*v),Math.round(36+170*v),Math.round(65+170*v)];
 const anchor=[390,288-50*beat];
 if(energy>.01){
  const count=deck?6:3;
  for(let i=0;i<count;i++){
   const left=i<3,x=left?55:742,y=110+(i%3)*100;
   const phase=((t-1400-i*230)/2200%1+1)%1;
   const bright=energy*(phase>.78?1:.3);
   shape(back,'rack-'+i,light(bright),[[x-28,y-20],[x+28,y-20],[x+28,y+20],[x-28,y+20],[x-28,y-20]],4);
   shape(back,'rack-divider-'+i,light(bright),[[x-26,y],[x+26,y]],3);
   for(let j=0;j<2;j++)shape(back,'rack-led-'+i+'-'+j,[255,Math.round(130*energy),Math.round(150*energy)],[[x-17,y-12+j*20],[x-11,y-12+j*20],[x-11,y-7+j*20],[x-17,y-7+j*20]]);
   // Curved command threads arch through the space above the wings.
   const control=[left?170:600,25+i%3*22];
   const point=u=>[(1-u)**2*anchor[0]+2*(1-u)*u*control[0]+u*u*x,(1-u)**2*anchor[1]+2*(1-u)*u*control[1]+u*u*y];
   const thread=Array.from({length:31},(_,j)=>point(j/30));
   shape(back,'thread-'+i,[Math.round(180*energy),Math.round(38*energy),Math.round(65*energy)],thread,3);
   if(t>1400+i*230&&t<8500){
    const [wx,wy]=point(phase),r=deck?6:7;
    shape(front,'worker-'+i,light(energy),[[wx-r,wy],[wx,wy-r],[wx+r,wy],[wx,wy+r]]);
    // Short comet tail makes outbound travel readable.
    shape(front,'worker-tail-'+i,[240,65,105],[point(Math.max(0,phase-.055)),[wx,wy]],3);
   }
  }
  // A ring at the conducting claw keeps the origin visible.
  shape(front,'command-halo',light(energy),Array.from({length:33},(_,i)=>[anchor[0]+17*Math.cos(i*Math.PI/16),anchor[1]+9*Math.sin(i*Math.PI/16)]),3);
 }
 return {...base,paths:[...back,...paths,...front]};
}
export function renderQuoxperticus(rig,scene='idle',ms=0,options={}){
 if(scene!=='orchestrate')return previous(fit(rig),scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const t=options.still?4600:ms%10000;
 return {...renderSvgRig(poseRig(rig,t,options),options),clip:scene,scene,caption:t<1400?'Raise the command.':t<7800?'Dispatch workers. Conduct the fleet.':'Workers settle. The mission continues.',visualOnly:true,demo:true};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderQuoxperticus(rig,'orchestrate',4600,options);
 if(ms<3000)return renderQuoxperticus(rig,'attach',ms,options);
 return renderQuoxperticus(rig,'orchestrate',ms-3000,options);
}
