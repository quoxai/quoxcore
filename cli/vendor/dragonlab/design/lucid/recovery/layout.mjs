import {cellsToAnsi} from '../../../vendor/quox-dragon/qart.js';

/** Half-width by half-height, minus margins: below a quarter of the screen. */
export function artSlot(terminalCols=80,terminalRows=24) {
  if(![terminalCols,terminalRows].every(n=>Number.isSafeInteger(n)&&n>0))
    throw new RangeError('Terminal dimensions must be positive integers.');
  const cols=Math.min(54,Math.floor(terminalCols/2)-1);
  const rows=Math.min(16,Math.floor(terminalRows/2)-1);
  return {cols:Math.max(0,cols),rows:Math.max(0,rows),
    showArt:cols>=28&&rows>=10,terminalCols,terminalRows};
}

// Terminal cell widths for ordinary message text, including CJK and emoji.
// Never pass message control sequences through to the terminal.
export function cleanText(text) {
  return String(text).replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|$))/g,'')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g,'');
}
const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});
const width=g=>/\p{Extended_Pictographic}|[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6]/u.test(g)?2:1;
export function wrapMessage(text,cols) {
  if(cols<1)return [];
  const result=[];
  for(const paragraph of cleanText(text).split('\n')) {
    let line='',n=0;
    for(const {segment} of segmenter.segment(paragraph)) {
      const w=width(segment);
      if(n+w>cols){result.push(line.trimEnd());line='';n=0;}
      if(w>cols)continue;
      if(!line&&segment===' ')continue;
      line+=segment;n+=w;
    }
    result.push(line.trimEnd());
  }
  return result;
}

export function composeMessage(frame,message,{terminalCols=80}={}) {
  const margin=1,gap=2,artCols=frame?.[0]?.length??0;
  const available=terminalCols-margin*2-artCols-gap;
  if(!frame||available<12) {
    const text=wrapMessage(message,Math.max(1,terminalCols-margin*2)).map(l=>' '.repeat(Math.min(margin,terminalCols-1))+l);
    return frame?[...cellsToAnsi(frame).map(l=>' '.repeat(margin)+l),...text]:text;
  }
  const text=wrapMessage(message,available),art=cellsToAnsi(frame);
  // Messages keep all their content and flow below if taller than the art.
  const offset=text.length<frame.length?Math.floor((frame.length-text.length)/2):0;
  return Array.from({length:Math.max(frame.length,offset+text.length)},(_,i)=>
    ' '.repeat(margin)+(art[i]??' '.repeat(artCols))+' '.repeat(gap)+(text[i-offset]??''));
}
