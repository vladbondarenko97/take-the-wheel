// Live test of the whole product: node test/panel-e2e.mjs   (real Haiku runs, roughly $0.15 of plan usage; never touches your own Chrome)
// Opens the real side panel in a throwaway Chromium and uses it like a person would, through DevTools.
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { ok, api, ttw, U, PORT, TOKEN, DEVTOOLS, finish, until } from './harness.mjs';

const targets = () => fetch(`http://127.0.0.1:${DEVTOOLS}/json/list`).then(r => r.json());
async function connect(find) {
  const t = await until(async () => (await targets()).find(find)); if (!t) throw Error('no such target: ' + JSON.stringify((await targets()).map(t => [t.type, t.url])));
  const ws = new WebSocket(t.webSocketDebuggerUrl), wait = new Map(); let n = 0; await new Promise((r, x) => { ws.onopen = r; ws.onerror = x; });
  ws.onmessage = m => { const d = JSON.parse(m.data); wait.get(d.id)?.(d); };
  ws.onclose = () => { for (const f of wait.values()) f({}); }; // the target went away: don't wait for its replies
  const send = (method, params = {}) => new Promise((r, no) => { const id = ++n, t = setTimeout(() => no(Error(`no reply to ${method} ${params.expression ?? ''}`)), 30000); wait.set(id, d => { clearTimeout(t); wait.delete(id); r(d); }); ws.send(JSON.stringify({ id, method, params })); });
  const js = async e => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true, userGesture: true, replMode: /\bawait\b/.test(e) && !e.startsWith('(async') }); if (r.result?.exceptionDetails) throw Error(r.result.exceptionDetails.exception?.description ?? 'eval failed'); return r.result?.result?.value; };
  return { js, send, id: t.id, close: () => ws.close() };
}
const isPanel = t => t.url.endsWith('/panel.html'), isWorker = t => t.type === 'service_worker' && t.url.endsWith('/background.js');
let worker; await until(async () => { for (const t of (await targets()).filter(isWorker)) { const w = await connect(x => x.id === t.id).catch(() => null), name = w && await Promise.race([w.js('chrome.runtime.getManifest().name').catch(() => null), new Promise(r => setTimeout(r, 3000))]); if (name === 'Take the Wheel') return worker = w; w?.close(); } }); // Chromium has built-in extensions with the same file name, and stops them at will
await worker.js(`chrome.tabs.update((await chrome.tabs.query({ active: true }))[0].id, { url: '${U}/engine.html' })`);
const web = await connect(t => t.type === 'page' && t.url.includes('engine.html'));
const openPanel = async () => { await worker.js(`chrome.windows.getLastFocused().then(w => chrome.tabs.create({ url: 'mic.html', active: false }))`); const p = await connect(t => t.url.endsWith('/mic.html')); await until(() => p.js(`!!globalThis.chrome?.sidePanel`).catch(() => false)); await p.js(`chrome.windows.getCurrent().then(w => chrome.sidePanel.open({ windowId: w.id }))`); const panel = await connect(isPanel); await p.js('setTimeout(() => window.close(), 50)'); p.close(); await until(() => panel.js(`document.readyState === 'complete' && typeof drawShorts === 'function' && !!current`).catch(() => false)); return panel; };
let panel = await openPanel(); await new Promise(r => setTimeout(r, 1000));
ok('panel is connected', await until(() => panel.js(`(async () => { await health(); return document.getElementById('dot').className; })()`)), /ok/);
const shot = async f => { const r = await panel.send('Page.captureScreenshot'); if (r.result?.data) writeFileSync(f, Buffer.from(r.result.data, 'base64')); };
const go = task => panel.js(`document.getElementById('task').value = ${JSON.stringify(task)}; document.getElementById('go').click()`);
const idle = (ms = 120000) => until(async () => await panel.js(`!cur().runId && cur().log.length > 1`), ms);
const logText = () => panel.js(`document.getElementById('log').innerText`);
const page = e => web.js(e);
const fetchEvents = async () => { const [r] = await api('/runs'); return (await fetch(`http://127.0.0.1:${PORT}/runs/${r.id}/events`, { headers: { authorization: `Bearer ${TOKEN}` } })).text(); };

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

// 7. saved login + one-time code answered into the field, then a submit without further questions in full autonomy
await panel.js(`newConvo(); document.getElementById('permission').value = 'full'; saveSettings()`); await api('/secrets', { name: 'demo-login', site: '127.0.0.1', value: 'open-sesame' });
await page(`location.href = '${U}/login.html'`); await until(() => page(`document.title === 'Sign in' && !!document.getElementById('pw')`).catch(() => false));
await go('Sign in here with my saved login. The one-time code is on my phone. Then place the order and tell me the order number.');
ok('asks for the code in a hidden box', await until(() => panel.js(`document.querySelector('#log .ask input')?.type`), 90000), /^password$/);
await panel.js(`(() => { const i = document.querySelector('#log .ask input'); i.value = '424242'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); })()`); await idle();
ok('signed in and submitted', await page(`document.body.dataset.sent + document.body.innerText`), /^1[\s\S]*7781/); const l7 = await logText(); ok('one question only, order number reported', `${await panel.js(`document.querySelectorAll('#log .ask').length`)} ${l7}`, /^1 [\s\S]*7781/);
ok('neither secret is in the run or the log', JSON.stringify(await panel.js(`JSON.stringify(cur().log)`)) + await fetchEvents(), /^(?![\s\S]*(open-sesame|424242))/); await api('/secrets/demo-login', undefined, 'DELETE');

// 7b. another agent, over MCP: a task with a question, its answer, the picture, a follow-up; and driving the page itself
let rid; const rpc = async (method, params, path = '/mcp') => (await api(path, { jsonrpc: '2.0', id: 1, method, params })).result, call = async (name, args = {}, path) => { const r = await rpc('tools/call', { name, arguments: args }, path); rid = r.content[0].text.match(/run_id: (\w+)/)?.[1] ?? rid; return r; }, txt = r => r.content[0].text;
ok('mcp: says hello', JSON.stringify(await rpc('initialize', { protocolVersion: '2025-06-18' })), /take-the-wheel/); ok('mcp: tools', (await rpc('tools/list')).tools.map(t => t.name).join(), /^browser_task,browser_check,browser_answer,browser_stop,browser_list$/);
let a1 = await call('browser_task', { task: 'Click the "Save draft" button, then read the page and quote the line directly under the heading, whatever it says.', url: `${U}/engine.html`, permission: 'ask', wait_seconds: 90 }); ok('mcp: brings the question back', txt(a1), /needs the user[\s\S]*question_id: \w+[\s\S]*options: /);
await call('browser_answer', { question_id: txt(a1).match(/question_id: (\w+)/)[1], answer: txt(a1).match(/options: ([^|\n]+)/)[1].trim() }); a1 = await call('browser_check', { run_id: rid, wait_seconds: 120, screenshot: true }); ok('mcp: the result', txt(a1), /status: done[\s\S]*plain true/); ok('mcp: … with a picture', a1.content[1]?.data?.length, /^\d{4,}$/);
ok('mcp: follow-up remembers', txt(await call('browser_task', { task: 'Without opening anything: which button did I ask you to click?', continue_run: rid, wait_seconds: 120 })), /status: done[\s\S]*Save draft/i);
ok('mcp: blocked sites hold', txt(await call('browser_task', { task: 'x', url: 'chase.com' })), /blocked/); ok('mcp: no full autonomy', txt(await call('browser_task', { task: 'x', permission: 'full' })), /must be auto/);
ok('mcp: no raw commands on /mcp', JSON.stringify(await api('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser', arguments: { args: ['tabs'] } } })), /no tool browser/);
const raw = (...args) => call('browser', { args }, '/mcp/full'); ok('mcp/full: drives the page', txt(await raw('open', `${U}/engine.html`)) + txt(await raw('click', '#plain')) + txt(await raw('text')), /opened[\s\S]*clicked[\s\S]*plain true/); ok('mcp/full: look returns the picture', (await raw('look')).content[1]?.mimeType, /image\/png/); ok('mcp/full: no nested runs', txt(await raw('run', 'x')), /not available/); await raw('close');

// 7c. followed by a program (the assistant): start, live picture, question, answer, result, last picture
const pic = async id => { const r = await fetch(`http://127.0.0.1:${PORT}/runs/${id}/frame`, { headers: { authorization: `Bearer ${TOKEN}` } }); return `${r.status} ${r.headers.get('content-type')} ${(await r.arrayBuffer()).byteLength}`; };
const s1 = (await api('/start', { task: 'Click the "Save draft" button, then quote the line directly under the heading, whatever it says.', startUrl: `${U}/engine.html`, permission: 'ask' })).id, view = () => api(`/runs/${s1}`);
const asked = await until(async () => { const v = await view(); return v.ask && v; }, 90000); ok('live: the question', JSON.stringify(asked.ask), /Allow actions[\s\S]*Allow for this run[\s\S]*"secret":false/); ok('live: a picture while it runs', await pic(s1), /^200 image\/jpeg \d{4,}$/);
await api('/answer', { id: asked.ask.id, answer: 'Allow for this run' }); const fin = await until(async () => { const v = await view(); return v.status !== 'running' && v; }, 120000); ok('live: the result', `${fin.status} ${fin.result?.text} ${fin.url}`, /^done [\s\S]*plain true[\s\S]*engine\.html/); ok('live: the last picture stays', await pic(s1), /^200 image\/png \d{4,}$/);
ok('live: blocked sites hold', JSON.stringify(await api('/start', { task: 'x', startUrl: 'https://chase.com' })), /blocked/);

// 8. any model behind an Anthropic-compatible server (a stand-in here): right address, key and model id
const seen = []; const llm = http.createServer((q, r) => { let b = ''; q.on('data', d => b += d); q.on('end', () => {
  let j = {}; try { j = JSON.parse(b); } catch {} seen.push(`${q.url.split('?')[0]} ${q.headers['x-api-key'] ?? q.headers.authorization} ${j.model}`);
  const m = { id: 'msg_1', type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } }, text = 'Hello from another model';
  if (!j.stream) { r.writeHead(200, { 'content-type': 'application/json' }); return r.end(JSON.stringify({ ...m, content: [{ type: 'text', text }], stop_reason: 'end_turn' })); }
  r.writeHead(200, { 'content-type': 'text/event-stream' }); for (const e of [{ type: 'message_start', message: m }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }, { type: 'message_stop' }]) r.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); r.end();
}); }); await new Promise(r => llm.listen(0, '127.0.0.1', r));
const fill = o => panel.js(`(() => { for (const [k, v] of Object.entries(${JSON.stringify(o)})) document.getElementById(k).value = v; document.getElementById('endpointForm').requestSubmit(); })()`), result = re => until(() => panel.js(`document.getElementById('epResult').textContent`).then(t => re.test(t) && t), 30000);
await panel.js(`document.getElementById('gear').click(); document.getElementById('provAdd').click()`);
await fill({ epName: 'Acme', epUrl: `127.0.0.1:${llm.address().port}/v1`, epModel: 'acme/any-model', epKey: 'k-123' });
ok('provider added and tested', await result(/✓/), /✓ acme\/any-model answered/); await shot('/tmp/ttw-panel-5.png'); await panel.js(`document.getElementById('gear').click(); newConvo()`); seen.length = 0;
await go('Say hello.'); await idle(); ok('a run on another model', await logText(), /Hello from another model/); ok('… with its key and model id', seen.join('\n'), /^(\/v1\/messages\S* (Bearer )?k-123 acme\/any-model\n?)+$/); llm.close();

// 9. an OpenAI-style server that drives the browser, then edit, rename, switch model, delete
const calls = []; const oa = http.createServer((q, r) => { let b = ''; q.on('data', d => b += d); q.on('end', () => {
  if (q.headers.authorization !== 'Bearer oa-key') { r.writeHead(401); return r.end('bad key'); } if (q.url === '/v1/models') return r.end(JSON.stringify({ data: [{ id: 'flash' }, { id: 'pro' }] })); if (q.url !== '/v1/chat/completions') { r.writeHead(404); return r.end('Cannot POST ' + q.url); }
  const j = JSON.parse(b); calls.push(j); if (!j.stream) return r.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  const tool = j.messages.findLast(m => m.role === 'tool'), delta = !j.tools?.length || tool ? { content: 'I read: ' + (tool?.content ?? '').slice(0, 200) } : { tool_calls: [{ index: 0, id: 'c1', function: { name: 'Bash', arguments: '{"command":"ttw text"}' } }] };
  r.end([{ choices: [{ index: 0, delta, finish_reason: delta.content ? 'stop' : 'tool_calls' }] }, { choices: [], usage: { prompt_tokens: 9, completion_tokens: 3 } }].map(x => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n');
}); }); await new Promise(r => oa.listen(0, '127.0.0.1', r));
await panel.js(`document.getElementById('gear').click(); document.getElementById('provAdd').click()`); const oaUrl = `127.0.0.1:${oa.address().port}`;
await fill({ epName: 'Acme', epUrl: oaUrl, epKey: 'wrong' }); ok('a name is used once', await result(/✗/), /another provider has that name/);
await fill({ epName: 'Openish', epUrl: oaUrl, epKey: 'wrong', epModel: 'flash' }); ok('a wrong key shows up', await result(/failed/), /bad key/);
await fill({ epKey: 'oa-key', epModel: '' }); ok('lists the models', await result(/found/), /2 models found/); await fill({ epModel: 'flash' }); ok('speaks OpenAI', await result(/✓/), /✓ flash answered/);
await fill({ epName: 'Renamed' }); await result(/✓/); ok('renamed, key kept', JSON.stringify(await api('/providers')), /"name":"Renamed"(?=[\s\S]*"hasKey":true)(?![\s\S]*oa-key)/);
await panel.js(`document.getElementById('pmodel').value = 'pro'; document.getElementById('pmodel').onchange()`); await until(async () => (await api('/providers')).some(p => p.model === 'pro')); await shot('/tmp/ttw-panel-6.png');
await page(`location.href = '${U}/two.html'`); await panel.js(`document.getElementById('gear').click(); newConvo()`); calls.length = 0; await go('Read the page.'); await idle();
ok('an OpenAI-style model used the browser', await logText(), /Renamed: pro[\s\S]*I read: /); ok('… as the chosen model', [...new Set(calls.map(c => c.model))].join(), /^pro$/); await shot('/tmp/ttw-panel-7.png');
await panel.js(`document.getElementById('gear').click()`); await until(() => panel.js(`document.getElementById('epName').value === 'Renamed'`)); await panel.js(`document.getElementById('epDelete').click(); document.getElementById('epDelete').click()`); await until(() => panel.js(`document.getElementById('provider').value === 'claude'`));
ok('deleted, back to the Claude login', `${(await api('/providers')).map(p => p.name)} ${await panel.js(`document.getElementById('provider').value`)}`, /^Acme claude$/);
for (const p of await api('/providers')) await api(`/providers/${p.id}`, undefined, 'DELETE'); oa.closeAllConnections(); oa.close();
finish();
