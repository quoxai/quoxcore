import { useCallback, useEffect, useState } from 'react';

/**
 * Load one ContentQ read. Keeps the error distinct from an empty answer: a failed
 * request is shown as a failure, never as "nothing here".
 * @param {Function} fn   (opts) => Promise
 * @param {Array} deps
 */
export function useLoad(fn, deps) {
  const [state, setState] = useState({ loading: true, error: null, data: null });
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let cancelled = false;
    setState((s) => ({ ...s, loading: true, error: null }));
    Promise.resolve()
      .then(() => fn({ force: tick > 0 }))
      .then((data) => { if (!cancelled) setState({ loading: false, error: null, data }); })
      .catch((error) => { if (!cancelled) setState({ loading: false, error, data: null }); });
    return () => { cancelled = true; };
  }, [...deps, tick]);
  return { ...state, reload };
}

export function LoadError({ error, what }) {
  const status = error && error.status ? ` (HTTP ${error.status})` : '';
  return (
    <div className="qx-banner qx-banner--error" role="alert">
      Could not load {what}{status}: {(error && error.message) || 'unknown error'}
    </div>
  );
}
