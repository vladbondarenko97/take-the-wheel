// Live test of the whole product: node test/panel-e2e.mjs   (real Haiku runs, roughly $0.15 of plan usage; never touches your own Chrome)
// Opens the real side panel in a throwaway Chromium and uses it like a person would, through DevTools.
import { writeFileSync } from 'node:fs';
import { ok, api, ttw, U, DEVTOOLS, finish, until } from './harness.mjs';

const targets = () => fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`).then(r => r.json());
async function connect(find) {
  const t = await until(async () => (await targets()).find(find)); if (!t) throw Error('no such target: ' + JSON.stringify((await targets()).map(t => [t.type, t.url])));
  const ws = new WebSocket(t.webSocketDebuggerUrl), wait = new Map(); let n = 0; await new Promise((r, x) => { ws.onopen = r; ws.onerror = x; });
  ws.onmessage = m => { const d = JSON.parse(m.data); wait.get(d.id)?.(d); };
  const send = (method, params = {}) => new Promise(r => { wait.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  const js = async e => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true, userGesture: true, replMode: !e.startsWith('(async') }); if (r.result?.exceptionDetails) throw Error(r.result.exceptionDetails.exception?.description ?? 'eval failed'); return r.result?.result?.value; };
  return { js, send, id: t.id, close: () => ws.close() };
}
const isPanel = t => t.url.endsWith('/panel.html'), isWorker = t => t.type === 'service_worker' && t.url.endsWith('/background.js');
let worker; await until(async () => { for (const t of (await targets()).filter(isWorker)) { const w = await connect(x => x.id === t.id); if (await w.js('chrome.runtime.getManifest().name') === 'Take the Wheel') return worker = w; w.close(); } }); // Chromium has built-in extensions with the same file name
await worker.js(`chrome.tabs.update((await chrome.tabs.query({ active: true }))[0].id, { url: '${U}/engine.html' })`);
const web = await connect(t => t.type === 'page' && t.url.includes('engine.html'));
const openPanel = async () => { await worker.js(`chrome.windows.getLastFocused().then(w => chrome.tabs.create({ url: 'mic.html', active: false }))`); const p = await connect(t => t.url.endsWith('/mic.html')); await until(() => p.js(`!!globalThis.chrome?.sidePanel`).catch(() => false)); await p.js(`chrome.windows.getCurrent().then(w => chrome.sidePanel.open({ windowId: w.id }))`); const panel = await connect(isPanel); await p.js('window.close()').catch(() => {}); await until(() => panel.js(`document.readyState === 'complete' && typeof drawShorts === 'function' && !!current`).catch(() => false)); return panel; };
let panel = await openPanel(); await new Promise(r => setTimeout(r, 1000));
ok('panel is connected', await until(() => panel.js(`(async () => { await health(); return document.getElementById('dot').className; })()`)), /ok/);
const shot = async f => { const r = await panel.send('Page.captureScreenshot'); if (r.result?.data) writeFileSync(f, Buffer.from(r.result.data, 'base64')); };
const go = task => panel.js(`document.getElementById('task').value = ${JSON.stringify(task)}; document.getElementById('go').click()`);
const idle = (ms = 120000) => until(async () => await panel.js(`!cur().runId && cur().log.length > 1`), ms);
const logText = () => panel.js(`document.getElementById('log').innerText`);
const page = e => web.js(e);

// 1. a normal task on the user's tab, with an attachment
await panel.js(`addFiles([new File(['Preferred name: Zebulon Quill'], 'me.txt', { type: 'text/plain' })])`);
await until(() => panel.js(`attachments.length`));
await go('Set the Email field on this page to zq@example.com, type the preferred name from my attached file into the product search field (do not submit), and pick Romania as the country.');
await until(() => panel.js(`!!cur().runId`)); await idle(); await shot('/tmp/ttw-panel-1.png');
ok('task done on the open tab', await page('[email.value, q.value, country.value].join()'), /^zq@example\.com,Zebulon Quill,ro$/); ok('result card', await logText(), /✓ done/);
ok('the overlay is gone afterwards', await page(`getComputedStyle(document.querySelector('ttw-fx') ?? document.body).display + !!document.querySelector('ttw-fx')`), /none|false/);

// 2. ask per site: nothing happens until the user allows it, and the panel can be closed and reopened meanwhile
await panel.js(`newConvo(); document.getElementById('permission').value = 'ask'; saveSettings()`);
await go('Click the "Save draft" button and tell me what the page says afterwards.');
ok('approval card', await until(() => panel.js(`document.querySelector('#log .ask')?.innerText`), 60000), /Allow actions on 127\.0\.0\.1/); ok('… and nothing was clicked yet', await page(`document.getElementById('out').textContent`), /^(?!plain)/); await shot('/tmp/ttw-panel-2.png');
await panel.js('setTimeout(() => window.close(), 50)'); panel.close(); await until(async () => !(await targets()).some(isPanel)); await new Promise(r => setTimeout(r, 1500));
ok('the run survives closing the panel', JSON.stringify((await api('/runs'))[0]), /"status":"running"/);
panel = await openPanel();
ok('reopened panel shows the same question', await until(() => panel.js(`[...document.querySelectorAll('#log .ask button')].map(b => b.textContent).join()`)), /Allow for this run,Always allow/);
await panel.js(`[...document.querySelectorAll('#log .ask button')].find(b => b.textContent === 'Allow for this run').click()`); await idle();
ok('approved, then clicked', await page(`document.getElementById('out').textContent`), /^plain true/);

// 3. plan first, rejected: the page stays untouched
await page(`document.getElementById('out').textContent = 'untouched'`);
await panel.js(`newConvo(); document.getElementById('permission').value = 'plan'; saveSettings()`); await go('Click the "Save draft" button.');
ok('plan card', await until(() => panel.js(`document.querySelector('#log .ask')?.innerText`), 60000), /Plan[\s\S]*Sites it may act on/i); await shot('/tmp/ttw-panel-3.png');
await panel.js(`[...document.querySelectorAll('#log .ask button')].find(b => b.textContent === 'Reject').click()`);
await until(() => panel.js(`!cur().runId || [...document.querySelectorAll('#log .ask')].length > 1`), 60000); if (await panel.js(`!!cur().runId`)) await panel.js('stop()'); await idle();
ok('a rejected plan changes nothing', await page(`document.getElementById('out').textContent`), /^untouched$/);

// 4. stop, and a message queued during a run
await panel.js(`newConvo(); document.getElementById('permission').value = 'auto'; saveSettings()`); await go('Run `ttw wait 50`, then say hi.'); await until(() => panel.js(`!!cur().runId`)); await new Promise(r => setTimeout(r, 6000));
const t0 = Date.now(); await panel.js(`document.getElementById('stop').click()`); await idle(20000); ok('stop is quick', String(Date.now() - t0), /^\d{1,4}$/);

// 5. record a workflow with real clicks, then replay it
const click = async q => { const r = JSON.parse(await web.js(`(() => { const e = ${q}; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`)); for (const type of ['mousePressed', 'mouseReleased']) await web.send('Input.dispatchMouseEvent', { type, ...r, button: 'left', clickCount: 1 }); };
await panel.js(`document.getElementById('recStart').click()`); await until(() => panel.js(`!document.getElementById('recbar').hidden`)); await new Promise(r => setTimeout(r, 500));
await page(`q.value = ''`); await click('q'); await web.send('Input.insertText', { text: 'recorded words' }); await web.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }); await web.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter' });
await click('pw'); await web.send('Input.insertText', { text: 'topsecret' }); await click('tos.closest("label")'); await click('plain'); await new Promise(r => setTimeout(r, 500));
await panel.js(`document.getElementById('recStop').click()`); await until(() => panel.js(`document.getElementById('shPrompt').value.length > 60`), 60000);
const steps = await panel.js(`JSON.stringify(pendingSteps)`); ok('recording has the steps, not the password', steps, /^(?!.*topsecret).*"do":"open".*"text":"recorded words".*"do":"key".*types their Password.*"do":"check".*"name":"Save draft"/); await shot('/tmp/ttw-panel-4.png');
await panel.js(`pendingSteps = pendingSteps.filter(s => s.do !== 'user'); document.getElementById('shName').value = 'rec test'; document.getElementById('shortsForm').requestSubmit()`);
await until(async () => (await api('/shortcuts')).length); await ttw('open', `${U}/engine.html`); ok('replay', await ttw('replay', 'rec-test'), /Replayed all/); ok('… did the last click', await ttw('eval', 'tos.checked + document.getElementById("out").textContent'), /^trueplain true/); await ttw('close');

// 6. a scheduled task runs by itself in a background tab and shows up as a conversation
const front = await worker.js(`(await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url`);
await api('/schedules', { title: 'Headline check', task: 'What is the main heading of this page? One short line.', url: `${U}/two.html`, first: Date.now() + 1500, repeat: 'daily', settings: { model: 'haiku', effort: 'low' } });
const s = await until(async () => { const [x] = await api('/schedules'); return /done|failed/.test(x.last?.status) && x; }, 120000); ok('schedule ran', JSON.stringify(s), /"status":"done","text":".*Second page/); ok('… and is due again tomorrow', String((s?.next - Date.now()) / 3600e3), /^2[34]/);
ok('… without taking over the screen', await worker.js(`(await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url`), new RegExp('^' + front?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'));
ok('… and has its own conversation', await until(() => panel.js(`Object.values(convos).map(c => c.title).join()`).then(t => /Headline check/.test(t) && t), 15000), /⏰ Headline check/);
finish();
