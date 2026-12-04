/** Notice → acknowledge → settle. Pure authored timing; no visibility wipe. */
import {motionAt} from './motion.mjs';
export const ARRIVAL_DURATION=3200;
export const DECK_ARRIVAL_DURATION=4400;
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
const pulse=(t,a,b)=>t<=a||t>=b?0:Math.sin(Math.PI*(t-a)/(b-a))**2;
export function arrivalPose(ms,{deck=false}={}){
  if(!Number.isFinite(ms)||ms<0)throw new RangeError('Arrival time must be nonnegative.');
  const duration=deck?DECK_ARRIVAL_DURATION:ARRIVAL_DURATION;
  if(ms>=duration)return {face:null,motion:motionAt(ms-duration),phase:'present',duration};
  const t=ms/duration*ARRIVAL_DURATION,gain=deck?1.12:1;
  const attention=pulse(t,100,2300),welcome=pulse(t,650,2750);
  return {
    phase:t<700?'notice':t<1800?'acknowledge':'settle',duration,
    face:{gx:.65*ease(t/450)*(1-ease((t-1700)/1100)),gy:-.18*attention,
      open:1+.15*welcome},
    motion:{tail:gain*(.82*pulse(t,150,1850)-.32*pulse(t,1800,3050)),
      wing:gain*.052*pulse(t,650,2650),farWing:gain*.032*pulse(t,850,2850),
      neck:gain*.031*attention,nod:gain*(-2*attention+4*pulse(t,1400,2800))},
  };
}
