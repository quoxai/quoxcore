## What exists today

- **Ed25519 signing.** `node scripts/generate-signing-key.js` produces a
  keypair; `node scripts/sign-plugin.js --plugin ./my-plugin.quoxplugin --key
  ./quox-signing.key` signs the built `.quoxplugin` and bundles a
  `signature.json` into it. An org can register trusted signing keys
  (`quox plugin trusted-keys`) so only plugins signed by a key it trusts
  install without a warning.
- **Licence generation.** `node scripts/generate-license.js --plugin
  ./quox-signing.key` produces a per-customer, time-bound licence file tied
  to the same signing key.
- **Manifest marketplace fields.** The manifest schema already has
  `heroGradient`, `accentColor`, `badge`, `testimonials[]`, and
  `marketingPoints[]`, ready for a future storefront to render, even though
  nothing reads them yet.
- **Manual sideload install.** The only distribution path today: hand the
  customer the `.quoxplugin` file (plus its signature and licence, if
  signed), and they run `quox plugin install --manifest ... --bundle ...
  --signature ...` on their own instance (full command in
  `quoxpert-plugin-sdk`).

## What does not exist yet

- **No marketplace listing.** There is nowhere a customer browses and
  installs a plugin themselves; distribution is a direct file handoff only.
- **No payments.** No checkout, no billing tied to a licence file. A licence
  proves entitlement; it doesn't collect money.
- **No review pipeline.** Nothing vets a plugin before a customer installs
  it, beyond that org's own trusted-signing-key policy.
- **Coming: the residency program is the current path.** A developer who
  wants to distribute a plugin more broadly than one-to-one sideload needs a
  direct conversation with Quox, not a self-serve flow. Contact via quox.ai.

## Where to go next

- Build, sign, and install the plugin itself → `quoxpert-plugin-sdk`
- Converting an existing tool into a plugin first → `quoxpert-convert`

- **Trusted Publishing (OIDC, tokenless) is the house pattern** (matches quoxproof
  on PyPI): workflow needs `permissions: id-token: write`, NO registry-url/token
  scaffolding in setup-node, and `npm install -g npm@latest` FIRST because the
  runner's bundled npm 10 predates OIDC (needs >= 11.5); with old npm the publish
  goes out with setup-node's placeholder token and 404s.
- **npm's Trusted Publisher form composes org/repo itself**: the Repository field
  fine and then every publish dies ENEEDAUTH with no hint. The record is immutable
  by design: fix = delete + recreate.
- **Force-pushing a tag at the same commit does not retrigger the workflow** (no
  event fires): push a NEW tag matching the trigger pattern to rerun.

- **The version lives in 7 places**: `cli/package.json`, `cli/package-lock.json` (lines 3 and 9),
  `cli/test/version.test.js` (including regexes like `/^0\.3\.0 /`, which a plain `grep 0.3.0` misses;
  grep `0\\\.3\\\.0` too). Leave `whatsnew.jsonl` `since` fields alone: they are history.
- **LOOSEN-GUARD refuses the bump**: changing a pinned version literal in a test counts as loosening, and
  there is no skip. File `quox ask --session <NAME> --yn --high-risk` listing every flagged line (run
  `node scripts/guards/check-test-loosening.mjs --staged --strict --msg-file <f>` first to get the full
  list), then commit with the `Loosening-Approved:` and `Loosening-Attestation:` trailers after a human
  PIN-approves it. Budget for that round-trip.
- **Prove #1134 on the artifact, not the tree**: pack, install the tarball into a throwaway `--prefix`
  with a fresh HOME, walk every top-level `--help`, and grep for `website-login website-logout reissue
- **`quox offload --worker <name>` cannot lease a new VM from an agent profile** (HTTP 403, needs a human
  profile); reuse the shared worker with `quox offload --dir <dir> -- ...`.

