#!/usr/bin/env node
// One-shot Sentinel review for the companions launcher: node dragon.mjs sentinel [--scene ID] [--message TEXT] ...
import {renderSentinelCharacter,SENTINEL_CLIPS} from './sentinel-character.js';
import {renderSentinelIcon} from './sentinel-icon.js';
import {artSlot,composeMessage} from '../lucid/recovery/layout.mjs';
import {cellsToAnsi} from '../../vendor/quox-dragon/qart.js';
const args=process.argv.slice(2),values=new Set(['--cols','--rows','--terminal-cols','--terminal-rows','--message','--scene','--at']);
for(let i=0;i<args.length;i++){
  if(values.has(args[i])){if(!args[i+1]||args[i+1].startsWith('--'))throw Error('Missing option value');i++;}
  else if(!['--large','--mono','--help','--watch','--attach','--intro','--still','--list'].includes(args[i]))throw Error('Unknown option: '+args[i]);
}
const value=(name,fallback)=>args.includes(name)?args[args.indexOf(name)+1]:fallback;
if(args.includes('--help')){console.log('Sentinel companion review (one frame). --scene ID --at MS --list --large --mono --still --message TEXT --cols N --rows N --terminal-cols N --terminal-rows N. Below 48x16 cells the approved shield icon is shown.');process.exit(0);}
if(args.includes('--list')){console.log(SENTINEL_CLIPS.map(c=>c.id+' · '+c.title).join('\n'));process.exit(0);}
const w=Number(value('--terminal-cols',process.stdout.columns||80)),h=Number(value('--terminal-rows',process.stdout.rows||24));
if(!Number.isSafeInteger(w)||!Number.isSafeInteger(h)||w<1||h<1)throw Error('Invalid terminal size');
const slot=artSlot(w,h),large=args.includes('--large')||args.includes('--intro');
const cols=Number(value('--cols',large?Math.min(88,w-4):slot.cols)),rows=Number(value('--rows',large?Math.min(25,h-4):slot.rows));
const message=value('--message','SENTINEL\nOn watch.');
if(!slot.showArt&&!large&&!args.includes('--cols')){console.log(composeMessage(null,message,{terminalCols:w}).join('\n'));}
else{
  const scene=value('--scene',args.includes('--attach')||args.includes('--intro')?'greeting':'idle');
  const opts={cols,rows,mono:args.includes('--mono'),still:args.includes('--still')};
  let r=renderSentinelCharacter(scene,Number(value('--at',0)),opts);
  if(!r.ok&&r.code==='ICON_FALLBACK'){const ih=Math.max(6,Math.min(rows,10));r=renderSentinelIcon({cols:Math.min(cols,ih*2),rows:ih,mono:opts.mono});}
  if(!r.ok)throw Error(r.code);
  console.log((large?[...cellsToAnsi(r.frame),...composeMessage(null,message,{terminalCols:w})]:composeMessage(r.frame,message,{terminalCols:w})).join('\n'));
}
