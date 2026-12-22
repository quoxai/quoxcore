import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('./meshnet-master.svg',import.meta.url),'utf8'));
const bounds={left:58,top:58,right:615,bottom:441};
export const clips=[
 {id:'watch',duration:5000,title:'Keeping an eye on the mesh.'},
 {id:'route',duration:7200,title:'Follow the route. Demo.'},
 {id:'peer',duration:6200,title:'Checking the other end. Demo.'},
 {id:'gap',duration:6800,title:'A link needs attention. Demo.'},
 {id:'explain',duration:6000,title:'Here is how the paths connect.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
function along(points,u){const d=points.slice(1).map((p,i)=>Math.hypot(p[0]-points[i][0],p[1]-points[i][1])),length=d.reduce((a,b)=>a+b,0);let at=clamp(u)*length;for(let i=0;i<d.length;i++){if(at<=d[i]||i===d.length-1){const f=at/d[i];return[points[i][0]+(points[i+1][0]-points[i][0])*f,points[i][1]+(points[i+1][1]-points[i][1])*f];}at-=d[i];}}
export function poseMeshnet(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.65;
 const h=pulse(t,500,850,d-1600,1200),env=pulse(t,600,950,d-1500,1100);
 const angle=k*(id==='peer'?-.055*h:id==='gap'?.035*h:id==='route'?-.03*h:.012*h);
 const head=p=>{const q=rotate(p,424,302,angle);return[q[0]+(id==='peer'?4*h:0),q[1]];};
 const nearAngle=-k*(id==='route'?.045*env:id==='explain'?.065*env:.018*env),farAngle=k*(id==='peer'?.06*env:.024*env);
 const nearWing=p=>rotate(p,351,288,nearAngle),farWing=p=>rotate(p,393,284,farAngle);
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil')){x+=(id==='route'?-3:id==='gap'?-2:2)*h;y-=(id==='route'?2:0)*h;}
   if(p.id==='brow')y-=(id==='gap'?7:2)*h;
   return head([x,y]);
  }
  if(p.group==='neck'){const q=head([x,y]),w=clamp((325-y)/70);return[x+(q[0]-x)*w,y+(q[1]-y)*w];}
  if(p.group==='near-wing')return nearWing([x,y]);
  if(p.group==='far-wing')return farWing([x,y]);
  if(p.group==='near-front')return rotate([x,y],428,324,-k*(id==='route'?.42*h:id==='explain'?.5*h:.015*env));
  if(p.group==='tail'){const w=clamp((255-x)/150);return[x-2*k*w*env,y+5*k*w*env*Math.sin(t/1100+w*2)];}
  return[x,y];
 }))}));
 const pulses=[];
 const addPulse=(id,at)=>{
  const [x,y]=at,poly=[[-13,-11],[13,-11],[13,11],[-13,11]].map(([dx,dy])=>nearWing([x+dx,y+dy]));
  for(const tint of ['near-strut',...['root','hub','bend','tip'].flatMap(n=>['near-port-'+n+'-rim','near-port-'+n+'-lens'])])paths.push({id:id+'-'+tint,group:'packet',polygons:[poly],rgb:[229,255,218],stroke:0,erase:false,tint});
  pulses.push(at);
 };
 if(id==='route')for(const start of [1250,2650,4050])if(t>=start&&t<=start+1500)addPulse('route-packet-'+start,along([[351,288],[260,235],[218,173],[246,83]],(t-start)/1500));
 if(id==='gap'&&t>=1300&&t<d-1500){addPulse('waiting-packet',along([[351,288],[260,235]],clamp((t-1300)/1200)));}
 if(id==='gap'){
  const warning=pulse(t,2000,500,d-1700,1000);
  const lens=paths.find(p=>p.id==='near-port-hub-lens');
  if(warning>.01)paths.push({...lens,id:'gap-hub-highlight',group:'warning',rgb:lens.rgb.map((v,i)=>Math.round(v+([235,172,76][i]-v)*warning)),tint:lens.id});
 }
 return{...rebuild(master,paths,bounds),scene:id,caption:clip.title,pulses};
}
export function renderMeshnet(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseMeshnet(o.still?3000:ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const meshnet={id:'meshnet',label:'Meshnet',duration:STORY_DURATION,clips,render:renderMeshnet};
