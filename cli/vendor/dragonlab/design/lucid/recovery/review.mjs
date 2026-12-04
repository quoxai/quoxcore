#!/usr/bin/env node
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseMaster,renderMaster,cellsSvg} from './render.mjs';
import {LUCID_CLIPS,renderLucidCharacter,renderLucidStory,STORY_DURATION} from './character.mjs';
import {artSlot,composeMessage} from './layout.mjs';
import {cellsToAnsi} from '../../../vendor/quox-dragon/qart.js';

const args=process.argv.slice(2);
function option(name,fallback){const i=args.indexOf(name);return i<0?fallback:args[i+1];}
const allowed=new Set(['--cols','--rows','--mono','--export','--verify','--help','--message','--eyes','--terminal-cols','--terminal-rows','--large','--intro','--scene','--at','--watch','--list','--still','--attach']);
for(let i=0;i<args.length;i++) {
  if(!allowed.has(args[i]))throw new Error(`Unknown option: ${args[i]}`);
  if(['--cols','--rows','--export','--message','--eyes','--terminal-cols','--terminal-rows','--scene','--at'].includes(args[i])) {
    if(!args[i+1]||args[i+1].startsWith('--'))throw new Error(`Missing value for ${args[i]}`);
    i++;
  }
}
if(args.includes('--help')) {
  console.log('Lucid full-body SVG review (Node 20+, no install)\n  node design/lucid/recovery/review.mjs [--message "Your message"] [--eyes white|violet] [--mono]\n  --attach        Arrival followed by quiet idle, requires TTY\n  --still         Freeze the whole character at its scene pose\n  --large         Large still for deck review\n  --intro         Large animated story, requires TTY\n  --watch         Companion-sized story, requires TTY\n  --scene ID --at MS  Inspect one expression/power\n  --list          List clips\n  --export DIR   Write exact-cell SVG/JSON/TXT previews at compact and large sizes\n  --verify       Check deterministic masks, safe margins and white default eyes');
  process.exit(0);
}
if(args.includes('--list')){console.log(LUCID_CLIPS.map(c=>c.id.padEnd(16)+c.title).join('\n'));process.exit(0);}
const source=await readFile(new URL('./lucid-master.svg',import.meta.url),'utf8');
const paths=parseMaster(source);
if(args.includes('--verify')) {
  const {verify}=await import('./verify.mjs');verify(paths);process.exit(0);
}
const destination=option('--export',null);
if(destination) {
  await mkdir(resolve(destination),{recursive:true});
  const metrics=[];
  for(const [cols,rows] of [[28,10],[36,10],[40,12],[48,14],[88,25]])for(const mono of [false,true]) {
    const result=renderMaster(paths,{cols,rows,mono}),stem=`lucid-${cols}x${rows}-${mono?'mono':'colour'}`;
    const label=`LUCID / ${cols}x${rows} / ${mono?'MONO':'COLOUR'} / exact emitted Braille dots`;
    await writeFile(resolve(destination,stem+'.svg'),cellsSvg(result.frame,{label}));
    await writeFile(resolve(destination,stem+'.json'),JSON.stringify(result,null,2)+'\n');
    await writeFile(resolve(destination,stem+'.txt'),cellsToAnsi(result.frame).join('\n')+'\n');
    metrics.push({...result.metrics,mono});
  }
  await writeFile(resolve(destination,'metrics.json'),JSON.stringify(metrics,null,2)+'\n');
  console.log(`Exported actual cells to ${resolve(destination)}`);
} else {
  const terminalCols=Number(option('--terminal-cols',process.stdout.columns||80));
  const terminalRows=Number(option('--terminal-rows',process.stdout.rows||24));
  const slot=artSlot(terminalCols,terminalRows);
  const large=args.includes('--large')||args.includes('--intro');
  const cols=Number(option('--cols',large?Math.min(120,terminalCols-4):slot.cols)),rows=Number(option('--rows',large?Math.min(36,terminalRows-4):slot.rows));
  const explicit=large||args.includes('--cols')||args.includes('--rows');
  if(explicit&&(cols>terminalCols-4||rows>terminalRows-2))
    throw new Error('Requested art exceeds terminal margins. Widen the terminal or reduce --cols/--rows.');
  const message=option('--message','LUCID\nAware. Attentive. Present.');
  if(!slot.showArt&&!explicit) {
    console.log(composeMessage(null,message,{terminalCols}).join('\n'));
  } else {
    const opts={cols,rows,mono:args.includes('--mono'),eyes:option('--eyes','white'),still:args.includes('--still')};
    const scene=option('--scene',args.includes('--attach')?(large?'deck-arrival':'attach'):'idle'),at=Number(option('--at',0));
    const result=renderLucidCharacter(paths,scene,at,opts);
    if(!result.ok)throw new Error(result.code);
    if(args.includes('--watch')||args.includes('--intro')||args.includes('--attach')){
      const {watch}=await import('./watch.mjs');
      await watch(paths,opts,{terminalCols,terminalRows,scene:args.includes('--scene')||args.includes('--attach')?scene:null,arrival:args.includes('--attach'),large,message:args.includes('--message')?message:null});
    }else{
      const caption=args.includes('--message')?message:'LUCID\n'+result.caption;
      console.log((large?[...cellsToAnsi(result.frame),caption]:composeMessage(result.frame,caption,{terminalCols})).join('\n'));
    }
  }
}
