/** Pure, bounded atom → graph illustration. It contains no repository data or I/O. */
import {clamp,ease} from '../../acting/v1/pose.mjs';
const TAU=Math.PI*2,CENTRE=[608,298];
const layout=[[0,0,0],[-52,-70,20],[70,-45,-18],[63,55,24],[-37,78,-16],[-82,5,12]];
const edges=[[0,1],[0,2],[0,3],[1,4],[3,5],[2,5],[4,5]];
const lerp=(a,b,t)=>a.map((v,i)=>v+(b[i]-v)*t);
const circle=([x,y],r,n=28)=>Array.from({length:n},(_,i)=>[x+r*Math.cos(i*TAU/n),y+r*Math.sin(i*TAU/n)]);
const shape=(id,polygons,rgb,stroke=0)=>({id,group:'map',polygons,rgb,stroke,erase:false});
const line=(id,a,b,rgb,width)=>shape(id,[[a,b]],rgb,width);
const disc=(id,at,r,rgb)=>shape(id,[circle(at,r)],rgb);
const ring=(id,at,r,rgb,width)=>shape(id,[circle(at,r),circle(at,Math.max(.1,r-width))],rgb);
const cool=[107,192,215],bright=[218,255,241],violet=[176,151,247],dim=[83,116,160];
export function buildProjection(t,{scene,duration,origin}){
 if(scene==='survey')return{paths:[],mode:'none',expansion:0};
 const start=scene==='unfold'?2000:1300;
 const expansion=ease((t-start)/1100)*(1-ease((t-(duration-1700))/1000));
 if(expansion<=.06)return{paths:[],mode:'none',expansion};
 const graph=scene==='atomic'?0:scene==='unfold'?ease((t-5200)/1300):1;
 const point=p=>[origin[0]+(p[0]-origin[0])*expansion,origin[1]+(p[1]-origin[1])*expansion];
 const projectCircle=(id,p,r,rgb)=>disc(id,point(p),r*expansion,rgb);
 const projectRing=(id,p,r,rgb,w=4)=>ring(id,point(p),r*expansion,rgb,w*expansion);
 const yaw=.18*Math.sin((t-start)/1350),co=Math.cos(yaw),si=Math.sin(yaw);
 const graphNodes=layout.map(([x,y,z])=>{const xx=x*co+z*si,zz=z*co-x*si;return[CENTRE[0]+xx,CENTRE[1]+y*.92-zz*.22];});
 const planes=[0,Math.PI/3,-Math.PI/3],orbits=[],satellites=[];
 for(let i=0;i<3;i++){
  const phi=planes[i]+.09*Math.sin(t/1600),cp=Math.cos(phi),sp=Math.sin(phi);
  const at=a=>{const u=82*Math.cos(a),v=26*Math.sin(a);return[CENTRE[0]+u*cp-v*sp,CENTRE[1]+u*sp+v*cp,Math.sin(a)];};
  if(graph<.98){
   // Split each loop into front/back arcs. Trim the arcs as the graph takes over.
   let chain=[],front;
   const finish=()=>{if(chain.length>1)orbits.push({...shape('orbit-'+i+'-'+orbits.length,[chain.map(p=>point(p))],front?cool:dim,(front?6:4)*expansion*(1-.6*graph)),front});};
   const segments=Math.max(2,Math.ceil(48*(1-graph)));
   for(let j=0;j<=segments;j++){
    const a=j*TAU/48,p=at(a),next=p[2]>=0;
    if(front!==undefined&&next!==front){chain.push(p);finish();chain=[p];}else chain.push(p);
    front=next;
   }
   finish();
  }
  const particle=at(t/(650+i*90)+i*2.1),where=lerp(particle.slice(0,2),graphNodes[i+1],graph);
  satellites.push({where,front:particle[2]>=0||graph>.5,id:i+1});
 }
 const paths=[line('projection-beam',origin,point(CENTRE),[89,141,176],4*expansion)];
 paths.push(...orbits.filter(p=>!p.front));
 const active=scene==='focus'?[0,2]:scene==='gap'?[0,1,2,5]:[0,1,2,3,4,5];
 const missing=scene==='gap'?5:-1;
 if(graph>.01){
  const leaf=ease((graph-.28)/.72);
  const positions=graphNodes.map((p,i)=>i>3?lerp(CENTRE,p,leaf):i>0?satellites[i-1].where:p);
  const graphEdges=scene==='gap'?[[0,1],[0,2],[2,5]]:edges.filter(([a,b])=>active.includes(a)&&active.includes(b));
  for(const [a,b]of graphEdges){
   if(leaf<.05&&(a>3||b>3))continue;
   const from=point(positions[a]),target=point(positions[b]);
   if(b===missing){
    for(let j=0;j<4;j++)paths.push(line('graph-gap-'+j,lerp(from,target,j/5),lerp(from,target,j/5+.10),dim,5*expansion*graph));
   }else paths.push(line('graph-edge-'+a+'-'+b,from,target,cool,5.5*expansion*graph));
  }
  if(scene==='trace'){
   const route=[0,2,5,4],travel=clamp((t-1800)/2800)*3,segment=Math.min(2,Math.floor(travel));
   for(let i=0;i<=segment;i++){
    const from=point(positions[route[i]]),to=point(positions[route[i+1]]),u=i<segment?1:travel-i;
    paths.push(line('graph-hot-edge-'+i,from,lerp(from,to,u),bright,7*expansion));
   }
   const at=lerp(positions[route[segment]],positions[route[segment+1]],travel-segment);
   paths.push(projectCircle('graph-tracer',at,9,bright));
   if(travel>2.9)paths.push(projectRing('graph-selection',positions[4],24,bright));
  }
  for(const i of active.filter(i=>i>0)){
   if(i>3&&leaf<.05)continue;
   const size=i>3?leaf:1,where=positions[i];
   paths.push(projectRing('graph-ring-'+i,where,15*size,i===missing?dim:cool,4*size));
   if(i!==missing)paths.push(projectCircle('graph-node-'+i,where,7*size,bright));
  }
  if(scene==='focus')paths.push(projectRing('graph-selection',positions[2],25,bright));
 }
 function electron(s){
  return[projectRing('electron-halo-'+s.id,s.where,15,s.front?cool:dim,3),projectCircle('electron-'+s.id,s.where,s.front?11:10,s.front?bright:violet)];
 }
 if(graph<.96)for(const s of satellites.filter(s=>!s.front))paths.push(...electron(s));
 paths.push(projectRing('nucleus-halo',CENTRE,28,[80,144,174],3));
 paths.push(projectCircle('projection-nucleus',CENTRE,18,[121,221,219]));
 paths.push(projectCircle('nucleon-a',[CENTRE[0]-6,CENTRE[1]-4],7,bright));
 paths.push(projectCircle('nucleon-b',[CENTRE[0]+7,CENTRE[1]-3],6,violet));
 paths.push(projectCircle('nucleon-c',[CENTRE[0],CENTRE[1]+7],6,bright));
 paths.push(...orbits.filter(p=>p.front));
 if(graph<.96)for(const s of satellites.filter(s=>s.front))paths.push(...electron(s));
 return{paths,mode:graph===0?'atomic':graph>=1?'graph':'resolve',expansion,graph};
}
