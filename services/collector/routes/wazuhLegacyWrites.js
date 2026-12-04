/**
 * WAZ-10: the retired legacy Wazuh write path.
 *
 * Wazuh writes have ONE approval boundary: the governed wazuh_* tools
 * (POST /api/v1/tools/execute -> lib/wazuhGated.js -> approvalGate, step-up PIN),
 * which `quox wazuh deploy|deploy-bulk|remove|active-response` and the dashboard use.
 *
 * The old second path (four REST routes that minted their own inbox items with a
 * callback to /api/internal/wazuh/approvals/decide, which then ran the effect) is
 * retired here. The routes answer 410 Gone naming the governed tool and verb; the
 * decide callback refuses to execute. Neither handler reaches an effect: this module
 * imports no write function, no bastion, no child process, no inbox mint.
 */
'use strict';

const TOOLS_EXECUTE = 'POST /api/v1/tools/execute';

const GOVERNED = {
  'deploy-agent': { route: 'POST /api/v1/wazuh/deploy-agent', tool: 'wazuh_deploy_agent', cli: 'quox wazuh deploy <host> --ip <ip>' },
  'deploy-bulk': { route: 'POST /api/v1/wazuh/deploy-bulk', tool: 'wazuh_deploy_agent', cli: 'quox wazuh deploy-bulk <name=ip>... (one governed call and one approval per host)' },
  'active-response': { route: 'POST /api/v1/wazuh/active-response', tool: 'wazuh_active_response', cli: 'quox wazuh active-response <agentId...> --command <cmd> --reason "<why>"' },
  'agent-remove': { route: 'DELETE /api/v1/wazuh/agents/:agentId', tool: 'wazuh_agent_remove', cli: 'quox wazuh remove <agentId>' },
};

/** Handler for a retired legacy write route: 410, names the governed tool and verb, files nothing. */
function legacyWriteGone(kind, { emit } = {}) {
  const g = GOVERNED[kind];
  if (!g) throw new Error(`wazuhLegacyWrites: unknown legacy route kind ${kind}`);
  return (req, res) => {
    if (typeof emit === 'function') {
      try {
        emit(req, { type: 'event', intent: 'quox.wazuh.legacy_route.refused', payload: { route: g.route, governed_tool: g.tool } });
      } catch { /* the refusal stands whether or not the envelope lands */ }
    }
    return res.status(410).json({
      success: false,
      error_code: 'wazuh_legacy_route_gone',
      error: `${g.route} is retired. Wazuh writes go through the governed ${g.tool} tool (${TOOLS_EXECUTE}), held for a human approval: ${g.cli}`,
      governed: { tool: g.tool, endpoint: TOOLS_EXECUTE, cli: g.cli },
    });
  };
}

/**
 * Handler for the retired legacy decide callback. Service-key only (401 otherwise, as before). Any decision,
 * approve included, is refused with 410: the effect never fires. The refusal is recorded; the body's approver
 * and org are recorded as claims only, never as the envelope's sender.
 */
function legacyDecideRefused({ storeAuditEnvelope } = {}) {
  return (req, res) => {
    if (!req.service) {
      return res.status(401).json({ error: 'This endpoint requires internal service authentication' });
    }
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const params = b.action_params && typeof b.action_params === 'object' ? b.action_params : {};
    const wazAction = typeof params.action === 'string' ? params.action : null;
    if (typeof storeAuditEnvelope === 'function') {
      try {
        storeAuditEnvelope({
          type: 'event',
          from: 'system.collector',
          to: 'agent.argus',
          intent: 'quox.wazuh.legacy_approval.refused',
          corr: typeof params.corr === 'string' ? params.corr : `WAZ_LEGACY_${Date.now()}`,
          payload: {
            inbox_item_id: b.inbox_item_id || null,
            decision: typeof b.action === 'string' ? b.action : null,
            wazuh_action: wazAction,
            claimed_approver: b.approver || null,
            claimed_org_id: typeof params.org_id === 'string' ? params.org_id : null,
            executed: false,
          },
        });
      } catch { /* the refusal stands whether or not the envelope lands */ }
    }
    return res.status(410).json({
      executed: false,
      error_code: 'wazuh_legacy_approval_retired',
      error: 'The legacy Wazuh approval callback is retired and runs nothing. Re-request the action through the governed wazuh_* tools (quox wazuh deploy|deploy-bulk|remove|active-response).',
      inbox_item_id: b.inbox_item_id || null,
    });
  };
}

module.exports = { GOVERNED, legacyWriteGone, legacyDecideRefused };
