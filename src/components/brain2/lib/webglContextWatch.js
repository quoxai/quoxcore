// QORTEX-VNEXT P1: watch a WebGL canvas for a lost context. Browsers drop
// contexts under GPU memory pressure, driver resets or too many live contexts;
// R3F keeps rendering into nothing and no error boundary ever fires, so the
// brain view went blank with no way back. preventDefault on the loss lets the
// browser try to restore it; if it has not within graceMs, onLost is called.
// Returns a stop function that removes the listeners and any pending timer.
export function watchWebglContext(canvas, onLost, { graceMs = 3000 } = {}) {
  if (!canvas || typeof canvas.addEventListener !== 'function') return () => {}
  let timer = null
  const clear = () => { if (timer) { clearTimeout(timer); timer = null } }
  const lost = (e) => {
    e.preventDefault()
    clear()
    timer = setTimeout(() => { timer = null; onLost() }, graceMs)
  }
  const restored = () => clear()
  canvas.addEventListener('webglcontextlost', lost)
  canvas.addEventListener('webglcontextrestored', restored)
  return () => {
    clear()
    canvas.removeEventListener('webglcontextlost', lost)
    canvas.removeEventListener('webglcontextrestored', restored)
  }
}
