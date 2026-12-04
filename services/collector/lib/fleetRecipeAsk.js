'use strict';
/**
 * QUOXON fleet-recipe-reboot-check (ev_mwdphr7u_958fc3): "There is a ready-made check for whether a server needs a
 * reboot ... what exactly does it run on the box?" never reached `fleet recipe`: neither the turn routes nor
 * quox_command_lookup knew that a ready-made check, a runbook or a recipe is a fleet recipe, and chat said no reboot
 * check exists (the built-in recipe reboot-required does).
 *
 * One reading of that wording, shared by the turn route (turnToolSelection) and the command lookup (commandGuidance).
 * The built-in names come from config/fleetRecipesBuiltin.json, so a new built-in is matched without a code change.
 */
const path = require('path');
const fs = require('fs');

const HOST_WORDS = String.raw`(?:fleet|servers?|hosts?|box(?:es)?|machines?|nodes?)`;
// recipes or runbooks about the fleet, a ready-made / built-in check, "is there a <x> check" about a host or a reboot,
// or a reboot / MOTD check by name.
const FLEET_RECIPE_ASK_RE = new RegExp(
  String.raw`\bfleet\s+recipes?\b`
  + String.raw`|\brecipes?\b[\s\S]*\b${HOST_WORDS}\b|\b${HOST_WORDS}\b[\s\S]*\brecipes?\b`
  + String.raw`|\brunbooks?\b`
  + String.raw`|\b(?:ready[-\s]?made|built[-\s]?in|canned|pre[-\s]?built|predefined|starter)\s+(?:[\w-]+\s+){0,2}(?:checks?|scripts?|runbooks?)\b`
  + String.raw`|\b(?:is|are)\s+there\s+(?:a|an|any)\s+(?:[\w-]+\s+){0,2}checks?\b[\s\S]*\b(?:reboot\w*|motd|${HOST_WORDS})\b`
  + String.raw`|\b(?:reboot|motd)\s+checks?\b`,
  'i',
);
// Running, adding, editing or removing a recipe is not this read (fleet recipe run/add/remove ride quox_cli_write).
const FLEET_RECIPE_CHANGE_RE = /\b(?:run|execute|apply|add|create|remove|delete|edit|import|write)\s+(?:the\s+|a\s+|an\s+|this\s+|that\s+|our\s+|my\s+)?(?:[\w-]+\s+){0,2}(?:recipes?|checks?|runbooks?)\b|\bfrom\s+(?:this|a|the)\s+file\b/i;

let _names = null;
function builtinRecipeNames() {
  if (!_names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'fleetRecipesBuiltin.json'), 'utf8'));
      _names = (raw.recipes || []).map((r) => r && r.name).filter((n) => typeof n === 'string' && n);
    } catch { _names = []; }
  }
  return _names;
}

/** The built-in recipe the ask names: its full name, or its first word as a word stem ("reboot" -> reboot-required). */
function builtinRecipeNamedIn(message) {
  const m = String(message || '');
  for (const name of builtinRecipeNames()) {
    if (new RegExp(String.raw`\b${name.replace(/[-]/g, '[-\\s]')}\b`, 'i').test(m)) return name;
  }
  for (const name of builtinRecipeNames()) {
    const head = name.split('-')[0];
    if (head.length >= 4 && new RegExp(String.raw`\b${head}\w*\b`, 'i').test(m)) return name;
  }
  return null;
}

/** -> { name: string|null } for a fleet-recipe read ask, else null. */
function fleetRecipeAsk(message) {
  const m = String(message || '');
  if (!FLEET_RECIPE_ASK_RE.test(m) || FLEET_RECIPE_CHANGE_RE.test(m)) return null;
  return { name: builtinRecipeNamedIn(m) };
}

module.exports = { FLEET_RECIPE_ASK_RE, FLEET_RECIPE_CHANGE_RE, builtinRecipeNames, builtinRecipeNamedIn, fleetRecipeAsk };
