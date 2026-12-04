/**
 * Signature powers: visual-only, source-of-truth DISPLAY NAMES.
 *
 * No power performs an agent action. The Quox host may select a power on a
 * witnessed event, but must NEVER infer success or mitigation from the art.
 * Non-animated small/still fallbacks are supported by the same pure renderer.
 */
export const POWERS = Object.freeze([
  {
    displayName:'Quox',id:'quox',scene:'power-quox',base:'hero',duration:3600,
    name:'Convergence',tagline:'Calls the constellation together',
    effect:'Cyan and violet threads bring distant sparks into an orbit around the original Q.',
    attach:'Quox here. Who shall we bring together?',
    phases:['summon','connect','converge','settle'],
    visualOnly:true,
  },
  {
    displayName:'Lucid',id:'lucid',scene:'power-lucid',base:'situation',duration:3600,
    name:'The Unveiling',tagline:'Reveals what is known, and the gaps',
    effect:'Violet survey arcs sweep across a hazy unknown, lighting facts without hiding blind spots.',
    attach:'Lucid here. This is what I can see.',
    phases:['listen','sweep','unveil','acknowledge unknown'],
    visualOnly:true,
  },
  {
    displayName:'Hyperion',id:'hyperion',scene:'power-hyperion',base:'provision',duration:3800,
    name:'Worldforge',tagline:'Builds a new safe little world',
    effect:'Amber geometry assembles into a miniature VM capsule under Hyperion’s protective wings.',
    attach:'Hyperion standing by. Shall I prepare a machine?',
    phases:['survey','raise wings','assemble capsule','hold for authority'],
    visualOnly:true,
  },
  {
    displayName:'Seer',id:'seer',scene:'power-seer',base:'inspect',duration:3500,
    name:'Pathfinder',tagline:'Illuminates the missing path',
    effect:'Emerald tracer dots follow a route, stop at a gap, and illuminate the missing link.',
    attach:'Seer here. Show me the trail of evidence.',
    phases:['scan','trace','find the gap','report'],
    visualOnly:true,
  },
  {
    displayName:'Sentinel',id:'sentinel',scene:'power-sentinel',base:'guard',duration:3800,
    name:'Aegis Inferno',tagline:'Shields, intercepts, scorches',
    effect:'Incoming red threat sparks meet an azure shield. Wings brace, then a fierce blue defensive flame incinerates the abstract intruders.',
    attach:'Sentinel attached. Perimeter ready.',
    phases:['detect','intercept','scorch','guard'],
    visualOnly:true,
  },
  {
    displayName:'Nova',id:'nova',scene:'power-nova',base:'deploy',duration:3200,
    name:'Greenline',tagline:'Carries work through the pipeline',
    effect:'Electric-green wingbeats streak past luminous pipeline nodes, without claiming a deploy succeeded.',
    attach:'Nova ready. Give me the go-ahead.',
    phases:['check','ignite','dash','await result'],
    visualOnly:true,
  },
  {
    displayName:'Vulcan',id:'vulcan',scene:'power-vulcan',base:'review',duration:3700,
    name:'Codeforge',tagline:'Hammers rough code into shape',
    effect:'A small glowing code fragment meets precise teal sparks, a tiny anvil-strike and a careful inspection.',
    attach:'Vulcan ready. Let me examine the code.',
    phases:['inspect','heat','strike','inspect again'],
    visualOnly:true,
  },
]);

export const POWER_BY_NAME=new Map(POWERS.map(p=>[p.displayName,p]));
// Internal keys exist solely to bridge scene IDs; user-facing identity is displayName.
export const POWER_BY_ID=new Map(POWERS.map(p=>[p.id,p]));
export const POWER_BY_SCENE=new Map(POWERS.map(p=>[p.scene,p]));
export const POWER_SCENE_NAMES=Object.freeze(POWERS.map(p=>p.scene));
export function powerFor(displayName) {
  return POWER_BY_NAME.get(displayName)||null;
}
