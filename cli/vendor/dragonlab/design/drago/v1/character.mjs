import {renderSvgRig} from '../../../factory/svg-rig.mjs';
import {flattenPath} from '../../stage3/svg-coverage.js';
export const DRAGO_CLIPS=Object.freeze(['idle','active']);
const glare={
 'far-eye-white':'M 325 113 L 358 128 L 357 141 Q 336 138 325 124 Z',
 'near-eye-white':'M 382 128 L 424 111 L 422 126 Q 405 139 383 141 Z',
 'far-pupil':'M 341 128 C 341 122 348 122 348 128 C 348 134 341 134 341 128 Z',
 'near-pupil':'M 398 128 C 398 122 405 122 405 128 C 405 134 398 134 398 128 Z'
};
export function poseDrago(rig,scene='idle'){
 if(!DRAGO_CLIPS.includes(scene))throw RangeError('Unknown Drago scene: '+scene);
 const paths=rig.paths.map(p=>scene==='active'&&glare[p.id]?{...p,polygons:flattenPath(glare[p.id])}:p);
 const byId=new Map(paths.map(p=>[p.id,p]));
 return {...rig,paths,eyes:rig.eyes.map(e=>({...e,socket:byId.get(e.socket.id),white:byId.get(e.white.id),pupil:byId.get(e.pupil.id)}))};
}
export function renderDrago(rig,scene='idle',ms=0,options={}){
 if(!Number.isFinite(ms)||ms<0)throw RangeError('Invalid time');
 return {...renderSvgRig(poseDrago(rig,scene),options),scene,staticStudy:true,caption:'DRAGO\n'+(scene==='active'?'Active glare study.':'On guard.')};
}
