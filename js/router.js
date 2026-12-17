/* ===== Hash router: #/view/arg1/arg2 ===== */
const listeners = new Set();
export function route() {
  const [view = 'overview', ...args] = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  return { view, args: args.map(a => { try { return decodeURIComponent(a); } catch { return a; } }) };
}
export function href(view, ...args) { return '#/' + [view, ...args.filter(a => a !== null && a !== undefined && a !== '')].map(a => encodeURIComponent(a)).join('/'); }
export function go(view, ...args) { const h = href(view, ...args); if (location.hash === h) listeners.forEach(f => f()); else location.hash = h; }
export const refresh = () => listeners.forEach(f => f());
export const onRoute = f => listeners.add(f);
window.addEventListener('hashchange', () => listeners.forEach(f => f()));
