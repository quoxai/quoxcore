import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {poseRig as priorPose,renderWeaver as priorRender,WEAVER_CLIPS as priorClips} from '../v4/character.mjs';
export const STORY_DURATION=14000;
export const WEAVER_CLIPS=Object.freeze([...priorClips,{id:'repair',title:'Catch the fault · Stitch · Test',duration:STORY_DURATION}]);
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
export function poseRig(rig,scene,ms){
 if(scene!=='repair')return priorPose(rig,scene,ms);
 if(ms>=STORY_DURATION)return priorPose(rig,'idle',ms-STORY_DURATION);
 const t=ms;
 // Open and close using the preserved hand/thread choreography, skipping its knot.
 const baseTime=t<2200?t*2.5:t<11000?5500+450*Math.sin((t-2200)/450)*Math.sin(Math.PI*(t-2200)/8800):17000+(t-11000);
 const base=priorPose(rig,'weave',baseTime);
 const paths=base.paths.filter(p=>!['output-thread','run-spark','join-lit','output-lit','knot'].includes(p.id));
 const add=(id,rgb,poly,stroke=0)=>paths.push({id,group:'repair',rgb,polygons:[poly],stroke,erase:false});
 const line=(id,c,a,b,w=4)=>add(id,c,[a,b],w);
 const circle=(id,x,y,r,c,w=0)=>add(id,c,Array.from({length:33},(_,i)=>{const a=i/32*Math.PI*2;return[x+r*Math.cos(a),y+r*Math.sin(a)];}),w);
 const open=ease((baseTime-1200)/2600)*(1-ease((baseTime-17200)/2400));
 const snap=ease((t-2500)/300)*(1-ease((t-6000)/1900));
 if(open>.001){
  const right=548+92*open,gap=13*snap,sag=18*snap;
  if(t<2500||t>=7900)line('repaired-thread',[215,153,243],[548,287],[right,287]);
  else {
   add('broken-left',[238,137,170],[[548,287],[572,287],[594-gap,287+sag]],4);
   add('broken-right',[238,137,170],[[594+gap,287+sag],[618,287],[right,287]],4);
   if(t<3900){const burst=Math.sin(Math.PI*clamp((t-2500)/1400));for(let i=0;i<4;i++){const a=i*Math.PI/2;line('snap-spark'+i,[255,197,107],[594+15*Math.cos(a),287+15*Math.sin(a)],[594+(15+15*burst)*Math.cos(a),287+(15+15*burst)*Math.sin(a)],3);}}
  }
  if(t>=4200&&t<8500){
   const progress=clamp((t-4200)/3300),n=Math.floor(progress*24);
   const stitches=Array.from({length:n+1},(_,i)=>[576+i*1.5,287+Math.sin(i/24*Math.PI*6)*9]);
   if(stitches.length>1)add('stitch',[255,222,147],stitches,4);
   const point=stitches.at(-1);circle('needle',point[0],point[1],5,[255,251,222]);
   const hand=base.paths.find(p=>p.id==='far-hand').polygons[0][3];
   // Fine working silk stays attached to the posed hand and moving needle.
   add('working-silk',[116,225,213],[hand,[(hand[0]+point[0])/2,hand[1]-24],point],3);
  }
  if(t>=8500&&t<11000){
   const u=clamp((t-8500)/1800);circle('test-spark',548+92*u,287,6,[255,252,219]);
   if(u>.98)circle('repair-success',640,287,19,[113,240,204],5);
  }
 }
 return {...base,paths};
}
export function renderWeaver(rig,scene='idle',ms=0,options={}){
 if(scene!=='repair')return priorRender(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&ms>=STORY_DURATION)return priorRender(rig,'idle',ms-STORY_DURATION,options);
 const t=options.still?6800:ms;
 const caption=t<2500?'One more check.':t<4200?'That thread won’t hold.':t<7900?'Steady hands. Stitch it back together.':t<10300?'Test the repaired connection.':t<11000?'There. Good as new.':'Ready to weave again.';
 return {...renderSvgRig(poseRig(rig,scene,t),options),scene,clip:scene,caption};
}
export const renderStory=(rig,ms,options={})=>renderWeaver(rig,'repair',ms,options);
