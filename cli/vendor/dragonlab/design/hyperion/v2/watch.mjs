import {performance} from 'node:perf_hooks';
import {HYPERION_CLIPS,renderHyperion,renderStory,STORY_DURATION} from './character.mjs';
import {composeMessage} from '../../lucid/recovery/layout.mjs';
import {cellsToAnsi} from '../../../vendor/quox-dragon/qart.js';

/** One bounded performance. No alternate screen or full-screen clearing. */
export async function watch(paths,options,config){
  if(!process.stdout.isTTY||!process.stdin.isTTY)throw new Error('--watch/--intro needs an interactive terminal. Use --scene and --at for snapshots.');
  const {terminalCols,terminalRows,scene,large,message}=config;
  const clip=scene?HYPERION_CLIPS.find(c=>c.id===scene):null;
  const duration=(config.arrival&&options.deck?4400:clip?.duration??STORY_DURATION)+(config.arrival?6000:0);
  const realCols=process.stdout.columns,realRows=process.stdout.rows;
  const start=performance.now();
  const render=t=>{
    const r=scene?renderHyperion(paths,scene,t,options):renderStory(paths,t,options);
    if(!r?.ok)throw new Error(r?.code??'Invalid story frame');
    const caption=message??'HYPERION · '+r.clip+'\n'+r.caption;
    return large?[...cellsToAnsi(r.frame),...caption.split('\n')]:composeMessage(r.frame,caption,{terminalCols});
  };
  // Reserve enough lines for captions too; keep within the real terminal.
  const height=options.rows+3;
  if(height>=terminalRows)throw new Error('Animation needs room for its caption; reduce --rows.');
  let ended=false,drawn=false,timer,resolveDone,rejectDone;
  const wasRaw=Boolean(process.stdin.isRaw);
  const done=new Promise((resolve,reject)=>{resolveDone=resolve;rejectDone=reject;});
  const cleanup=(error)=>{
    if(ended)return;ended=true;clearInterval(timer);
    process.stdin.off('data',key);process.stdout.off('resize',resized);
    process.off('SIGINT',sigint);process.off('SIGTERM',sigterm);
    process.stdin.setRawMode(wasRaw);process.stdin.pause();
    if(drawn)process.stdout.write(`\x1b[${height}B\r`);
    process.stdout.write('\x1b[0m\x1b[?25h');
    error?rejectDone(error):resolveDone();
  };
  const key=data=>{if(data.includes(3)||data.toString().includes('q'))cleanup();};
  const sigint=()=>cleanup(),sigterm=()=>cleanup();
  const resized=()=>cleanup(new Error('Terminal resized; rerun for the new art slot.'));
  try{
    process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',key);
    process.stdout.on('resize',resized);process.on('SIGINT',sigint);process.on('SIGTERM',sigterm);
    process.stdout.write('\x1b[?25l');
    // Allocate the block once; each frame replaces only these lines.
    process.stdout.write('\n'.repeat(height)+`\x1b[${height}A`);drawn=true;
    const tick=()=>{
      try{
        if(process.stdout.columns!==realCols||process.stdout.rows!==realRows)return resized();
        const t=Math.min(performance.now()-start,duration-1),lines=render(t);
        if(lines.length>height)throw new Error('Message exceeds the animation block; use a shorter message or a static preview.');
        process.stdout.write(Array.from({length:height},(_,i)=>'\r\x1b[2K'+(lines[i]??'')+'\n').join('')+`\x1b[${height}A`);
        if(performance.now()-start>=duration)cleanup();
      }catch(e){cleanup(e);}
    };
    tick();if(!ended)timer=setInterval(tick,1000/12);
    await done;
  }catch(e){cleanup(e);await done;}
}
