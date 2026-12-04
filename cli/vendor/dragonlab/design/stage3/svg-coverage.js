/**
 * Tiny, deterministic absolute SVG path parser and 2x2-coverage shape helper.
 * Only M/L/H/V/C/Q/Z are accepted; unsupported commands fail closed.
 * No DOM, browser APIs, canvas dependency, third-party SVG parser or I/O.
 *
 * Unlike naive point-stamping, all fills are tested at sub-dot offsets identical
 * to Quox's 2x2 vector->Braille rasterisation in qart.js and qdragon.js.
 */
const TOKEN=/[MLHVCQZ]|[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/g;
const CMD=/^[MLHVCQZ]$/;
const PTS=[0.25,0.75];

export function flattenPath(source){
  if(typeof source!=='string'||source.length>24000)
    throw new TypeError('A path must be a short SVG path string.');
  const tokens=source.match(TOKEN)||[];
  // Reject SVG commands we have not deliberately implemented, including
  // arc and relative-path syntax. Silently skipping them corrupts the art.
  if(source.replace(TOKEN,'').replace(/[\s,]/g,'')!=='')
    throw new RangeError('Unsupported SVG path command or syntax.');
  if(!tokens.length||tokens[0]!=='M')throw new RangeError('Path must start with absolute M.');
  const polygons=[];let poly=[],point=[0,0],start=[0,0],i=0,cmd=null,loops=0;
  const take=()=>{
    const v=tokens[i++];
    if(v===undefined||CMD.test(v))throw new RangeError('Invalid SVG numeric argument.');
    const n=Number(v);if(!Number.isFinite(n))throw new RangeError('Invalid SVG numeric coordinate.');
    return n;
  };
  const push=(p)=>{point=p;poly.push(p);};
  while(i<tokens.length){
    if(++loops>20000)throw new RangeError('SVG path command limit reached.');
    if(CMD.test(tokens[i]))cmd=tokens[i++];
    if(!cmd)throw new RangeError('Unexpected coordinate before command.');
    if(cmd==='M'){
      if(poly.length>2)polygons.push(poly);
      poly=[];start=[take(),take()];push(start);cmd='L';continue;
    }
    if(cmd==='L'){push([take(),take()]);continue;}
    if(cmd==='H'){push([take(),point[1]]);continue;}
    if(cmd==='V'){push([point[0],take()]);continue;}
    if(cmd==='Q'){
      const a=point,b=[take(),take()],c=[take(),take()];
      const n=24;
      for(let j=1;j<=n;j++){
        const u=j/n,v=1-u;
        push([v*v*a[0]+2*v*u*b[0]+u*u*c[0],
          v*v*a[1]+2*v*u*b[1]+u*u*c[1]]);
      }
      continue;
    }
    if(cmd==='C'){
      const a=point,b=[take(),take()],c=[take(),take()],d=[take(),take()];
      const n=36;
      for(let j=1;j<=n;j++){
        const u=j/n,v=1-u;
        push([v*v*v*a[0]+3*v*v*u*b[0]+3*v*u*u*c[0]+u*u*u*d[0],
          v*v*v*a[1]+3*v*v*u*b[1]+3*v*u*u*c[1]+u*u*u*d[1]]);
      }
      continue;
    }
    if(cmd==='Z'){
      if(poly.length>=3)polygons.push(poly);
      poly=[];point=start;cmd=null;continue;
    }
    throw new RangeError('SVG command not supported: '+cmd);
  }
  if(poly.length>=2)polygons.push(poly);
  if(!polygons.length)throw new RangeError('SVG path has no drawable coordinates.');
  return polygons;
}

export function inside(polygons,x,y){
  let yes=false;
  for(const poly of polygons){
    for(let i=0,j=poly.length-1;i<poly.length;j=i++){
      const [ax,ay]=poly[i],[bx,by]=poly[j];
      if((ay>y)!==(by>y)&&x<(bx-ax)*(y-ay)/(by-ay)+ax)yes=!yes;
    }
  }
  return yes;
}

function segmentDistSq(px,py,ax,ay,bx,by){
  const dx=bx-ax,dy=by-ay,dd=dx*dx+dy*dy;
  const t=dd?Math.max(0,Math.min(1,((px-ax)*dx+(py-ay)*dy)/dd)):0;
  const a=px-(ax+dx*t),b=py-(ay+dy*t);
  return a*a+b*b;
}
export function nearStroke(polygons,x,y,width){
  const radius=width*.5,limit=radius*radius;
  for(const poly of polygons)
    for(let i=1;i<poly.length;i++)
      if(segmentDistSq(x,y,...poly[i-1],...poly[i])<=limit)return true;
  return false;
}

/**
 * Callback receives target dot x/y only if >=2 of the same four supersamples
 * that the production Q uses lie within the source-space predicate.
 */
export function sampleShape(polygons,{W,H,scale,ox,oy,stroke=0},put){
  const points=polygons.flat();
  const xx=points.map(p=>p[0]),yy=points.map(p=>p[1]);
  const guard=stroke?stroke*.5+1:1;
  const x0=Math.max(1,Math.floor(ox+(Math.min(...xx)-guard)*scale)-1);
  const x1=Math.min(W-2,Math.ceil(ox+(Math.max(...xx)+guard)*scale)+1);
  const y0=Math.max(1,Math.floor(oy+(Math.min(...yy)-guard)*scale)-1);
  const y1=Math.min(H-2,Math.ceil(oy+(Math.max(...yy)+guard)*scale)+1);
  if(stroke){
    // Short brows and mouth outlines still use the straightforward
    // segment-distance test, which is exact for these narrow contours.
    for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
      let n=0;
      for(const sy of PTS)for(const sx of PTS)
        if(nearStroke(polygons,(x+sx-ox)/scale,(y+sy-oy)/scale,stroke))n++;
      if(n>=2)put(x,y);
    }
    return;
  }
  // Scanline fill: EXACTLY the same even/odd polygon rule and four sample
  // locations, but calculate intersections once per sub-dot row instead of
  // walking hundreds of SVG edges for every single dot. This dramatically
  // reduces cold-frame latency while preserving the original Q 2x2 coverage.
  const width=x1-x0+1,counts=new Uint8Array(width*(y1-y0+1));
  const edges=[];
  for(const poly of polygons)for(let i=0,j=poly.length-1;i<poly.length;j=i++){
    const [ax,ay]=poly[j],[bx,by]=poly[i];
    if(ay===by)continue;
    edges.push([ax,ay,(bx-ax)/(by-ay),Math.min(ay,by),Math.max(ay,by)]);
  }
  for(let y=y0;y<=y1;y++)for(const sy of PTS){
    const ys=(y+sy-oy)/scale;
    const crosses=[];
    for(const [ax,ay,slope,lo,hi] of edges)
      if(ys>=lo&&ys<hi)crosses.push(ox+(ax+(ys-ay)*slope)*scale);
    crosses.sort((a,b)=>a-b);
    for(let i=0;i+1<crosses.length;i+=2){
      const a=crosses[i],b=crosses[i+1];
      for(const sx of PTS){
        const start=Math.max(x0,Math.ceil(a-sx));
        const end=Math.min(x1,Math.ceil(b-sx)-1);
        for(let x=start;x<=end;x++)counts[(y-y0)*width+x-x0]++;
      }
    }
  }
  for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++)
    if(counts[(y-y0)*width+x-x0]>=2)put(x,y);
}
