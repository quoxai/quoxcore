'use strict';

/**
 * CO-P1: the facet keys the brand ingest extraction prompt asks the model about (quick + fine-tune tiers).
 *
 * KEEP IN STEP with services/auth/lib/brandCanon/discovery/questionBank.json (the `facet` / `key` of each quick and
 * fine-tune entry). The collector does not import across services, so this is a deliberate small copy: a key added to
 * the bank and not here is simply never proposed by ingest (the CLI still asks it); a key here and not in the bank is
 * an "unknown key" that the auth coverage ignores. Neither breaks anything, but they should match.
 *
 * Facets come from docs/BRAND_CANON_P0_CONTRACT.md; motion and channels are left to the interview (not inferable
 * from a page or a document in P1).
 */

const EXTRACT_FACETS = Object.freeze({
  identity: Object.freeze(['name', 'tagline', 'purpose', 'vision', 'mission', 'values', 'story', 'promise', 'offer']),
  market: Object.freeze(['audience', 'customer_problems', 'competitors', 'differentiators', 'positioning', 'location']),
  personality: Object.freeze(['archetype', 'traits', 'not_traits']),
  voice: Object.freeze(['tone', 'formality', 'words_we_use', 'words_we_avoid', 'sample_phrases']),
  visual: Object.freeze(['palette', 'fonts', 'logo_rules', 'image_style']),
  facts: Object.freeze(['founded', 'team_size', 'service_area', 'credentials', 'contact', 'products_services']),
});

/** "facet.key" list, the form the prompt shows. */
function extractKeyList() {
  const out = [];
  for (const [facet, keys] of Object.entries(EXTRACT_FACETS)) for (const k of keys) out.push(`${facet}.${k}`);
  return out;
}

module.exports = { EXTRACT_FACETS, extractKeyList };
