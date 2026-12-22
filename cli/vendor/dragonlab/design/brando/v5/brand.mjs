import {readFileSync} from 'node:fs';
import {flattenPath} from '../../stage3/svg-coverage.js';
const source=JSON.parse(readFileSync(new URL('../v4/quox-mark.json',import.meta.url),'utf8'));
export const BRAND_COLORS=source.gradient;
const shapes=source.paths.map((d,i)=>flattenPath(d).map(poly=>poly.map(([x,y])=>i<2?[96+x*.72,30+y*.72]:[50+x,200+y])));
export function brandPaths(prefix,cx,cy,width,height,transform=p=>p,{outline=false}={}){
 const s=Math.min(width/620,height/780),map=([x,y])=>transform([cx+(x-310)*s,cy+(y-400)*s]);
 const out=[];
 for(let i=0;i<shapes.length;i++){
  const polygons=shapes[i].map(poly=>poly.map(map)),id=prefix+'-'+(i<2?'horn-'+i:'letter');
  if(outline)out.push({id:id+'-rim',group:'brand',polygons,rgb:[8,13,25],stroke:4,erase:true});
  if(i<2)out.push({id:id+'-optical',group:'brand',polygons,rgb:BRAND_COLORS[0],stroke:2.2,erase:false});
  out.push({id,group:'brand',polygons,rgb:BRAND_COLORS[0],stroke:0,erase:false});
  for(let j=0;j<14;j++){
   const x0=cx+(j/14*620-310)*s,x1=cx+((j+1)/14*620-310)*s;
   const rgb=BRAND_COLORS[0].map((v,k)=>Math.round(v+(BRAND_COLORS[1][k]-v)*(j+.5)/14));
   out.push({id:id+'-gradient-'+j,group:'brand',tint:id,polygons:[[[x0,cy-410*s],[x1,cy-410*s],[x1,cy+410*s],[x0,cy+410*s]].map(transform)],rgb,stroke:0,erase:false});
   if(i<2)out.push({...out.at(-1),id:id+'-optical-gradient-'+j,tint:id+'-optical'});
  }
 }
 return out;
}
