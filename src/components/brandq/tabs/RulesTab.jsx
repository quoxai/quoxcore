import { useEffect, useState } from 'react';
import { resolveBrand, describeError } from '../lib/api.js';
import { layerNames, rulesByLayer } from '../lib/brandShape.js';
import CliCommand from '../CliCommand.jsx';

function layerFlag(layer) {
  return !layer || layer === 'brand' || layer === 'default' ? '' : ` --layer ${layer}`;
}

function layerTitle(layer) {
  if (layer === 'default') return 'Default pack';
  if (layer === 'brand') return 'Brand';
  return layer;
}

function SeverityPill({ severity }) {
  if (severity === 'hard') return <span className="qx-severity qx-severity--high">hard</span>;
  if (severity === 'soft') return <span className="qx-severity qx-severity--low">soft</span>;
  return <span className="qx-severity qx-severity--info">{severity || 'n/a'}</span>;
}

/**
 * Rules: the effective rule set from GET .../resolve, grouped by the layer that
 * set it (default pack, brand, audience:*, channel:*). Disabled rules are listed
 * at the layer that switched them off. The channel and audience pickers re-run
 * resolve with ?channel= / ?audience=, so a person sees exactly what applies there.
 */
export default function RulesTab({ authFetch, orgId, brand, definition }) {
  const channels = layerNames(definition, 'channels');
  const audiences = layerNames(definition, 'audiences');
  const [channel, setChannel] = useState('');
  const [audience, setAudience] = useState('');
  const [state, setState] = useState({ loading: true, error: null, resolved: null });

  useEffect(() => {
    let cancelled = false;
    setState((s) => ({ ...s, loading: true, error: null }));
    resolveBrand(authFetch, orgId, brand.slug, { channel, audience })
      .then((d) => { if (!cancelled) setState({ loading: false, error: null, resolved: d }); })
      .catch((err) => { if (!cancelled) setState({ loading: false, error: describeError(err), resolved: null }); });
    return () => { cancelled = true; };
  }, [authFetch, orgId, brand.slug, channel, audience]);

  const groups = rulesByLayer(state.resolved);
  const slug = brand.slug;

  return (
    <div className="qx-stack" data-testid="brandq-rules">
      <div className="qx-card qx-card--bar qx-row qx-row--wrap" style={{ alignItems: 'center' }}>
        <label className="qx-row qx-row--tight" style={{ alignItems: 'center' }}>
          <span>Channel</span>
          <select className="qx-select" aria-label="Channel" value={channel} onChange={(e) => setChannel(e.target.value)}>
            <option value="">none (brand only)</option>
            {channels.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        <label className="qx-row qx-row--tight" style={{ alignItems: 'center' }}>
          <span>Audience</span>
          <select className="qx-select" aria-label="Audience" value={audience} onChange={(e) => setAudience(e.target.value)}>
            <option value="">none</option>
            {audiences.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        </label>
        {channels.length === 0 && audiences.length === 0 && (
          <span className="qx-hint qx-hint--sm">This brand defines no channel or audience layers yet.</span>
        )}
      </div>

      {state.error && <div className="qx-banner qx-banner--error">{state.error}</div>}
      {state.loading && !state.resolved && <div className="qx-skeleton qx-skeleton--block" aria-label="Loading rules" />}

      {state.resolved && groups.length === 0 && (
        <div className="qx-empty">
          <div className="qx-empty__title">No rules apply</div>
          <div className="qx-empty__body">Every default rule is switched off and the brand adds none.</div>
        </div>
      )}

      {groups.map((g) => (
        <div key={g.layer} className="qx-card qx-stack qx-stack--compact" data-testid="brandq-rule-layer">
          <div className="qx-row qx-row--apart">
            <strong>{layerTitle(g.layer)}</strong>
            <span className="qx-pill qx-pill--ghost qx-pill--xs">
              {g.rules.filter((r) => !r.disabled).length} on · {g.rules.filter((r) => r.disabled).length} off
            </span>
          </div>
          <div className="qx-stack qx-stack--tight">
            {g.rules.map((r) => (
              <div key={`${g.layer}:${r.id}`} className="qx-host-row qx-stack qx-stack--tight" data-testid="brandq-rule" data-disabled={r.disabled ? 'true' : 'false'}>
                <div className="qx-row qx-row--tight qx-row--wrap" style={{ alignItems: 'center' }}>
                  <code className="qx-code">{r.id}</code>
                  {r.disabled ? (
                    <span className="qx-pill qx-pill--offline qx-pill--xs">off</span>
                  ) : (
                    <>
                      <SeverityPill severity={r.severity} />
                      {r.kind && <span className="qx-chip qx-chip--xs">{r.kind}</span>}
                      {r.match?.value !== undefined && (
                        <span className="qx-chip qx-chip--xs" title="pattern">{r.match.type === 'regex' ? '/' : ''}{String(r.match.value)}{r.match.type === 'regex' ? '/' : ''}</span>
                      )}
                    </>
                  )}
                </div>
                {r.message && <span>{r.message}</span>}
                <CliCommand
                  command={`quox brand rules ${slug} ${r.disabled ? 'enable' : 'disable'} ${r.id}${layerFlag(g.layer)}`}
                />
              </div>
            ))}
          </div>
        </div>
      ))}

      <div className="qx-card qx-stack qx-stack--compact">
        <strong>Changing rules</strong>
        <span className="qx-hint">
          This page is read-only. Rules are added, switched off and back on by a person, from the CLI or by an admin.
        </span>
        <CliCommand command={`quox brand rules ${slug} add --id <id> --kind <kind> --pattern <text> --severity <soft|hard> --message <text>`} />
      </div>
    </div>
  );
}
