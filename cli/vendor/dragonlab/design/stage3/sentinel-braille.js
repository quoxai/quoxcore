/**
 * Sentinel Aegis Bean / A2 solid-eye braille PROTOTYPE.
 *
 * Uses the ACTUAL original Q modules for mask-field->Braille conversion,
 * deterministic blink/gaze and exclusive terminal-cell eye ownership.
 * Only source SVG geometry is newly rasterised. No terminal API / Node I/O.
 *
 * opt-in prototype on an isolated branch; not called by the Lair or Quox CLI.
 */
import {makeField,fieldToCells} from '../../vendor/quox-dragon/qart.js';
import {eyeCells,eyeState,overlay,GOOGLY,EYE_WHITE} from '../../vendor/quox-dragon/qeyes.js';
import {SENTINEL_ART as ART} from './sentinel-art.js';
import {flattenPath,sampleShape} from './svg-coverage.js';
import {renderWardenEyes} from './sentinel-warden-eyes.js';

const BASE=Object.freeze({cols:88,rows:25,mono:false,theme:'dark',eyes:'bold',still:false});
const AXIS=.41;
const CACHE=new Map();
const BASE_CACHE=new Map();
function cachedBase(key,make){
  if(BASE_CACHE.has(key))return BASE_CACHE.get(key);
  const item=make();
  if(BASE_CACHE.size>=16)BASE_CACHE.delete(BASE_CACHE.keys().next().value);
  BASE_CACHE.set(key,item);
  return item;
}
const clamp=(x,a,b)=>Math.min(b,Math.max(a,x));
function hex(s){return [1,3,5].map(i=>parseInt(s.slice(i,i+2),16));}
const TONES=Object.fromEntries(Object.entries(ART.colors).map(([k,v])=>[k,hex(v)]));
function polygon(path){
  if(!CACHE.has(path))CACHE.set(path,flattenPath(path));
  return CACHE.get(path);
}
function circle(x,y,r){
  const a=[];for(let k=0;k<36;k++){const th=k*Math.PI*2/36;a.push([x+Math.cos(th)*r,y+Math.sin(th)*r*.63]);}
  return [a];
}
function bounds(frame){
  let minX=frame[0].length,maxX=-1,minY=frame.length,maxY=-1,n=0;
  for(let y=0;y<frame.length;y++)for(let x=0;x<frame[y].length;x++)
    if(frame[y][x].ch!==' '&&frame[y][x].ch!=='\u2800'){
      minX=Math.min(x,minX);maxX=Math.max(x,maxX);
      minY=Math.min(y,minY);maxY=Math.max(y,maxY);n++;
    }
  return {minX,maxX,minY,maxY,cells:n,
    width:n?maxX-minX+1:0,height:n?maxY-minY+1:0};
}
function pack(field,inks,mono){
  // This is the production qart.js cell packer: same BR dot-order,
  // same visual threshold, same per-cell bitmask and no invented font.
  const rows=fieldToCells(field,{color:!mono,quant:false,tint:TONES.body});
  if(mono)return rows.map(row=>row.map(c=>({...c,rgb:null,bg:null})));
  const W=field.W;
  return rows.map((row,y)=>row.map((c,x)=>{
    if(c.ch===' ')return {...c,bg:null};
    let winner=-1,m=0;
    for(let dy=0;dy<4;dy++)for(let dx=0;dx<2;dx++){
      const i=(y*4+dy)*W+x*2+dx;
      if(field.v[i]>m){m=field.v[i];winner=i;}
    }
    const f=.28+.72*Math.min(1,m),flash=clamp(m-1,0,1);
    const k=winner*3;
    const rgb=[inks[k],inks[k+1],inks[k+2]]
      .map(v=>Math.round(v*f+(255-v*f)*flash*.9));
    return {...c,rgb,bg:null};
  }));
}
function eyeGeometry(eyeVariant,scale,ox,oy,cols,rows){
  const style=ART.eyes[eyeVariant];
  const [[lx,ly],[rx,ry]]=style.centres;
  const designHeight=200,Hq=scale*designHeight;
  const axis=(lx+rx)*.5;
  // Source-space coordinates mapped to Q's actual symmetric, even-dot eye rig.
  // Artistic eye asymmetry is knowingly deferred for this first parity proof.
  const geo={cols,rows,Hq,ox:ox+axis*scale-AXIS*Hq,oy};
  const variant={...GOOGLY,
    r:style.whiteRadius[0]/designHeight,
    sep:(rx-lx)/(2*designHeight),
    y:((ly+ry)/2)/designHeight,
    pupil:style.pupil,
    ox:1.01,oy:1.04,rim:Math.max(1,1.8*scale),
    rest:[.45,.65],
  };
  return {geo,variant};
}

// Static silhouette poses are kept to a few identifiable acting beats.
// Resting geometry is byte-for-byte the already loved A2 prototype.
const POSES=Object.freeze(['rest','alert','brace']);
const MOUTHS=Object.freeze(['smile','flat','roar']);
function moved(polygons,centre,angle){
  if(!angle)return polygons;
  const sin=Math.sin(angle),cos=Math.cos(angle),[cx,cy]=centre;
  return polygons.map(poly=>poly.map(([x,y])=>[
    cx+(x-cx)*cos-(y-cy)*sin,
    cy+(x-cx)*sin+(y-cy)*cos
  ]));
}
function renderBase(cols,rows,mono,pose='rest',mouth='smile',stern=false,poseAmount=0){
  const W=cols*2,H=rows*4;
  const scale=Math.min((W-10)/320,(H-10)/240,.55);
  const ox=(W-320*scale)/2,oy=(H-240*scale)/2;
  const F=makeField(W,H);
  const priority=new Float32Array(W*H),inks=new Uint8Array(W*H*3);
  const apply=(polygons,colour,z,intensity=1,erase=false)=>{
    const tone=TONES[colour]||TONES.body;
    sampleShape(polygons,{W,H,scale,ox,oy},(x,y)=>{
      const i=y*W+x;if(z<priority[i])return;
      priority[i]=z;F.v[i]=erase?0:intensity;
      inks.set(tone,i*3);
    });
  };
  const stroked=(source,width,colour,z,intensity=1,erase=false)=>{
    const tone=TONES[colour]||TONES.body;
    sampleShape(polygon(source),{W,H,scale,ox,oy,stroke:width},(x,y)=>{
      const i=y*W+x;if(z<priority[i])return;
      priority[i]=z;F.v[i]=erase?0:intensity;
      inks.set(tone,i*3);
    });
  };
  // Same painter's order as Q: wings/tail first, body above, eyes last.
  // Pose intensity is quantised into seven deterministic wing/tail poses.
  // The eye compositor still owns its cells, and the original rest pose is
  // exactly preserved when the incoming amount is zero.
  const bend=Math.max(0,Math.min(1,poseAmount));
  const wingAngle=pose==='brace'?.27*bend:pose==='alert'?.12*bend:0;
  const tailAngle=pose==='brace'?-.15*bend:pose==='alert'?.07*bend:0;
  apply(moved(polygon(ART.paths.wingL),[104,111],wingAngle),'wing',1,.60);
  apply(moved(polygon(ART.paths.wingR),[202,107],-wingAngle*.83),'wing',1,.60);
  apply(moved(polygon(ART.paths.tail),[207,180],tailAngle),'tail',2,.90);
  apply(polygon(ART.paths.footL),'foot',2.5,.83);
  apply(polygon(ART.paths.footR),'foot',2.5,.83);
  apply(polygon(ART.paths.hornL),'horn',3,1);
  apply(polygon(ART.paths.hornR),'horn',3,1);
  apply(polygon(ART.paths.body),'body',4,1);
  apply(polygon(ART.paths.belly),'belly',4.1,.92);
  for(const [x,y,r] of ART.cheeks)
    apply(circle(x,y,r),'cheek',5,1.03);
  apply(circle(...ART.nose),'brow',6,1.1);
  // No floating "oh lovely!" raised brows in Sentinel's serious mode.
  // His menace comes from the SHAPE of the eyelids and eye whites themselves.
  if(!stern){
    stroked(ART.paths.browL,3,'brow',6,1);
    stroked(ART.paths.browR,3,'brow',6,1);
  }
  const mouthPath=mouth==='flat'
    ?'M143 165 Q158 164 174 163'
    :mouth==='roar'?'M137 164 Q153 148 174 156 Q160 171 137 164 Z'
    :ART.paths.mouth;
  if(mouth==='roar')apply(polygon(mouthPath),'body',7,0,true);
  else stroked(mouthPath,mouth==='flat'?4:5,'body',7,0,true);

  const base=pack(F,inks,mono);
  return {base,scale,ox,oy};
}

/**
 * Deterministic pure render of the stage-2 approved-direction A solid body.
 *
 * We intentionally refuse the tiny width, instead of claiming that shrinking
 * this character works at 32 columns. A separately approved icon is needed.
 */
export function renderSentinelPrototype(ms=1200,options={}){
  const opts={...BASE,...options},{cols,rows}=opts;
  if(!Number.isSafeInteger(cols)||!Number.isSafeInteger(rows)||cols<=0||rows<=0)
    return {ok:false,code:'INVALID_VIEWPORT',reason:'Positive integer art cell dimensions required.'};
  if(cols>200||rows>72)return {ok:false,code:'TOO_LARGE',reason:'Art grid exceeds 200×72 cells.'};
  if(cols<48||rows<16)
    return {ok:false,code:'ICON_FALLBACK',reason:'Sentinel A requires at least 48×16 art cells; use icon or text.'};
  if(!['dark','light'].includes(opts.theme))
    return {ok:false,code:'UNKNOWN_THEME',reason:'Theme must be dark or light.'};
  if(!Object.hasOwn(ART.eyes,opts.eyes))
    return {ok:false,code:'UNKNOWN_EYES',reason:'Use bold or islands eye study.'};
  const pose=opts.pose??'rest',mouth=opts.mouth??'smile',stern=Boolean(opts.stern);
  if(opts.poseAmount!==undefined&&(!Number.isFinite(opts.poseAmount)||opts.poseAmount<0||opts.poseAmount>1))
    return {ok:false,code:'INVALID_POSE_AMOUNT',reason:'Pose amount must be between 0 and 1.'};
  const poseAmount=opts.poseAmount===undefined?1:Math.round(opts.poseAmount*6)/6;
  if(!POSES.includes(pose))return {ok:false,code:'UNKNOWN_POSE',reason:'Unknown Sentinel wing/tail pose.'};
  if(!MOUTHS.includes(mouth))return {ok:false,code:'UNKNOWN_MOUTH',reason:'Unknown Sentinel mouth shape.'};
  const cacheKey=[cols,rows,Boolean(opts.mono),pose,mouth,stern,poseAmount].join(':');
  const {base,scale,ox,oy}=cachedBase(
    cacheKey,()=>renderBase(cols,rows,Boolean(opts.mono),pose,mouth,stern,poseAmount)
  );
  const {geo,variant}=eyeGeometry(opts.eyes,scale,ox,oy,cols,rows);
  const time=opts.still?0:Number.isFinite(ms)?Math.max(0,ms):0;
  // EXACT original Q eyeCells and overlay, including whole-cell footprint
  // ownership. The underlying solid body NEVER bleeds into an eye cell.
  const warden=opts.warden;
  const eyeLayer=warden
    ?renderWardenEyes(geo,variant,{...warden,mono:Boolean(opts.mono)})
    :eyeCells(geo,opts.eyeOverride??eyeState(opts.still?'open':'idle',time),variant);
  const eyes=opts.mono?eyeLayer.map(row=>row.map(c=>c?{...c,rgb:null,bg:null}:null)):eyeLayer;
  const frame=overlay(base,eyes).map(row=>row.map(c=>({
    ch:c.ch,rgb:c.rgb||null,bg:null,
  })));
  const b=bounds(frame);
  if(b.minX<1||b.maxX>=cols-1||b.minY<1||b.maxY>=rows-1)
    return {ok:false,code:'ART_CLIPPED',reason:'Art touches its reserved safe margin.',bounds:b};
  return {ok:true,frame,dragon:'Sentinel',prototype:true,
    design:'Aegis Bean A2 · solid body',eyeVariant:opts.eyes,
    pose,poseAmount,mouth,expression:warden?'warden':'rest',
    cols,rows,artSize:b,scale,
    // Snout points LEFT in the A silhouette; mouth for defensive fire must
    // follow this geometry, not the legacy Q body's assumed mouth position.
    anchors:{mouth:{
      x:(ox+ART.nose[0]*scale)/2,
      y:(oy+ART.nose[1]*scale)/4,
    }},
    source:ART.source,method:'qart.fieldToCells + qeyes.eyeCells/overlay',
    diagnostics:{
      eyeOwnedCells:eyeLayer.flat().filter(c=>c!==null).length,
      eyeWhiteCells:eyeLayer.flat().filter(c=>c?.ch&&c.ch!==' ').length,
      eyeCutoutCells:eyeLayer.flat().filter(c=>c?.ch===' ').length,
    },
  };
}
