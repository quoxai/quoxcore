/** The SVG is the anatomy source. Q's existing sampler and packer stay intact. */
import {movePoint} from './motion.mjs';
import { makeField, fieldToCells } from '../../../vendor/quox-dragon/qart.js';
import { flattenPath, sampleShape } from '../../stage3/svg-coverage.js';

const CUTOUTS = new Set(['eye-socket', 'pupil', 'nostril', 'mouth-line']);
const IRIS = new Set(['iris', 'iris-light']);
const EYE = new Set(['eye-socket','eye-rim','iris','iris-light','pupil','eye-glint','lower-lid']);
const attr = (tag, key) => tag.match(new RegExp(`(?:^|\\s)${key}="([^"]*)"`))?.[1];
const rgb = hex => [1,3,5].map(i => parseInt(hex.slice(i,i+2),16));

export function parseMaster(svg) {
  if (!svg.includes('viewBox="0 0 800 480"')) throw new Error('Expected 800×480 master.');
  const ids = new Set(), groups=new Map(), stack=[];
  for(const [tag] of svg.matchAll(/<g\s[^>]*>|<\/g>|<path\s[^>]*\/>/g)){
    if(tag.startsWith('<g '))stack.push(attr(tag,'id'));
    else if(tag==='</g>')stack.pop();
    else groups.set(attr(tag,'id'),stack.at(-1));
  }
  const paths = [...svg.matchAll(/<path\s[^>]*\/>/g)].map(([tag]) => {
    const id = attr(tag,'id'), d = attr(tag,'d');
    const stroke = attr(tag,'stroke'), fill = attr(tag,'fill');
    if (!id || ids.has(id) || !d) throw new Error('Every path needs a unique id and geometry.');
    ids.add(id);
    const colour = stroke || fill;
    if (!/^#[0-9a-f]{6}$/i.test(colour)) throw new Error(`Unsupported colour: ${id}`);
    return {id, group:groups.get(id), polygons:flattenPath(d), rgb:rgb(colour), stroke:stroke ? Number(attr(tag,'stroke-width')) : 0};
  });
  if (!paths.length || !ids.has('iris') || !ids.has('tail-mass')) throw new Error('Incomplete master.');
  return paths;
}

export function renderMaster(paths, {cols=39, rows=11, mono=false, eyes='white', face={}, motion=null}={}) {
  if (![cols,rows].every(Number.isSafeInteger) || cols<28 || rows<10 || cols>200 || rows>72)
    throw new RangeError('Full dragon requires 28–200 columns and 10–72 rows.');
  if (!['white','violet'].includes(eyes)) throw new RangeError('Eyes must be white or violet.');
  const W=cols*2, H=rows*4, field=makeField(W,H);
  const colours=new Uint8Array(W*H*3), priorities=new Uint8Array(W*H);
  const labels=new Array(W*H).fill('');
  // Fit the authored ink bounds, rather than its generously padded SVG canvas.
  const points=paths.flatMap(p=>p.polygons.flat());
  const xs=points.map(p=>p[0]),ys=points.map(p=>p[1]);
  const left=Math.min(...xs),top=Math.min(...ys);
  const width=Math.max(...xs)-left,height=Math.max(...ys)-top;
  const scale=Math.min((W-4)/width,(H-4)/height);
  const geometry={W,H,scale,ox:(W-width*scale)/2-left*scale,oy:(H-height*scale)/2-top*scale};
  const gx=face.gx??0,gy=face.gy??0,open=face.open??1;
  if(![gx,gy,open].every(Number.isFinite)||Math.abs(gx)>1||Math.abs(gy)>1||open<0.1||open>1.25)throw new RangeError('Invalid eye pose.');
  const coverage=path => {
    const result=[];
    let polygons=['iris','pupil'].includes(path.id) ? path.polygons.map(poly=>poly.map(([x,y])=>[x+(path.id==='pupil'?gx*12:0),177+(y-177)*open+(path.id==='pupil'?gy*5*open:0)])) : path.polygons;
    if(motion)polygons=polygons.map(poly=>poly.map(([x,y])=>movePoint(path.group,x,y,motion)));
    sampleShape(polygons,{...geometry,stroke:path.stroke},(x,y)=>result.push(y*W+x));
    // At compact resolution a sub-dot pupil can otherwise disappear as the
    // head moves between samples. Keep one centre dot inside the eye white.
    if(path.id==='pupil'&&!result.length&&open>.3){
      const [cx,cy]=movePoint(path.group,178+gx*12,177+gy*5*open,motion);
      const px=geometry.ox+cx*scale,py=geometry.oy+cy*scale;
      let best=-1,distance=Infinity;
      for(let i=0;i<labels.length;i++)if(labels[i]==='iris'&&field.v[i]){
        const d=(i%W+.5-px)**2+(Math.floor(i/W)+.5-py)**2;
        if(d<distance){best=i;distance=d;}
      }
      if(best>=0)result.push(best);
    }
    return result;
  };
  const owned=new Set();
  const socket=paths.find(p=>p.id==='eye-socket');
  for (const i of coverage(socket)) owned.add(Math.floor((i%W)/2)+Math.floor(Math.floor(i/W)/4)*cols);
  for (const path of paths) {
    if (path.id==='eye-socket') {
      // Same whole-cell ownership principle as Q's eyes: remove body under
      // every socket cell before painting the eye; no purple body bleed.
      for (const cell of owned) {
        const x=(cell%cols)*2,y=Math.floor(cell/cols)*4;
        for(let dy=0;dy<4;dy++)for(let dx=0;dx<2;dx++) {
          const i=(y+dy)*W+x+dx;field.v[i]=0;labels[i]='';priorities[i]=0;
        }
      }
    }
    for (const i of coverage(path)) {
      const erase=CUTOUTS.has(path.id);
      field.v[i]=erase?0:1;
      colours.set(IRIS.has(path.id) ? (eyes==='white' ? [242,246,255] : [182,107,255]) : path.id==='eye-rim' ? [242,246,255] : path.rgb,i*3);labels[i]=path.id;
      priorities[i]=IRIS.has(path.id)?5:EYE.has(path.id)?3:1;
    }
  }
  // Binary coverage means mono and colour produce identical Braille masks.
  const frame=fieldToCells(field,{color:false,quant:false});
  let irisCells=0, eyeCutoutDots=0, pupilDots=labels.filter(x=>x==='pupil').length, ink=0;
  for(let y=0;y<rows;y++)for(let x=0;x<cols;x++) {
    const cell=frame[y][x];cell.bg=null;
    let winner=-1,rank=-1;
    for(let dy=0;dy<4;dy++)for(let dx=0;dx<2;dx++) {
      const i=(y*4+dy)*W+x*2+dx;
      if(field.v[i] && priorities[i]>rank){winner=i;rank=priorities[i];}
      if(owned.has(y*cols+x)&&!field.v[i])eyeCutoutDots++;
    }
    if(winner>=0) {
      ink++;
      if(IRIS.has(labels[winner]))irisCells++;
      cell.rgb=mono?null:Array.from(colours.slice(winner*3,winner*3+3));
    }
  }
  return {frame,metrics:{cols,rows,ink,irisCells,eyeOwnedCells:owned.size,eyeCutoutDots,pupilDots,scale},geometry};
}

/** Exact emitted Braille masks, not a font screenshot or a source SVG raster. */
export function cellsSvg(frame, {label='Lucid · actual emitted dots',dot=4}={}) {
  const cols=frame[0].length,rows=frame.length,width=cols*dot*2+48,height=rows*dot*4+76;
  const bits=[[1,8],[2,16],[4,32],[64,128]];
  let body=`<rect width="100%" height="100%" fill="#080d19"/><text x="24" y="27" fill="#a7b6cc" font-family="monospace" font-size="13">${label.replaceAll('&','&amp;').replaceAll('<','&lt;')}</text>`;
  for(let y=0;y<rows;y++)for(let x=0;x<cols;x++) {
    const cell=frame[y][x],mask=cell.ch===' '?0:cell.ch.codePointAt(0)-0x2800;
    const fill=cell.rgb?`rgb(${cell.rgb.join(',')})`:'#d7e1ef';
    for(let dy=0;dy<4;dy++)for(let dx=0;dx<2;dx++)if(mask&bits[dy][dx])
      body+=`<circle cx="${24+(x*2+dx+.5)*dot}" cy="${50+(y*4+dy+.5)*dot}" r="${dot*.39}" fill="${fill}"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>\n`;
}
