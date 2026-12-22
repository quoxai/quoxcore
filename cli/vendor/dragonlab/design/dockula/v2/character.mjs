import {renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
export const DOCKULA_CLIPS=Object.freeze([{id:'idle',title:'Midnight vigil',duration:8000},{id:'attach',title:'A small bow',duration:3000},...['launch','scale','restart'].map(id=>({id,title:id,duration:8000}))]);
export const STORY_DURATION=27000;
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
const envelope=t=>ease(t/1500)*(1-ease((t-6000)/2000));
export function poseRig(rig,scene,ms){
 const duration=scene==='attach'?3000:8000;
 if(scene!=='idle'&&ms>=duration)return poseRig(rig,'idle',ms-duration);
 const t=ms%duration,a=scene==='idle'?Math.sin(Math.PI*t/8000)**2*.12:scene==='attach'?Math.sin(Math.PI*t/3000)**2:envelope(t);
 const bow=scene==='attach'?5*a:0;
 const paths=rig.paths.filter(p=>p.group!=='containers').map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes')return [x,y+bow];
  if(p.group==='neck')return [x,y+bow*Math.max(0,Math.min(1,(280-y)/100))];
  if(p.group==='near-wing')return [x-18*a*Math.max(0,(308-x)/195),y];
  if(p.group==='far-wing')return [x+12*a*Math.max(0,(x-369)/153),y];
  if(p.group==='arms')return [x,y-(scene==='launch'?20:8)*a*Math.max(0,Math.min(1,(x-375)/100))];
  return [x,y];
 }))}));
 const container=rig.paths.filter(p=>p.group==='containers');
 const addContainer=(id,cx,cy,s,dim=1)=>{
  for(const p of container)paths.push({...p,id:p.id+id,rgb:p.rgb?.map(v=>Math.round(v*dim)),polygons:p.polygons.map(poly=>poly.map(([x,y])=>[cx+(x-604)*s,cy+(y-310)*s])),stroke:p.stroke*s});
 };
 if(scene==='scale'){
  // Instances branch vertically inside one fixed workspace; never cross the face.
  const spread=ease((t-1700)/1600)*(1-ease((t-5300)/1300));
  addContainer('-primary',604,310,1-.36*spread);
  if(spread>0){addContainer('-upper',604,310-88*spread,.64*spread);addContainer('-lower',604,310+88*spread,.64*spread);}
 }else{
  const dim=scene==='restart'?1-.7*ease(t/1200)*(1-ease((t-4300)/900)):1;
  addContainer('',604,310-(scene==='launch'?72*a:0),1,dim);
 }
 if(scene==='restart'){
  const wrap=ease((t-1400)/1300)*(1-ease((t-4500)/1600));
  if(wrap>0){
   const right=494+180*wrap;
   paths.push({id:'restart-cape',group:'effect',rgb:[142,40,77],stroke:0,erase:false,polygons:[[[470,268],[right,253],[right,366],[478,344],[492,315]]]});
   paths.push({id:'restart-seam',group:'effect',rgb:[199,77,110],stroke:4,erase:false,polygons:[[[right,253],[right-10,310],[right,366]]]});
  }
 }
 const map=new Map(paths.map(p=>[p.id,p]));
 return {...rig,bounds:{left:80,top:60,right:685,bottom:445},paths,eyes:rig.eyes.map(e=>({...e,socket:map.get(e.socket.id),white:map.get(e.white.id),pupil:map.get(e.pupil.id)}))};
}
export function renderDockula(rig,scene='idle',ms=0,options={}){
 const clip=DOCKULA_CLIPS.find(c=>c.id===scene);
 if(!clip)return {ok:false,code:'UNKNOWN_CLIP'};
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(!options.still&&scene!=='idle'&&ms>=clip.duration)return renderDockula(rig,'idle',ms-clip.duration,options);
 const t=options.still?({idle:0,attach:1500,launch:3500,scale:4000,restart:5500}[scene]):ms;
 const caption=scene==='launch'?'Launch · raise the container.':scene==='scale'?'Scale · one becomes three.':scene==='restart'?(t<2700?'Restart · conceal the dim instance.':t<4500?'Restart · held beneath the cape.':'Restart · reveal the restored instance.'):scene==='attach'?'The Count acknowledges you.':'Midnight vigil.';
 return {...renderSvgRig(poseRig(rig,scene,t),options),scene,clip:scene,caption};
}
export function renderStory(rig,ms,options={}){
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 if(options.still)return renderDockula(rig,'scale',4000,options);
 if(ms<3000)return renderDockula(rig,'attach',ms,options);
 for(const [i,s]of ['launch','scale','restart'].entries())if(ms<11000+i*8000)return renderDockula(rig,s,ms-3000-i*8000,options);
 return renderDockula(rig,'idle',ms-27000,options);
}
