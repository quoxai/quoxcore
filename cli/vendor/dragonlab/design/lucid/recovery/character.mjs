/** Lucid's pure acting layer: clip metadata, deterministic performances, story. */
import {arrivalPose,ARRIVAL_DURATION,DECK_ARRIVAL_DURATION} from './arrival.mjs';
import {motionAt} from './motion.mjs';
import {renderMaster} from './render.mjs';
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};
export const LUCID_CLIPS=Object.freeze([
  {id:'attach',title:'I See You',duration:ARRIVAL_DURATION,message:'Hello. I am here.'},
  {id:'deck-arrival',title:'Lucid Arrives',duration:DECK_ARRIVAL_DURATION,message:'LUCID · Awareness in the present'},
  {id:'idle',title:'Here and Now',duration:12000,message:'Aware. Attentive. Present.'},
  {id:'greeting',title:'Hello There',duration:1800,message:'Hello. What shall we look at?'},
  {id:'curious',title:'A Closer Look',duration:2600,message:'That is interesting…'},
  {id:'notice',title:'Something Changed',duration:1800,message:'I noticed a change.'},
  {id:'focus',title:'Hold That Thought',duration:2200,message:'Looking closely.'},
  {id:'uncertain',title:'Missing Piece',duration:2200,message:'There is a part I cannot see yet.'},
  {id:'delighted',title:'Oh, There It Is',duration:1800,message:'Oh! There it is.'},
  {id:'standby',title:'Quiet Company',duration:3000,message:'I am here.'},
  {id:'sweep',title:'Horizon Sweep',duration:3200,message:'Horizon Sweep · visual demo',power:true},
  {id:'threadlight',title:'Threadlight',duration:3600,message:'Threadlight · visual demo',power:true},
  {id:'constellation',title:'Living Constellation',duration:4200,message:'Living Constellation · visual demo',power:true},
]);
export const LUCID_STORY=Object.freeze([
  {scene:'greeting',duration:1800},{scene:'idle',duration:2400},
  {scene:'curious',duration:2200},{scene:'notice',duration:1500},
  {scene:'sweep',duration:3200},{scene:'focus',duration:1600},
  {scene:'threadlight',duration:3600},{scene:'uncertain',duration:1800},
  {scene:'constellation',duration:4200},{scene:'delighted',duration:1800},
  {scene:'idle',duration:2000},
]);
export const STORY_DURATION=LUCID_STORY.reduce((n,s)=>n+s.duration,0);
export const LUCID_MANIFEST=Object.freeze({id:'lucid',displayName:'Lucid',
  role:'Attentive observer of the living present',defaultClip:'idle',
  clips:LUCID_CLIPS,story:LUCID_STORY,
  powers:LUCID_CLIPS.filter(c=>c.power).map(c=>({name:c.title,scene:c.id,visualOnly:true})),
  notes:'SVG recovery rig. White round eyes, black centre pupil. Not yet registered in the shared Character Pack.'});

export function eyePerformance(scene,t){
  const blink=t%4800;
  const base={gx:0,gy:0,open:blink>3600&&blink<3800?.12:1};
  switch(scene){
    case 'attach':case 'deck-arrival':return {gx:0,gy:0,open:1};
    case 'idle':return base;
    case 'greeting':return {gx:0,gy:0,open:t>700&&t<900?.12:1.12};
    case 'curious':return {gx:-.85*ease(t/650),gy:-.3,open:1.18};
    case 'notice':return {gx:ease((t-120)/220),gy:-.4,open:1.2};
    case 'focus':return {gx:.9,gy:0,open:.65};
    case 'uncertain':return {gx:t<1100?-.7:.65,gy:.45,open:.9};
    case 'delighted':return {gx:0,gy:0,open:t>1200&&t<1360?.2:1.2};
    case 'standby':return {...base,open:blink>2500?.2:.85};
    case 'sweep':return {gx:-1+2*ease(t/2200),gy:-.3,open:1};
    case 'threadlight':return {gx:.9,gy:-.3,open:1};
    case 'constellation':return {gx:.8,gy:-.6,open:1.15};
    default:throw new RangeError('Unknown expression');
  }
}

function powerOverlay(frame,scene,t,duration,mono){
  const rows=frame.length,cols=frame[0].length;
  const fade=ease(t/450)*(1-ease((t-duration+650)/650));
  if(fade<.08)return 0;
  let count=0;
  const point=(x,y,strong=false)=>{
    x=Math.round(x);y=Math.round(y);
    if(x<1||y<1||x>=cols-1||y>=rows-1||frame[y][x].ch!==' ')return;
    frame[y][x]={ch:strong?'⠿':'⠂',rgb:mono?null:(strong?[232,245,255]:[94,205,230]).map(v=>Math.round(v*fade)),bg:null};count++;
  };
  // Deliberately use only the empty sky to the right of the sail.
  const x0=cols*.74,x1=cols-.06*cols,y0=rows*.10,y1=rows*.43;
  const nodes=[[x0,y1],[x0+(x1-x0)*.45,y0],[x1,y1*.85]];
  if(scene==='sweep'){
    const u=clamp(t/(duration-500));
    for(let i=0;i<7;i++){const a=-1.2+i*.4;point(x0+u*(x1-x0)+Math.cos(a)*2,y0+(y1-y0)*.5+Math.sin(a)*(y1-y0)*.5,i===3);}
  }else {
    const amount=clamp((t-300)/(duration-1100));
    for(let i=0;i<3;i++)if(amount>(i/5))point(...nodes[i],true);
    for(let edge=0;edge<(scene==='constellation'?3:2);edge++){
      const a=nodes[edge],b=nodes[(edge+1)%3];
      for(let k=1;k<8;k++)if(amount>(edge+k/8)/3)
        point(a[0]+(b[0]-a[0])*k/8,a[1]+(b[1]-a[1])*k/8);
    }
  }
  return count;
}

export function renderLucidCharacter(paths,scene='idle',ms=0,options={}){
  const clip=LUCID_CLIPS.find(c=>c.id===scene);
  if(!clip)return {ok:false,code:'UNKNOWN_CLIP'};
  if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
  const arrival=scene==='attach'||scene==='deck-arrival';
  const time=options.still?0:Math.min(ms,clip.duration);
  const pose=arrival&&!options.still?arrivalPose(ms,{deck:scene==='deck-arrival'}):null;
  const idleTime=pose?.phase==='present'?ms-pose.duration:ms;
  const face=pose?.face??eyePerformance(pose?.phase==='present'?'idle':scene,options.still?0:arrival?idleTime:time);
  const motionTime=options.motionTime??ms;
  const motion=options.still?null:pose?.motion??motionAt(motionTime);
  const result=renderMaster(paths,{...options,face,motion});
  const effectCells=clip.power?powerOverlay(result.frame,scene,options.still?clip.duration/2:time,clip.duration,options.mono):0;
  return {...result,ok:true,scene,clip:clip.title,time,duration:clip.duration,face,motion,
    phase:pose?.phase??scene,caption:clip.message,visualOnly:true,demo:true,effectCells};
}

export function renderLucidStory(paths,ms,options={}){
  if(!Number.isFinite(ms)||ms<0)return {ok:false,code:'INVALID_TIME'};
  let t=options.still?0:options.loop?ms%STORY_DURATION:Math.min(ms,STORY_DURATION-1);
  for(const beat of LUCID_STORY){if(t<beat.duration)return renderLucidCharacter(paths,beat.scene,t,{...options,motionTime:ms});t-=beat.duration;}
}
