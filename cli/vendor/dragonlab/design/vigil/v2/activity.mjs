const VALID=new Set(['up','down','degraded','maintenance','unknown']);
const text=x=>typeof x==='string'&&x.length>0&&x.length<=128&&!/[\x00-\x1f\x7f-\x9f]/.test(x);
export function initialVigil(scopeId,{demo=false}={}){
 if(!text(scopeId))throw Error('A scopeId is required.');
 return {scopeId,demo,lastSeq:-1,received:0,feedAt:null,connected:false,checking:false,monitors:[],notification:'unknown',changed:0,recoveredAt:null};
}
export function counts(s){const c={up:0,down:0,degraded:0,maintenance:0,unknown:0};for(const m of s.monitors)c[m.status]++;return c;}
export function health(s){const c=counts(s);return c.down?'outage':c.degraded?'degraded':!s.monitors.length||c.unknown?'unknown':c.maintenance?'maintenance':'healthy';}
export function vigilEvent(s,e,now){
 if(!e||e.scopeId!==s.scopeId||!Number.isSafeInteger(e.seq)||e.seq<=s.lastSeq||!Number.isFinite(now)||now<s.received)return s;
 const n={...s,monitors:s.monitors.map(m=>({...m}))};
 switch(e.type){
  case 'feed.connected':n.connected=true;n.feedAt=null;n.checking=false;break;
  case 'feed.disconnected':n.connected=false;break;
  case 'check.started':n.checking=true;break;
  case 'monitors.snapshot':{
   if(!Array.isArray(e.monitors)||e.monitors.length>256||e.monitors.some(m=>!text(m.id)||!VALID.has(m.status))||new Set(e.monitors.map(m=>m.id)).size!==e.monitors.length)return s;
   n.monitors=e.monitors.map(({id,status})=>({id,status}));n.checking=false;n.connected=true;n.feedAt=now;break;
  }
  case 'monitor.changed':{
   if(!text(e.id)||!VALID.has(e.status))return s;
   const i=n.monitors.findIndex(m=>m.id===e.id);if(i<0){if(n.monitors.length>=256)return s;n.monitors.push({id:e.id,status:e.status});}else n.monitors[i]={id:e.id,status:e.status};
   n.connected=true;n.feedAt=now;n.checking=false;break;
  }
  case 'notification.pending':n.notification='pending';break;
  case 'notification.delivered':n.notification='delivered';break;
  case 'notification.failed':n.notification='failed';break;
  default:return s;
 }
 n.received=now;n.lastSeq=e.seq;n.changed=now;
 const before=health(s),after=health(n);
 if((before==='outage'||before==='degraded')&&after==='healthy')n.recoveredAt=now;
 else if(after!=='healthy')n.recoveredAt=null;
 return n;
}
export function vigilView(s,now,{staleAfter=15000}={}){
 if(!Number.isFinite(now)||now<s.received)throw Error('now must be at or after the last event.');
 if(!Number.isFinite(staleAfter)||staleAfter<0)throw Error('staleAfter must be a nonnegative duration.');
 const h=health(s),feed=!s.connected?'stale':s.feedAt===null?'awaiting':now-s.feedAt>staleAfter?'stale':'live',stale=feed==='stale';
 let phase=stale?'stale':feed==='awaiting'?(s.checking?'checking':'unknown'):h==='outage'?'outage':h==='degraded'?'degraded':s.checking?'checking':h;
 if(feed==='live'&&s.notification==='failed')phase='notify';
 else if(feed==='live'&&h==='healthy'&&s.recoveredAt!==null&&now-s.recoveredAt<6000)phase='recovered';
 return {phase,health:h,counts:counts(s),total:s.monitors.length,notification:s.notification,feed,checking:s.checking,demo:s.demo,changed:s.changed};
}
