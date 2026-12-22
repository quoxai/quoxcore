/** Five-piece package sketch. No tool creation, testing or installation occurs. */
import {ease,pulse,rotate} from '../../acting/v1/pose.mjs';
const mix=(a,b,t)=>a.map((v,i)=>v+(b[i]-v)*t);
export function assemblyState(t,{scene,duration,anchor}){
 const active=['inspect','assemble','rework','handoff'].includes(scene);
 const scale=active?pulse(t,500,650,duration-1800,1200):0;
 const centre=[anchor[0]+64*scale,anchor[1]-20*scale];
 const place=p=>[centre[0]+p[0]*scale,centre[1]+p[1]*scale];
 let offset=[0,0],angle=0,held=false;
 if(scene==='assemble'){
  offset=mix([-36,-65],[0,0],ease((t-3800)/1200));held=t<5300;
 }else if(scene==='rework'){
  if(t<2100)offset=mix([-36,-65],[0,-18],ease((t-900)/1100));
  else if(t<3300)offset=mix([0,-18],[-24,-42],ease((t-2400)/650));
  else offset=mix([-24,-42],[0,0],ease((t-4500)/1100));
  angle=-Math.PI/2*(1-ease((t-3350)/950));held=t<5900;
 }
 const grip=place(rotate([offset[0]+20,offset[1]-13],...offset,angle));
 let farGrip=[482,285];
 if(active){
  const rest=[453,245],retract=scene==='assemble'?ease((t-5300)/600):scene==='rework'?ease((t-5900)/650):1;
  farGrip=mix([482,285],mix(grip,rest,retract),scale);
 }else farGrip=[482-14*pulse(t,600,700,duration-1400,1000),285-22*pulse(t,600,700,duration-1400,1000)];
 const contact=rotate([20,-13],0,0,angle);
 const plugCentre=held?[farGrip[0]-contact[0]*scale,farGrip[1]-contact[1]*scale]:place(offset);
 const actualOffset=scale>.03?[(plugCentre[0]-centre[0])/scale,(plugCentre[1]-centre[1])/scale]:offset;
 const paths=[];
 const add=(id,poly,rgb,erase=false)=>paths.push({id,group:'package',polygons:[poly.map(place)],rgb,stroke:0,erase});
 if(scale>.03){
  const arriving=(start,dx,dy)=>{const u=scene==='assemble'?1-ease((t-start)/950):0;return p=>[p[0]+dx*u,p[1]+dy*u];};
  const connector=[[-76,-17],[-53,-17],[-53,-28],[-44,-28],[-44,30],[-53,30],[-53,19],[-76,19]];
  add('package-connector',connector.map(arriving(800,-55,-30)),[184,205,195]);
  for(let i=0;i<3;i++)add('connector-pin-'+i,[[-86,-13+i*12],[-76,-13+i*12],[-76,-7+i*12],[-86,-7+i*12]].map(arriving(800,-55,-30)),[239,208,136]);
  add('package-housing',[[-44,-29],[36,-29],[48,-17],[48,23],[36,32],[-44,32]],[49,134,142]);
  add('housing-bevel',[[-44,-29],[36,-29],[48,-17],[36,-18],[-36,-18],[-36,25],[-44,32]],[135,208,201]);
  const upper=[[-30,-38],[-7,-38],[-7,-44],[9,-44],[9,-38],[31,-38],[38,-25],[-37,-25]];
  add('package-cover',upper.map(arriving(1750,76,-70)),[227,153,76]);
  add('cover-edge',[[-28,-36],[28,-36],[31,-31],[-29,-31]].map(arriving(1750,76,-70)),[249,204,125]);
  add('package-rail',[[-36,32],[38,32],[42,44],[-38,44]].map(arriving(2650,84,45)),[122,157,157]);
  for(const x of [-24,0,24])add('rail-bolt-'+x,[[x-3,35],[x+3,35],[x+3,40],[x-3,40]].map(arriving(2650,84,45)),[237,219,166]);
  const plug=[[-18,-11],[-6,-18],[8,-18],[18,-7],[18,8],[7,18],[-18,18]];
  add('package-socket',plug.map(([x,y])=>[x*1.18,y*1.18]),[8,13,25],true);
  const insert=plug.map(p=>{const q=rotate(p,0,0,angle);return[q[0]+actualOffset[0],q[1]+actualOffset[1]];});
  add('package-core',insert,[229,184,105]);
  add('core-inlay',[[-10,-7],[5,-7],[10,-1],[10,7],[-10,7]].map(p=>{const q=rotate(p,0,0,angle);return[q[0]+actualOffset[0],q[1]+actualOffset[1]];}),[48,91,105]);
 }
 return{paths,scale,centre,plugCentre,grip,farGrip,held,angle};
}
