/** Small joint movements over a twelve-second cycle, with deliberate rests. */
const clamp=x=>Math.max(0,Math.min(1,x));
const smooth=x=>{x=clamp(x);return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
export const MOTION_PERIOD=12000;
export function motionAt(ms){
  if(!Number.isFinite(ms)||ms<0)throw new RangeError('Motion time must be nonnegative.');
  const t=ms%MOTION_PERIOD;
  return {
    tail:pulse(t,600,4200)-.45*pulse(t,4500,6200)+.22*pulse(t,6500,8000),
    wing:.045*pulse(t,2600,4400)-.010*pulse(t,4400,5100)+.025*pulse(t,9200,10800),
    farWing:.026*pulse(t,2800,4600)-.006*pulse(t,4600,5300)+.016*pulse(t,9400,11000),
    neck:.032*pulse(t,1100,4700)-.014*pulse(t,7200,9900),
    nod:3*pulse(t,1300,4900)+2*pulse(t,7400,10100),
  };
}
const rotate=(x,y,cx,cy,a)=>[
  cx+(x-cx)*Math.cos(a)-(y-cy)*Math.sin(a),
  cy+(x-cx)*Math.sin(a)+(y-cy)*Math.cos(a),
];

/** Deform authored paths together, never append procedural anatomy. */
export function movePoint(group,x,y,pose){
  if(!pose)return [x,y];
  if(group==='tail'){
    // Root is pinned; only the distal tail and spiral tighten/open/recoil.
    const w=smooth((x-515)/145),curl=pose.tail*w;
    const [rx,ry]=rotate(x,y,700,325,curl*.15);
    const scale=1-.14*curl;
    return [700+(rx-700)*scale-8*Math.abs(curl),325+(ry-325)*scale-10*curl];
  }
  if(group==='near-wing')return rotate(x,y,310,341,pose.wing);
  if(group==='far-wing')return rotate(x,y,330,340,pose.farWing);
  if(['neck','head','horns','eye'].includes(group)){
    // The neck smoothly blends to its anchored chest. Face, eye and horns
    // share the upper joint transform, so the eye never slides off the head.
    const w=group==='neck'?smooth((330-y)/130):1;
    const [rx,ry]=rotate(x,y,235,300,pose.neck*w);
    return [rx,ry+pose.nod*w];
  }
  return [x,y];
}
