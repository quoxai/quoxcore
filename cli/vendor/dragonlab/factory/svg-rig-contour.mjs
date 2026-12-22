/** Shared authored SVG → original Q cells, supporting independently owned eyes. */
import {flattenPath,sampleShape} from '../design/stage3/svg-coverage.js';
import {makeField,fieldToCells} from '../vendor/quox-dragon/qart.js';
const attr=(s,k)=>s.match(new RegExp(`(?:^|\\s)${k}="([^"]*)"`))?.[1];
export function parseSvgRig(svg,{requireEyes=true}={}){
 if(!svg.includes('viewBox="0 0 800 480"'))throw Error('Expected authored 800x480 master');
 const ids=new Set(),groups=new Map(),stack=[];
 for(const [tag]of svg.matchAll(/<g\s[^>]*>|<\/g>|<path\s[^>]*\/>/g)){
  if(tag.startsWith('<g '))stack.push(attr(tag,'id'));else if(tag==='</g>')stack.pop();else groups.set(attr(tag,'id'),stack.at(-1));
 }
 const paths=[...svg.matchAll(/<path\s[^>]*\/>/g)].map(([tag])=>{
  const id=attr(tag,'id'),d=attr(tag,'d'),stroke=attr(tag,'stroke'),fill=attr(tag,'fill');
  if(!id||ids.has(id)||!d)throw Error('Every path requires unique id and geometry');ids.add(id);
  const colour=stroke||fill;if(!/^#[0-9a-f]{6}$/i.test(colour))throw Error('Explicit hex colour required');
  const width=stroke?Number(attr(tag,'stroke-width')):0;
  if(!Number.isFinite(width)||width<0||width>30)throw Error('Invalid stroke width');
  return {id,group:groups.get(id),polygons:flattenPath(d),rgb:[1,3,5].map(i=>parseInt(colour.slice(i,i+2),16)),stroke:width,erase:colour==='#080d19'};
 });
 const eyes=paths.filter(p=>p.id.endsWith('-eye-socket')).map(p=>{
  const name=p.id.slice(0,-11),white=paths.find(p=>p.id===name+'-eye-white'),pupil=paths.find(p=>p.id===name+'-pupil');
  if(!white||!pupil)throw Error('Every eye needs white and pupil');return {name,socket:p,white,pupil};
 });
 if(!paths.length||(requireEyes&&!eyes.length))throw Error('Missing anatomy or eyes');
 const points=paths.flatMap(p=>p.polygons.flat());
 const x=points.map(p=>p[0]),y=points.map(p=>p[1]);
 return {paths,eyes,bounds:{left:Math.min(...x),top:Math.min(...y),right:Math.max(...x),bottom:Math.max(...y)}};
}
export function renderSvgRig(rig,{cols=39,rows=11,mono=false}={}){
 if(!Number.isSafeInteger(cols)||!Number.isSafeInteger(rows)||cols<28||rows<10||cols>200||rows>72)throw RangeError('Art needs 28–200 columns and 10–72 rows');
 if(typeof mono!=='boolean')throw TypeError('mono must be boolean');
 const W=cols*2,H=rows*4,{left,top,right,bottom}=rig.bounds;
 const scale=Math.min((W-4)/(right-left),(H-4)/(bottom-top));
 const geometry={W,H,scale,ox:(W-(right-left)*scale)/2-left*scale,oy:(H-(bottom-top)*scale)/2-top*scale};
 const field=makeField(W,H),labels=new Array(W*H).fill(''),colour=new Array(W*H).fill(null);
 const coverage=p=>{const indices=[];sampleShape(p.polygons,{...geometry,stroke:p.stroke},(x,y)=>indices.push(y*W+x));return indices;};
 const eyeIds=new Set(rig.eyes.flatMap(e=>[e.socket.id,e.white.id,e.pupil.id]));
 const highlights=new Map();
 let tintLayer=0;
 function paint(p){
  if(p.tint&&mono)return;
  if(p.tint)tintLayer++;
  for(const i of coverage(p)){
   if(p.tint){
    if(field.v[i]&&labels[i]===p.tint){colour[i]=p.rgb;highlights.set(i,tintLayer);}
   }else{
    field.v[i]=p.erase?0:1;
    labels[i]=p.id;
    colour[i]=p.rgb;
    highlights.delete(i);
   }
  }
 }
 for(const p of rig.paths)if(!eyeIds.has(p.id))paint(p);
 // Track eye cells for diagnostics; carve only the curved socket coverage.
 const owned=new Set();
 for(const e of rig.eyes)for(const i of coverage(e.socket))owned.add(Math.floor(i%W/2)+Math.floor(Math.floor(i/W)/4)*cols);
 // Preserve facial dots outside each authored socket. Cell colour still prioritizes eye white.
 for(const e of rig.eyes)paint(e.socket);
 const pupilDots={};
 for(const e of rig.eyes){
  paint(e.white);let dots=coverage(e.pupil);
  if(!dots.length){
   // Optical correction is local to THIS eye; no Lucid-specific coordinates.
   const points=e.pupil.polygons.flat(),cx=points.reduce((n,p)=>n+p[0],0)/points.length,cy=points.reduce((n,p)=>n+p[1],0)/points.length;
   let best=-1,d=Infinity;
   for(let i=0;i<labels.length;i++)if(labels[i]===e.white.id&&field.v[i]){const q=(i%W+.5-(geometry.ox+cx*scale))**2+(Math.floor(i/W)+.5-(geometry.oy+cy*scale))**2;if(q<d){best=i;d=q;}}
   if(best>=0)dots=[best];
  }
  for(const i of dots){field.v[i]=0;labels[i]=e.pupil.id;colour[i]=null;}
  pupilDots[e.name]=dots.length;
 }
 const frame=fieldToCells(field,{color:false,quant:false});let ink=0;
 for(let y=0;y<rows;y++)for(let x=0;x<cols;x++){
  const c=frame[y][x];c.bg=null;c.rgb=null;let chosen=-1,rank=-1;
  for(let dy=0;dy<4;dy++)for(let dx=0;dx<2;dx++){const i=(y*4+dy)*W+x*2+dx;if(!field.v[i])continue;const r=labels[i].endsWith('-eye-white')?Infinity:highlights.get(i)||0;if(r>rank){rank=r;chosen=i;}}
  if(chosen>=0){ink++;if(!mono)c.rgb=[...colour[chosen]];}
 }
 return {ok:true,frame,geometry,metrics:{cols,rows,ink,pupilDots,eyeOwnedCells:owned.size},visualOnly:true,demo:true};
}
