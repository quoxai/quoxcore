#!/bin/sh
# Copy SSH keys from staging mount to quox home with correct ownership
if [ -d /tmp/ssh-keys ] && [ "$(ls -A /tmp/ssh-keys 2>/dev/null)" ]; then
    cp -f /tmp/ssh-keys/* /home/quox/.ssh/ 2>/dev/null
    chown -R quox:quox /home/quox/.ssh
    chmod 700 /home/quox/.ssh
    chmod 600 /home/quox/.ssh/id_* 2>/dev/null
    chmod 644 /home/quox/.ssh/config 2>/dev/null
    chmod 644 /home/quox/.ssh/known_hosts 2>/dev/null
fi

# TOOLSMITH-E-fix-3.4: gosu does NOT inherit container-level group_add supplementary
# groups — it sets supplementary groups from /etc/group entries for the target user.
# scriptExecutor (dockerode) needs the docker socket group on user `quox`. Add the
# host's docker GID as a group named `dockerhost` and make quox a member at boot.
if [ -S /var/run/docker.sock ]; then
    DOCKER_SOCK_GID=$(stat -c '%g' /var/run/docker.sock 2>/dev/null || echo "")
    if [ -n "$DOCKER_SOCK_GID" ] && [ "$DOCKER_SOCK_GID" != "0" ]; then
        if ! getent group "$DOCKER_SOCK_GID" > /dev/null 2>&1; then
            groupadd -g "$DOCKER_SOCK_GID" dockerhost || true
        fi
        DOCKER_GROUP_NAME=$(getent group "$DOCKER_SOCK_GID" | cut -d: -f1)
        if [ -n "$DOCKER_GROUP_NAME" ] && id -nG quox | grep -qvw "$DOCKER_GROUP_NAME"; then
            usermod -aG "$DOCKER_GROUP_NAME" quox || true
        fi
    fi
fi

# #905: `docker exec` runs as root, so a hand sign-in (`claude` then /login) wrote the
# credentials root-owned, mode 600. The server runs as quox and then answered
# anthropic_not_connected on every turn. /home/quox/.claude is a named volume, so a
# recreate alone never heals it: hand the CLI config back to quox at every start.
#
# 2026-11-07 boot stall: a blind `chown -hR` over thousands of transcripts took 3+
# minutes on a cold page cache and held the collector down ~5 min. Now only
# wrong-owned entries are touched: the path and its immediate children (where the
# credentials live) are checked and healed before node starts; a deeper mismatch
# there means a full synchronous heal. When the top level is clean, the deep tree
# is swept in a low-priority background pass (tini at PID 1 reaps it), so a stray
# root-owned file deep in the tree still ends up owned by quox without blocking boot.
# >>> ownership helpers (extracted by test/entrypointOwnership.test.sh)
# reown_mismatched <path> <user> <group> [find depth options]
# chown only entries not already <user>:<group>. find -P (the default) and chown -h
# never follow a symlink out of the volume.
reown_mismatched() {
    _rp=$1 _ru=$2 _rg=$3
    shift 3
    find "$_rp" "$@" \( ! -user "$_ru" -o ! -group "$_rg" \) -exec chown -h "$_ru:$_rg" {} + 2>/dev/null
    return 0
}

# top_level_clean <path> <user> <group>: true when the path and its immediate
# children are all owned by <user>:<group> (a few stats, no recursion).
top_level_clean() {
    [ -z "$(find "$1" -maxdepth 1 \( ! -user "$2" -o ! -group "$3" \) -print -quit 2>/dev/null)" ]
}

# heal_cli_owner <path> <user> <group> [sync|bg]
heal_cli_owner() {
    [ -e "$1" ] || return 0
    if ! top_level_clean "$1" "$2" "$3"; then
        reown_mismatched "$1" "$2" "$3"          # something was hand-touched: heal it all now
        return 0
    fi
    { [ -d "$1" ] && [ ! -L "$1" ]; } || return 0  # a clean file or link: nothing deeper
    if [ "${4:-bg}" = sync ]; then
        reown_mismatched "$1" "$2" "$3" -mindepth 2
    else
        _io=""
        command -v ionice >/dev/null 2>&1 && _io="ionice -c3"
        ( $_io nice -n 19 sh -c '
            find "$1" -mindepth 2 \( ! -user "$2" -o ! -group "$3" \) -exec chown -h "$2:$3" {} + 2>/dev/null
          ' heal "$1" "$2" "$3" </dev/null >/dev/null 2>&1 & )
    fi
    return 0
}
# <<< ownership helpers

for p in /home/quox/.claude /home/quox/.claude.json /home/quox/.codex; do
    heal_cli_owner "$p" quox quox
done

# BROWSERQ P0: the governed Qlarity service key lives in the `qlarity-key`
# volume, shared ONLY with qlarity (mounted ro there). Qlarity runs as pwuser
# (1000:1000); the collector runs as quox (1001), a member of group node
# (1000). So the dir is quox:node 0750 and the collector writes the key 0640:
# readable by qlarity through the shared group, never world-readable.
if [ -d /var/lib/qlarity-key ]; then
    chown quox:node /var/lib/qlarity-key
    chmod 0750 /var/lib/qlarity-key
fi

exec gosu quox "$@"
