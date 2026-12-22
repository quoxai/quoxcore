import {readFileSync} from 'node:fs';
import {clamp,ease,pulse} from '../../acting/v1/pose.mjs';
export const registry=JSON.parse(readFileSync(new URL('./implants.json',import.meta.url),'utf8'));
export const byId=new Map(registry.implants.map(i=>[i.id,i]));
export const inspected=['quox-sense','quox-memory','quox-executive'];
export const traceIds=['quox-sense','quox-memory','quox-nucleus','quox-brain2'];
// Undirected connector metadata from the registry. These are not execution-flow arrows.
export const traceLinks=[['quox-sense','quox-memory'],['quox-sense','quox-nucleus'],['quox-memory','quox-brain2'],['quox-nucleus','quox-brain2']];
for(const [a,b]of traceLinks)if(!(byId.get(a)?.connectedTo.includes(b)||byId.get(b)?.connectedTo.includes(a)))throw Error('Undeclared implant relation '+a+' / '+b);
const mint=[194,255,217],green=[44,183,151],copper=[255,186,119],dim=[42,119,108],black=[8,13,25];
export function inspectionState(t,id,d){
 const open=pulse(t,750,1150,d-1800,1000);
 const selected=id==='implants'?Math.min(2,Math.floor(clamp((t-2100)/4700)*3)):id==='trace'?Math.min(3,Math.floor(clamp((t-2100)/4700)*4)):-1;
 return{open,selected,link:id==='trace'?traceLinks[selected]:null,unknown:id==='unknown',phase:id};
}
export function inspectionGeometry(state){
 const core=[],projection=[];
 const add=(target,id,poly,rgb,erase=false,stroke=0)=>target.push({id,group:target===core?'core-inspection':'implant',polygons:[poly],rgb,erase,stroke});
 const line=(target,id,a,b,rgb,width=3)=>add(target,id,[a,b],rgb,false,width);
 const open=state.open;if(open<.025)return{core,projection};
 const hex=(x,y,r)=>[[x-r,y-r*.45],[x,y-r],[x+r,y-r*.45],[x+r,y+r*.45],[x,y+r],[x-r,y+r*.45]];
 const chest=p=>p.map(([x,y])=>[350+(x-350)*open,y]);
 add(core,'core-hatch',chest(hex(350,323,29)),copper);
 add(core,'core-aperture',chest(hex(350,323,23)),black,true);
 add(core,'core-chip',chest([[340,313],[358,313],[358,333],[340,333]]),mint);
 add(core,'core-chip-cut',chest([[345,318],[353,318],[353,328],[345,328]]),black,true);
 for(let i=0;i<3;i++){
  add(core,'core-pin-left-'+i,chest([[330,315+i*7],[339,315+i*7],[339,318+i*7],[330,318+i*7]]),green);
  add(core,'core-pin-right-'+i,chest([[359,315+i*7],[368,315+i*7],[368,318+i*7],[359,318+i*7]]),green);
 }
 // Projection comes from the inspection aperture; the dashed tether is theatrical, not an implant relation.
 for(let i=0;i<4;i++)line(projection,'projection-tether-'+i,[385+i*23,323-i*6],[395+i*23,321-i*6],dim,2.5);
 const scale=poly=>poly.map(([x,y])=>[580+(x-580)*open,y]);
 const box=(id,x,y,w,h,lit,unknown=false)=>{
  const c=lit?copper:green,left=x-w/2,right=x+w/2,top=y-h/2,bottom=y+h/2;
  add(projection,id+'-shell',scale([[left,top+7],[left+7,top],[right-7,top],[right,top+7],[right,bottom-7],[right-7,bottom],[left+7,bottom],[left,bottom-7]]),c);
  add(projection,id+'-window',scale([[left+5,top+5],[right-5,top+5],[right-5,bottom-5],[left+5,bottom-5]]),black,true);
  for(const dx of [-w*.25,0,w*.25])for(const sy of [-1,1])add(projection,id+'-pin-'+dx+'-'+sy,scale([[x+dx-2,y+sy*h/2],[x+dx+2,y+sy*h/2],[x+dx+2,y+sy*(h/2+6)],[x+dx-2,y+sy*(h/2+6)]]),mint);
  if(unknown){
   // Empty data window: no invented metric and no automatic repair/success transition.
   add(projection,id+'-unknown-frame',scale([[x+5,y-15],[right-9,y-15],[right-9,y+15],[x+5,y+15]]),copper);
   add(projection,id+'-unknown-cut',scale([[x+9,y-11],[right-13,y-11],[right-13,y+11],[x+9,y+11]]),black,true);
  }
 };
 const stroke=(id,p,c=mint,w=6)=>{const q=scale(p);add(projection,id,q,c,false,w);};
 const symbol=(id,x,y,small=false)=>{
  const s=small?.72:1;
  const p=poly=>poly.map(([dx,dy])=>[x+dx*s,y+dy*s]);
  if(id==='quox-sense')stroke('glyph-'+id,p([[-22,2],[-14,2],[-8,-10],[0,11],[8,-13],[15,2],[23,2]]));
  else if(id==='quox-memory')for(let i=0;i<3;i++)add(projection,'glyph-'+id+'-'+i,scale(p([[-21,-18+i*15],[18,-18+i*15],[23,-10+i*15],[-16,-10+i*15]])),mint);
  else if(id==='quox-executive'){
   stroke('glyph-'+id+'-trunk',p([[0,-17],[0,4],[-19,4],[-19,17]]));stroke('glyph-'+id+'-branch',p([[0,4],[20,4],[20,17]]));
   for(const dx of [-19,20])add(projection,'glyph-'+id+'-'+dx,scale(p([[dx-4,12],[dx+4,12],[dx+4,20],[dx-4,20]])),mint);
  }else if(id==='quox-nucleus'){
   stroke('glyph-'+id+'-left',p([[-8,-14],[-21,0],[-8,14]]));stroke('glyph-'+id+'-right',p([[8,-14],[21,0],[8,14]]));
  }else if(id==='quox-brain2'){
   stroke('glyph-'+id+'-links',p([[-17,-10],[15,-10],[0,15],[-17,-10]]));
   for(const [dx,dy]of [[-17,-10],[15,-10],[0,15]])add(projection,'glyph-'+id+'-'+dx,scale(p([[dx-4,dy-4],[dx+4,dy-4],[dx+4,dy+4],[dx-4,dy+4]])),mint);
  }else if(id==='quox-guard')stroke('glyph-'+id,p([[-22,-18],[-3,-13],[-4,7],[-13,20],[-24,8],[-24,-18]]));
 };
 if(state.phase==='core'){
  add(projection,'projected-core-shell',scale(hex(580,255,63)),copper);
  add(projection,'projected-core-cut',scale(hex(580,255,54)),black,true);
  box('projected-core-chip',580,255,60,62,true);
  for(let i=0;i<3;i++)stroke('projected-core-bus-'+i,[[556,244+i*12],[604,244+i*12]],mint,4);
 }else if(state.phase==='implants'){
  inspected.forEach((id,i)=>{const y=172+i*88;box('module-'+id,580,y,108,62,i===state.selected);symbol(id,580,y);});
 }else if(state.phase==='trace'){
  const positions={'quox-sense':[532,210],'quox-memory':[628,210],'quox-nucleus':[532,332],'quox-brain2':[628,332]};
  traceLinks.forEach(([a,b],i)=>line(projection,'registry-link-'+a+'-'+b,...[positions[a],positions[b]].map(p=>[580+(p[0]-580)*open,p[1]]),i===state.selected?copper:dim,i===state.selected?5:3));
  traceIds.forEach(id=>{const [x,y]=positions[id];box('module-'+id,x,y,76,58,state.link.includes(id));symbol(id,x,y,true);});
 }else if(state.phase==='unknown'){
  box('module-quox-guard',580,255,124,90,true,true);symbol('quox-guard',566,255);
 }
 return{core,projection};
}
export function inspectionCaption(state){
 if(state.phase==='core')return'Expose the core, then inspect. Sketch.';
 if(state.phase==='implants')return byId.get(inspected[state.selected]).name+' / implant inspection sketch.';
 if(state.phase==='trace')return state.link.map(id=>byId.get(id).name).join(' / ')+' / declared link; sketch.';
 return'QuoxGuard / unknown telemetry rehearsal.';
}
