import {renderSvgRig} from '../../../factory/svg-rig.mjs';
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
export const CIPHER_CLIPS=[{id:'idle',title:'Listening',duration:12000},{id:'attach',title:'Link Up',duration:3200},{id:'inspect',title:'Following Traffic',duration:3600},{id:'trace',title:'Trace Route',duration:4800},{id:'delay',title:'Delayed Hop',duration:4800},{id:'broken',title:'Broken Link',duration:4800},{id:'restored',title:'Route Restored',duration:4800}];
export const STORY=[['attach',3200],['idle',1600],['inspect',3600],['trace',4800],['delay',4800],['broken',4800],['restored',4800],['idle',2400]];
export const STORY_DURATION=STORY.reduce((s,b)=>s+b[1],0);
export function poseRig(rig,t,scene){
 const cycle=t%12000,arrival=scene==='attach'&&t<3200;
 const attention=arrival?pulse(t,0,2800):pulse(cycle,600,3400);
 const fin=arrival?pulse(t,500,2900):pulse(cycle,2600,4300);
 const tail=arrival?pulse(t,1000,3200):pulse(cycle,6200,10500);
 const paths=rig.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.id.endsWith('-pupil'))x+=(scene==='inspect'?Math.sin(t/700):attention)*2;
  if(p.group==='head'||p.group==='eyes'){x+=attention*3;y-=attention*3;if(p.id.startsWith('ear-'))y-=fin*4*ease((x-290)/65);if(p.id.startsWith('antenna-'))x+=fin*4*ease((130-y)/100);}
  if(p.group==='neck'){const w=ease((290-y)/100);x+=attention*3*w;y-=attention*3*w;}
  if(p.group==='wings'){const w=ease((300-y)/170);x-=fin*3*w;y+=fin*3*w;}
  if(p.group==='tail'){const w=ease((x-490)/150);x-=tail*4*w;y+=tail*4*w*Math.sin((x-490)/70);}
  return [x,y];
 }))}));
 const byId=new Map(paths.map(p=>[p.id,p]));
 return {...rig,paths,bounds:{left:rig.bounds.left-7,top:rig.bounds.top-7,right:rig.bounds.right+7,bottom:rig.bounds.bottom+7},eyes:rig.eyes.map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)}))};
}
function route(frame,t,scene,mono){
 const cols=frame[0].length,rows=frame.length,y=1;
 const nodes=[.53,.69,.85].map(f=>Math.round(f*(cols-1)));
 let effectCells=0;
 const put=(x,ch,rgb)=>{if(x<1||x>=cols-1||y>=rows-1||frame[y][x].ch!==' ')return;frame[y][x]={ch,rgb:mono?null:rgb,bg:null};effectCells++;};
 const cyan=[103,226,255],amber=[255,194,76],red=[255,100,103];
 const p=Math.min(1,t/4000),blocked=scene==='broken',delayed=scene==='delay';
 nodes.forEach((x,i)=>put(x,'⠿',(i===1&&(blocked||delayed))?(blocked?red:amber):cyan));
 for(let x=nodes[0];x<=nodes[2];x++){if(blocked&&x>nodes[1]&&x<nodes[1]+3)continue;put(x,'⠒',cyan);}
 // Replace our route cells only; never overwrite original art.
 const set=(x,ch,rgb)=>{if(x>=nodes[0]&&x<=nodes[2]&&['⠒','⠿'].includes(frame[y][x].ch))frame[y][x]={ch,rgb:mono?null:rgb,bg:null};};
 let progress=p;if(delayed)progress=p<.3?p/.6:p<.7?.5:.5+(p-.7)/.6;if(blocked)progress=Math.min(.5,p);
 const x=Math.round(nodes[0]+(nodes[2]-nodes[0])*Math.min(1,progress));
 set(x,'⣿',blocked?red:delayed&&progress===.5?amber:[255,255,255]);
 return effectCells;
}
export function renderCipher(rig,scene='idle',ms=0,options={}){
 const clip=CIPHER_CLIPS.find(c=>c.id===scene);if(!clip)return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const t=options.still?0:ms;
 const idleT=scene==='attach'&&t>=3200?t-3200:t;
 const posed=poseRig(rig,options.still?0:(options.motionTime??idleT),scene==='attach'&&t>=3200?'idle':scene);
 const r=renderSvgRig(posed,options),power=['trace','delay','broken','restored'].includes(scene);
 const effectCells=power?route(r.frame,options.still?2400:t,scene,options.mono):0;
 return {...r,scene,clip:clip.title,caption:power?clip.title+' · simulated network state':'Listening to the network.',effectCells};
}
export function renderStory(rig,ms,options={}){let t=options.still?0:Math.min(ms,STORY_DURATION-1);for(const [scene,duration]of STORY){if(t<duration)return renderCipher(rig,scene,t,{...options});t-=duration;}}
