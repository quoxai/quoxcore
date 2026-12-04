'use strict';
/**
 * Inert rendering of untrusted text for chat tool results: one line, control/bidi/zero-width characters gone, fence
 * markers removed so a value cannot close its own fence, capped. Shared by the opportunities and proposals reads.
 */
const FENCE_OPEN = '<<<source text>>>';
const FENCE_CLOSE = '<<<end source text>>>';

function fence(value, max = 600) {
  if (value === undefined || value === null || value === '') return null;
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  const t = String(raw)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/<<<|>>>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...t];
  const capped = chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join('')}…` : t;
  return `${FENCE_OPEN} ${capped} ${FENCE_CLOSE}`;
}

/**
 * A multi-line block inside ONE fence (QINTEL 2026-11-27: the proposals reader_summary). Each line is cleaned the same
 * way fence() cleans a value (control, bidi and zero-width characters gone, fence markers removed so no line can close
 * the fence), the line breaks are kept, and the whole block is capped at max characters.
 */
function fenceBlock(lines, max = 12000) {
  const list = (Array.isArray(lines) ? lines : String(lines ?? '').split('\n'))
    .map((l) => String(l ?? '')
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
      .replace(/<<<|>>>/g, ' '))
    .map((l) => { const indent = l.match(/^ */)[0]; return indent + l.slice(indent.length).replace(/\s+/g, ' ').trim(); });
  if (!list.length || list.every((l) => !l.trim())) return null;
  const t = list.join('\n');
  const chars = [...t];
  const capped = chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join('')}…` : t;
  return `${FENCE_OPEN}\n${capped}\n${FENCE_CLOSE}`;
}

module.exports = { FENCE_OPEN, FENCE_CLOSE, fence, fenceBlock };
