import {initialVigil,vigilEvent} from './activity.mjs';
export const scopeId='demo:visuals-lab';
const snapshot=states=>({type:'monitors.snapshot',monitors:states.map((status,i)=>({id:['core','dashboard','vpn'][i],status}))});
const up=snapshot(['up','up','up']);
export function fixture(phase){
 let s=initialVigil(scopeId,{demo:true}),seq=0;
 const apply=e=>{s=vigilEvent(s,{...e,scopeId,seq:seq++},1000+seq*100);};
 apply({type:'feed.connected'});
 if(phase==='checking')apply({type:'check.started'});
 else if(phase==='healthy')apply(up);
 else if(phase==='degraded')apply(snapshot(['up','degraded','up']));
 else if(phase==='outage')apply(snapshot(['up','down','down']));
 else if(phase==='notify'){apply(snapshot(['up','down','up']));apply({type:'notification.pending'});apply({type:'notification.failed'});}
 else if(phase==='recovered'){apply(snapshot(['up','down','up']));apply(up);apply({type:'notification.delivered'});}
 else if(phase==='stale'){apply(up);apply({type:'feed.disconnected'});}
 else if(phase==='maintenance')apply(snapshot(['maintenance','maintenance','maintenance']));
 return s;
}
