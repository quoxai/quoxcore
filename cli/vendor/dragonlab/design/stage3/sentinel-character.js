/**
 * SENTINEL, full-character acting rig. Stage 3, isolated prototype.
 *
 * All expression timing is pure / deterministic. Under threat, Sentinel's
 * EYE WHITES become rounded triangular wedges angled inward into a V.
 * It is NOT a surprised character with brows raised above round eyes.
 *
 * No security operations are performed here. "Aegis Inferno" is an
 * explicitly-labelled, fictional DEMO unless a host supplies evidence.
 */
import {renderSentinelPrototype} from './sentinel-braille.js';
import {renderPower} from '../../lib/power-effects.js';

const clamp=(x,a=0,b=1)=>Math.max(a,Math.min(b,x));
const ease=u=>{u=clamp(u);return u*u*(3-2*u);};
const ramp=(t,a,b)=>ease((t-a)/Math.max(1,b-a));
const approach=(a,b,u)=>a+(b-a)*clamp(u);

export const SENTINEL_CLIPS=Object.freeze([
  {id:'idle',title:'Clocktower',duration:4000,loop:true,message:'On watch'},
  {id:'greeting',title:'Reporting In',duration:2000,message:'Sentinel attached. Ready to inspect.'},
  {id:'scan',title:'Sweep',duration:2500,message:'Scanning'},
  {id:'suspicious',title:'Something Moved',duration:1600,message:'Anomaly detected. Assessing.'},
  {id:'warning',title:'Gate Warning',duration:1600,message:'Attention required'},
  {id:'warden',title:'Warden V',duration:1500,message:'Threat confirmed. Holding position.'},
  {id:'brace',title:'Hold the Gate',duration:2000,message:'Protective action in progress'},
  {id:'scorch',title:'Aegis Inferno',duration:3800,message:'Aegis Inferno · demonstration only',demo:true},
  {id:'holding',title:'Holding',duration:2400,message:'Control active; verification pending'},
  {id:'all-clear',title:'All Clear',duration:1700,message:'Scoped result verified'},
  {id:'failure',title:'Not Yet',duration:1500,message:'Unable to verify protection'},
  {id:'approval',title:'Your Call',duration:2000,message:'Authorisation required'},
  {id:'standby',title:'Low Watch',duration:3500,loop:true,message:'On standby'},
]);
export const SENTINEL_CLIP_IDS=Object.freeze(SENTINEL_CLIPS.map(c=>c.id));
const CLIPS=new Map(SENTINEL_CLIPS.map(c=>[c.id,c]));

// Scene pose is the character acting; effect is added only after face/wings
// have moved. Holding/back-on-watch is a distinct posture from victory.
function performance(scene,t){
  const s=(a,b)=>ramp(t,a,b);
  switch(scene){
    case 'idle':return {pose:'rest',mouth:'smile',stern:false,
      gaze:[Math.sin(t/900)*.28,.45],severity:0};
    case 'greeting':return {pose:t>=420&&t<1000?'alert':'rest',
      mouth:'smile',stern:false,gaze:[.15,-.08],severity:0,
      softEyes:{open:1,gx:t<400?0:.22,gy:t<700?-.45:.35}};
    case 'scan':return {pose:'rest',mouth:'flat',stern:true,
      gaze:[Math.sin(t/460)*.85,.18],severity:.13+.08*s(350,900)};
    case 'suspicious':{
      const k=s(100,650);
      return {pose:t>=500?'alert':'rest',mouth:'flat',stern:true,
        gaze:[.42,.12],severity:.12+.54*k,
        leftSeverity:.10+.49*k,rightSeverity:.18+.63*k};
    }
    case 'warning':return {pose:'alert',mouth:'flat',stern:true,
      gaze:[.18,.05],severity:.45+.27*s(50,650)};
    case 'warden':{
      const k=s(120,480);
      return {pose:t>=400?'brace':t>=170?'alert':'rest',
        mouth:t>=420?'flat':'smile',stern:t>100,gaze:[0,.02],
        severity:.97*k};
    }
    case 'brace':return {pose:t>=350?'brace':'alert',mouth:'flat',
      stern:true,gaze:[-.5,.08],severity:.72+.26*s(90,550)};
    case 'holding':return {pose:'brace',mouth:'flat',stern:true,
      gaze:[-.30,.09],severity:.70};
    case 'approval':return {pose:'rest',mouth:'flat',stern:true,
      gaze:[-.30,.30],severity:.33,
      leftSeverity:.25,rightSeverity:.49};
    case 'failure':{
      const k=s(220,750);
      return {pose:t<850?'alert':'rest',mouth:'flat',stern:true,
        gaze:[-.25,.60],severity:.62-.42*k,
        leftSeverity:.55-.43*k,rightSeverity:.70-.34*k};
    }
    case 'standby':return {pose:'rest',mouth:'smile',stern:false,
      gaze:[.2,.70],severity:0,
      softEyes:{open:.50+.10*Math.sin(t/550),gx:.10,gy:.82}};
    case 'all-clear':{
      const release=s(230,980);
      return {pose:t<1100?'brace':'rest',
        mouth:t<500?'flat':'smile',stern:t<950,
        gaze:[-.25+release*.42,.38],
        severity:.95*(1-release)};
    }
    case 'scorch':{
      const intent=s(340,760);
      const recover=s(2920,3620);
      const fire=t>=1850&&t<2790;
      return {
        pose:t>=800&&t<3650?'brace':t>=350&&t<800?'alert':'rest',
        mouth:fire?'roar':t>=350&&t<3400?'flat':'smile',
        stern:t>=320&&t<3600,
        gaze:[-.64*intent+.25*recover,.13],
        severity:Math.max(0,Math.min(.97,intent*.97)*(1-.8*recover)),
        // A brief narrowed glare at the peak; eyes are NEVER blank for
        // the entire flame. The V look comes before the fire begins.
        openness:fire&&t>=2210&&t<2310?.64:1,
      };
    }
    default:throw new RangeError('Unrecognised Sentinel clip: '+scene);
  }
}

/**
 * Smoothly animate two small wing rotations without introducing continuous
 * non-deterministic geometry churn. The rest A2 art remains the canonical
 * untouched pose. Transition from alert's 0.12 radians to brace's 0.27
 * radians uses a matching 0.12 / 0.27 bridge, so pose changes don't snap.
 */
function posture(scene,t,pose){
  if(pose==='rest')return 0;
  if(scene==='greeting')return ramp(t,420,630)*(1-ramp(t,780,990));
  if(scene==='scan')return .2;
  if(scene==='suspicious')return ramp(t,500,1000);
  if(scene==='warning')return ramp(t,0,400);
  if(scene==='approval')return .2;
  if(scene==='failure')return 1-ramp(t,350,840);
  if(scene==='warden')return pose==='alert'
    ?ramp(t,170,390)
    :.45+.55*ramp(t,400,760);
  if(scene==='brace')return pose==='alert'
    ?ramp(t,0,345)
    :.45+.55*ramp(t,350,800);
  if(scene==='holding')return 1;
  if(scene==='all-clear')return 1-ramp(t,200,1040);
  if(scene==='scorch'){
    if(pose==='alert')return ramp(t,350,795);
    return (.45+.55*ramp(t,800,1350))*(1-ramp(t,3180,3610));
  }
  return 1;
}

const FRAME_BYTES=200*72*4;
function checkFrame(frame,cols,rows){
  if(!Array.isArray(frame)||frame.length!==rows||
      frame.some(row=>!Array.isArray(row)||row.length!==cols))
    return 'NON_RECTANGULAR_FRAME';
  if(frame.flat().some(c=>!c||typeof c.ch!=='string'||c.bg!=null))
    return 'INVALID_CELL_OR_BACKGROUND';
  return null;
}

/**
 * renderSentinelCharacter(scene, t, options)
 *
 * - Usable from a normal Quox CLI conversation art slot.
 * - No global clocks, networking, user data, DOM, filesystem or timers.
 * - Returns structured error and icon fallback below 48x16.
 * - Always returns visualOnly:true, even for serious expressions.
 * - No victory / all-clear implied by this renderer without host evidence.
 */
export function renderSentinelCharacter(scene='idle',ms=0,options={}){
  const clip=CLIPS.get(scene);
  if(!clip)return {ok:false,code:'UNKNOWN_CLIP',
    reason:'Unknown Sentinel clip: '+String(scene),available:SENTINEL_CLIP_IDS};
  const {cols=88,rows=25,mono=false,still=false,theme='dark',eyes='bold'}=options;
  // LAB by default. A host may opt into real-status rendering ONLY with
  // scoped evidence from its own verified execution engine.
  const demo=options.demo!==false;
  if(!demo&&scene==='all-clear'&&!(options.evidence?.verified===true&&
       typeof options.evidence?.scope==='string'&&options.evidence.scope.trim()))
    return {ok:false,code:'EVIDENCE_REQUIRED',
      reason:'All Clear requires scoped, independently verified evidence.'};
  if(!demo&&scene==='scorch'&&!(options.evidence?.approved===true&&
       options.evidence?.verified===true))
    return {ok:false,code:'EVIDENCE_REQUIRED',
      reason:'Scorch in real-status mode requires approved, verified protective action.'};
  if(!Number.isSafeInteger(cols)||!Number.isSafeInteger(rows)||cols<=0||rows<=0)
    return {ok:false,code:'INVALID_VIEWPORT',reason:'Positive integer art dimensions required.'};
  if(cols>200||rows>72)return {ok:false,code:'TOO_LARGE',
    reason:'Maximum art budget is 200 by 72 cells.'};
  if(cols<48||rows<16)return {ok:false,code:'ICON_FALLBACK',
    reason:'At this size show a Sentinel face icon or a labelled text status.'};
  let time=Number.isFinite(ms)?Math.max(0,ms):0;
  if(still)time=scene==='scorch'?1580:
    ['warden','brace','holding'].includes(scene)?930:Math.min(clip.duration*.55,2000);
  else time=clip.loop?time%clip.duration:Math.min(time,clip.duration);
  const p=performance(scene,time);
  const mode=p.severity<=0?null:{
    intensity:clamp(p.severity),gx:p.gaze[0],gy:p.gaze[1],
    open:p.openness??1,
    ...(p.leftSeverity===undefined?{}:{leftIntensity:p.leftSeverity}),
    ...(p.rightSeverity===undefined?{}:{rightIntensity:p.rightSeverity}),
  };
  const base=renderSentinelPrototype(time,{
    cols,rows,mono,still,theme,eyes,
    pose:p.pose,poseAmount:posture(scene,time,p.pose),
    mouth:p.mouth,stern:p.stern,
    eyeOverride:p.softEyes??null,warden:mode
  });
  if(!base.ok)return base;
  let frame=base.frame;
  let effectPhase=null;
  if(scene==='scorch'){
    // Mapping aligns existing proven blue-shield/breath overlays with
    // character beats: NOTICE -> JUDGE -> BRACE -> IMPACT -> SCORCH ->
    // RECHECK. No action, exploit or mitigation command is executed.
    const effectTime=time<350?time*.85:
      time<750?300+(time-350)*.7:
      time<1350?580+(time-750)*.7:
      time<1850?1000+(time-1350)*.9:
      time<2750?1500+(time-1850)*1.38:
      time<3250?2750+(time-2750):
      3250+(time-3250);
    const mouth=base.anchors?.mouth??null;
    frame=renderPower('power-sentinel',effectTime,frame,
      {mono,theme,anchors:mouth?{mouth}:null,still:false});
    effectPhase=time<350?'notice':time<750?'judge':
      time<1350?'brace':time<1850?'impact':
      time<2750?'scorch':time<3250?'recheck':'resolve';
  }
  const err=checkFrame(frame,cols,rows);
  if(err)return {ok:false,code:err,reason:'Prototype emitted an invalid art rectangle.'};
  const descriptor=demo?'DEMO · '+clip.message:clip.message;
  return {
    ...base,frame,
    scene,clip:clip.title,time,duration:clip.duration,
    pose:p.pose,poseAmount:base.poseAmount,
    eyesShape:mode?'rounded-triangular-V':'Q-original-round',
    expressionIntensity:mode?.intensity??0,
    effectPhase,visualOnly:true,
    demo,
    verified:!demo&&options.evidence?.verified===true,
    scope:!demo?(options.evidence?.scope??null):null,
    accessibleLabel:'Sentinel · '+descriptor,
    caption:descriptor,
  };
}

/**
 * Optional host adapter, NOT an instruction to run an operation.
 * The visual state follows independently provided evidence; raw detection
 * never authorizes a victorious smile or a completed fire effect.
 */
export function sentinelSceneForEvent(event={}){
  const status=event.status??'idle';
  switch(status){
    case 'attached':return {scene:'greeting',label:'Ready to inspect'};
    case 'scanning':return {scene:'scan',label:'Scan running'};
    case 'anomaly':return {scene:'suspicious',label:'Anomaly under investigation'};
    case 'warning':return {scene:'warning',label:'Attention required'};
    case 'threat-confirmed':
      return {scene:event.confirmed===true?'warden':'suspicious',
        label:event.confirmed===true?'Threat confirmed':'Suspicious event'};
    case 'approval-required':return {scene:'approval',label:'Authorisation required'};
    case 'mitigation-running':return {scene:'brace',label:'Protective action in progress'};
    case 'containment-unverified':return {scene:'holding',label:'Verification pending'};
    case 'mitigation-verified':
      if(event.verified===true&&typeof event.scope==='string'&&event.scope.trim())
        return {scene:'all-clear',label:'Verified for '+event.scope.trim()};
      return {scene:'holding',label:'Outcome not verified'};
    case 'failed':case 'unknown':return {scene:'failure',label:'Protection not verified'};
    case 'standby':return {scene:'standby',label:'Standby'};
    default:return {scene:'idle',label:'Sentinel on watch (no security conclusion)'};
  }
}
