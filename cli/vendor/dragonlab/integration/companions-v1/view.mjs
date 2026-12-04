import {artSlot} from '../../design/lucid/recovery/layout.mjs';
import {initialActivity,activityEvent} from '../hyperion-v3/activity.mjs';
import {character,loadCharacter,activityView} from './characters.mjs';

// Companions whose compact art is capped at 39x11 (their briefs' companion budget); the rest keep adaptive slots.
const CAPPED=new Set(['seer','cipher','vulcan','quoxperticus','janus','argus','archivist','architect','daedalus','roady','weaver']);

/**
 * Pure per-frame view for hosts that own their own screen (Quoxon's Ink, the CLI block).
 * Same reducer, same renderer, same priorities as the line-based companion; no timers, no terminal control.
 * view() returns {frame,caption,slot,name,scene}; frame is null when the terminal is too small for art.
 */
export async function loadDragonView(id,{still=false,arrival=true,mono=false,persist=true}={}){
  character(id);
  const actor=await loadCharacter(id);
  return {
    id,name:actor.name,arrivalMs:character(id).arrival.duration,
    initial:initialActivity,
    reduce:activityEvent,
    view(state,now,{cols=80,rows=24}={}){
      // Greeting-only: withdrawn for good once the entrance is over, unless an approval is pending.
      if(!persist&&!still&&now-state.started>=character(id).arrival.duration&&!state.approvals.length)return {frame:null,caption:null,hidden:true,name:actor.name,scene:null};
      const slot=artSlot(cols,Math.max(1,rows));
      if(CAPPED.has(id)){slot.cols=Math.min(39,slot.cols);slot.rows=Math.min(11,slot.rows);}
      const v=activityView(id,state,now,{arrival:arrival&&!still});
      const result=slot.showArt?actor.render(v.scene,v.time,{...slot,still,mono,motionTime:v.motionTime}):null;
      if(result&&!result.ok)throw new Error(result.code);
      return {frame:result?.frame??null,caption:v.caption,slot,name:actor.name,scene:v.scene};
    },
  };
}
