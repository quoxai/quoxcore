#!/usr/bin/env bash
# Refresh cli/vendor/dragonlab from a dragonlab checkout: scripts/sync-dragonlab.sh /path/to/dragonlab
exec node "$(dirname "$0")/sync-dragonlab.mjs" "$@"
