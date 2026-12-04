import {renderSeer as renderV2,SEER_CLIPS as V2_CLIPS} from '../v2/character.mjs';
const ease=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x);};
export const SEER_CLIPS=[...V2_CLIPS,{id:'eight',title:'Eight · HI!',duration:10000}];
export const STORY_DURATION=10000;
import {flattenPath} from '../../stage3/svg-coverage.js';
// Authored rest and entrance spines; transfer existing artwork along their arc length.
const rest=flattenPath('M506 185 C500 225 565 245 576 280 C590 315 555 330 528 325 C460 345 370 285 286 300 C220 310 170 343 184 380 C200 430 280 439 357 420 C440 400 490 360 554 340 C600 324 635 349 650 376 C660 400 617 420 596 399 C586 389 593 381 603 377')[0];
const target=flattenPath('M506 185 C490 215 410 235 350 270 C280 305 250 320 280 355 C320 405 414 405 450 355 C490 310 405 285 350 250 C285 215 245 195 275 155 C310 115 390 115 423 154 C453 187 420 220 385 222 C365 223 347 210 354 197')[0];
function spine(points){let total=0;const segments=[];for(let i=1;i<points.length;i++){const a=points[i-1],b=points[i],dx=b[0]-a[0],dy=b[1]-a[1],len=Math.hypot(dx,dy);if(!len)continue;segments.push({a,dx,dy,len,start:total});total+=len;}return {segments,total};}
const original=spine(rest),destination=spine(target),cache=new WeakMap();
function mapPoint(x,y){
 let nearest,dist=Infinity,along=0,offset=0;
 for(const s of original.segments){const u=Math.max(0,Math.min(1,((x-s.a[0])*s.dx+(y-s.a[1])*s.dy)/(s.len*s.len)));const px=s.a[0]+u*s.dx,py=s.a[1]+u*s.dy,d=(x-px)**2+(y-py)**2;if(d<dist){dist=d;nearest=s;along=(s.start+u*s.len)/original.total;offset=((x-px)*-s.dy+(y-py)*s.dx)/s.len;}}
 const at=along*destination.total,s=destination.segments.find(s=>at<=s.start+s.len)||destination.segments.at(-1),u=(at-s.start)/s.len;
 return [s.a[0]+u*s.dx-offset*s.dy/s.len,s.a[1]+u*s.dy+offset*s.dx/s.len];
}
export function figureEight(rig,amount){
 if(!cache.has(rig))cache.set(rig,rig.paths.map(p=>p.polygons.map(poly=>poly.map(([x,y])=>['head','eyes','whiskers'].includes(p.group)?[x,y]:mapPoint(x,y)))));
 const mapped=cache.get(rig);
 const paths=rig.paths.map((p,i)=>({...p,polygons:p.polygons.map((poly,j)=>poly.map(([x,y],k)=>[x+(mapped[i][j][k][0]-x)*amount,y+(mapped[i][j][k][1]-y)*amount]))}));
 const byId=new Map(paths.map(p=>[p.id,p]));
 return {...rig,paths,eyes:rig.eyes.map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)}))};
}
export function renderSeer(rig,scene='eight',ms=0,options={}){
 if(scene!=='eight')return renderV2(rig,scene,ms,options);
 if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
 const t=options.still?3000:ms;
 if(t>=7000)return renderV2(rig,'idle',t-7000,options);
 const amount=ease(t/2200)*(1-ease((t-4500)/2500));
 const r=renderV2(figureEight(rig,amount),'idle',0,{...options,motionTime:0});
 return {...r,scene:'eight',clip:'Eight · HI!',caption:t>=2200&&t<4500?'HI!':'A little twist…',amount};
}
export function renderStory(rig,ms,options={}){return renderSeer(rig,'eight',ms,options);}
