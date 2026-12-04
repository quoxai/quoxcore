import {poseRig as pose,renderJanus as render,renderStory as story} from '../v2/character.mjs';
export {JANUS_CLIPS,STORY_DURATION} from '../v2/character.mjs';
// Preserve V2 camera framing while lowering and separating the horns.
const framed=rig=>({...rig,bounds:{left:110.7777777777778,top:64.82150205761317,right:607,bottom:445}});
export const poseRig=(rig,...args)=>pose(framed(rig),...args);
export const renderJanus=(rig,...args)=>render(framed(rig),...args);
export const renderStory=(rig,...args)=>story(framed(rig),...args);
