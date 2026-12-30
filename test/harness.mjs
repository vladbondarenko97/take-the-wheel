// Shared by engine-e2e.mjs and panel-e2e.mjs: a throwaway runner, a throwaway Chromium with this extension, and the fixture site.
// Branded Chrome refuses --load-extension, so it needs Chromium or Chrome for Testing: CHROME=<path>.
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export const ROOT = join(import.meta.dirname, '..'), FIX = join(import.meta.dirname, 'fixtures'), TMP = mkdtempSync(join(tmpdir(), 'ttw-e2e-'));
const PW = join(homedir(), 'Library/Caches/ms-playwright');
const CHROME = process.env.CHROME ?? (existsSync(PW) ? readdirSync(PW).filter(d => /^chromium-\d/.test(d)).sort().reverse().map(d => join(PW, d, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')).find(existsSync) : null);
if (!CHROME) { console.error('set CHROME to a Chromium or Chrome for Testing binary'); process.exit(2); }
const free = () => new Promise(r => { const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
export const PORT = await free(), DEVTOOLS = await free(), ENV = { ...process.env, TTW_PORT: PORT, TTW_HOME: join(TMP, 'home') };
const TYPES = { html: 'text/html', csv: 'text/csv' };
const site = http.createServer((q, s) => { const f = join(FIX, q.url.split(/[?#]/)[0].replace(/\.\./g, '')); if (!existsSync(f) || q.url === '/') { s.writeHead(404); return s.end(); } s.writeHead(200, { 'content-type': TYPES[f.split('.').pop()] ?? 'text/plain' }); s.end(readFileSync(f)); });
await new Promise(r => site.listen(0, r)); export const U = `http://127.0.0.1:${site.address().port}`;
mkdirSync(join(TMP, 'home'), { recursive: true }); writeFileSync(join(TMP, 'home', 'blocked-sites.json'), '["chase.com"]');
const runner = spawn('node', [join(ROOT, 'runner/runner.mjs')], { env: ENV, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise(r => runner.stdout.once('data', r));
export const TOKEN = readFileSync(join(ROOT, 'runner/.token'), 'utf8').trim(), EXT = join(TMP, 'ext');
cpSync(join(ROOT, 'extension'), EXT, { recursive: true });
for (const f of ['background.js', 'panel.js', 'manifest.json']) writeFileSync(join(EXT, f), readFileSync(join(EXT, f), 'utf8').replaceAll('19826', PORT));
writeFileSync(join(EXT, 'token.json'), JSON.stringify(TOKEN)); // what the runner does for the real extension folder: no pasting
const chrome = spawn(CHROME, [`--user-data-dir=${join(TMP, 'prof')}`, '--no-first-run', `--remote-debugging-port=${DEVTOOLS}`, '--no-default-browser-check', `--load-extension=${EXT}`, 'about:blank'], { stdio: 'ignore' });
export const api = (path, body, method = body ? 'POST' : 'GET') => fetch(`http://127.0.0.1:${PORT}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then(r => r.json());
export const ttw = (...a) => new Promise(r => execFile(join(ROOT, 'runner/bin/ttw'), a.map(String), { env: ENV, timeout: 60000 }, (e, o) => r((o + (e && !o ? e.message : '')).trim())));
export const cleanup = () => { chrome.kill(); runner.kill(); site.closeAllConnections(); site.close(); setTimeout(() => { rmSync(TMP, { recursive: true, force: true, maxRetries: 5 }); }, 500); };
process.on('exit', () => { chrome.kill(); runner.kill(); });


let bad = 0, n = 0;
export const ok = (name, got, re) => { n++; got = String(got); const pass = re.test(got); if (!pass) bad++; console.log(`${pass ? '✓' : '✗'} ${name}${pass ? '' : `\n    wanted ${re}\n    got    ${got.slice(0, 700)}`}`); return pass; };
export const finish = () => { console.log(`\n${n - bad}/${n} passed`); cleanup(); setTimeout(() => process.exit(bad ? 1 : 0), 1200); };
export const until = async (f, ms = 15000) => { for (const end = Date.now() + ms; ;) { const v = await f(); if (v || Date.now() > end) return v; await new Promise(r => setTimeout(r, 200)); } };
await until(async () => (await api('/health')).browser);
