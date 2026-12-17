// Quick screenshots for visual review
import { STACK, APP } from '../lib/paths.mjs';
import { launch, preparePage, login, BASE, sleep } from '../lib/browser.mjs';
import fs from 'node:fs';
fs.mkdirSync(STACK + '/shots', { recursive: true });
const b = await launch(); const p = await preparePage(await b.newPage());
await login(p, 'asha.k@gmail.com');
const views = process.argv.slice(2).length ? process.argv.slice(2) : ['overview'];
for (const v of views) {
  const [name, w = 1440, theme] = v.split(':');
  await p.setViewport({ width: +w, height: 900 });
  await p.evaluate(t => { if (t) localStorage.setItem('ll-theme', t); }, theme);
  await p.goto(`${BASE}/dashboard.html#/${name.replace(/\./g, '/')}`, { waitUntil: 'networkidle0' }); await sleep(900);
  await p.screenshot({ path: `${STACK}/shots/${name.replace(/[/.]/g, '_')}-${w}${theme ? '-' + theme : ''}.png`, fullPage: true });
}
console.log('errors:', p.errors.filter(e => !/realtime|websocket/i.test(e)).slice(0, 10));
await b.close();
