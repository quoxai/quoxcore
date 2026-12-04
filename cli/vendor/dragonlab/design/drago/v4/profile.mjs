import {flattenPath} from '../../stage3/svg-coverage.js';
// Authored right-facing head: swept-back horns, one visible eye, elongated muzzle and open jaw.
const shapes={
 'far-horn':'M 380 101 Q 330 87 313 51 Q 353 77 405 77 Z',
 'near-horn':'M 403 92 Q 362 59 346 23 Q 391 59 435 72 Z',
 'skull':'M 365 123 Q 356 91 398 84 Q 434 78 456 99 L 486 98 L 505 110 L 500 120 L 446 139 Q 422 171 383 167 Z',
 'brow-armour':'M 376 100 L 393 79 L 413 84 L 430 71 L 448 95 L 430 109 Z',
 'cheek-blades':'M 386 118 L 344 105 L 362 131 L 339 142 L 376 152 L 357 173 L 400 161 Z',
 'muzzle':'M 427 120 L 491 99 L 506 109 L 502 118 L 443 139 Z M 402 145 L 443 145 L 493 130 L 503 137 Q 458 164 420 170 L 393 159 Z',
 'nose':'M 483 107 L 496 106 L 492 113 L 484 114 Z',
 'mouth-line':'M 425 144 L 500 119',
 'mouth':'M 425 144 L 500 119',
 'fangs':'M 465 129 L 474 140 L 477 125 Z M 487 120 L 493 132 L 498 117 Z',
 'near-eye-socket':'M 397 110 L 439 103 L 440 126 Q 421 143 400 131 Z',
 'near-eye-white':'M 403 115 L 434 109 L 434 124 Q 422 135 405 128 Z',
 'near-pupil':'M 422 121 C 422 112 430 112 430 121 C 430 130 422 130 422 121 Z'
};
function samples(polys,n=72){
 const p=polys[0],edges=p.map((v,i)=>{const q=p[(i+1)%p.length];return Math.hypot(q[0]-v[0],q[1]-v[1]);}),total=edges.reduce((a,b)=>a+b,0);
 return Array.from({length:n},(_,i)=>{let s=i*total/n,j=0;while(j<edges.length-1&&s>edges[j])s-=edges[j++];const a=p[j],b=p[(j+1)%p.length],f=edges[j]?s/edges[j]:0;return [a[0]+(b[0]-a[0])*f,a[1]+(b[1]-a[1])*f];});
}
export function turnHead(paths,amount){
 return paths.map(p=>{
  if(p.group!=='head'&&p.group!=='eyes'&&!['neck','throat','throat-plates','spine'].includes(p.id))return p;
  if(p.group!=='head'&&p.group!=='eyes')return {...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>[x+22*amount*Math.max(0,Math.min(1,(290-y)/110)),y]))};
  if(p.id.startsWith('far-eye')||p.id==='far-pupil'){
   return {...p,polygons:p.polygons.map(poly=>poly.map(([x,y])=>[390+(x-390)*(1-amount),122+(y-122)*(1-amount)]))};
  }
  const d=shapes[p.id];if(!d)return p;
  const target=flattenPath(d);if(amount>=.999)return {...p,polygons:target};
  if(amount<=0)return p;
  const a=samples(p.polygons),b=samples(target);
  return {...p,polygons:[a.map(([x,y],i)=>[x+(b[i][0]-x)*amount,y+(b[i][1]-y)*amount])]};
 });
}
