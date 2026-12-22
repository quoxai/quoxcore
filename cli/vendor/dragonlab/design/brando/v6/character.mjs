import {brandPaths} from '../v5/brand.mjs';
import {impactPaths,overlaySparks} from '../v5/impact.mjs';
import {readFileSync} from 'node:fs';
import {parseSvgRig,renderSvgRig} from '../../../factory/svg-rig-contour.mjs';
import {clamp,pulse,rotate,rebuild,locate} from '../../acting/v1/pose.mjs';
const read=file=>parseSvgRig(readFileSync(new URL(file,import.meta.url),'utf8'));
const master=read('../v2/brando-master.svg');
const bounds={left:185,top:42,right:670,bottom:462};
export const clips=[{id:'flair',duration:5000,title:'A brand needs a little confidence.'},{id:'heat',duration:5600,title:'One controlled breath. Warm up the Q.'},{id:'stamp',duration:8600,title:'Make your mark. An offline visual study.'}];
export const STORY_DURATION=clips.reduce((n,c)=>n+c.duration,0);
export function poseBrando(ms,options={}){
 const pos=locate(clips,ms,options.scene);if(!pos)return null;const {clip,t}=pos,id=clip.id,d=clip.duration,k=options.deck?1:.65;
 const h=pulse(t,450,750,d-1300,1200),env=Math.sin(Math.PI*t/d)**2;
 const angle=k*(id==='heat'?-.04*h:.055*h),stamp=id==='stamp'?pulse(t,500,500,1350,650):0;
 const head=p=>rotate(p,380,230,angle);
 const propAt=(p,strike)=>{const w=clamp((p[0]-436)/60);const q=rotate([p[0]+24*w,p[1]-5*w],436,308,k*.80*strike);return [q[0],q[1]+13*k*strike*w];};
 const prop=p=>propAt(p,stamp);
 const markCentre=prop([552,202]);
 const markProp=([x,y])=>[markCentre[0]+x-552,markCentre[1]+y-202];
 const hitCentre=propAt([552,202],1),impact=[hitCentre[0],hitCentre[1]+10];
 const paths=master.paths.filter(p=>!/^iron-(ring|hole|slash)/.test(p.id)).map(p=>({...p,rgb:p.group==='iron'&&!p.erase&&id==='heat'?[255,Math.round(240-105*h),Math.round(129-75*h)]:p.rgb,polygons:p.polygons.map(poly=>poly.map(([x,y])=>{
 if(p.group==='head'||p.group==='eyes'||p.group==='frill'){
  if(p.id.endsWith('-pupil'))x+=(id==='heat'?4:-3)*h;
  if(p.group==='frill'){const r=1+k*.08*h; x=380+(x-380)*r;y=175+(y-175)*r;}
  return head([x,y]);
 }
 if(p.group==='neck'){const q=head([x,y]),w=clamp((282-y)/65);return [x+(q[0]-x)*w,y+(q[1]-y)*w];}
 if(p.group==='iron'||p.group==='far-arm')return prop([x,y]);
 if(p.group==='near-arm')return rotate([x,y],337,302,k*(id==='flair'?.70*h:.25*h));
 if(p.group==='near-wing')return rotate([x,y],334,311,k*.035*env);
 if(p.group==='far-wing')return rotate([x,y],448,313,-k*.03*env);
 if(p.group==='tail'){const w=clamp((x-450)/90);return [x,y+4*k*w*env*Math.sin(t/700)];}
 return [x,y];
 }))}));
 const add=(id,poly,rgb,stroke=0,erase=false)=>paths.push({id,group:'effect',polygons:[poly],rgb,stroke,erase});
 paths.push(...brandPaths('iron-q',552,202,78,110,markProp));
 const breath=id==='heat' ?pulse(t,1400,500,2900,600):0;
 if(breath>.05){const a=head([420,220]);add('breath',[[a[0],a[1]],[a[0]+55*breath,a[1]-10*breath],[a[0]+100*breath,a[1]+3],[a[0]+55*breath,a[1]+12*breath]],[255,113,64]);}
 const mark=id==='stamp'?pulse(t,1000,100,7900,450):0;
 if(mark>.1){
  paths.push(...brandPaths('brand-q',impact[0],impact[1]-8,66,84));
 }
 paths.push(...impactPaths(id==='stamp'?t-1000:-1,...impact));
 return {...rebuild(master,paths,bounds),scene:id,caption:clip.title};
}
export function renderBrando(ms,o={}){if(!Number.isFinite(ms)||ms<0)return{ok:false,code:'INVALID_TIME'};const p=poseBrando(o.still?(o.scene==='stamp'?1100:2400):ms,o);if(!p)return{ok:false,code:'INVALID_SCENE'};const streaks=p.paths.filter(p=>p.group==='impact');const result=renderSvgRig({...p,paths:p.paths.filter(p=>!p.id.startsWith('spark-')&&!p.id.startsWith('ember-'))},o);return{...result,frame:overlaySparks(result.frame,result.geometry,streaks,o.mono),scene:p.scene,caption:p.caption};}
export const brando={id:'brando',label:'Brando',duration:STORY_DURATION,clips,render:renderBrando};
