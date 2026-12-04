'use strict';
// One shell snippet for traceroute/tracepath, shared by network_check and the bastion network.traceroute/mtr builders.
// Both binaries are bounded by `timeout CAP` on the host. A trace the cap cuts short is a PARTIAL result (exit 0, hops
// kept, cut labelled), not a failure: on dev-host-01 tracepath needs ~39 s to walk 20 hops once the far end stops
// answering, and the old bare `timeout 30` turned that into "exited 124" with the hops dropped (RED-B tc-net-traceroute).
// A real failure (any other non-zero exit) still propagates.

const CAP_SECONDS = 30;

function buildTraceCommand({ target, maxHops = 20, capSeconds = CAP_SECONDS, hasTraceroute, missingNote = '# traceroute and tracepath not installed', prefix = '' }) {
  const finish = `rc=$?; if [ $rc -eq 124 ]; then echo "# trace stopped at the ${capSeconds} s cap; hops above are partial"; rc=0; fi; (exit $rc)`;
  const viaTracepath = `echo "# via tracepath"; S=$(command -v stdbuf >/dev/null 2>&1 && echo "stdbuf -oL"); timeout ${capSeconds} $S tracepath -m ${maxHops} ${target}; ${finish}`;
  const viaTraceroute = `timeout ${capSeconds} traceroute -m ${maxHops} -w 2 ${target}; ${finish}`;
  if (hasTraceroute === false) return viaTracepath;
  return `${prefix}if command -v traceroute >/dev/null 2>&1; then ${viaTraceroute}; elif command -v tracepath >/dev/null 2>&1; then ${viaTracepath}; else echo "${missingNote}"; fi`;
}

module.exports = { buildTraceCommand, CAP_SECONDS };
