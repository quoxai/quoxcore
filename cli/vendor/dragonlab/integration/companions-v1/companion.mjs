import {performance} from 'node:perf_hooks';
import {composeMessage} from '../../design/lucid/recovery/layout.mjs';
import {character,CHARACTERS} from './characters.mjs';
const ENTRANCE_MS=Object.fromEntries(Object.entries(CHARACTERS).map(([k,v])=>[k,v.arrival.duration]));
import {loadDragonView} from './view.mjs';
import {initialActivity,activityEvent} from '../hyperion-v3/activity.mjs';

/** Shared display lifecycle. Host events choose expressions; art makes no decisions. */
export async function createDragonCompanion(id,{output=process.stdout,now=()=>performance.now(),still=false,arrival=true,mono=false,persist=true}={}){
  character(id);
  // Piped output does not need to load or render any art.
  const actor=output.isTTY?await loadDragonView(id,{still,arrival,mono}):null;
  let state=initialActivity(now()),height=0,boundary=true,closed=false,disabled=false,timer,closing;
  const erase=()=>{
    if(!height)return;
    output.write(`\x1b[${height}A\r`);
    for(let i=0;i<height;i++)output.write('\x1b[2K\n');
    output.write(`\x1b[${height}A\r`);height=0;
  };
  const draw=()=>{
    if(closed||disabled||!output.isTTY||!boundary)return;
    const cols=output.columns||80,rows=output.rows||24;
    if(rows<5||cols<16)return;
    const started=state.started;
    // greeting-only: after the entrance the block is withdrawn for good (host text is untouched).
    if(!persist&&!still&&now()-started>=ENTRANCE_MS[id]&&!state.approvals.length){erase();disabled=true;clearInterval(timer);return;}
    const v=actor.view(state,now(),{cols,rows});
    const lines=composeMessage(v.frame,actor.name.toUpperCase()+'\n'+v.caption,{terminalCols:cols});
    if(lines.length>=rows)return;
    erase();output.write(lines.join('\n')+'\n');height=lines.length;
  };
  const safeDraw=()=>{try{draw();}catch{disabled=true;clearInterval(timer);try{erase();}catch{}}};
  // Reflow invalidates old cursor coordinates. Do not erase after resize.
  const resize=()=>{height=0;disabled=true;clearInterval(timer);};
  output.on?.('resize',resize);
  safeDraw();
  if(output.isTTY&&!disabled){timer=setInterval(safeDraw,1000/6);timer.unref?.();}
  return {
    event(event){if(!closed&&!closing){state=activityEvent(state,event,now());safeDraw();}},
    write(text){
      if(closed)return;
      erase();output.write(text);
      if(text.length)boundary=text.endsWith('\n');
      if(boundary)safeDraw();
    },
    suspend(){erase();disabled=true;clearInterval(timer);},
    close(){
      if(closing)return closing;
      // Set closing before starting async work so concurrent closes share cleanup.
      closing=Promise.resolve().then(async()=>{
        state=activityEvent(state,{type:'stream.closed'},now());
        try{
          if(output.isTTY&&!disabled&&!still&&state.phase==='complete'&&!state.issue&&!state.approvals.length){
            const remaining=Math.max(0,2600-(now()-state.changed));
            if(remaining)await new Promise(resolve=>setTimeout(resolve,remaining));
          }
          safeDraw();
        }finally{closed=true;clearInterval(timer);output.off?.('resize',resize);}
      });
      return closing;
    },
  };
}
