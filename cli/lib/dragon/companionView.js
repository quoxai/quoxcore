/**
 * The companion view Quoxon actually uses: same contract as dragonlab's integration/companions-v1/view.mjs
 * (initial / reduce / view -> {frame, caption, hidden, name, scene}), same reducer, same character, same scene and caption
 * logic, but sized to the classic dragon's footprint and played from a frame cache filled by a worker (frames.js).
 * view() never renders; it reads. `ready` resolves once the worker has loaded the art.
 */
import { pathToFileURL } from 'node:url';
import { createPlayhead, createWorkerBackend, companionSlot, quantise } from './frames.js';
import { artColour } from './colour.js';

export async function loadCompanionView(root, id, { still = false, arrival = true, mono = false, colour = mono ? 'mono' : artColour(process.env), persist = true, makeBackend = createWorkerBackend, onFrame = () => {} } = {}) {
  const url = (p) => pathToFileURL(`${root}/integration/${p}`).href;
  const [chars, act] = await Promise.all([import(url('companions-v1/characters.mjs')), import(url('hyperion-v3/activity.mjs'))]);
  const spec = chars.character(id);
  const backend = await makeBackend({ root, id, still, mono, colour });
  const play = createPlayhead(backend, { onFirst: onFrame });
  return {
    id, name: spec.name, arrivalMs: spec.arrival.duration,
    initial: act.initialActivity,
    reduce: act.activityEvent,
    playhead: play,
    view(state, now, { cols = 80, rows = 24, mood = null } = {}) {
      if (!persist && !still && now - state.started >= spec.arrival.duration && !state.approvals.length) return { frame: null, caption: null, hidden: true, name: spec.name, scene: null };
      const slot = companionSlot(cols, Math.max(1, rows));
      let v = chars.activityView(id, state, now, { arrival: arrival && !still });
      // The dragon's job read found something wrong (a down route, an unhealthy host, a failed check): it acts concerned, the same scene
      // a recorded issue gets. Never the other way round: a good read does not pick a happier scene than the activity allows.
      if (mood === 'concerned' && !state.approvals.length && !state.issue) { const c = chars.activityView(id, { ...state, issue: true }, now, { arrival: false }); v = { ...v, scene: c.scene, time: c.time, motionTime: c.motionTime }; }
      const frame = slot.showArt ? play.frame({ scene: v.scene, time: v.time, motionTime: v.motionTime, cols: slot.cols, rows: slot.rows }, { still }) : null;
      return { frame, caption: v.caption, slot, name: spec.name, scene: v.scene };
    },
    /** Off screen: stop drawing ahead (frames.js pause); the next view() resumes. */
    pause() { play.pause(); },
    dispose() { play.dispose(); },
  };
}
export { companionSlot, quantise };
