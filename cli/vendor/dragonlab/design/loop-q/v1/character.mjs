import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
export const STORY_DURATION=18000;
export const LOOP_CLIPS=[{id:'idle',title:'Living trefoil',duration:18000},{id:'observe',title:'Run · Observe · Continue',duration:18000}];
export const point=t=>{const r=2+Math.cos(3*t);return [400+100*r*Math.sin(2*t),240-65*r*Math.cos(2*t)];};
const cross=[Math.PI/6,5*Math.PI/6,3*Math.PI/2];
const ring=(x,y,rx,ry)=>Array.from({length:33},(_,i)=>[x+rx*Math.cos(i/32*Math.PI*2),y+ry*Math.sin(i/32*Math.PI*2)]);
export function poseRig(_rig,scene,ms,options={}){
 const t=ms%18000,paths=[],eyes=[];const add=(id,poly,rgb,stroke=0,erase=false)=>{const p={id,group:'loop',polygons:[poly],rgb,stroke,erase};paths.push(p);return p;};
 const phase=t/18000*Math.PI*2;
 const colour=a=>{const d=((phase-a)%(Math.PI*2)+Math.PI*2)%(Math.PI*2);return d<.28?[224,255,250]:d<.85?[81,214,224]:[76,100+Math.round(25*Math.sin(a)),177];};
 for(let i=0;i<144;i++){const a=i/144*Math.PI*2,b=(i+1)/144*Math.PI*2;add('strand'+i,[point(a),point(b)],colour(a),12);}
 cross.forEach((a,i)=>{const poly=Array.from({length:13},(_,j)=>point(a-.18+j*.03));add('underpass-gap'+i,poly,[8,13,25],26,true);add('overpass'+i,poly,colour(a),12);});
 // Each observer sits at a true projected crossing, not on an arbitrary node.
 const active=Math.floor(t/6000),local=t%6000,opening=scene==='observe'?Math.max(0,Math.sin(Math.PI*Math.max(0,Math.min(1,(local-1700)/3100)))):0;
 cross.forEach((a,i)=>{const [x,y]=point(a);if(i===active&&opening>.08){
  const socket=add('observer'+i+'-eye-socket',ring(x,y,30,22),[8,13,25],0,true);
  const white=add('observer'+i+'-eye-white',ring(x,y,23,Math.max(5,15*opening)),[255,255,255]);
  const pupil=add('observer'+i+'-pupil',ring(x+6*Math.sin(local/700),y,5,7),[8,13,25],0,true);eyes.push({name:'observer'+i,socket,white,pupil});
 }else if(options.cols>50){add('observer-rim'+i,ring(x,y,16,12),[101,196,210],3);}
 if(scene==='observe'&&t>(i*6000+4700))add('checkpoint'+i,ring(x+25,y+19,5,5),[255,205,99]);
 });
 return {paths,eyes,bounds:{left:85,top:25,right:715,bottom:445}};
}
export function renderLoop(rig,scene='idle',ms=0,options={}){
 if(!LOOP_CLIPS.some(c=>c.id===scene))return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const t=options.still?3300:ms;
 const caption=scene==='idle'?'One strand. Always watching.':t%6000<1700?'Carry the work forward.':t%6000<4800?'Observe the previous turn.':'Progress witnessed. Continue.';
 return {...renderSvgRig(poseRig(rig,scene,t,options),options),scene,clip:scene,caption};
}
export const renderStory=(rig,ms,options={})=>renderLoop(rig,'observe',ms,options);
