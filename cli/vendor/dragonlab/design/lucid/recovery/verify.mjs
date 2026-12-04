import assert from 'node:assert/strict';
import {artSlot,composeMessage,wrapMessage,cleanText} from './layout.mjs';
import {LUCID_CLIPS,renderLucidCharacter,renderLucidStory,STORY_DURATION} from './character.mjs';
import {motionAt,movePoint,MOTION_PERIOD} from './motion.mjs';
import {renderMaster} from './render.mjs';

export function verify(paths) {
  for(const [cols,rows] of [[28,10],[36,10],[40,12],[48,14],[88,25]]) {
    const colour=renderMaster(paths,{cols,rows}),mono=renderMaster(paths,{cols,rows,mono:true});
    assert.deepEqual(colour,renderMaster(paths,{cols,rows}),'Deterministic render');
    assert.deepEqual(colour.frame.map(r=>r.map(c=>c.ch)),mono.frame.map(r=>r.map(c=>c.ch)),'Mono must retain geometry');
    assert(colour.metrics.irisCells>0,'Actual iris must survive rasterisation');
    assert(colour.metrics.pupilDots>0,'Round pupil survives');
    assert(colour.metrics.eyeCutoutDots>0,'Eye needs negative space');
    assert(colour.frame.flat().some(c=>c.rgb&&c.rgb.every(v=>v>=240)),'Emitted white eye foreground');
    for(let y=0;y<rows;y++)for(let x=0;x<cols;x++) {
      const c=colour.frame[y][x];
      assert(c.bg===null,'Transparent terminal background');
      assert(c.ch===' '||(c.ch.codePointAt(0)>=0x2800&&c.ch.codePointAt(0)<=0x28ff),'Braille only');
      const mask=c.ch===' '?0:c.ch.codePointAt(0)-0x2800;
      if(x===0)assert.equal(mask&71,0,'Left dot margin');
      if(x===cols-1)assert.equal(mask&184,0,'Right dot margin');
      if(y===0)assert.equal(mask&9,0,'Top dot margin');
      if(y===rows-1)assert.equal(mask&192,0,'Bottom dot margin');
    }
    console.log(`${cols}x${rows}: ${colour.metrics.ink} ink cells; ${colour.metrics.irisCells} iris cells; verified`);
  }
  for(const [w,h] of [[64,24],[80,24],[100,30],[120,40],[52,20],[80,18]]) {
    const slot=artSlot(w,h);
    assert(slot.cols*slot.rows<w*h/4,'Art allocation below quarter-screen');
    const frame=slot.showArt?renderMaster(paths,slot).frame:null;
    const message='Lucid is watching. A change needs your attention. The rest of your terminal stays available.';
    const lines=composeMessage(frame,message,{terminalCols:w});
    assert(lines.every(l=>cleanText(l).length<=w),'No line wrapping beyond viewport');
    if(frame)assert(lines.length===slot.rows,'Short message fits beside dragon');
    console.log(`Layout ${w}x${h}: ${slot.showArt?slot.cols+'x'+slot.rows:'text fallback'}`);
  }
  assert.equal(cleanText('hello\x1b[2Jworld'),'helloworld');
  assert(wrapMessage('界界界',4).length===2,'Wide characters respect cells');
  for(const [cols,rows] of [[31,11],[39,11],[49,14],[88,25],[120,36]]){
    for(const clip of LUCID_CLIPS){
      const r=renderLucidCharacter(paths,clip.id,clip.duration/2,{cols,rows});
      assert(r.ok&&r.frame.length===rows&&r.frame.every(row=>row.length===cols));
      if(clip.power)assert(r.effectCells>0,'Visible power study');
    }
  }
  assert(renderLucidStory(paths,STORY_DURATION).ok);
  assert(!renderLucidCharacter(paths,'missing',0).ok);
  console.log(`${LUCID_CLIPS.length} acting clips verified at companion and intro sizes`);
  assert.deepEqual(motionAt(0),motionAt(MOTION_PERIOD),'Seamless motion loop');
  for(const t of [0,1200,2400,3200,5200,9000]){
    const motion=motionAt(t);
    for(const group of ['body','near-feet','far-feet'])assert.deepEqual(movePoint(group,300,380,motion),[300,380],'Planted torso and feet');
    assert.deepEqual(movePoint('head',178,177,motion),movePoint('eye',178,177,motion),'Face stays attached');
    for(const [cols,rows] of [[28,10],[31,11],[39,11],[49,14],[120,36]]){
      const r=renderMaster(paths,{cols,rows,motion});
      assert(r.metrics.pupilDots>0,`Pupil survives motion at ${cols}x${rows}, ${t}`);
      assert.equal(r.metrics.scale,renderMaster(paths,{cols,rows}).metrics.scale,'No camera breathing');
    }
  }
  for(const scene of ['attach','deck-arrival']){
    const duration=scene==='attach'?3200:4400;
    for(const [cols,rows] of [[31,11],[49,14],[120,36],[200,72]]){
      const end=renderLucidCharacter(paths,scene,duration,{cols,rows});
      assert.deepEqual(end.frame,renderLucidCharacter(paths,'idle',0,{cols,rows}).frame,'Exact idle handoff');
      for(const t of [0,500,1000,1700,2400,3100]){
        const r=renderLucidCharacter(paths,scene,t,{cols,rows});
        assert(r.metrics.pupilDots>0,'Arrival pupil');
        for(let y=0;y<rows;y++)for(let x=0;x<cols;x++){
          const mask=r.frame[y][x].ch===' '?0:r.frame[y][x].ch.codePointAt(0)-0x2800;
          if(x===0)assert.equal(mask&71,0);if(x===cols-1)assert.equal(mask&184,0);
          if(y===0)assert.equal(mask&9,0);if(y===rows-1)assert.equal(mask&192,0);
        }
      }
    }
  }
  for(const c of LUCID_CLIPS)assert.deepEqual(
    renderLucidCharacter(paths,c.id,0,{still:true}).frame,
    renderLucidCharacter(paths,c.id,c.duration*.7,{still:true}).frame,'Still freezes '+c.id);
  assert.deepEqual(renderLucidStory(paths,0,{still:true}).frame,renderLucidStory(paths,11000,{still:true}).frame,'Still story');
  console.log('Arrival bounds, pupils, idle handoff and complete still mode verified');
  console.log('Quiet motion: loop, planted feet, attached eye and compact pupils verified');
  console.log('Technical checks passed. Artistic acceptance remains a human judgment.');
}
