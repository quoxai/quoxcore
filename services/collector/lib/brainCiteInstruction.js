/** One shared citation instruction for every brain-material surface (implant K, quoxbrain_* B, recall R). */
function citeInstruction(prefix = 'B') {
  return `Cite every brain fact inline with its handle right after the sentence it supports, like: The launch codename is Aurora Lattice [${prefix}1]. When you name the note itself (its title or id), keep its handle there too, like: Recorded in "Launch plan" [${prefix}1]. A note named without its handle is not counted as cited.`;
}
const BRAIN_CITE_INSTRUCTION = citeInstruction('B');
module.exports = { BRAIN_CITE_INSTRUCTION, citeInstruction };
