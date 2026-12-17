// Headless Chrome against the local stack, with CDN requests served from pinned npm files.
import { STACK, APP } from './paths.mjs';
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
const NM = STACK + '/node_modules/';
const MAP = [
  [/^https:\/\/esm\.sh\/@supabase\/supabase-js@2\.45\.4/, STACK + '/cdn/supabase.mjs', 'text/javascript'],
  [/^https:\/\/unpkg\.com\/lucide@0\.460\.0\/dist\/umd\/lucide\.min\.js/, NM + 'lucide/dist/umd/lucide.min.js', 'text/javascript'],
  [/^https:\/\/cdn\.jsdelivr\.net\/npm\/pdfjs-dist@3\.11\.174\/build\/pdf\.min\.js/, NM + 'pdfjs-dist/build/pdf.min.js', 'text/javascript'],
  [/^https:\/\/cdn\.jsdelivr\.net\/npm\/pdfjs-dist@3\.11\.174\/build\/pdf\.worker\.min\.js/, NM + 'pdfjs-dist/build/pdf.worker.min.js', 'text/javascript'],
  [/^https:\/\/cdn\.jsdelivr\.net\/npm\/pdf-lib@1\.17\.1\/dist\/pdf-lib\.min\.js/, NM + 'pdf-lib/dist/pdf-lib.min.js', 'text/javascript'],
  [/^https:\/\/cdn\.jsdelivr\.net\/npm\/jszip@3\.10\.1\/dist\/jszip\.min\.js/, NM + 'jszip/dist/jszip.min.js', 'text/javascript'],
];
export const BASE = 'http://127.0.0.1:54321';
export async function launch() {
  return puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'] });
}
export async function preparePage(page, { width = 1440, height = 900, log } = {}) {
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  await page.setRequestInterception(true);
  page.on('request', req => {
    const url = req.url();
    if (url.startsWith(BASE) || url.startsWith('blob:') || url.startsWith('data:')) return req.continue();
    for (const [re, file, type] of MAP) if (re.test(url)) return req.respond({ status: 200, contentType: type, headers: { 'Access-Control-Allow-Origin': '*' }, body: fs.readFileSync(file) });
    if (/fonts\.googleapis\.com/.test(url)) return req.respond({ status: 200, contentType: 'text/css', headers: { 'Access-Control-Allow-Origin': '*' }, body: '' });
    return req.abort();
  });
  const errors = []; const bad = []; page.badResponses = bad;
  page.on('response', async r => { if (r.status() >= 400 && r.url().startsWith(BASE)) { let body = ''; try { body = (await r.text()).slice(0, 200); } catch {} bad.push(`${r.status()} ${r.request().method()} ${r.url().replace(BASE, '').slice(0, 120)} ${body}`); } });
  const warns = []; page.warns = warns;
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); if (m.type() === 'warn' || m.type() === 'warning' || m.type() === 'error') warns.push(m.text().slice(0, 200)); log?.(m); });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.errors = errors;
  // Background tabs get no animation frames in headless Chrome; poll on a timer instead.
  const wff = page.waitForFunction.bind(page); page.waitForFunction = (fn, opts = {}, ...args) => wff(fn, { polling: 150, ...opts }, ...args);
  return page;
}
export async function login(page, email, password = 'Passw0rd!x') {
  await page.goto(BASE + '/login.html', { waitUntil: 'networkidle0' });
  await page.type('#email', email); await page.type('#password', password);
  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#authForm button[type=submit]')]);
  await page.waitForSelector('#nav a', { timeout: 15000 });
}
export const sql = (s, p = []) => fetch(BASE + '/__test/sql', { method: 'POST', body: JSON.stringify({ sql: s, params: p }) }).then(r => r.json());
export const sleep = ms => new Promise(r => setTimeout(r, ms));
