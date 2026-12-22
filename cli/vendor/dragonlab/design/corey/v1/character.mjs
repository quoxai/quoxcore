import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate,ease} from '../../acting/v1/pose.mjs';
const master=parseSvgRig(readFileSync(new URL('./corey-master.svg',import.meta.url),'utf8'));
const bounds={left:118,top:12,right:690,bottom:470};
export const clips=[
 {id:'wake',duration:4800,title:'Let us look inside.'},
 {id:'reflect',duration:7600,title:'Through the looking glass. Sketch.'},
 {id:'inspect',duration:9200,title:'Unfold the component map. Sketch.'},
 {id:'consider',duration:6200,title:'An empty place is still a finding. Sketch.'},
 {id:'rest',duration:5200,title:'A little reflection, then rest.'},
];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function mirrorState(t,id,d){
 const open=id==='wake'?0:pulse(t,800,1100,d-1800,1000);
 const map=id==='inspect'?ease((t-2600)/1400):id==='consider'?1:0;
 return{open,map,portrait:1-map,tilt:id==='reflect'?Math.sin(t/950)*.035*open:0,scan:id==='inspect'?Math.floor(clamp((t-3800)/2600)*4):-1,missing:id==='consider'?3:-1};
}
export function mirrorGeometry(state){
 const paths=[],cx=580,cy=253;
 const add=(id,poly,rgb,erase=false)=>paths.push({id,group:'mirror',polygons:[poly.map(([x,y])=>[cx+(x-cx)*state.open,y])],rgb,stroke:0,erase});
 if(state.open<.025)return paths;
 add('mirror-rim',[[580,168],[645,253],[580,338],[515,253]],[163,251,214]);
 add('mirror-aperture',[[580,180],[635,253],[580,326],[525,253]],[8,13,25],true);
 add('mirror-copper',[[580,168],[645,253],[638,253],[580,179],[552,211],[548,207]],[255,186,119]);
 add('mirror-facet',[[534,252],[578,190],[565,223],[541,259]],[42,133,121]);
 if(state.portrait>.025){
  const transform=poly=>poly.map(p=>{const q=rotate(p,580,250,state.tilt);return[580+(q[0]-580)*state.portrait,253+(q[1]-253)*state.portrait];});
  const face=(id,p,c,erase=false)=>add(id,transform(p),c,erase);
  face('reflection-head',[[559,235],[572,216],[590,215],[607,232],[603,251],[584,264],[562,254]],[94,226,170]);
  face('reflection-muzzle',[[566,239],[550,246],[551,257],[575,264],[588,256]],[202,255,210]);
  face('reflection-horns',[[571,219],[567,205],[573,194],[576,214],[590,216],[598,201],[601,210],[598,230]],[214,255,218]);
  face('reflection-neck',[[578,260],[598,253],[598,280],[585,295],[566,281]],[126,239,195]);
  face('reflection-eye-white',[[559,232],[574,222],[588,234],[586,250],[567,253]],[240,255,225]);
  face('reflection-pupil',[[569,230],[581,230],[581,248],[569,248]],[8,13,25],true);
 }
 if(state.map>.025){
  const nodes=[[580,201],[544,245],[580,254],[615,245],[580,302]];
  const grow=p=>[cx+(p[0]-cx)*state.map,cy+(p[1]-cy)*state.map];
  for(const [i,j]of [[0,2],[1,2],[2,3],[2,4],[0,3]]){
   const a=grow(nodes[i]),b=grow(nodes[j]),dx=b[0]-a[0],dy=b[1]-a[1],len=Math.hypot(dx,dy)||1,nx=-dy/len*2.4,ny=dx/len*2.4;
   add('map-edge-'+i+'-'+j,[[a[0]+nx,a[1]+ny],[b[0]+nx,b[1]+ny],[b[0]-nx,b[1]-ny],[a[0]-nx,a[1]-ny]],[60,161,141]);
  }
  nodes.forEach((p,i)=>{const [x,y]=grow(p),r=(i===2?18:11)*state.map,diamond=[[x,y-r],[x+r,y],[x,y+r],[x-r,y]];
   add('map-node-'+i,diamond,i===state.scan||i===state.missing?[255,188,116]:[184,255,214]);
   if(i===state.missing)add('map-missing-cut',[[x,y-r+3],[x+r-3,y],[x,y+r-3],[x-r+3,y]],[8,13,25],true);
  });
 }
 return paths;
}
export function poseCorey(ms,o={}){
 const pos=locate(clips,ms,o.scene);if(!pos)return null;
 const {clip,t}=pos,id=clip.id,d=clip.duration,k=o.deck?1:.65;
 const h=pulse(t,500,850,d-1600,1100),env=pulse(t,650,900,d-1500,1000);
 const a=pulse(t,1000,600,2400,800),b=pulse(t,3200,650,d-1800,1000);
 const angle=k*(id==='wake'?-.04*h:id==='reflect'?.035*a-.025*b:id==='consider'?.065*h:id==='inspect'?-.025*a+.025*b:.02*h);
 const head=p=>rotate(p,351,238,angle);
 const near=k*(id==='consider'?-.36*h:id==='wake'?-.20*h:.12*env),far=k*(id==='reflect'?-.20*h:id==='inspect'?-.12*a-.22*b:id==='rest'?.10*h:-.04*env);
 const paths=master.paths.map(p=>({...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
  if(p.group==='head'||p.group==='eyes'){
   if(p.id.endsWith('-pupil'))x+=(id==='wake'?1:id==='consider'?-2:3)*h;
   if(p.id==='brow')y-=(id==='consider'?5:2)*h;
   return head([x,y]);
  }
  if(p.group==='neck'){
   if(p.id.startsWith('collar'))return[x,y];
   const q=head([x,y]),w=clamp((284-y)/66);return[x+(q[0]-x)*w,y+(q[1]-y)*w];
  }
  if(p.group==='near-arm')return rotate([x,y],309,305,near);
  if(p.group==='far-arm')return rotate([x,y],372,302,far);
  if(p.group==='near-wing')return rotate([x,y],297,309,-k*.022*env);
  if(p.group==='far-wing')return rotate([x,y],373,305,k*.015*env);
  if(p.group==='tail'){const w=clamp((290-x)/155);return[x,y+4*k*w*env*Math.sin(t/1400+w*2)];}
  return[x,y];
 }))}));
 const mirror=mirrorState(t,id,d);
 return{...rebuild(master,[...paths,...mirrorGeometry(mirror)],bounds),scene:id,caption:clip.title,mirror};
}
export function renderCorey(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const frozen=o.scene==='inspect'?6200:3200,p=poseCorey(o.still?frozen:ms,o);return p?{...renderSvgRig(p,o),scene:p.scene,caption:p.caption}:{ok:false,code:'INVALID_SCENE'};}
export const corey={id:'corey',label:'Corey',duration:STORY_DURATION,clips,render:renderCorey};
