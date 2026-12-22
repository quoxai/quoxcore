'use strict';

/**
 * CO-P1: the facet keys the brand ingest extraction prompt asks the model about (quick + fine-tune tiers).
 *
 * KEEP IN STEP with services/auth/lib/brandCanon/discovery/questionBank.json (the `facet` / `key` of each quick and
 * fine-tune entry). The collector does not import across services, so this is a deliberate small copy, and
 * test/brandIngest.test.js fails when a key here is not a quick or fine-tune bank key. A key outside the bank is
 * saved as a guess that coverage never counts (live drive 2026-12-13: 12 guesses saved, 1 counted), so ingest only
 * proposes keys listed here and drops any other key the model returns. identity.purpose, vision and mission are the
 * P1 contract-named keys and the only ones kept off the bank.
 *
 * Only keys a page or a document can support are listed; the rest (structured personas, competitor confirmations,
 * statement builders) are left to the interview. Motion and channels are left to the interview too.
 */

const EXTRACT_FACETS = Object.freeze({
  identity: Object.freeze(['values', 'purpose', 'vision', 'mission', 'customer_benefit', 'origin_story', 'principles', 'vision_statement', 'mission_approach', 'adjectives']),
  market: Object.freeze(['primary_audience', 'problems', 'outcomes', 'segments', 'competitors', 'differentiator', 'positioning_benefit', 'strengths', 'ideal_traits']),
  personality: Object.freeze(['traits', 'archetype', 'feelings']),
  voice: Object.freeze(['traits', 'never_sound_like', 'topics_of_authority', 'words_customers_use']),
  visual: Object.freeze(['palette', 'fonts', 'logo_rules', 'image_style']),
  facts: Object.freeze(['products', 'prices', 'tiers', 'offers', 'payment_options', 'credentials']),
});

/** The keys whose bank control takes a list (multi-pick, ranked, value grid, hex list, font): JSON arrays. */
const LIST_KEYS = Object.freeze([
  'identity.values', 'identity.principles', 'identity.adjectives',
  'market.problems', 'market.segments', 'market.competitors', 'market.strengths', 'market.ideal_traits',
  'personality.traits', 'personality.feelings', 'voice.traits',
  'visual.palette', 'visual.fonts', 'facts.products', 'facts.payment_options',
]);

/** "facet.key" list, the form the prompt shows. */
function extractKeyList() {
  const out = [];
  for (const [facet, keys] of Object.entries(EXTRACT_FACETS)) for (const k of keys) out.push(`${facet}.${k}`);
  return out;
}

/** True when the extraction list names this facet and key. */
function isExtractKey(facet, key) {
  return Object.prototype.hasOwnProperty.call(EXTRACT_FACETS, facet) && EXTRACT_FACETS[facet].includes(key);
}

module.exports = { EXTRACT_FACETS, LIST_KEYS, extractKeyList, isExtractKey };
