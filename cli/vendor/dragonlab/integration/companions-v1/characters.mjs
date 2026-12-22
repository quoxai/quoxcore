import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {activityView as baseView} from '../hyperion-v3/activity.mjs';

export const CHARACTERS=Object.freeze({
  lucid:{name:'Lucid',version:'recovery V5',review:'../../design/lucid/recovery/review.mjs',power:'sweep',powerName:'Horizon Sweep',powerDuration:3200,arrival:{scene:'attach',duration:3200}},
  hyperion:{name:'Hyperion',version:'V2 acting',review:'../../design/hyperion/v2/review.mjs',power:'cluster',powerName:'Cluster Forge',powerDuration:4800,arrival:{scene:'attach',duration:3400}},
  seer:{name:'Seer',version:'V4 flowing eight',review:'../../design/seer/v4/review.mjs',power:'pattern',powerName:'Pattern Sight',powerDuration:5200,arrival:{scene:'swim',duration:5800}},
  sentinel:{name:'Sentinel',version:'A solid (provisional)',review:'../../design/stage3/companion-review.mjs',power:'scorch',powerName:'Aegis Inferno',powerDuration:3800,arrival:{scene:'greeting',duration:2400}},
  cipher:{name:'Cipher',version:'V2 network acting',review:'../../design/cipher/v2/review.mjs',power:'trace',powerName:'Trace Route',powerDuration:4800,arrival:{scene:'attach',duration:3200}},
  vulcan:{name:'Vulcan',version:'V3 forge salute',review:'../../design/vulcan/v3/review.mjs',power:'forge',powerName:'Brimstone Forge',powerDuration:9000,arrival:{scene:'attach',duration:3600}},
  quoxperticus:{name:'Quoxperticus',version:'V4 fleet conductor',review:'../../design/quoxperticus/v4/review.mjs',power:'orchestrate',powerName:'Fleet Conductor',powerDuration:10000,arrival:{scene:'attach',duration:3000}},
  drago:{name:'Drago',version:'V4 scoped inferno',review:'../../design/drago/v4/review.mjs',power:'fire',powerName:'Scoped Inferno',powerDuration:6800,arrival:{scene:'attach',duration:3800}},
  janus:{name:'Janus',version:'V5 gate (approved V1 look, V4 acting; motion review pending)',review:'../../design/janus/v5/review.mjs',power:'threshold',powerName:'Threshold',powerDuration:12000,arrival:{scene:'attach',duration:3600}},
  argus:{name:'Argus',version:'V3 watch (V1 silhouette approved, motion review pending)',review:'../../design/argus/v3/review.mjs',power:'sweep',powerName:'Sensor Sweep',powerDuration:10000,arrival:{scene:'attach',duration:3000}},
  archivist:{name:'Archivist',version:'V4 reading (V2 anatomy approved, motion review pending)',review:'../../design/archivist/v4/review.mjs',power:'recall',powerName:'Recall',powerDuration:10000,arrival:{scene:'attach',duration:3000}},
  architect:{name:'Architect',version:'V2 Grand Design (V1 silhouette approved, eyes and motion review pending)',review:'../../design/architect/v2/review.mjs',power:'design',powerName:'Grand Design',powerDuration:12000,arrival:{scene:'attach',duration:3000}},
  daedalus:{name:'Daedalus',version:'V6 companion Starforge (V3 wings approved, motion review pending)',review:'../../design/daedalus/v6/review.mjs',power:'assemble',powerName:'Starforge',powerDuration:10000,arrival:{scene:'attach',duration:3000}},
  roady:{name:'Roady',version:'V3 chart (V1 approved anatomy, motion review pending)',review:'../../design/roady/v3/review.mjs',power:'chart',powerName:'Chart',powerDuration:7000,arrival:{scene:'attach',duration:3400}},
  weaver:{name:'Weaver',version:'V6 thread (V3 approved anatomy, motion review pending)',review:'../../design/weaver/v6/review.mjs',power:'thread',powerName:'Thread',powerDuration:7000,arrival:{scene:'attach',duration:3200}},
  // ---- Quox reconciliation 2026-12-13 (DRAGONS-TUI): new lab art from design/visuals-lab-v1@f67c5b349, one entry per native
  // identity. `quiet` is the one clip every generic host mood rests on and `power` is the working flourish; both are the quiet
  // clip here, so a finished turn, an approval or an issue never draws a role-specific outcome (a published brand, a healthy
  // monitor, a passed review). `art` names the module the generic loader below adapts: `rig` = the older poseRig/render(rig,
  // scene,ms) shape with its master SVG, `descriptor` = the newer {id,clips,render(ms,{scene})} export. Clip titles are never shown.
  dockeragent:{name:'Dockula',version:'V2 midnight vigil (lab visuals-lab-v1; owner visual review pending)',quiet:'idle',power:'idle',powerName:'Midnight vigil',powerDuration:8000,arrival:{scene:'attach',duration:3000},art:{kind:'rig',module:'../../design/dockula/v2/character.mjs',fn:'renderDockula',clips:'DOCKULA_CLIPS',svg:'../../design/dockula/v2/dockula-master.svg'}},
  keeper:{name:'Keeper',version:'V4 vault guard (lab visuals-lab-v1; owner visual review pending)',quiet:'idle',power:'idle',powerName:'Guard',powerDuration:10000,arrival:{scene:'attach',duration:3000},art:{kind:'rig',module:'../../design/keeper/v4/character.mjs',fn:'renderKeeper',clips:'KEEPER_CLIPS',svg:'../../design/keeper/v4/keeper-master.svg'}},
  horus:{name:'Horus',version:'V5 watchful stillness (lab visuals-lab-v1; owner visual review pending)',quiet:'idle',power:'idle',powerName:'Watchful stillness',powerDuration:10000,arrival:{scene:'idle',duration:3000},art:{kind:'rig',module:'../../design/horus/v5/character.mjs',fn:'renderHorus',clips:'HORUS_CLIPS',svg:'../../design/horus/v2/horus-master.svg'}},
  'loop-q':{name:'LOOP-Q',version:'V1 living trefoil (lab visuals-lab-v1; owner visual review pending)',quiet:'idle',power:'idle',powerName:'Living trefoil',powerDuration:18000,arrival:{scene:'idle',duration:3000},art:{kind:'rig',module:'../../design/loop-q/v1/character.mjs',fn:'renderLoop',clips:'LOOP_CLIPS',svg:null}},
  gripe:{name:'Gripe',version:'V3 (lab visuals-lab-v1; owner visual review pending)',quiet:'idle',power:'idle',powerName:'The long wait',powerDuration:3200,arrival:{scene:'idle',duration:3000},art:{kind:'descriptor',module:'../../design/gripe/v3/character.mjs',export:'gripe'}},
  oculus:{name:'Oculus',version:'V2 (lab visuals-lab-v1; owner visual review pending)',quiet:'watch',power:'watch',powerName:'Quiet watch',powerDuration:3600,arrival:{scene:'watch',duration:3000},art:{kind:'descriptor',module:'../../design/oculus/v2/character.mjs',export:'oculus'}},
  praxis:{name:'Praxis',version:'V3 (lab visuals-lab-v1; owner visual review pending)',quiet:'consider',power:'consider',powerName:'Consider',powerDuration:5200,arrival:{scene:'consider',duration:3000},art:{kind:'descriptor',module:'../../design/praxis/v3/character.mjs',export:'praxis'}},
  auditus:{name:'Auditus',version:'V2 (lab visuals-lab-v1; owner visual review pending)',quiet:'settle',power:'settle',powerName:'A considered pause',powerDuration:4000,arrival:{scene:'settle',duration:3000},art:{kind:'descriptor',module:'../../design/auditus/v2/character.mjs',export:'auditus'}},
  scout:{name:'Scout',version:'V3 (lab visuals-lab-v1; owner visual review pending)',quiet:'listen',power:'listen',powerName:'Listen',powerDuration:5600,arrival:{scene:'listen',duration:3000},art:{kind:'descriptor',module:'../../design/scout/v3/character.mjs',export:'scout'}},
  herald:{name:'Herald',version:'V2 (lab visuals-lab-v1; owner visual review pending)',quiet:'wait',power:'wait',powerName:'Ready when you are',powerDuration:5800,arrival:{scene:'wait',duration:3000},art:{kind:'descriptor',module:'../../design/herald/v2/character.mjs',export:'herald'}},
  scribe:{name:'Scribe',version:'V1 (lab visuals-lab-v1; owner visual review pending)',quiet:'consider',power:'consider',powerName:'Consider',powerDuration:4600,arrival:{scene:'consider',duration:3000},art:{kind:'descriptor',module:'../../design/scribe/v1/character.mjs',export:'scribe'}},
  brando:{name:'Brando',version:'V6 (lab visuals-lab-v1; owner visual review pending)',quiet:'flair',power:'flair',powerName:'Flair',powerDuration:5000,arrival:{scene:'flair',duration:3000},art:{kind:'descriptor',module:'../../design/brando/v6/character.mjs',export:'brando'}},
  quartermaster:{name:'Quartermaster',version:'V1 (lab visuals-lab-v1; owner visual review pending)',quiet:'briefing',power:'briefing',powerName:'Briefing',powerDuration:4800,arrival:{scene:'briefing',duration:3000},art:{kind:'descriptor',module:'../../design/quartermaster/v1/character.mjs',export:'quartermaster'}},
  vigil:{name:'Vigil',version:'V2 (lab visuals-lab-v1; owner visual review pending)',quiet:'watch',power:'watch',powerName:'Quiet watch',powerDuration:6200,arrival:{scene:'watch',duration:3000},art:{kind:'descriptor',module:'../../design/vigil/v2/character.mjs',export:'vigil'}},
  concierge:{name:'Concierge',version:'V1 (lab visuals-lab-v1; owner visual review pending)',quiet:'listen',power:'listen',powerName:'Listen',powerDuration:5600,arrival:{scene:'welcome',duration:3000},art:{kind:'descriptor',module:'../../design/concierge/v1/character.mjs',export:'concierge'}},
  sesha:{name:'Sesha',version:'V1 (lab visuals-lab-v1; owner visual review pending)',quiet:'listen',power:'listen',powerName:'Listen',powerDuration:6200,arrival:{scene:'here',duration:3000},art:{kind:'descriptor',module:'../../design/sesha/v1/character.mjs',export:'sesha'}},
  nucleus:{name:'Nucleus',version:'V2 (lab visuals-lab-v1; owner visual review pending)',quiet:'survey',power:'survey',powerName:'Survey',powerDuration:5200,arrival:{scene:'survey',duration:3000},art:{kind:'descriptor',module:'../../design/nucleus/v2/character.mjs',export:'nucleus'}},
  regula:{name:'Regula',version:'V1 (lab visuals-lab-v1; owner visual review pending)',quiet:'consider',power:'consider',powerName:'Consider',powerDuration:5600,arrival:{scene:'consider',duration:3000},art:{kind:'descriptor',module:'../../design/regula/v1/character.mjs',export:'regula'}},
  toolsmith:{name:'Toolsmith',version:'V2 (lab visuals-lab-v1; owner visual review pending)',quiet:'ready',power:'ready',powerName:'Ready',powerDuration:4800,arrival:{scene:'ready',duration:3000},art:{kind:'descriptor',module:'../../design/toolsmith/v2/character.mjs',export:'toolsmith'}},
  meshnet:{name:'Meshnet',version:'V2 (lab visuals-lab-v1; owner visual review pending)',quiet:'watch',power:'watch',powerName:'Watch',powerDuration:5000,arrival:{scene:'watch',duration:3000},art:{kind:'descriptor',module:'../../design/meshnet/v2/character.mjs',export:'meshnet'}},
  scholar:{name:'Scholar',version:'V2 (lab visuals-lab-v1; owner visual review pending)',quiet:'consider',power:'consider',powerName:'Consider',powerDuration:5200,arrival:{scene:'consider',duration:3000},art:{kind:'descriptor',module:'../../design/scholar/v2/character.mjs',export:'scholar'}},
  arbiter:{name:'Arbiter',version:'V1 (lab visuals-lab-v1; owner visual review pending)',quiet:'observe',power:'observe',powerName:'Observe',powerDuration:4800,arrival:{scene:'observe',duration:3000},art:{kind:'descriptor',module:'../../design/arbiter/v1/character.mjs',export:'arbiter'}},
  corey:{name:'Corey',version:'V2 (lab visuals-lab-v1; owner visual review pending)',quiet:'reflect',power:'reflect',powerName:'Reflect',powerDuration:7600,arrival:{scene:'reflect',duration:3000},art:{kind:'descriptor',module:'../../design/corey/v2/character.mjs',export:'corey'}},
});
const ids=Object.keys(CHARACTERS);
// Host scene -> art clip. Sentinel never shows 'all-clear' (needs verified evidence); Drago has no 'proud'/'curious'/'focus' clips.
const SCENES=Object.freeze({
  sentinel:{curious:'scan',focus:'scan',concerned:'failure',proud:'idle'},
  // Cipher claims no network facts: 'restored'/'delay'/'broken' routes are simulated, so completion stays on plain listening.
  cipher:{curious:'inspect',focus:'inspect',standby:'idle',concerned:'broken',proud:'idle'},
  // Vulcan has only idle, fire and forge clips besides the entrance. 'fire' is a decorative flourish, so nothing here claims a build or a fault: every host mood rests on idle and the forge is the working power.
  vulcan:{curious:'idle',focus:'idle',standby:'idle',concerned:'idle',proud:'idle'},
  // Quoxperticus: 'skill' (select a skill) stands for attention; the fleet scene is simulated, so it only appears as the working power.
  quoxperticus:{curious:'skill',focus:'skill',standby:'idle',concerned:'idle',proud:'idle'},
  drago:{curious:'inspect',focus:'active',concerned:'concerned',proud:'acknowledge'},
  // Janus: a pending approval (a host fact) shuts the gate; see activityView. 'deny' is never mapped: the shared
  // reducer folds denials into the generic issue flag, so a barred-and-refused gate would claim more than the host said.
  janus:{curious:'idle',focus:'idle',standby:'idle',concerned:'idle',proud:'idle'},
  // Argus (Wazuh SIEM): 'triage' draws an amber alert and 'inspect' a changed file line, so both would claim
  // security facts the host never stated. They stay offline; every host mood rests on the quiet watch and the
  // six-sensor Sweep is the working power. Tongue, Wazuh and fire are personality studies, not host moods.
  argus:{curious:'idle',focus:'idle',standby:'idle',concerned:'idle',proud:'idle'},
  // Archivist (documents and memory): Recall lifts one remembered shard from the page and returns it, the working
  // power. Cross-reference draws a link between two memories, a relationship the host never asserts, so it stays offline.
  archivist:{curious:'idle',focus:'idle',standby:'idle',concerned:'idle',proud:'idle'},
  // Architect (builds agents and teams): Grand Design raises and folds away an abstract structure, the working power.
  // Rethink folds a section through itself; no host fact says a design was reconsidered, so it stays offline.
  architect:{curious:'idle',focus:'idle',standby:'idle',concerned:'idle',proud:'idle'},
  // Daedalus (DevOps): 'assemble' is Starforge without its completion star, so working never announces a finished
  // deployment. 'starforge' (with the star), 'repair' (a failed part) and 'rollback' (a bad release) stay offline.
  daedalus:{curious:'idle',focus:'idle',standby:'idle',concerned:'idle',proud:'idle'},
  // Roady (roadmap navigator): Chart traces one planned route and its milestones, the working power. The V2 journey
  // shows a blocked step, a reroute and an arrival flag, plan facts the host never states, so it stays offline.
  roady:{curious:'idle',focus:'idle',standby:'idle',concerned:'idle',proud:'idle'},
  // Weaver (QuoxFlow workflow design): Thread draws two threads into one join and an output, the working power.
  // Weave (a knot, then a run) and Repair (a snapped connection) claim workflow outcomes, so they stay offline.
  weaver:{curious:'idle',focus:'idle',standby:'idle',concerned:'idle',proud:'idle'},
});
// New lab entries (art.kind set): every generic host mood, and the 'idle' host scene, rests on the quiet clip.
const HOST_MOODS=['idle','curious','focus','standby','concerned','proud'];
const QUIET_SCENES=Object.freeze(Object.fromEntries(Object.entries(CHARACTERS).filter(([,c])=>c.art).map(([id,c])=>[id,Object.freeze(Object.fromEntries(HOST_MOODS.map(m=>[m,c.quiet])))])));
const SENTINEL_MOOD=Object.freeze({idle:'cute',greeting:'cute',standby:'cute',scan:'alert',approval:'alert',failure:'alert',warden:'warden',brace:'warden',scorch:'warden'});
export function character(id){
  if(!Object.hasOwn(CHARACTERS,id))throw new Error(`Choose ${ids.slice(0,-1).join(', ')} or ${ids.at(-1)}.`);
  return CHARACTERS[id];
}
export function modulePath(id){character(id);return fileURLToPath(new URL(`./${id}.mjs`,import.meta.url));}
export function reviewPath(id){return fileURLToPath(new URL(character(id).review,import.meta.url));}
/** Brief compact entrance on attach. Host facts that need attention (approval, issue) always pre-empt it. */
export function arrivalView(id,state,now){
  const {arrival}=character(id),elapsed=now-state.started;
  if(!arrival||!(elapsed>=0)||elapsed>=arrival.duration)return null;
  if(state.approvals.length||state.issue||state.terminal)return null;
  return {scene:arrival.scene,time:elapsed,motionTime:elapsed,caption:state.phase==='connecting'?'Connecting…':'Following the conversation.'};
}
export function activityView(id,state,now,{arrival=false}={}){
  const spec=character(id);
  const entrance=arrival?arrivalView(id,state,now):null;
  if(entrance)return entrance;
  const v=baseView(state,now);
  if(v.scene==='cluster')return {...v,scene:spec.power,time:v.time*spec.powerDuration/4800,caption:`Working · ${spec.powerName} visual`};
  if(id==='lucid')return {...v,scene:({concerned:'uncertain',proud:'delighted'})[v.scene]??v.scene};
  if(id==='janus'&&state.approvals.length)return {...v,scene:'hold'};
  if(SCENES[id])return {...v,scene:(id==='sentinel'&&state.approvals.length?'approval':SCENES[id][v.scene])??v.scene};
  if(QUIET_SCENES[id])return {...v,scene:QUIET_SCENES[id][v.scene]??spec.quiet};
  return v;
}
/**
 * Clip lengths (clip id -> ms) through the adapter contract, so a host does not have to scrape a review launcher for them.
 * null for the original fifteen, whose hosts still read their review module's _CLIPS table.
 */
export async function clipPeriods(id){
  const {art}=character(id);
  if(!art)return null;
  const mod=await import(art.module),table=art.kind==='rig'?mod[art.clips]:mod[art.export]?.clips;
  if(!Array.isArray(table))return null;
  const out={};
  for(const c of table)if(c&&typeof c.id==='string'&&Number(c.duration)>0)out[c.id]=Number(c.duration);
  return out;
}
/** The generic adapter for the new lab entries: both module shapes become render(scene,time,options); 'idle' means the quiet clip. */
async function loadArt(spec){
  const {art}=spec,mod=await import(art.module);
  const scene=s=>s==='idle'?spec.quiet:s;
  if(art.kind==='rig'){
    const render=mod[art.fn];
    let rig={};
    if(art.svg){const {parseSvgRig}=await import('../../factory/svg-rig-contour.mjs');rig=parseSvgRig(await readFile(new URL(art.svg,import.meta.url),'utf8'));}
    return {...spec,render:(s,time,options)=>render(rig,scene(s),time,options)};
  }
  const d=mod[art.export];
  return {...spec,render:(s,time,options={})=>d.render(time,{...options,scene:scene(s)})};
}
export async function loadCharacter(id){
  const spec=character(id);
  if(spec.art)return loadArt(spec);
  if(id==='lucid'){
    const [{parseMaster},{renderLucidCharacter}]=await Promise.all([
      import('../../design/lucid/recovery/render.mjs'),import('../../design/lucid/recovery/character.mjs'),
    ]);
    const rig=parseMaster(await readFile(new URL('../../design/lucid/recovery/lucid-master.svg',import.meta.url),'utf8'));
    return {...spec,render:(scene,time,options)=>renderLucidCharacter(rig,scene,time,options)};
  }
  if(id==='sentinel'){
    const [{renderSentinelCharacter},{renderSentinelIcon}]=await Promise.all([
      import('../../design/stage3/sentinel-character.js'),import('../../design/stage3/sentinel-icon.js'),
    ]);
    return {...spec,render:(scene,time,{cols,rows,mono=false,still=false}={})=>{
      // The authored character refuses below 48x16 cells (shrinking it was never approved). Smaller slots get the approved shield icon.
      if(cols<48||rows<16){
        const h=Math.max(6,Math.min(rows,10)),w=Math.max(12,Math.min(cols,h*2));
        return renderSentinelIcon({cols:w,rows:h,mono,mood:SENTINEL_MOOD[scene]??'cute'});
      }
      // Scan is not a loop; bounce it so a long job keeps sweeping without a restart pop.
      const t=scene==='scan'&&!still?(u=>u<2500?u:5000-u)(time%5000):time;
      return renderSentinelCharacter(scene,t,{cols,rows,mono,still});
    }};
  }
  const {parseSvgRig}=await import('../../factory/svg-rig.mjs');
  if(id==='cipher'){
    const [rig,{renderCipher}]=await Promise.all([
      readFile(new URL('../../design/cipher/v1/cipher-master.svg',import.meta.url),'utf8').then(parseSvgRig),
      import('../../design/cipher/v2/character.mjs'),
    ]);
    return {...spec,render:(scene,time,options)=>renderCipher(rig,scene,time,options)};
  }
  if(id==='vulcan'){
    const [rig,{renderVulcan}]=await Promise.all([
      readFile(new URL('../../design/vulcan/v1/vulcan-master.svg',import.meta.url),'utf8').then(parseSvgRig),
      import('../../design/vulcan/v3/character.mjs'),
    ]);
    return {...spec,render:(scene,time,options)=>renderVulcan(rig,scene,time,options)};
  }
  if(id==='quoxperticus'){
    const [rig,{renderQuoxperticus}]=await Promise.all([
      readFile(new URL('../../design/quoxperticus/v2/quoxperticus-master.svg',import.meta.url),'utf8').then(parseSvgRig),
      import('../../design/quoxperticus/v4/character.mjs'),
    ]);
    return {...spec,render:(scene,time,options)=>renderQuoxperticus(rig,scene,time,options)};
  }
  if(id==='drago'){
    const [rig,{renderDrago}]=await Promise.all([
      readFile(new URL('../../design/drago/v1/drago-master.svg',import.meta.url),'utf8').then(parseSvgRig),
      import('../../design/drago/v4/character.mjs'),
    ]);
    return {...spec,render:(scene,time,options)=>renderDrago(rig,scene,time,options)};
  }
  if(id==='janus'){
    // Approved V1 anatomy, horns and palette, V4 acting (V5); parsed with the contour rig the Janus renderer was verified on.
    const [{parseSvgRig:parseContour},{renderJanus}]=await Promise.all([
      import('../../factory/svg-rig-contour.mjs'),import('../../design/janus/v5/character.mjs'),
    ]);
    const rig=parseContour(await readFile(new URL('../../design/janus/v1/janus-master.svg',import.meta.url),'utf8'));
    return {...spec,render:(scene,time,options)=>renderJanus(rig,scene,time,options)};
  }
  if(id==='argus'){
    // V1 anatomy (approved silhouette) carried unchanged through V2 monitoring clips and V3 personality clips.
    const [rig,{renderArgus}]=await Promise.all([
      readFile(new URL('../../design/argus/v3/argus-master.svg',import.meta.url),'utf8').then(parseSvgRig),
      import('../../design/argus/v3/character.mjs'),
    ]);
    return {...spec,render:(scene,time,options)=>renderArgus(rig,scene,time,options)};
  }
  if(id==='archivist'){
    // Approved V2 SVG unchanged; V3 reading and Recall, V4 Cross-reference.
    const [rig,{renderArchivist}]=await Promise.all([
      readFile(new URL('../../design/archivist/v2/archivist-master.svg',import.meta.url),'utf8').then(parseSvgRig),
      import('../../design/archivist/v4/character.mjs'),
    ]);
    return {...spec,render:(scene,time,options)=>renderArchivist(rig,scene,time,options)};
  }
  if(id==='architect'){
    // V2 SVG: the approved V1 silhouette with wider erased eye rims (eyes still under review).
    const [rig,{renderArchitect}]=await Promise.all([
      readFile(new URL('../../design/architect/v2/architect-master.svg',import.meta.url),'utf8').then(parseSvgRig),
      import('../../design/architect/v2/character.mjs'),
    ]);
    return {...spec,render:(scene,time,options)=>renderArchitect(rig,scene,time,options)};
  }
  if(id==='daedalus'){
    // Approved V3 SVG unchanged; V6 adds only the companion 'assemble' power over V2-V5 acting.
    const [rig,{renderDaedalus}]=await Promise.all([
      readFile(new URL('../../design/daedalus/v3/daedalus-master.svg',import.meta.url),'utf8').then(parseSvgRig),
      import('../../design/daedalus/v6/character.mjs'),
    ]);
    return {...spec,render:(scene,time,options)=>renderDaedalus(rig,scene,time,options)};
  }
  if(id==='roady'){
    // Approved V1 SVG unchanged; V3 attach and Chart over V2 idle and journey.
    const [rig,{renderRoady}]=await Promise.all([
      readFile(new URL('../../design/roady/v1/roady-master.svg',import.meta.url),'utf8').then(parseSvgRig),
      import('../../design/roady/v3/character.mjs'),
    ]);
    return {...spec,render:(scene,time,options)=>renderRoady(rig,scene,time,options)};
  }
  if(id==='weaver'){
    // Approved V3 SVG unchanged; V6 attach and Thread over V4 idle/weave and V5 repair.
    const [rig,{renderWeaver}]=await Promise.all([
      readFile(new URL('../../design/weaver/v3/weaver-master.svg',import.meta.url),'utf8').then(parseSvgRig),
      import('../../design/weaver/v6/character.mjs'),
    ]);
    return {...spec,render:(scene,time,options)=>renderWeaver(rig,scene,time,options)};
  }
  const source=id==='seer'?'../../design/seer/v1/seer-master.svg':'../../design/hyperion/v1/hyperion-master.svg';
  const rig=parseSvgRig(await readFile(new URL(source,import.meta.url),'utf8'));
  const render=id==='seer'?(await import('../../design/seer/v4/character.mjs')).renderSeer:(await import('../../design/hyperion/v2/character.mjs')).renderHyperion;
  return {...spec,render:(scene,time,options)=>render(rig,scene,time,options)};
}
