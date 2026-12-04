/**
 * Original Sentinel shield-face icon at small terminal art sizes.
 * Source: design/stage2/refinement/sentinel-a-tiny-shield-icon.svg.
 *
 * This is deliberately separate icon geometry, not a crushed full dragon.
 * SVG paths are resampled to 2×4 Braille dots using the actual qart packer.
 * No backgrounds, no terminal control codes, deterministic in colour/mono.
 */
import {makeField,fieldToCells} from '../../vendor/quox-dragon/qart.js';
import {flattenPath,sampleShape} from './svg-coverage.js';

const SHAPE=Object.freeze({
  leftHorn:'M12 15 Q9 12 10 4 Q15 7 17 13 Z',
  rightHorn:'M31 13 Q36 8 37 4 Q40 12 37 17 Z',
  shield:'M9 14 Q23 7 39 14 L37 28 Q34 40 24 44 Q13 39 10 28 Z',
  smile:'M20 35 Q24 38 28 34',
});
const rgba={
  horn:[141,218,255],body:[87,153,238],rim:[20,39,68],
  eye:[255,253,246],cheek:[250,147,183],
};
function ellipse(cx,cy,rx,ry){
  const pts=[];
  for(let k=0;k<72;k++){const th=k*Math.PI*2/72;pts.push([cx+rx*Math.cos(th),cy+ry*Math.sin(th)]);}
  return [pts];
}
function mask(renderer,source,paint,stroke=0){
  renderer(source,paint,stroke);
}
function showBounds(frame){
  let x0=Infinity,x1=-1,y0=Infinity,y1=-1,n=0;
  for(let y=0;y<frame.length;y++)for(let x=0;x<frame[y].length;x++)
    if(frame[y][x].ch!==' '&&frame[y][x].ch!=='\u2800'){
      n++;x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);
    }
  return n?{x0,x1,y0,y1,cells:n}:null;
}
export function renderSentinelIcon({cols=16,rows=8,mono=false,mood='cute'}={}){
  if(!Number.isSafeInteger(cols)||!Number.isSafeInteger(rows)||cols<=0||rows<=0)
    return {ok:false,code:'INVALID_VIEWPORT',reason:'Icon viewport needs positive cell dimensions.'};
  if(cols>200||rows>72)return {ok:false,code:'TOO_LARGE',reason:'Icon viewport exceeds supported limit.'};
  if(cols<12||rows<6)return {ok:false,code:'TEXT_FALLBACK',reason:'Use a shield symbol plus Sentinel label.'};
  if(!['cute','alert','warden'].includes(mood))
    return {ok:false,code:'UNKNOWN_MOOD',reason:'Icon mood must be cute, alert or warden.'};
  const W=cols*2,H=rows*4;
  const scale=Math.min((W-4)/48,(H-4)/48,1.5);
  const ox=(W-48*scale)/2,oy=(H-48*scale)/2;
  const field=makeField(W,H),layers=new Float32Array(W*H),rgb=new Uint8Array(W*H*3);
  const stamp=(polys,color,z,erase=false,stroke=0)=>{
    sampleShape(polys,{W,H,scale,ox,oy,stroke},(x,y)=>{
      const p=y*W+x;if(z<layers[p])return;
      layers[p]=z;field.v[p]=erase?0:1;
      if(!erase)rgb.set(color,p*3);
    });
  };
  const P=(p)=>flattenPath(p);
  stamp(P(SHAPE.leftHorn),rgba.horn,1);
  stamp(P(SHAPE.rightHorn),rgba.horn,1);
  stamp(P(SHAPE.shield),rgba.body,2);
  const angry=mood==='warden',watch=mood!=='cute';
  for(const [cx,cy,rx,ry,px,py] of [
    [18,23,5.7,6.8,20,23],[31,23,5.2,6.2,33,23],
  ]){
    // Physical dark margin must cut out the solid body first. Whole Braille
    // cells containing white eyes are given eye-only colour ownership below.
    stamp(ellipse(cx,cy,rx+1.0,ry+1.0),rgba.rim,3,true);
    stamp(ellipse(cx,cy,rx,ry),rgba.eye,4);
    stamp(ellipse(px,py+(watch?.5:0),angry?2.2:2.4,angry?3.0:3.3),rgba.rim,5,true);
    if(angry){
      // The tiny expression follows the same inward-V white cut,
      // only after the stronger eye white has been drawn.
      const side=cx<25?-1:1;
      const triangle=[];
      for(let x=0;x<8;x++){
        const outside=cx+side*(-rx+x*.92);
        triangle.push([outside,cy-ry-.2+(7-x)*.42]);
      }
      stamp([triangle],rgba.rim,6,true);
    }
  }
  if(mood==='cute')stamp(P(SHAPE.smile),rgba.rim,6,true,1.5);
  else stamp(P('M20 35 L28 35'),rgba.rim,6,true,1.4);

  const frame=fieldToCells(field,{color:false,quant:false,tint:rgba.body});
  // Recolour complete Braille cells based on the majority surviving pixels.
  // Unlike direct stacking, there can be no blue body ink in an eye-white
  // terminal cell. Mono reproduces the exact same dot mask.
  for(let cy=0;cy<rows;cy++)for(let cx=0;cx<cols;cx++){
    const cell=frame[cy][cx];cell.bg=null;
    if(mono||cell.ch===' '){cell.rgb=null;continue;}
    const counts=new Map();
    for(let dy=0;dy<4;dy++)for(let dx=0;dx<2;dx++){
      const p=(cy*4+dy)*W+cx*2+dx;
      if(field.v[p]<=0)continue;
      const c=[rgb[p*3],rgb[p*3+1],rgb[p*3+2]].join(',');
      counts.set(c,(counts.get(c)||0)+1);
    }
    const color=[...counts].sort((a,b)=>b[1]-a[1])[0]?.[0];
    cell.rgb=color?color.split(',').map(Number):rgba.body;
  }
  return {ok:true,frame,cols,rows,icon:true,mood,source:'stage2/refinement/sentinel-a-tiny-shield-icon.svg',
    bounds:showBounds(frame),visualOnly:true};
}
