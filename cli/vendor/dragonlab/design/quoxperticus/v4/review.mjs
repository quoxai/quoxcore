#!/usr/bin/env node
import fs from 'node:fs/promises';
import {parseSvgRig} from '../../../factory/svg-rig.mjs';
import {renderQuoxperticus,QUOXPERTICUS_CLIPS} from './character.mjs';
import {artSlot,composeMessage} from '../../lucid/recovery/layout.mjs';
import {cellsToAnsi} from '../../../vendor/quox-dragon/qart.js';
const args=process.argv.slice(2),values=new Set(['--cols','--rows','--terminal-cols','--terminal-rows','--message','--scene','--at']);
for(let i=0;i<args.length;i++){
 if(values.has(args[i])){if(!args[i+1]||args[i+1].startsWith('--'))throw Error('Missing option value');i++;}
 else if(!['--large','--mono','--help','--watch','--attach','--intro','--still','--list'].includes(args[i]))throw Error('Unknown option: '+args[i]);
}
const value=(name,fallback)=>args.includes(name)?args[args.indexOf(name)+1]:fallback;
if(args.includes('--help')){console.log('Quoxperticus V4 forge studio. --watch --attach --intro --still --scene ID --at MS --list --large --mono --message TEXT --cols N --rows N --terminal-cols N --terminal-rows N');process.exit(0);}
if(args.includes('--list')){console.log(QUOXPERTICUS_CLIPS.map(c=>c.id+' · '+c.title).join('\n'));process.exit(0);}
const w=Number(value('--terminal-cols',process.stdout.columns||80)),h=Number(value('--terminal-rows',process.stdout.rows||24));
if(!Number.isSafeInteger(w)||!Number.isSafeInteger(h)||w<1||h<1)throw Error('Invalid terminal size');
const slot=artSlot(w,h),large=args.includes('--large')||args.includes('--intro'),explicit=large||args.includes('--cols')||args.includes('--rows');
const cols=Number(value('--cols',large?Math.min(120,w-4):Math.min(39,slot.cols))),rows=Number(value('--rows',large?Math.min(36,h-4):Math.min(11,slot.rows)));
const message=value('--message','QUOXPERTICUS\nSkills at your command.');
if(!slot.showArt&&!explicit){console.log(composeMessage(null,message,{terminalCols:w}).join('\n'));}
else{
 if(cols>w-4||rows>h-2)throw Error('Requested art exceeds terminal margins');
 const rig=parseSvgRig(await fs.readFile(new URL('../v2/quoxperticus-master.svg',import.meta.url),'utf8'));
 const opts={cols,rows,mono:args.includes('--mono'),still:args.includes('--still'),deck:large};
 const scene=value('--scene',args.includes('--attach')?'attach':'idle');
 const r=renderQuoxperticus(rig,scene,Number(value('--at',0)),opts);
 if(!r.ok)throw Error(r.code);
 if(args.includes('--watch')||args.includes('--attach')||args.includes('--intro')){
  const {watch}=await import('./watch.mjs');
  await watch(rig,opts,{terminalCols:w,terminalRows:h,large,scene:args.includes('--scene')||args.includes('--attach')?scene:null,arrival:args.includes('--attach'),message:args.includes('--message')?message:null});
 }else{
 const shownMessage=args.includes('--message')?message:'QUOXPERTICUS\n'+r.caption;
 console.log((large?[...cellsToAnsi(r.frame),...composeMessage(null,shownMessage,{terminalCols:w})]:composeMessage(r.frame,shownMessage,{terminalCols:w})).join('\n'));
}
}
