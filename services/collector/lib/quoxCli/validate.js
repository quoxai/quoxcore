'use strict';
/**
 * QUOXON-ASK lane J: turn a quox_cli tool input into an argv array, validated against
 * the CLI's real command tree (config/cliLeafTree.json). Never a shell string.
 *
 * Input: { path: ['inbox','list'], args: { status: 'pending', limit: 5 }, positional: [...] }
 *  - path must name an invocable leaf exactly (a leading 'quox' is dropped);
 *  - every args key must be a long option that leaf declares; identity, transport,
 *    credential and filesystem options are refused by name;
 *  - values ride as --flag=value (one argv element, so a value can never become a flag);
 *  - positionals ride after '--', count-checked against the leaf's declared arguments.
 * The caller adds the forced globals (--json, and --yes for an approved write).
 */

const MAX_VALUE = 8000;
const MAX_POSITIONAL = 32;
const MAX_ARGV_BYTES = 32 * 1024;
const WORD_RE = /^[a-z][a-z0-9-]{0,40}$/;

// The tool runs as the caller in the caller's org: these flags would change who or where.
const IDENTITY_OPTIONS = new Set(['--org', '--org-id', '--orgs', '--exec-org', '--connector-org', '--as', '--profile', '--resident', '--resident-profile', '--website-profile', '--insecure', '--debug', '--help', '--version']);
// Word parts that mark a credential option (a secret in argv would be witnessed).
const CREDENTIAL_WORDS = new Set(['pass', 'password', 'passwd', 'secret', 'token', 'key', 'keys', 'cert', 'credential', 'credentials', 'stdin']);
// Last word parts that mark an option naming a path on the server's disk.
const FS_LAST_WORDS = new Set(['file', 'files', 'dir', 'dirs', 'directory', 'path', 'paths', 'out', 'outdir', 'root', 'roots']);
const FS_ARG_RE = /(file|path|dir|directory)/i;

// Leaves where `--key` names a non-secret identifier, each verified against cli/lib/commands.
// Everywhere else --key stays refused as a credential (vault, apikey, setup config, volt...).
// `contacts facts` / `contacts propose-fact` are listed because a fact's key is a fact name;
// both are still never-class or agent-tool-only today, so this changes nothing for them.
// Per-leaf options refused by name because they are the only route to local files on that leaf
// (VULCAN review 2026-11-16, contacts-selftest-write-path): each is a gate of an FS_LEAF_REVIEWED entry.
const LEAF_GATE_OPTIONS = {
  'contacts selftest': { '--agent': 'runs the checks as the attached agent, which reads and writes this session\'s attach token files' },
  // TRUST-LAYER DI-1: --repo names a folder the CLI runs git in (git -C <path> diff/rev-parse), a path on the server's disk from chat.
  'review attest': { '--repo': 'runs git in a folder you name, which from chat is a folder on the server' },
  'review show': { '--repo': 'runs git in a folder you name, which from chat is a folder on the server' },
  'review missing': { '--repo': 'runs git in a folder you name, which from chat is a folder on the server' },
};

const KEY_NAME_LEAVES = {
  'contacts facts': 'a fact name (e.g. favourite-colour), not a secret',
  'contacts propose-fact': 'a fact name (e.g. favourite-colour), not a secret',
  'settings history': 'filters to one platform setting name',
  'qlarity read': 'the storage key the storage inspector reads from the page',
  'sso providers create': 'the unique provider key (e.g. okta), not a secret',
};
// Values that look like a credential: refused even for an allowlisted --key.
const SECRET_VALUE_RES = [
  /\bsk-[A-Za-z0-9_-]{8,}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\./,
  /(?:pass(?:word|wd)?|secret|token|api[_-]?key|bearer)\s*[=:]/i,
  /^bearer\s+\S+/i,
  /[A-Fa-f0-9]{32,}/,
  /[A-Za-z0-9+/_-]{40,}={0,2}/,
];
function looksLikeSecret(v) { return SECRET_VALUE_RES.some((re) => re.test(String(v))); }

// VULCAN (ENG_01M72R5765F2YC6W13D9CS6PW4): leaves that read or write the LOCAL filesystem, found by
// behaviour (cli/scripts/export-fs-leaves.mjs scans each leaf's handler and everything it reaches),
// not by argument name. quox_cli runs inside the collector, so each of these is a path into the
// server's disk: `quox notes batch /tmp` uploaded the collector's /tmp into an org's notes.
const FS_LEAVES_FILE = require('node:path').join(__dirname, '..', '..', 'config', 'cliFsLeaves.json');
let fsLeavesCache = null;
function loadFsLeaves() {
  if (!fsLeavesCache) fsLeavesCache = JSON.parse(require('node:fs').readFileSync(FS_LEAVES_FILE, 'utf8')).leaves;
  return fsLeavesCache;
}

// Reviewed filesystem leaves that chat may still run, each with the scanned evidence it was
// reviewed against (`via`, exactly as in cliFsLeaves.json) and the options that gate the file
// access (`gates`, each refused by name above). If the scan's evidence for a leaf changes, the
// review is stale and the leaf is refused until someone reviews it again.
const ATTACH_READ = 'reads only this session\'s own attach state (the attach root joined with the agent id this process resolved for itself, never a value from the call); the collector holds no attach, so nothing is read';
const VIA_PROVIDER = ["core/savedConversations.js#candidates", "core/savedConversations.js#loadCache", "core/savedConversations.js#saveCache", "core/sessionLastActive.js#createLastActiveReader", "core/sessionLastActive.js#readLastActive", "core/sessionLastActive.js#readTail", "core/sessionLastActive.js#transcriptForId"];
const PROVIDER_READ = 'the handlers call only the API; the scanned reach is createApi\'s roster box-sessions read (quoxon/api.js), never called by these leaves. There, savedConversations candidates, loadCache and saveCache touch only the fixed $HOME/.claude/projects/<dir>/*.jsonl listing and the fixed $HOME/.quox/saved-conversations.json cache; sessionLastActive createLastActiveReader, readLastActive and readTail read only the tail of a transcript path that walk found under that fixed dir (returning just an ISO time), and transcriptForId looks up <fixed projects dir>/<dir>/<id>.jsonl only for a UUID session id, which this caller never passes (names come from local tmux processes, never from the call)';
const FS_LEAF_REVIEWED = {
  whoami: { gates: [], via: ['commands/agentAttach.js#attachDir', 'commands/agentAttach.js#readStoredKit'], reason: `${ATTACH_READ}. --as, the only other source of the agent id, is refused as an identity option` },
  'slot read': { gates: [], via: ['commands/agentAttach.js#attachDir', 'commands/agentAttach.js#readSlotState'], reason: ATTACH_READ },
  'slot peek': { gates: [], via: ['commands/agentAttach.js#attachDir', 'commands/agentAttach.js#readSlotState'], reason: ATTACH_READ },
  'slot claim': { gates: [], via: ['commands/agentAttach.js#attachDir', 'commands/agentAttach.js#readSlotState'], reason: ATTACH_READ },
  'slot release': { gates: [], via: ['commands/agentAttach.js#attachDir', 'commands/agentAttach.js#readSlotState'], reason: ATTACH_READ },
  'slot heartbeat': { gates: [], via: ['commands/agentAttach.js#attachDir', 'commands/agentAttach.js#readSlotState'], reason: ATTACH_READ },
  'slot broadcast': { gates: [], via: ['commands/agentAttach.js#attachDir', 'commands/agentAttach.js#readSlotState'], reason: ATTACH_READ },
  'slot say': {
    gates: [],
    via: ['commands/agentAttach.js#attachDir', 'commands/agentAttach.js#ensureFreshAttachToken', 'commands/agentAttach.js#readSlotState', 'commands/agentAttach.js#readStoredKit', 'commands/agentAttach.js#refreshSplinterFile', 'commands/agentAttach.js#writeFile0600', 'commands/agentAttach.js#writeSplinterFile', 'core/actingAs.js#resolveActingToken', 'core/callerSource.js#attachedAgentLabel'],
    reason: `${ATTACH_READ}; the writes refresh that same attach's token and splinter file (0600, under the attach root) and the label read is this process's own claude-<pid> attach dir. --as is refused, so no call can name another agent`,
  },
  'notes new': { gates: ['--file', '--stdin'], via: ['commands/notes.js#readContent'], reason: 'readContent reads only options.file (--file); without it the body comes from --title, never from disk' },
  'contacts selftest': { gates: ['--agent'], via: ['commands/agentAttach.js#attachDir', 'commands/agentAttach.js#ensureFreshAttachToken', 'commands/agentAttach.js#readStoredKit', 'commands/agentAttach.js#refreshSplinterFile', 'commands/agentAttach.js#writeFile0600', 'commands/agentAttach.js#writeSplinterFile'], reason: 'only --agent (refused by name) reaches the attach token files; without it selftest only calls the API' },
  'notes edit': { gates: ['--file', '--stdin'], via: ['commands/notes.js#readContent'], reason: 'readContent reads only options.file (--file); both body sources are refused by name, so chat cannot reach the read' },
  'notes append': { gates: ['--file', '--stdin'], via: ['commands/notes.js#readContent'], reason: 'readContent reads only options.file (--file); both body sources are refused by name, so chat cannot reach the read' },
  'prompt create': { gates: ['--file'], via: ['commands/prompt.js#resolveContent'], reason: 'resolveContent reads only options.file (--file); --content carries the text inline' },
  'prompt update': { gates: ['--file'], via: ['commands/prompt.js#resolveContent'], reason: 'resolveContent reads only options.file (--file); --content carries the text inline' },
  'agent create': { gates: ['--prompt-file'], via: ['commands/agent.js#agentPromptFields'], reason: 'agentPromptFields reads only options.promptFile (--prompt-file); --prompt carries the text inline' },
  'llm-policy set': { gates: ['--file'], via: ['commands/llm-policy.js#resolvePolicy'], reason: 'resolvePolicy reads only options.file (--file); --policy carries the JSON inline' },
  'llm-policy test': { gates: ['--file'], via: ['commands/llm-policy.js#resolvePolicy'], reason: 'resolvePolicy reads only options.file (--file); --policy carries the JSON inline' },
  // VULCAN review 2026-11-11: FIXED-PATH leaves. Each touches only fixed, config, cache or
  // output-dir paths, or reaches a file only through an option refused by name (its gates).
  // A caller value never becomes a path here.
  "ask": { gates: [], via: ["commands/ask.js#heldSlotFor"], reason: "heldSlotFor reads only the fixed ~/.quox/held-slots.json" },
  "ask loosening": { gates: ["--paths"], via: ["commands/ask.js#action","commands/ask.js#heldSlotFor","commands/ask.js#missing"], reason: "existence checks run only on --paths values, refused by name; otherwise only the fixed held-slots file" },
  "blog draft submit": { gates: ["--file","--stdin"], via: ["commands/blog.js#readBody"], reason: "readBody reads only options.file (--file); both body sources are refused by name" },
  // SDK-TEAM 2026-11-14 (quox#1807), PENDING VULCAN REVIEW: server list takes no argument and no option; its only file
  // access is the CLI's own fixed cache ($XDG_CONFIG_HOME or ~/.config)/quox/dev-servers.json, which the chat runner's
  // per-call HOME confines. JSON output already drops ip, user and jump.
  "server list": { gates: [], via: ["server/devServers.js#readRegistry","server/devServers.js#writeCache"], reason: "readRegistry and writeCache touch only the fixed dev-servers.json cache under the config dir; server list takes no argument or option, so a caller value never becomes a path" },
  "brain decide": { gates: [], via: ["commands/brain.js#decisionProvenance"], reason: "decisionProvenance reads only the fixed ~/.quox/held-slots.json (plus git rev-parse of the cwd)" },
  "brain export": { gates: ["--out"], via: ["commands/brain.js#action"], reason: "writes only to --out, refused by name; without it the export goes to stdout" },
  "brain update": { gates: ["--file"], via: ["commands/brain.js#action"], reason: "reads only options.file (--file), refused by name" },
  "contacts processing-record": { gates: ["--out"], via: ["commands/contacts.js#action"], reason: "writes only to --out, refused by name; otherwise prints" },
  "dev resident deploy": { gates: ["--resident-profile"], via: ["core/residentAuth.js#loadResidentProfile","core/residentSeed.js#loadSeedOverride"], reason: "resident profile from the fixed default path (--resident-profile is refused as identity); seed override from the fixed ~/.quox/resident/seed.md" },
  "dev resident retire": { gates: ["--resident-profile"], via: ["core/residentAuth.js#loadResidentProfile"], reason: "resident profile from the fixed default path; --resident-profile is refused as identity" },
  "dev resident seed": { gates: ["--resident-profile"], via: ["core/residentAuth.js#loadResidentProfile","core/residentSeed.js#loadSeedOverride"], reason: "resident profile from the fixed default path (--resident-profile is refused as identity); seed override from the fixed ~/.quox/resident/seed.md" },
  "dev resident status": { gates: ["--resident-profile"], via: ["core/residentAuth.js#loadResidentProfile"], reason: "resident profile from the fixed default path; --resident-profile is refused as identity" },
  "dev supervisor disable": { gates: ["--resident-profile"], via: ["core/residentAuth.js#loadResidentProfile"], reason: "resident profile from the fixed default path; --resident-profile is refused as identity" },
  "dev supervisor enable": { gates: ["--resident-profile"], via: ["core/residentAuth.js#loadResidentProfile"], reason: "resident profile from the fixed default path; --resident-profile is refused as identity" },
  "dev supervisor turns": { gates: [], via: ["core/residentAuth.js#loadResidentProfile"], reason: "resident profile from the fixed default path only (this leaf has no profile option)" },
  "discord bind": { gates: [], via: ["commands/discord.js#runQdp"], reason: "runQdp only checks the fixed qdp CLI path (QDP_CLI_PATH or its default) exists; arguments go to that process, not to a file call" },
  "discord bindings": { gates: [], via: ["commands/discord.js#runQdp"], reason: "runQdp only checks the fixed qdp CLI path (QDP_CLI_PATH or its default) exists; arguments go to that process, not to a file call" },
  "discord doctor": { gates: [], via: ["commands/discord.js#runQdp"], reason: "runQdp only checks the fixed qdp CLI path (QDP_CLI_PATH or its default) exists; arguments go to that process, not to a file call" },
  "discord gaps": { gates: [], via: ["commands/discord.js#runQdp"], reason: "runQdp only checks the fixed qdp CLI path (QDP_CLI_PATH or its default) exists; arguments go to that process, not to a file call" },
  "discord health": { gates: [], via: ["commands/discord.js#runQdp"], reason: "runQdp only checks the fixed qdp CLI path (QDP_CLI_PATH or its default) exists; arguments go to that process, not to a file call" },
  "discord instances": { gates: [], via: ["commands/discord.js#runQdp"], reason: "runQdp only checks the fixed qdp CLI path (QDP_CLI_PATH or its default) exists; arguments go to that process, not to a file call" },
  "discord provision": { gates: [], via: ["commands/discord.js#runQdp"], reason: "runQdp only checks the fixed qdp CLI path (QDP_CLI_PATH or its default) exists; arguments go to that process, not to a file call" },
  "discord status": { gates: [], via: ["commands/discord.js#runQdp"], reason: "runQdp only checks the fixed qdp CLI path (QDP_CLI_PATH or its default) exists; arguments go to that process, not to a file call" },
  "discord unbind": { gates: [], via: ["commands/discord.js#runQdp"], reason: "runQdp only checks the fixed qdp CLI path (QDP_CLI_PATH or its default) exists; arguments go to that process, not to a file call" },
  "done bar": { gates: [], via: ["commands/done.js#defaultIsWritable","commands/done.js#ensureEngine","commands/done.js#mkdtemp","commands/done.js#resolveEnginePath","commands/done.js#runEngine","core/doneEngineFetch.js#fetchEngine","core/doneEngineFetch.js#inspectInstall"], reason: "DoneEngine install, probe dir and packs live at fixed paths ($QUOX_DONEENGINE_HOME, /opt/quoxgauge or ~/.local/share/quox/gauge); arguments go to the engine as names" },
  "done board": { gates: [], via: ["commands/done.js#defaultIsWritable","commands/done.js#ensureEngine","commands/done.js#mkdtemp","commands/done.js#resolveEnginePath","commands/done.js#runEngine","core/doneEngineFetch.js#fetchEngine","core/doneEngineFetch.js#inspectInstall"], reason: "DoneEngine install, probe dir and packs live at fixed paths ($QUOX_DONEENGINE_HOME, /opt/quoxgauge or ~/.local/share/quox/gauge); arguments go to the engine as names" },
  "done checklist": { gates: [], via: ["commands/done.js#defaultIsWritable","commands/done.js#ensureEngine","commands/done.js#mkdtemp","commands/done.js#resolveEnginePath","commands/done.js#runEngine","core/doneEngineFetch.js#fetchEngine","core/doneEngineFetch.js#inspectInstall"], reason: "DoneEngine install, probe dir and packs live at fixed paths ($QUOX_DONEENGINE_HOME, /opt/quoxgauge or ~/.local/share/quox/gauge); arguments go to the engine as names" },
  "done history": { gates: [], via: ["commands/done.js#defaultIsWritable","commands/done.js#ensureEngine","commands/done.js#mkdtemp","commands/done.js#resolveEnginePath","commands/done.js#runEngine","core/doneEngineFetch.js#fetchEngine","core/doneEngineFetch.js#inspectInstall"], reason: "DoneEngine install, probe dir and packs live at fixed paths ($QUOX_DONEENGINE_HOME, /opt/quoxgauge or ~/.local/share/quox/gauge); arguments go to the engine as names" },
  "done packs": { gates: [], via: ["commands/done.js#action","commands/done.js#defaultIsWritable","commands/done.js#ensureEngine","commands/done.js#mkdtemp","commands/done.js#packs","commands/done.js#resolveEnginePath","core/doneEngineFetch.js#fetchEngine","core/doneEngineFetch.js#inspectInstall"], reason: "DoneEngine install, probe dir and packs live at fixed paths ($QUOX_DONEENGINE_HOME, /opt/quoxgauge or ~/.local/share/quox/gauge); arguments go to the engine as names" },
  "done check": { gates: ["--root"], via: ["commands/done.js#defaultIsWritable","commands/done.js#ensureEngine","commands/done.js#mkdtemp","commands/done.js#resolveEnginePath","commands/done.js#runEngine","core/doneEngineFetch.js#fetchEngine","core/doneEngineFetch.js#inspectInstall"], reason: "DoneEngine at fixed paths; <subject> is a surface name for the engine; --root, the only path, is refused by name" },
  "evidence bundle": { gates: ["--out"], via: ["evidence/bundleExport.js#exportConversationBundle"], reason: "without --out (refused by name) writes ~/quox-evidence/<conversation reduced to [a-zA-Z0-9_-], 60 chars>-<time>.zip, a fixed output dir" },
  "ext add": { gates: [], via: ["quoxon/extensions.js#readExtList","quoxon/extensions.js#writeExtList"], reason: "only the fixed extension list file; <pkg> is stored as a name" },
  "ext list": { gates: [], via: ["quoxon/extensions.js#readExtList"], reason: "only the fixed extension list file" },
  "ext remove": { gates: [], via: ["quoxon/extensions.js#readExtList","quoxon/extensions.js#writeExtList"], reason: "only the fixed extension list file; <pkg> is matched as a name" },
  "fleet recipe add": { gates: ["--file"], via: ["commands/fleetRecipe.js#action"], reason: "reads only options.file (--file), refused by name" },
  "gripe": { gates: [], via: ["quoxon/gripeQueue.js#read","quoxon/gripeQueue.js#write"], reason: "only the fixed gripe queue file under the CLI state dir" },
  "image generate": { gates: ["--out"], via: ["commands/image.js#saveImages"], reason: "without --out (refused by name) writes quox-image-<timestamp>.<ext> in the working dir" },
  // QINTEL 4a (owner yes 01K76P7U0E56TMH1CBQG560QAZ made investigate open a chat write): its only file read is
  // --context-file, refused by name; --context is inline text and an "@path" value is refused by the CLI, never read.
  "investigate open": { gates: ["--context-file"], via: ["commands/investigate.js#readFileOrThrow"], reason: "readFileOrThrow reads only options.contextFile (--context-file), refused by name; --context carries the text inline and an @path value is refused, not read" },
  "investigate add": { gates: ["--file"], via: ["commands/investigate.js#readFileOrThrow"], reason: "readFileOrThrow reads only options.file (--file, '-' is stdin), refused by name; --text carries the body inline" },
  "kuma sla": { gates: ["--out"], via: ["commands/kumaSla.js#action"], reason: "writes only to --out, refused by name; otherwise prints" },
  "lens apply": { gates: ["--file"], via: ["commands/lens.js#readTarget"], reason: "readTarget reads only options.file (--file), refused by name" },
  "lens panel": { gates: ["--file"], via: ["commands/lens.js#readTarget"], reason: "readTarget reads only options.file (--file), refused by name" },
  "lucid goals export": { gates: ["--out"], via: ["commands/lucidGoals.js#action"], reason: "writes only to --out, refused by name; otherwise prints" },
  "notes download": { gates: ["--out"], via: ["commands/notes.js#action"], reason: "without --out (refused by name) writes basename() of the server filename, control chars replaced, in the working dir; never overwrites without --force" },
  "notes export": { gates: ["--out"], via: ["commands/notes.js#action"], reason: "needs --out, refused by name (a short -o never reaches argv here)" },
  "notes scorecard": { gates: [], via: ["commands/notes.js#action"], reason: "only checks the fixed scorecard script path exists, then runs it" },
  "notes split": { gates: [], via: ["commands/notesBatch.js#buildBatchArchive","commands/notesBatch.js#read","commands/notesBatch.js#walk"], reason: "builds the batch from the split note sections (items), never from a source path; walk is unreachable for this leaf" },
  "offload leases": { gates: [], via: ["core/offload.js#listWorkerNames","core/offload.js#loadState"], reason: "only the fixed offload state file and workers dir" },
  "offload release": { gates: [], via: ["core/offload.js#listWorkerNames","core/offload.js#loadState","core/offload.js#saveState"], reason: "only the fixed offload state file and workers dir; --worker selects an entry, not a path" },
  "offload status": { gates: [], via: ["core/offload.js#listWorkerNames","core/offload.js#loadState"], reason: "only the fixed offload state file and workers dir" },
  "org switch": { gates: [], via: ["core/profileUsers.js#listProcs"], reason: "reads /proc only, to find other sessions on this profile" },
  "plan plan": { gates: ["--file"], via: ["commands/plan.js#action"], reason: "reads only --file (refused by name); --edit uses a fresh mkdtemp dir" },
  "plugin enable": { gates: ["--dir"], via: ["server/install.js#normalize","server/install.js#readEnvKeys","server/install.js#readRecordedDir","server/sys.js#run"], reason: "install dir from the fixed install record (--dir is refused by name); <pluginId> is a name" },
  "qlarity screenshot": { gates: [], via: ["commands/qlarity.js#action"], reason: "writes to the fixed qlarity shots dir, named <URL hostname>-<time>.png" },
  // QLLAMA fs re-review 2026-11-21, PENDING VULCAN REVIEW: provider list, test and status call only the API
  // (connections, capabilities, vault.test, claudeStatus). Their whole scanned file reach is createApi's roster method
  // ("this box's sessions"), which the scan pulls in because createApi is one region and which none of the three calls.
  // Even if it ran, every path in it is fixed under $HOME (chat runs the CLI with HOME set to an empty temp dir). No option
  // on these leaves names a file (list: --all; test: [kind], a provider name; status: <kind>, claude only), so no gates.
  "provider list": { gates: [], via: VIA_PROVIDER, reason: PROVIDER_READ },
  "provider test": { gates: [], via: VIA_PROVIDER, reason: PROVIDER_READ },
  "provider status": { gates: [], via: VIA_PROVIDER, reason: PROVIDER_READ },
  // TRUST-LAYER 2026-11-24, PENDING VULCAN REVIEW: the bare read GETs the served key set (/.well-known/quox-keyset.json)
  // and lists it. Its only file reads are --file (a local key set) and --root (parseRootPublicKey reads the value as a
  // file when one exists at that path); both are refused by name (last word file/root), so chat gets the bare read only.
  // TRUST-LAYER DI-1: chat asks "has <sha> had an independent review?" through review show with a bare commit id.
  "review show": { gates: ["--key","--repo"], via: ["commands/review.js#loadKeyText"], reason: "without --key and --repo (both refused by name) loadKeyText reads only fixed paths: the review key at its fixed path in the repo the CLI already resolved from the working folder, else the copy bundled with the CLI; never a path from the call" },
  // quox#2210 (WEB-TERMINAL), VULCAN reviewed 2026-12-13: the action's only fs calls are writeFileSync + chmodSync, both
  // inside `if (options.out)`; without --out the cast is written to stdout. --out is refused by name (last word out).
  // BROWSERQ 2026-12-16 (proof seer3-browser-session-list-none-open, ev_mxq9mggu_cf7f18), PENDING VULCAN REVIEW: the list
  // reads only the fixed name cache (browserSessionsFile: ~/.local/share/quox/browser-sessions.json) to label rows; no
  // option or value from the ask reaches that path, and it writes nothing (open/close write the cache and stay refused).
  "browser session list": { gates: [], via: ["browser/actSessions.js#readActSessions"], reason: "reads only the fixed local session-name cache (~/.local/share/quox/browser-sessions.json) to label rows; nothing from the ask reaches the path and it writes nothing" },
  "terminal recording": { gates: ["--out"], via: ["commands/terminal.js#action"], reason: "writes (and chmods) only the --out file, refused by name; otherwise prints the cast to stdout" },
  "trust keys list": { gates: ["--file","--root"], via: ["commands/trust.js#action","trust/offline.js#parseRootPublicKey"], reason: "without --file and --root (both refused by name) it only fetches the served key set from the collector; readFileSync is reached only through --file, and parseRootPublicKey's existsSync/readFileSync only through --root" },
  "skills library add": { gates: ["--file"], via: ["commands/skills.js#action"], reason: "reads only options.file (--file); --definition carries the JSON inline" },
  "skills sealed invoke": { gates: ["--input-file"], via: ["commands/skills.js#action"], reason: "reads only options.inputFile (--input-file); --input carries the text inline" },
  "sso providers create": { gates: ["--x509-cert-file"], via: ["commands/sso.js#buildProviderBody"], reason: "reads only --x509-cert-file, refused by name" },
  "sso providers update": { gates: ["--x509-cert-file"], via: ["commands/sso.js#buildProviderBody"], reason: "reads only --x509-cert-file, refused by name" },
  "vault create": { gates: ["--credentials-file","--credentials-stdin"], via: ["commands/vault.js#loadSuppliedCredentials"], reason: "loadSuppliedCredentials reads only --credentials-file, refused by name" },
  "vault test-new": { gates: ["--credentials-file","--credentials-stdin"], via: ["commands/vault.js#loadSuppliedCredentials"], reason: "loadSuppliedCredentials reads only --credentials-file, refused by name" },
  "vault update": { gates: ["--credentials-file","--credentials-stdin"], via: ["commands/vault.js#loadSuppliedCredentials"], reason: "loadSuppliedCredentials reads only --credentials-file, refused by name" },
  "vm pool lease": { gates: ["--pubkey-file"], via: ["core/vm.js#readPubkey"], reason: "reads --pubkey-file (refused by name) or the fixed ~/.ssh/id_ed25519.pub, and sends only a public key" },
  "wazuh report generate": { gates: ["--out"], via: ["commands/wazuhReport.js#writeOut"], reason: "writes only to --out, refused by name" },
  "wazuh report show": { gates: ["--out"], via: ["commands/wazuhReport.js#writeOut"], reason: "writes only to --out, refused by name" },
  "workflow apply": { gates: ["--file"], via: ["commands/workflow.js#readDeclarativeFile"], reason: "readDeclarativeFile reads only options.file (--file), refused by name" },
  "workflow import-n8n": { gates: ["--file"], via: ["commands/workflow.js#readDeclarativeFile"], reason: "readDeclarativeFile reads only options.file (--file), refused by name" },
  "workflow import-objective": { gates: ["--file"], via: ["commands/workflow.js#readDeclarativeFile"], reason: "readDeclarativeFile reads only options.file (--file), refused by name" },
  "workflow validate": { gates: ["--file"], via: ["commands/workflow.js#readDeclarativeFile"], reason: "readDeclarativeFile reads only options.file (--file), refused by name" },
};

function fsLeafRefusal(pathKey, fsLeaves) {
  const found = fsLeaves[pathKey];
  if (!found) return null;
  const rev = FS_LEAF_REVIEWED[pathKey];
  const current = rev && [...rev.via].sort().join('\n') === [...(found.via || [])].sort().join('\n');
  if (current) return null;
  return `quox ${pathKey} reads or writes files on the server filesystem, so chat cannot run it; run it in your own terminal`;
}

// Backstop for every leaf: a value shaped like a path on the server is refused, whatever the leaf.
// Refused: absolute (/x, \\x, C:\x, c:/x), home (~, ~/x, ~user), explicitly relative (., ./x, ..,
// ../x) and anything with a '..' segment. Not refused: slugs (owner/repo, a/b), scoped names
// (ward:org/x), URLs with a scheme (a remote path is not a server path), and multi-line text
// (a body, never a path).
// VULCAN 2026-11-11: also refused: a file: scheme (any case, with or without //), a CR or NUL
// anywhere, and a path wrapped in whitespace or newlines ('/etc/passwd\n', ' /etc'): only text
// whose newlines sit INSIDE it after trimming counts as a body.
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
function looksLikeServerPath(v) {
  if (typeof v !== 'string') return false;
  if (/[\r\0]/.test(v)) return true;
  const s = v.trim();
  if (/^file:/i.test(s)) return true;
  if (s.includes('\n') || URL_RE.test(s)) return false;
  if (/^[/\\~]/.test(s)) return true;
  if (/^[A-Za-z]:([/\\]|$)/.test(s)) return true;
  if (/^\.{1,2}([/\\]|$)/.test(s)) return true;
  if (/(^|[/\\])\.\.([/\\]|$)/.test(s)) return true;
  return false;
}

function refusedOption(long, pathKey) {
  if (long === '--key' && pathKey && KEY_NAME_LEAVES[pathKey]) return null;
  if (pathKey && LEAF_GATE_OPTIONS[pathKey] && LEAF_GATE_OPTIONS[pathKey][long]) return `${long} is not allowed in chat: it ${LEAF_GATE_OPTIONS[pathKey][long]}; run it in your own terminal`;
  if (IDENTITY_OPTIONS.has(long)) return `${long} is not allowed: quox_cli always runs as you, in this organization`;
  const words = long.replace(/^--(no-)?/, '').split('-');
  if (words.some((w) => CREDENTIAL_WORDS.has(w))) return `${long} carries a credential, which never goes through a conversation`;
  if (FS_LAST_WORDS.has(words[words.length - 1])) return `${long} names a path on the server filesystem, which quox_cli does not touch`;
  return null;
}

function cleanString(v, label) {
  const s = String(v);
  if (s.length > MAX_VALUE) return { error: `${label} is longer than ${MAX_VALUE} characters` };
  // Newlines and tabs are fine (a note body); other control characters are not.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s)) return { error: `${label} contains a control character` };
  return { value: s };
}

// VULCAN 2026-11-11: Commander ignores a top-level '--' when dispatching, so a first positional
// that names a subcommand (or an alias of one) of the leaf runs that subcommand instead, under the
// parent's class: {path:['fleet','hw'], positional:['identify']} ran the write `fleet hw identify`
// as a read with no approval. -> { word, leaf } when positional[0] would dispatch, else null.
function subcommandAt(pathKey, first, tree) {
  if (first == null || (typeof first !== 'string' && typeof first !== 'number')) return null;
  const word = String(first).trim().toLowerCase();
  if (!word) return null;
  const prefix = `${pathKey} `;
  const depth = pathKey.split(' ').length;
  for (const k of Object.keys(tree.leaves)) {
    if (!k.startsWith(prefix)) continue;
    const parts = k.split(' ');
    if (parts[depth] === word) return { word, leaf: parts.slice(0, depth + 1).join(' ') };
    if (parts.length === depth + 1 && (tree.leaves[k].aliases || []).some((a) => String(a).toLowerCase() === word)) return { word, leaf: k };
  }
  return null;
}

// quox#1998: a path through a real CLI group alias (["signal","ideas","list"]; commander's .alias('ideas') on
// `signal proposals`) names the canonical group, word by word, so the canonical leaf is looked up, classed and
// policy-checked as itself. Only aliases the tree records (from the CLI's own definitions) resolve.
function canonicalGroupPath(p, tree) {
  const aliases = tree && tree.group_aliases;
  if (!aliases || typeof aliases !== 'object') return p;
  const out = [];
  for (const w of p) {
    const key = [...out, w].map((x) => String(x).toLowerCase()).join(' ');
    const canon = Object.prototype.hasOwnProperty.call(aliases, key) ? aliases[key] : null;
    if (typeof canon === 'string' && canon.split(' ').length === out.length + 1) out.splice(0, out.length, ...canon.split(' '));
    else out.push(w);
  }
  return out;
}

function fail(error) { return { ok: false, error }; }
const SHELL_RE = /["'`;&|<>$(){}[\]\\*?~!\n\r]/;
const ARGV_SHAPE = 'pass the command as an argv array, not a shell string: e.g. {"path":["vm","cluster"]}, flags as args {"limit":5}, values as positional ["101"]';

/**
 * -> { ok:true, pathKey, leaf, leafArgv } | { ok:false, error }
 */
function buildCall(input, { tree, fsLeaves = loadFsLeaves() }) {
  if (!input || typeof input !== 'object') return fail('input must be an object with a path array');
  // quox#882: models send the path as one string ("engagement list") or as one array element
  // with spaces about as often as a word array; all three mean the same command. Words past
  // the leaf ("quoxchat conversations w1") are that leaf's positionals.
  // SITE-CLI 2026-10-19: one plain string (path, args or positional) is argv split on whitespace, never a shell;
  // a string carrying quotes or shell syntax is refused with the expected shape.
  // quox#1387: a string that is exactly JSON of the field's native kind (an array for path and
  // positional, an object for args) is that value, decoded once and then validated as usual.
  for (const field of ['path', 'args', 'positional']) {
    const v = input[field];
    if (typeof v !== 'string' || !/^\s*[[{]/.test(v)) continue;
    let d;
    try { d = JSON.parse(v); } catch { continue; }
    const wantObject = field === 'args';
    const kindOk = wantObject ? (d && typeof d === 'object' && !Array.isArray(d)) : (Array.isArray(d) && d.every((x) => typeof x === 'string' || typeof x === 'number'));
    if (kindOk) input = { ...input, [field]: d };
  }
  let p = input.path;
  for (const field of ['path', 'args', 'positional']) {
    const v = input[field];
    if (typeof v !== 'string') continue;
    if (SHELL_RE.test(v)) return fail(`${field} holds quotes or shell syntax; ${ARGV_SHAPE}`);
    const words = v.trim().split(/\s+/).filter(Boolean);
    if (field === 'path') p = words;
    else if (field === 'positional') input = { ...input, positional: words };
    else {
      // the whole command sent as args: its words extend the path; a flag in it cannot be placed safely
      if (words.some((w) => w.startsWith('-'))) return fail(`flags go in args as an object, e.g. {"node":"hyp-01"}; ${ARGV_SHAPE}`);
      p = [...(Array.isArray(p) ? p : typeof p === 'string' ? [p] : []), ...words];
      input = { ...input, args: {} };
    }
  }
  if (typeof p === 'string') p = [p];
  if (!Array.isArray(p) || p.length === 0) return fail('path must be the command words, e.g. ["inbox","list"]');
  p = p.flatMap((w) => String(w).trim().split(/\s+/)).filter(Boolean);
  if (p[0] && p[0].toLowerCase() === 'quox') p = p.slice(1);
  p = canonicalGroupPath(p, tree);
  let extra = [];
  let n = 0;
  for (let i = Math.min(p.length, 6); i > 0; i--) {
    const key = p.slice(0, i).map((w) => w.toLowerCase()).join(' ');
    if (p.slice(0, i).every((w) => WORD_RE.test(w.toLowerCase())) && tree.leaves[key]) { n = i; break; }
  }
  if (n > 0) { extra = p.slice(n); p = p.slice(0, n); }
  p = p.map((w) => w.toLowerCase());
  if (p.length === 0 || p.length > 6 || !p.every((w) => WORD_RE.test(w))) return fail('path words must be plain command names (put flags in args and values in positional)');
  const pathKey = p.join(' ');
  const leaf = tree.leaves[pathKey];
  if (!leaf) return { ...fail(`unknown command: quox ${pathKey} (no such leaf in the CLI command tree)`), unknownPath: pathKey };
  if (extra.length) {
    // A path that stops at a subgroup (["wazuh","hooks"]) is not the parent leaf plus a positional: name the
    // group's subcommands so the retry is a real leaf (QUOXON 2026-11-10).
    const sub = `${pathKey} ${String(extra[0]).toLowerCase()} `;
    const subs = WORD_RE.test(String(extra[0]).toLowerCase()) ? Object.keys(tree.leaves).filter((k) => k.startsWith(sub)).map((k) => k.slice(sub.length)) : [];
    if (subs.length) return fail(`quox ${sub.trim()} needs a subcommand: ${subs.join(', ')}. Send the full path, e.g. ["${[...p, String(extra[0]).toLowerCase(), subs[0].split(' ')[0]].join('","')}"]`);
    if (extra.some((w) => w.startsWith('-') && w !== '--help' && w !== '-h')) return fail(`quox ${pathKey}: put flags in args, not in path`);
    if (input.positional != null && !Array.isArray(input.positional)) return fail('positional must be an array');
    input = { ...input, positional: [...extra.filter((w) => w !== '--help' && w !== '-h'), ...(input.positional || [])] };
  }
  const sub = subcommandAt(pathKey, Array.isArray(input.positional) ? input.positional[0] : undefined, tree);
  if (sub) return fail(`"${sub.word}" is a subcommand of quox ${pathKey}, not a value for it (quox ${pathKey} ${sub.word} runs quox ${sub.leaf}): call that subcommand by its own path, e.g. {"path":["${sub.leaf.split(' ').join('","')}"]}`);

  // --help / -h: a READ of the leaf's own help, only when it is the whole call (path + the flag).
  const helpWords = (w) => w === '--help' || w === '-h';
  const argKeys = input.args == null ? [] : Object.keys(input.args && typeof input.args === 'object' ? input.args : {});
  const helpViaArgs = argKeys.length === 1 && ['help', '-h', '--help', 'h'].includes(String(argKeys[0]).trim()) && input.args[argKeys[0]] === true;
  const helpViaPath = (extra.length === 1 && helpWords(extra[0]));
  const wantsHelp = helpViaPath || helpViaArgs;
  if (wantsHelp || extra.some(helpWords) || argKeys.some((k) => ['help', '-h', '--help', 'h'].includes(String(k).trim()))) {
    const bare = (input.positional == null || (Array.isArray(input.positional) && input.positional.length === 0));
    const onlyHelp = (helpViaPath && argKeys.length === 0) || (helpViaArgs && extra.length === 0);
    if (!wantsHelp || !onlyHelp || !bare) return fail(`--help is allowed only on its own: path ["${p.join('","')}"] plus args {"help":true}, with no other flags or arguments`);
    return { ok: true, pathKey, leaf, leafArgv: [...p, '--help'], help: true };
  }
  const fsRefused = fsLeafRefusal(pathKey, fsLeaves);
  if (fsRefused) return { ok: false, error: fsRefused, fsLeaf: true, pathKey };

  const argv = [...p];
  const byLong = new Map(leaf.options.filter((o) => o.long).map((o) => [o.long, o]));
  const given = new Set();
  const args = input.args == null ? {} : input.args;
  if (typeof args !== 'object' || Array.isArray(args)) return fail('args must be an object of named flags');
  for (const [rawKey, val] of Object.entries(args)) {
    const key = String(rawKey).trim().replace(/^-+/, '');
    const long = `--${key}`;
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/i.test(key)) return fail(`bad option name: ${rawKey}`);
    const refused = refusedOption(long, pathKey);
    if (refused) return fail(refused);
    const opt = byLong.get(long);
    // SDK-TEAM 2026-11-15: --json is forced on every call (fullArgv), so {"json":true|false} on a leaf with no
    // --json of its own is that global again, never an unknown option (fleet tools retry, second-day class C).
    if (!opt && long === '--json' && typeof val === 'boolean') continue;
    if (!opt) {
      // name the valid options, so the retry is informed rather than a guess (2026-10-19, contacts list --relationship)
      const valid = [...byLong.keys()].filter((l) => !refusedOption(l, pathKey));
      // Proof board 2026-11-05: --select/--summary/--limit put in args are the quox tool exec shaping flags, misplaced.
      const shapeHint = ['--select', '--summary', '--limit'].includes(long)
        ? `. ${long} shapes large output on the quox tool exec call itself (beside --args), not inside args: run the same call again with it there`
        : '';
      return fail(`unknown option ${long} for quox ${pathKey}; ${valid.length ? `valid options: ${valid.join(', ')}` : 'it takes no options'}${shapeHint}`);
    }
    given.add(long);
    if (opt.value === 'none') {
      if (val === true) argv.push(long);
      else if (val === false || val == null) { /* omitted */ } else return fail(`${long} is a flag: pass true or false`);
      continue;
    }
    const values = Array.isArray(val) ? val : [val];
    if (Array.isArray(val) && !opt.variadic) return fail(`${long} takes one value`);
    for (const v of values) {
      if (opt.value === 'optional' && v === true) { argv.push(long); continue; }
      if (v == null || (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')) return fail(`${long} needs a text or number value`);
      const c = cleanString(v, long);
      if (c.error) return fail(c.error);
      if (long === '--key' && looksLikeSecret(c.value)) return fail(`${long} looks like a credential value, which never goes through a conversation`);
      if (looksLikeServerPath(c.value)) return fail(`${long}=${c.value} looks like a path on the server, which quox_cli does not touch; run it in your own terminal`);
      argv.push(`${long}=${c.value}`);
    }
  }
  for (const o of leaf.options) if (o.mandatory && !given.has(o.long)) return fail(`quox ${pathKey} needs ${o.long}`);

  const pos = input.positional == null ? [] : input.positional;
  if (!Array.isArray(pos)) return fail('positional must be an array');
  if (pos.length > MAX_POSITIONAL) return fail('too many positional arguments');
  const declared = leaf.args || [];
  for (const a of declared) if (FS_ARG_RE.test(a.name)) return fail(`quox ${pathKey} takes a path on the server filesystem (<${a.name}>), which quox_cli does not touch`);
  const required = declared.filter((a) => a.required).length;
  const variadic = declared.some((a) => a.variadic);
  if (pos.length < required) {
    const missing = declared.filter((a) => a.required).slice(pos.length).map((a) => `<${a.name}>`).join(' ');
    return fail(`quox ${pathKey} needs ${missing}`);
  }
  if (!variadic && pos.length > declared.length) return fail(`quox ${pathKey} takes at most ${declared.length} positional argument(s)`);
  if (pos.length) {
    argv.push('--');
    for (const v of pos) {
      if (v == null || (typeof v !== 'string' && typeof v !== 'number')) return fail('positional arguments must be text or numbers');
      const c = cleanString(v, 'a positional argument');
      if (c.error) return fail(c.error);
      if (looksLikeServerPath(c.value)) return fail(`${c.value} looks like a path on the server, which quox_cli does not touch; run it in your own terminal`);
      argv.push(c.value);
    }
  }
  if (Buffer.byteLength(argv.join('\0')) > MAX_ARGV_BYTES) return fail('the command line is too long');
  return { ok: true, pathKey, leaf, leafArgv: argv };
}

/** The command line as a person reads it (each argv element JSON-quoted when needed). */
function displayCommand(argv) {
  return ['quox', ...argv.map((a) => (/^[A-Za-z0-9_./:=@,+-]+$/.test(a) ? a : JSON.stringify(a)))].join(' ');
}

module.exports = { buildCall, displayCommand, refusedOption, IDENTITY_OPTIONS, FS_LEAF_REVIEWED, loadFsLeaves, looksLikeServerPath };
