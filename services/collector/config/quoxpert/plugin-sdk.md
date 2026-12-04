## The sandbox model (state this exactly)

- Community plugins run in an opaque-origin iframe (`sandbox="allow-scripts"`)
  with CSP `connect-src 'none'`. No network of their own, no host DOM, no
  cookies, no host components, no host stylesheets.
- The only door is `window.quox`, obtained with `getQuox()` from
  `quox-plugin-sdk` (promise-based, bridged over postMessage):
  `storage.get/set/remove/keys/getAll` (server-side, per plugin per org),
  `fetch(path)` to the plugin's OWN backend via the collector gateway
  (relative path only; absolute URLs and `..` refused), `navigate`, `notify`,
  `getUser`, `onEvent`.
- `memory.save/search` and `aee.emit` exist but reject with
  `not_available: memory` / `not_available: aee` (no collector route yet).
  Do not build on them.
- No `__quoxGlass`, no host components (those are throwing stubs). Styling is
  `qx-*` classes, bundled into `plugin.css` by `quox-plugin-vite`.
- Agent/team registration from a manifest is ignored in the sandbox; `tools`
  is official-plugin only.

## Permissions (enforced, fail-closed)

| Call | Permission |
|---|---|
| `storage.*` | `storage` |
| `fetch` | `network` |
| `notify` | `notifications` |
| `memory.*` | `memory` (then `not_available`) |
| `aee.emit` | `aee` (then `not_available`) |
| `navigate`, `getUser`, `onEvent` | none |

## Command map
| Command | Purpose |
|---|---|
| `npx create-quox-plugin <name> --template <t>` | Scaffold from one of 8 templates |
| `npm run dev` / `build` / `validate` / `sign` | Preview / bundle / check / sign (in the scaffold) |
| `npx quox-plugin keygen\|validate\|sign` | The SDK CLI behind those scripts |
| `quox plugin install` / `update` / `uninstall` | Admin: install, upgrade/toggle, remove |
| `quox plugin list` / `get` / `mine` | Installed / details / visible to me |
| `quox plugin trusted-keys` | Admin: per-org trusted Ed25519 keys |
| `quox plugin assign` | Admin: visibility assignments |
| `quox plugin doctor <name>` | In-house dev-bundle DoD check (13-point chain + five prohibitions) |
| `quox plugin licence <pluginId>` | Licence band and entitlement for this org |
| `quox plugin data` / `quox plugin secrets` | Admin CLI surfaces for plugin KV data and encrypted secrets. NOT sandbox APIs |
| `quox powers ...` | Separate product: deploy an MCP endpoint or repo as a governed agent (see `quoxpert-mcp`) |

## Gotchas

- **`quox plugin install` 403 `signature_invalid` prints a misleading
  "Try quox org switch" hint.** It is a signature problem (wrong key, not
  trusted, or bundle changed after signing), not an org problem. Filed
  quox#803.
- **Signature covers `plugin.esm.js` only.** Changing `plugin.css` or
  `manifest.json` after signing does not invalidate it; keep them under
  release control.
- **Install is admin-only.** A 403 on install/update/trusted-keys is the role
  (or a signature reason above), not a broken build.
- **`quox plugin doctor` assumes the in-house monorepo shape.** It is not the
  third-party gate; use `npm run validate` for community plugins.
- **Plugin id**: `^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$`, not starting with
  `core-`, `system-`, `quox-`, `admin-`. Must match across manifest,
  `registerPlugin(id, ...)` and sidebar paths.
- **A call that "does nothing"** is a missing permission or an unrendered RPC
  error: read the rejection (`permission_denied`, `not_available`).
- **Dev preview is an approximation**: React comes from node_modules, no HMR,
  `fetch` 404s `dev_backend_not_configured` unless `devBackendUrl` is set.
  Confirm storage and backend calls on a real install.
- **Styling rules**: `qx-*` classes only, no grey text, buttons always
  `qx-btn`. Avoid `currentColor` SVGs on dark themes.
- **`.quoxplugin` install vs `quox powers deploy`** are different products;
  do not scaffold a plugin for what POWERS does in one command.

