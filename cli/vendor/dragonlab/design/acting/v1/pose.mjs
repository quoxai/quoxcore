export const clamp=t=>Math.max(0,Math.min(1,t));
export const ease=t=>{const u=clamp(t);return u*u*(3-2*u);};
export const pulse=(t,inAt,rise,outAt,fall)=>ease((t-inAt)/rise)*(1-ease((t-outAt)/fall));
export function rotate([x,y],cx,cy,a){const c=Math.cos(a),s=Math.sin(a);return [cx+(x-cx)*c-(y-cy)*s,cy+(x-cx)*s+(y-cy)*c];}
export function rebuild(master,paths,bounds){const ids=new Map(paths.map(p=>[p.id,p]));return {paths,bounds,eyes:master.eyes.map(e=>({...e,socket:ids.get(e.socket.id),white:ids.get(e.white.id),pupil:ids.get(e.pupil.id)}))};}
export function locate(clips,ms,scene='story'){
 if(scene!=='story'){const clip=clips.find(c=>c.id===scene);if(!clip)return null;return {clip,t:ms%clip.duration};}
 let t=ms%clips.reduce((sum,c)=>sum+c.duration,0);
 for(const clip of clips){if(t<clip.duration)return {clip,t};t-=clip.duration;}
}
