import {pulse} from '../../acting/v1/pose.mjs';
export function impactPaths(age,cx,cy){
 if(age<0||age>1500)return[];const out=[];
 const add=(id,poly,rgb,stroke=0)=>out.push({id,group:'impact',polygons:[poly],rgb,stroke,erase:false});
 const flash=pulse(age,0,45,180,220);
 if(flash>.01){
  for(let i=0;i<5;i++){const x=cx-24+i*10,h=(28+(i%3)*9)*flash;add('fire-'+i,[[x-7,cy+11],[x-9,cy-5],[x-3,cy-h],[x+2,cy-10],[x+7,cy-h*.7],[x+8,cy+8]],[255,110+i*22,35]);}
  add('white-core',[[cx-20,cy+8],[cx-9,cy-22*flash],[cx,cy-9],[cx+8,cy-30*flash],[cx+19,cy+9]],[255,249,212]);
 }
 for(let i=0;i<32;i++){
  const birth=(i%5)*15,a=age-birth,life=600+(i%7)*75;if(a<0||a>life)continue;
  const u=a/life,angle=-Math.PI*.97+(i/31)*Math.PI*.94;
  const maxD=Math.cos(angle)>0?Math.min(115,(660-cx)/Math.cos(angle)):115;
  const r=12+maxD*(1-Math.exp(-a/230));
  const x=cx+Math.cos(angle)*r,y=cy+Math.sin(angle)*r+a*a*.000015;
  const len=9*(1-u)+3,back=Math.max(0,r-len);
  const x0=cx+Math.cos(angle)*back,y0=cy+Math.sin(angle)*back+a*a*.000015;
  if(y<49||y>452)continue;
  add('spark-'+i,[[x0,y0],[Math.min(663,x),y]],u<.3?[255,249,212]:u<.7?[255,193,67]:[229,105,39],3);
 }
 for(let i=0;i<8;i++){
  const a=age-110-i*18;if(a<0||a>1100)continue;
  const x=cx-18-i*6+Math.sin(a/180+i)*4,y=cy-10-a*.065;
  add('ember-'+i,[[x,y],[x+1,y-2]],[255,145,55],2.5);
 }
 return out;
}
// Give sparse sparks an actual terminal-dot minimum and foreground ownership.
// Filled fire stays in the SVG pass; isolated streaks are drawn at dot resolution.
export function overlaySparks(frame,geometry,paths,mono){
 const out=frame.map(row=>row.map(c=>({...c}))),bits=[[1,8],[2,16],[4,32],[64,128]];
 for(const p of paths.filter(p=>p.id.startsWith('spark-')||p.id.startsWith('ember-'))){
  const [a,b]=p.polygons[0],ax=geometry.ox+a[0]*geometry.scale,ay=geometry.oy+a[1]*geometry.scale,bx=geometry.ox+b[0]*geometry.scale,by=geometry.oy+b[1]*geometry.scale;
  const n=Math.max(1,Math.ceil(Math.hypot(bx-ax,by-ay)));
  for(let i=0;i<=n;i++){
   const x=Math.round(ax+(bx-ax)*i/n),y=Math.round(ay+(by-ay)*i/n),cx=Math.floor(x/2),cy=Math.floor(y/4);
   if(x<0||y<0||cy>=out.length||cx>=out[cy].length)continue;
   const cell=out[cy][cx],old=cell.ch===' '?0:cell.ch.codePointAt(0)-0x2800;
   cell.ch=String.fromCodePoint(0x2800+(old|bits[y%4][x%2]));cell.rgb=mono?null:p.rgb;
  }
 }
 return out;
}
