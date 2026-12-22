import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
import {meshnet as original,poseMeshnet as originalPose,clips as originalClips} from '../v1/character.mjs';
const master=parseSvgRig(readFileSync(new URL('../v1/meshnet-master.svg',import.meta.url),'utf8'));
const bounds={left:58,top:58,right:615,bottom:441};
export const clips=[
 originalClips[0],originalClips[1],
 {id:'handshake',duration:8200,title:'Outward call, returning reply. Demo.'},
 originalClips[2],
 {id:'reply',duration:7800,title:'A reply ripples down the tail. Demo.'},
 originalClips[3],
 {id:'detour',duration:9000,title:'Taking the long way round. Demo.'},
 originalClips[4],
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
const legacy=new Set(originalClips.map(c=>c.id));
const NEAR=[[351,288],[260,235],[218,173],[246,83]];
const FAR=[[393,284],[443,214],[512,159],[570,126]];
const DETOUR=[[351,288],[260,235],[186,224],[118,151],[218,173],[246,83]];
const TAIL=[];
for(const [a,b,c]of [[[241,354],[204,354],[190,374]],[[190,374],[164,379],[151,361]],[[151,361],[131,352],[119,353]]])for(let i=0;i<=24;i++){const u=i/24,v=1-u;TAIL.push([v*v*a[0]+2*v*u*b[0]+u*u*c[0],v*v*a[1]+2*v*u*b[1]+u*u*c[1]]);}
TAIL.push([110,335],[123,315],[145,319]);
function along(points,u){const distances=points.slice(1).map((p,i)=>Math.hypot(p[0]-points[i][0],p[1]-points[i][1])),length=distances.reduce((a,b)=>a+b,0);let at=clamp(u)*length;for(let i=0;i<distances.length;i++){if(!distances[i])continue;if(at<=distances[i]||i===distances.length-1){const f=at/distances[i];return[points[i][0]+(points[i+1][0]-points[i][0])*f,points[i][1]+(points[i+1][1]-points[i][1])*f];}at-=distances[i];}}
const outgoing=[229,255,218],returning=[148,218,255],alternative=[222,194,255];
export function poseMeshnet(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.65;
 if(legacy.has(id))return originalPose(t,{...o,scene:id});
 const h=pulse(t,550,850,d-1700,1200),env=pulse(t,750,1000,d-1500,1000);
 const notice=pulse(t,900,650,2300,850),reply=pulse(t,3650,650,d-2200,1000);
 if(h===0&&env===0)return{...originalPose(0,{...o,scene:'watch'}),scene:id,caption:clip.title,pulses:[]};
 const angle=k*(id==='handshake'?-.05*notice+.035*reply:id==='detour'?.04*notice-.04*reply:-.045*notice+.035*reply);
 const head=p=>rotate(p,424,302,angle);
 const nearAngle=-k*(id==='detour'?.075*env:.06*env),farAngle=k*(id==='handshake'?.07*env:.055*env);
 const nearWing=p=>rotate(p,351,288,nearAngle),farWing=p=>rotate(p,393,284,farAngle);
 const tail=p=>{const [x,y]=p,w=clamp((255-x)/150),wave=Math.sin(t/1000+w*2);return[x-3*k*w*env,y+(id==='reply'?9:7)*k*w*env*wave];};
 const paw=-k*(id==='detour'?.54*reply:.42*notice+.18*reply);
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil')){x+=3*notice-3*reply;y-=2*notice;}
   if(p.id==='brow')y-=(id==='detour'?7*notice:3*notice+2*reply);
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((325-y)/70);return[x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-wing')return nearWing([x,y]);
  if(p.group==='far-wing')return farWing([x,y]);
  if(p.group==='near-front')return rotate([x,y],428,324,paw);
  if(p.group==='tail')return tail([x,y]);
  return[x,y];
 }))}));
 const pulses=[];
 const addPacket=(name,region,at,rgb,phase)=>{
  const transform=region==='near'?nearWing:region==='far'?farWing:tail;
  const poly=[[-13,-11],[13,-11],[13,11],[-13,11]].map(([dx,dy])=>transform([at[0]+dx,at[1]+dy]));
  const targets=region==='tail'?['braid-a','tail-edge','tail','tail-tip']:paths.filter(p=>p.id===region+'-strut'||p.id.startsWith(region+'-port-')&&(p.id.endsWith('-rim')||p.id.endsWith('-lens'))).map(p=>p.id);
  for(const tint of targets)paths.push({id:name+'-'+tint,group:'packet',polygons:[poly],rgb,stroke:0,erase:false,tint});
  pulses.push({region,at,rgb,phase});
 };
 const travel=(name,region,route,start,duration,rgb,phase,reverse=false)=>{if(t>=start&&t<=start+duration)addPacket(name,region,along(reverse?[...route].reverse():route,(t-start)/duration),rgb,phase);};
 if(id==='handshake'){
  travel('near-request','near',NEAR,1200,1600,outgoing,'request');
  travel('far-request','far',FAR,1700,1600,outgoing,'request');
  travel('far-reply','far',FAR,3650,1600,returning,'reply',true);
  travel('near-reply','near',NEAR,4100,1600,returning,'reply',true);
 }
 if(id==='reply'){
  travel('incoming','far',FAR,1100,1600,returning,'reply',true);
  travel('tail-return','tail',TAIL,3000,2400,returning,'tail');
 }
 if(id==='detour'){
  if(t>=1200&&t<3050)addPacket('paused','near',along(NEAR.slice(0,2),clamp((t-1200)/1100)),outgoing,'pause');
  travel('alternate-route','near',DETOUR,3350,3000,alternative,'detour');
  const warning=pulse(t,1700,500,6200,1000),lens=paths.find(p=>p.id==='near-port-hub-lens');
  if(warning>.01)paths.push({...lens,id:'detour-hub-highlight',group:'warning',rgb:lens.rgb.map((v,i)=>Math.round(v+([235,172,76][i]-v)*warning)),tint:lens.id});
 }
 return{...rebuild(master,paths,bounds),scene:id,caption:clip.title,pulses};
}
export function renderMeshnet(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseMeshnet(o.still?3000:ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const meshnet={...original,duration:STORY_DURATION,clips,render:renderMeshnet};
