/**
 * Sentinel-specific "Warden V" face rig.
 *
 * Resting eyes continue to use the EXACT canonical Q eyeCells().
 * During action, dot whites turn into rounded triangular shields whose TOP
 * EDGES descend toward the bridge. No floating shocked / raised eyebrows.
 *
 * Deliberately preserves qeyes' most important rule: an eye owns WHOLE
 * terminal cells, including its dark pupil and empty eyelid cut-outs.
 * Sentinel additions remain pure functions of time / geometry; no globals.
 */
import {eyeCells,EYE_WHITE} from '../../vendor/quox-dragon/qeyes.js';

const BR=[[1,8],[2,16],[4,32],[64,128]];
const clamp=(n,a=0,b=1)=>Math.max(a,Math.min(b,n));

export function renderWardenEyes(geo,variant,{
  intensity=0, leftIntensity=null,rightIntensity=null,
  gx=0,gy=.25,open=1, mono=false
}={}){
  const {cols,rows,Hq}=geo;
  const valid=Number.isFinite(Hq)&&Hq>0&&
    Number.isSafeInteger(cols)&&Number.isSafeInteger(rows)&&cols>0&&rows>0;
  if(!valid)throw new RangeError('Invalid Sentinel eye geometry.');
  const severity=clamp(Number.isFinite(intensity)?intensity:0);
  if(severity===0&&leftIntensity==null&&rightIntensity==null){
    // The familiar resting Sentinel look is real Quox art, unchanged.
    const original=eyeCells(geo,{open:clamp(open),gx,gy},variant);
    return original.map(row=>row.map(cell=>cell?
      {ch:cell.ch,rgb:mono?null:cell.rgb,bg:null}:null));
  }
  const W=cols*2,H=rows*4;
  const axis=2*Math.round((geo.ox+.41*Hq)/2);
  const sep=2*Math.ceil(variant.sep*Hq/2);
  const R=variant.r*Hq,cy=(geo.oy??0)+variant.y*Hq;
  const lit=new Uint8Array(W*H),foot=new Uint8Array(cols*rows);
  let visible=0;
  const eyes=[
    {side:-1,cx:axis-sep,level:clamp(leftIntensity??severity)},
    {side:1,cx:axis+sep,level:clamp(rightIntensity??severity)}
  ];
  for(const {side,cx,level} of eyes){
    const rx=R*variant.ox,ry=R*variant.oy;
    const lean=level*0.72; // angled down *toward the bridge*
    const lo=Math.floor(cx-rx-2),hi=Math.ceil(cx+rx+2);
    const ty=Math.max(0,Math.floor(cy-ry-2)),by=Math.min(H-1,Math.ceil(cy+ry+2));
    const pupilRadius=Math.max(1.1,R*variant.pupil*(1-level*.24));
    const pupilX=cx+clamp(gx,-1,1)*Math.max(0,rx-pupilRadius-1)*.48;
    const pupilY=cy+clamp(gy,-1,1)*Math.max(0,ry-pupilRadius-1)*.48+level*ry*.18;
    for(let y=ty;y<=by;y++)for(let x=Math.max(0,lo);x<=Math.min(W-1,hi);x++){
      const u=(x+.5-cx)/rx;
      if(Math.abs(u)>1)continue;
      const v=Math.sqrt(Math.max(0,1-u*u));
      const inner=-side*u; // LEFT inner edge is right, RIGHT inner edge is left
      const top=cy-ry*v+lean*ry*(.18+.42*clamp((inner+1)/2));
      const bottom=cy+ry*v*(1-level*.14);
      const yy=y+.5;
      const inRoundEye=yy>=top-1.2&&yy<=bottom+1.1;
      if(inRoundEye)foot[Math.floor(y/4)*cols+Math.floor(x/2)]=1;
      if(yy<top||yy>bottom||clamp(open)<.12)continue;
      // Keep an upper bright ridge, even for the severest glare.
      const ridge=yy-top<1.15;
      const dist=Math.hypot((x+.5-pupilX), (yy-pupilY));
      const pupil=!ridge&&dist<pupilRadius;
      const shine=pupil&&
        Math.abs(x+.5-(pupilX-pupilRadius*.30))<.9&&
        Math.abs(yy-(pupilY-pupilRadius*.40))<.9&&
        pupilRadius>2.7;
      if(!pupil||shine){
        lit[y*W+x]=1;visible++;
      }
    }
    // Cell-level margin: no solid blue body allowed to flood an eye's edge.
    // The body is allowed around the two eyes but never inside either one.
    for(let r=Math.max(0,Math.floor((cy-ry-2)/4));r<=Math.min(rows-1,Math.ceil((cy+ry+2)/4));r++)
      for(let c=Math.max(0,Math.floor((cx-rx-2)/2));c<=Math.min(cols-1,Math.ceil((cx+rx+2)/2));c++){
        const x=c*2+1,y=r*4+2;
        if(((x-cx)/(rx+1.0))**2+((y-cy)/(ry+1.0))**2<=1)
          foot[r*cols+c]=1;
      }
  }
  const output=[];
  for(let row=0;row<rows;row++){
    const cells=[];
    for(let col=0;col<cols;col++){
      let bits=0;
      for(let dy=0;dy<4;dy++)for(let dx=0;dx<2;dx++)
        if(lit[(row*4+dy)*W+col*2+dx])bits|=BR[dy][dx];
      cells.push(bits?{ch:String.fromCodePoint(0x2800+bits),rgb:mono?null:EYE_WHITE,bg:null}:
        foot[row*cols+col]?{ch:' ',rgb:null,bg:null}:null);
    }
    output.push(cells);
  }
  return output;
}
