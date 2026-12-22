// quox#2308 (owner gap): the short ref a person reads aloud to match a message to a card. Sessions name a card by its
// id ("approve card 01MAC8KAVYK1WZP33X3MJ7MCW9"); the /approvals list, its detail, the /inbox and `quox ask` all show
// the same last 6 characters, so the two can be matched at a glance. `quox approvals approve|deny` and `quox ask cancel`
// already accept this tail.

export const SHORT_REF_LEN = 6;

/** The last 6 characters of an approval or inbox item id, uppercase. A missing id, or one shorter than 6, gives ''. Never throws. */
export function shortRef(id) {
  if (typeof id !== 'string' && typeof id !== 'number') return '';
  const s = String(id).trim();
  return s.length < SHORT_REF_LEN ? '' : s.slice(-SHORT_REF_LEN).toUpperCase();
}
