// The browser engine: drives tabs through chrome.debugger, so clicks and keys are real (trusted) input. Focus emulation
// makes a background tab behave as if it were in front, so a run never needs the user's window. Commands arrive from the
// runner (background.js long-polls it); each names a run, and a run can only touch its own tabs (plus tabs the user drags
// into its tab group).
const sleep = ms => new Promise(r => setTimeout(r, ms));
const limit = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(Error(`${what} timed out after ${ms / 1000}s`)), ms); })]).finally(() => clearTimeout(t)); };

// ---- runs and their tabs (storage.session, so a restarted service worker still knows them)
let runs = {};
const loaded = chrome.storage.session.get('runs').then(s => { runs = s.runs ?? {}; });
const saveRuns = () => chrome.storage.session.set({ runs });
const runOf = tabId => Object.keys(runs).find(k => runs[k].tabs.includes(tabId));
const drives = tabId => !!runOf(tabId);
const alive = id => chrome.tabs.get(id).catch(() => null);

async function begin(run, { tabId, url, front }) {
  if (runs[run]) await end(run, {});
  if (tabId != null && runOf(tabId)) throw Error('another run is already driving this tab');
  let tab = tabId != null && await alive(tabId);
  if (!tab) tab = await newTab(url, front);
  const r = runs[run] = { tabs: [tab.id], own: tabId == null ? [tab.id] : [], cur: tab.id, group: null };
  if (tab.groupId > 0) { // a follow-up in a group we made earlier keeps its tabs
    const g = await chrome.tabGroups.get(tab.groupId).catch(() => null);
    if (g?.title?.startsWith('✦')) { r.group = g.id; for (const t of await chrome.tabs.query({ groupId: g.id })) if (!r.tabs.includes(t.id) && !runOf(t.id)) r.tabs.push(t.id); }
  }
  await saveRuns(); await fx(tab.id, 'on');
  return { tab: tab.id, url: tab.url || tab.pendingUrl };
}
async function newTab(url = 'about:blank', active = false) {
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
  if (!wins.length) return (await chrome.windows.create({ url, focused: active })).tabs[0];
  return chrome.tabs.create({ url, active, windowId: (wins.find(w => w.focused) ?? wins[0]).id });
}
async function end(run, { close } = {}) {
  const r = runs[run]; if (!r) return { ended: false };
  delete runs[run]; await saveRuns();
  for (const id of r.tabs) { await fx(id, 'off'); await detach(id); }
  if (close) await chrome.tabs.remove(r.own).catch(() => {});
  return { ended: true };
}
async function adopt(run, tabId) { // a tab this run opened
  const r = runs[run]; if (!r || r.tabs.includes(tabId)) return;
  r.tabs.push(tabId); r.own.push(tabId);
  const ids = r.tabs.slice();
  await saveRuns();
  try { r.group = await chrome.tabs.group(r.group != null ? { tabIds: [tabId], groupId: r.group } : { tabIds: ids }); await chrome.tabGroups.update(r.group, { title: '✦ Take the Wheel', color: 'purple' }); await saveRuns(); } catch {}
  await fx(tabId, 'on');
}
async function tabOf(run, want) {
  const r = runs[run]; if (!r) throw Error('this run has no tab: it ended, or the browser restarted');
  if (r.group != null) for (const t of await chrome.tabs.query({ groupId: r.group }).catch(() => [])) if (!runOf(t.id)) r.tabs.push(t.id);
  if (want != null && !r.tabs.includes(want)) throw Error(`tab ${want} is not one of this run's tabs (see \`ttw tabs\`)`);
  if (!await alive(want ?? r.cur)) {
    if (want != null) throw Error(`tab ${want} is closed`);
    for (const id of [...r.tabs]) if (!await alive(id)) r.tabs.splice(r.tabs.indexOf(id), 1);
    if (!r.tabs.length) throw Error('all of this run\'s tabs were closed: use `ttw tab new <url>`');
    r.cur = r.tabs.at(-1); await saveRuns();
  }
  return want ?? r.cur;
}
const note = (run, s) => { const r = runs[run]; if (r) (r.notes ??= []).push(s); };
async function child(openerId, id) { await loaded; const run = runOf(openerId); if (!run || runs[run].tabs.includes(id)) return; await adopt(run, id); note(run, `A new tab opened: tab ${id}. Switch to it with \`ttw tab use ${id}\`.`); }
chrome.webNavigation.onCreatedNavigationTarget.addListener(d => child(d.sourceTabId, d.tabId));
chrome.tabs.onCreated.addListener(t => { if (t.openerTabId != null && (t.pendingUrl || t.url || '').startsWith('http')) child(t.openerTabId, t.id); });
chrome.tabs.onRemoved.addListener(async id => { await loaded; dbg.delete(id); const run = runOf(id); if (!run) return; const r = runs[run]; r.tabs = r.tabs.filter(x => x !== id); r.own = r.own.filter(x => x !== id); saveRuns(); });

// Page effects (fx.js): aura, action cards and the shield against the user's stray clicks. `lift` lets our own input through.
const fx = async (tabId, m, extra) => {
  const send = () => chrome.tabs.sendMessage(tabId, { ttw: m, ...extra }, { frameId: 0 });
  try { return await limit(send(), 500, 'fx'); } catch { if (m !== 'on') return; }
  try { await chrome.scripting.executeScript({ target: { tabId }, files: ['fx.js'] }); await send(); } catch {}
};

// ---- debugger
const dbg = new Map(); // tabId -> { ready, console, net, dialogs, answer, chooser, shot, drag }
function attach(tabId) {
  let d = dbg.get(tabId); if (d) return d.ready.then(() => d);
  d = { console: [], net: new Map(), dialogs: [], answer: null, shot: null }; dbg.set(tabId, d);
  d.ready = (async () => {
    try { await chrome.debugger.attach({ tabId }, '1.3'); }
    catch (e) { if (!/already attached/i.test(e.message)) throw Error(/Cannot (access|attach)|extension gallery/i.test(e.message) ? 'Chrome does not let extensions control this page (chrome://, the Web Store or a policy page). Open another URL.' : e.message); }
    for (const [m, p] of [['Page.enable'], ['Runtime.enable'], ['Network.enable'], ['Log.enable'], ['Emulation.setFocusEmulationEnabled', { enabled: true }], ['Page.setInterceptFileChooserDialog', { enabled: true }]]) await cdp(tabId, m, p);
  })();
  d.ready.catch(() => dbg.delete(tabId));
  return d.ready.then(() => d);
}
const cdp = (tabId, method, params = {}, ms = 10000) => limit(chrome.debugger.sendCommand({ tabId }, method, params), ms, method);
async function detach(tabId) { if (dbg.delete(tabId)) await chrome.debugger.detach({ tabId }).catch(() => {}); }
chrome.debugger.onDetach.addListener(async ({ tabId }, reason) => {
  dbg.delete(tabId); await loaded; const run = runOf(tabId);
  if (run && reason === 'canceled_by_user') tell('/stop', { run }); // "Cancel" on Chrome's debugging bar means stop
});
const push = (list, x) => { list.push(x); if (list.length > 500) list.shift(); };
const val = a => a.type === 'string' ? a.value : a.value !== undefined ? JSON.stringify(a.value) : a.preview ? `{${a.preview.properties.map(p => `${p.name}: ${p.value}`).join(', ')}}` : a.description ?? a.type;
chrome.debugger.onEvent.addListener(({ tabId }, m, p) => {
  const d = dbg.get(tabId); if (!d) return;
  if (m === 'Runtime.consoleAPICalled') push(d.console, { level: p.type, text: p.args.map(val).join(' '), at: Date.now() });
  else if (m === 'Runtime.exceptionThrown') push(d.console, { level: 'error', text: p.exceptionDetails.exception?.description ?? p.exceptionDetails.text, at: Date.now() });
  else if (m === 'Log.entryAdded') push(d.console, { level: p.entry.level, text: `${p.entry.text} ${p.entry.url ?? ''}`, at: Date.now() });
  else if (m === 'Network.requestWillBeSent') { d.net.set(p.requestId, { id: p.requestId, method: p.request.method, url: p.request.url, type: p.type, body: p.request.postData, t: Date.now() }); if (d.net.size > 500) d.net.delete(d.net.keys().next().value); }
  else if (m === 'Network.responseReceived') { const r = d.net.get(p.requestId); if (r) { r.status = p.response.status; r.mime = p.response.mimeType; } }
  else if (m === 'Network.loadingFinished' || m === 'Network.loadingFailed') { const r = d.net.get(p.requestId); if (r) { r.ms = Date.now() - r.t; r.error = p.errorText; } }
  else if (m === 'Page.javascriptDialogOpening') { // answered at once so a dialog can't freeze the tab: alerts OK'd, everything else cancelled unless the agent armed an answer
    const a = d.answer ?? { accept: p.type === 'alert' }; d.answer = null;
    d.dialogs.push(`${p.type}${p.type === 'alert' ? '' : a.accept ? ' (accepted)' : ' (cancelled)'}: ${p.message.slice(0, 300)}`);
    cdp(tabId, 'Page.handleJavaScriptDialog', { accept: a.accept, ...(a.text != null ? { promptText: a.text } : {}) }).catch(() => {});
  } else if (m === 'Page.fileChooserOpened') { d.chooser = p.backendNodeId; d.dialogs.push('the page opened a file picker (not shown). Use `ttw upload chooser <file>`.'); }
  else if (m === 'Input.dragIntercepted') d.drag?.(p.data);
});

// ---- talking to page.js in a frame
async function page(tabId, frameId, fn, ...args) {
  const call = () => limit(chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: (f, a) => globalThis.__ttwPage ? globalThis.__ttwPage[f](...a) : { missing: true }, args: [fn, args.map(a => a ?? null)] }), 15000, 'the page');
  let [r] = await call();
  if (r?.result?.missing) { await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['page.js'] }); [r] = await call(); }
  if (!r?.result) throw Error('the page did not answer (it may be loading): try again');
  if (r.result.err) throw Error(r.result.err);
  return r.result.ok;
}
const frames = async tabId => (await chrome.webNavigation.getAllFrames({ tabId }) ?? []).filter(f => !f.errorOccurred && (f.frameId === 0 || /^(https?|about:srcdoc|blob)/.test(f.url)));
const split = t => { const m = typeof t === 'string' && t.match(/^(r\d+)@(\d+)$/); return m ? [m[1], +m[2]] : [t, t?.frame ?? 0]; }; // r12@34 = ref r12 in frame 34
const tag = (s, frameId) => frameId ? s.replace(/\[(r\d+)\]/g, `[$1@${frameId}]`) : s;
async function eachFrame(tabId, fn, ...args) {
  const out = [];
  await Promise.all((await frames(tabId)).map(async (f, i) => { try { out[i] = { f, r: await page(tabId, f.frameId, fn, ...args) }; } catch (e) { if (!f.frameId) throw e; } }));
  return out.filter(Boolean);
}
async function toTop(tabId, frameId, x, y) { // a point in a frame -> the same point in the tab's viewport
  const all = await chrome.webNavigation.getAllFrames({ tabId });
  while (frameId) {
    const up = all.find(f => f.frameId === frameId)?.parentFrameId; if (up == null || up < 0) break;
    const token = crypto.randomUUID(), pos = page(tabId, up, 'awaitProbe', token, x, y); pos.catch(() => {});
    await sleep(30); await page(tabId, frameId, 'probe', token);
    ({ x, y } = await pos); frameId = up;
  }
  return { x, y };
}
// Screenshots are scaled down, so x,y from the agent are in screenshot pixels: map them back to the viewport.
async function point(tabId, a) {
  const d = await attach(tabId);
  if (a.x != null) { const k = d.shot ?? 1; return { x: a.x / k, y: a.y / k, what: `(${a.x}, ${a.y})` }; }
  const [t, frame] = split(a.target); if (!t) throw Error('needs a ref, a CSS selector, or x y');
  const p = await page(tabId, frame, 'locate', t);
  if (p.hidden) throw Object.assign(Error(`${p.what} is not visible. Scroll or open what contains it, or add --force to click it from script.`), { code: 'covered' });
  if (p.covered) throw Object.assign(Error(`${p.what} is covered by ${p.covered}. Close that first, or add --force to click it from script.`), { code: 'covered' });
  return { ...await toTop(tabId, frame, p.x, p.y), what: p.what, ref: p.ref, frame };
}

// ---- input
const MOD = { alt: 1, option: 1, ctrl: 2, control: 2, cmd: 4, meta: 4, command: 4, shift: 8 };
const mods = s => String(s || '').toLowerCase().split('+').filter(Boolean).reduce((n, m) => { if (!MOD[m]) throw Error(`unknown modifier "${m}"`); return n | MOD[m]; }, 0);
const BTN = { left: 1, right: 2, middle: 4 };
// Moves the mouse to a point. In a tab the user can see, it travels there: a visible cursor glides over and the page gets real
// moves along the way (menus that open on hover need them). In a background tab nobody watches, so it jumps.
async function glide(tabId, to, o = {}) {
  const d = await attach(tabId), t = await alive(tabId), from = d.mouse ?? { x: (t?.width ?? 800) / 2, y: (t?.height ?? 600) / 2 }, far = Math.hypot(to.x - from.x, to.y - from.y);
  const ms = t?.active && far > 4 && (await chrome.windows.get(t.windowId).catch(() => null))?.state !== 'minimized' ? Math.min(450, 140 + far * 0.35) : 0;
  const move = p => cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, ...o }, 4000);
  if (ms) {
    fx(tabId, 'cursor', { from, to, ms });
    for (const end = Date.now() + ms; Date.now() < end;) { const k = 1 - (end - Date.now()) / ms, e = (1 - Math.cos(Math.PI * k)) / 2; await move({ x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e }).catch(() => {}); await sleep(25); }
  }
  d.mouse = { x: to.x, y: to.y }; await move(to);
}
async function mouse(tabId, { x, y }, { button = 'left', count = 1, hold = 0, modifiers = 0 } = {}) {
  const ev = (type, o = {}) => cdp(tabId, 'Input.dispatchMouseEvent', { type, x, y, modifiers, ...o });
  await glide(tabId, { x, y }, { modifiers }); fx(tabId, 'cursor', { press: true });
  for (let i = 1; i <= count; i++) { await ev('mousePressed', { button, buttons: BTN[button], clickCount: i }); if (hold) await sleep(hold); await ev('mouseReleased', { button, clickCount: i }); }
}
const KEYS = { enter: ['Enter', 13, '\r'], return: ['Enter', 13, '\r'], tab: ['Tab', 9], escape: ['Escape', 27], esc: ['Escape', 27], backspace: ['Backspace', 8], delete: ['Delete', 46], space: [' ', 32, ' ', 'Space'], up: ['ArrowUp', 38], down: ['ArrowDown', 40], left: ['ArrowLeft', 37], right: ['ArrowRight', 39], home: ['Home', 36], end: ['End', 35], pageup: ['PageUp', 33], pagedown: ['PageDown', 34], insert: ['Insert', 45] };
for (const k of ['up', 'down', 'left', 'right']) KEYS['arrow' + k] = KEYS[k];
for (let i = 1; i <= 12; i++) KEYS['f' + i] = ['F' + i, 111 + i];
const EDIT = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' }; // macOS maps these in the menu bar, which synthetic keys skip
async function key(tabId, combo) {
  const parts = combo === '+' ? ['+'] : combo.split('+'), k = parts.pop() || '+', modifiers = mods(parts.join('+')), named = KEYS[k.toLowerCase()];
  if (!named && [...k].length !== 1) throw Error(`unknown key "${k}"`);
  const plain = !(modifiers & 7), ch = modifiers & 8 ? k.toUpperCase() : k;
  const o = named ? { key: named[0], code: named[3] ?? named[0], windowsVirtualKeyCode: named[1], text: plain ? named[2] : undefined }
    : { key: ch, code: /[a-z]/i.test(k) ? 'Key' + k.toUpperCase() : /\d/.test(k) ? 'Digit' + k : '', windowsVirtualKeyCode: /[a-z0-9]/i.test(k) ? k.toUpperCase().charCodeAt(0) : 0, text: plain ? ch : undefined };
  const cmd = modifiers & 4 && EDIT[k.toLowerCase()];
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: o.text ? 'keyDown' : 'rawKeyDown', modifiers, ...o, ...(cmd ? { commands: [modifiers & 8 && cmd === 'undo' ? 'redo' : cmd] } : {}) });
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', modifiers, key: o.key, code: o.code, windowsVirtualKeyCode: o.windowsVirtualKeyCode });
}
async function typeText(tabId, text, slow) {
  for (const [i, line] of text.split('\n').entries()) {
    if (i) await key(tabId, 'enter');
    if (slow) for (const c of line) { await key(tabId, c === ' ' ? 'space' : c).catch(() => cdp(tabId, 'Input.insertText', { text: c })); await sleep(25); }
    else if (line) await cdp(tabId, 'Input.insertText', { text: line });
  }
}
async function drag(tabId, from, to) {
  const ev = (type, p, o = {}) => cdp(tabId, 'Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1, ...o }, 4000);
  const d = dbg.get(tabId); let data = null; d.drag = x => { data = x; };
  await cdp(tabId, 'Input.setInterceptDrags', { enabled: true });
  try {
    await glide(tabId, from); await ev('mousePressed', from); fx(tabId, 'cursor', { from, to, ms: 300 }); d.mouse = { x: to.x, y: to.y };
    for (let i = 1; i <= 10 && !data; i++) { await ev('mouseMoved', { x: from.x + (to.x - from.x) * i / 10, y: from.y + (to.y - from.y) * i / 10 }).catch(() => {}); await sleep(20); }
    if (data) for (const type of ['dragEnter', 'dragOver', 'drop']) { await cdp(tabId, 'Input.dispatchDragEvent', { type, x: to.x, y: to.y, data }); await sleep(30); } // native HTML5 drag-and-drop
    await ev('mouseReleased', to, { buttons: 0 });
  } finally { d.drag = null; await cdp(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {}); }
}

// ---- reading
async function shot(tabId, { region, full, max = 1280, format = 'png', quality, overlay } = {}) { // overlay: keep our cursor and frame in the picture (the live view)
  const d = await attach(tabId); if (!overlay) await fx(tabId, 'hide');
  try {
    const m = await cdp(tabId, 'Page.getLayoutMetrics'), v = m.cssVisualViewport, dpr = await evaluate(tabId, 'devicePixelRatio');
    const k = d.shot ?? 1; let clip;
    if (region) { const [a, b, c, e] = region.map(n => n / k); if (c <= a || e <= b) throw Error('region is x0 y0 x1 y1 (top-left, then bottom-right)'); clip = { x: v.pageX + a, y: v.pageY + b, width: c - a, height: e - b }; }
    else if (full) clip = { x: 0, y: 0, width: m.cssContentSize.width, height: Math.min(m.cssContentSize.height, 8000) };
    else clip = { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight };
    const want = region ? Math.min(4, max / Math.max(clip.width, clip.height)) : Math.min(1, max / clip.width, full ? 1 : max / clip.height);
    const r = await cdp(tabId, 'Page.captureScreenshot', { format, ...(quality ? { quality } : {}), clip: { ...clip, scale: want / dpr }, captureBeyondViewport: !!full }, 20000);
    if (!region && !full && format === 'png') d.shot = want;
    return { data: r.data, w: Math.round(clip.width * want), h: Math.round(clip.height * want) };
  } finally { if (!overlay) await fx(tabId, 'show'); }
}
async function evaluate(tabId, js) {
  await attach(tabId);
  const run = replMode => cdp(tabId, 'Runtime.evaluate', { expression: js, returnByValue: true, awaitPromise: true, userGesture: true, replMode }, 30000);
  let r = await run(false);
  if (r.exceptionDetails?.exception?.className === 'SyntaxError') r = await run(true); // allows top-level await and redeclaring; not the default because it hands back promises unresolved
  if (r.exceptionDetails) throw Error((r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).slice(0, 500));
  return r.result.value ?? (r.result.type === 'undefined' ? null : r.result.description ?? null);
}
async function settle(tabId, before) { // let the action land; if it started a navigation, wait for the page
  await sleep(150);
  for (let i = 0; i < 40; i++) { const t = await alive(tabId); if (!t || t.status !== 'loading') break; await sleep(250); }
  const t = await alive(tabId); return t && { url: t.url, title: t.title, moved: t.url !== before };
}
async function go(tabId, f) {
  const loadedP = new Promise(r => { const on = d => { if (d.tabId === tabId && d.frameId === 0) { off(); r(); } }, bad = d => { if (d.tabId === tabId && d.frameId === 0 && d.error !== 'net::ERR_ABORTED') { off(); r(d.error); } };
    const off = () => { chrome.webNavigation.onDOMContentLoaded.removeListener(on); chrome.webNavigation.onHistoryStateUpdated.removeListener(on); chrome.webNavigation.onReferenceFragmentUpdated.removeListener(on); chrome.webNavigation.onErrorOccurred.removeListener(bad); };
    chrome.webNavigation.onDOMContentLoaded.addListener(on); chrome.webNavigation.onHistoryStateUpdated.addListener(on); chrome.webNavigation.onReferenceFragmentUpdated.addListener(on); chrome.webNavigation.onErrorOccurred.addListener(bad); setTimeout(() => { off(); r('slow'); }, 20000); });
  await f(); const err = await loadedP;
  if (err && err !== 'slow') throw Error(`the page failed to load: ${err}`);
  for (let i = 0; i < 12 && (await alive(tabId))?.status === 'loading'; i++) await sleep(250); // most of what matters is there by now; don't wait for every tracker
  const t = await alive(tabId); return { url: t?.url, title: t?.title, slow: err === 'slow' };
}
const http = u => { if (!/^https?:\/\//i.test(u)) throw Error(`only http(s) URLs can be opened, got "${u}"`); return u; };
const hostOf = u => { try { return new URL(u).hostname; } catch { return ''; } };
const inList = (h, list) => list.some(d => h === d || h.endsWith('.' + d));

// ---- downloads started by a run's action
const recentAct = () => Object.keys(runs).filter(k => Date.now() - (runs[k].acted ?? 0) < 10000);
chrome.downloads.onCreated.addListener(async d => { await loaded; const who = recentAct(); if (who.length === 1) { (runs[who[0]].downloads ??= []).push(d.id); note(who[0], 'A download started: `ttw wait download` waits for it.'); saveRuns(); } });
const downloads = async run => (await Promise.all((runs[run].downloads ?? []).map(id => chrome.downloads.search({ id })))).flat().map(d => ({ file: d.filename, state: d.state, bytes: d.bytesReceived, url: d.url, error: d.error }));

// ---- page-offered tools (WebMCP): sites can publish functions for agents to call
const MCTX = `const mc = document.modelContext ?? navigator.modelContext, list = async () => mc?.getTools ? [...await mc.getTools()] : navigator.modelContextTesting ? [...navigator.modelContextTesting.listTools()] : [];`;

// ---- GIF recording
const gifs = {};
async function gifFrame(run, tabId, label, at) {
  const g = gifs[run]; if (!g || g.frames.length >= 80) return;
  try { const s = await shot(tabId, { max: 800, format: 'jpeg', quality: 70 }), t = await alive(tabId); g.frames.push({ ...s, label, at, vw: t.width }); } catch {}
}
async function gifEnd(run) {
  const g = gifs[run]; delete gifs[run]; if (!g?.frames.length) throw Error('nothing recorded: run `ttw gif start`, then act');
  const { w, h } = g.frames[0], c = new OffscreenCanvas(w, h), x = c.getContext('2d', { willReadFrequently: true }), out = [];
  for (const [i, f] of g.frames.entries()) {
    const img = await createImageBitmap(await (await fetch('data:image/jpeg;base64,' + f.data)).blob());
    x.fillStyle = '#111'; x.fillRect(0, 0, w, h); const k = Math.min(w / img.width, h / img.height); x.drawImage(img, 0, 0, img.width * k, img.height * k);
    if (f.at) { const s = w / f.vw; x.strokeStyle = '#ff2a6d'; x.lineWidth = 4; x.beginPath(); x.arc(f.at.x * s, f.at.y * s, 16, 0, 7); x.stroke(); }
    x.fillStyle = '#000b'; x.fillRect(0, h - 30, w, 30); x.fillStyle = '#fff'; x.font = '15px system-ui'; x.fillText(f.label.slice(0, 95), 10, h - 10);
    x.fillStyle = '#7b5cff'; x.fillRect(0, h - 3, w * (i + 1) / g.frames.length, 3);
    out.push({ data: x.getImageData(0, 0, w, h).data, delay: i === g.frames.length - 1 ? 2500 : 1100 });
  }
  const bytes = encodeGif(out, w, h); let s = ''; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return { data: btoa(s), frames: out.length };
}

// ---- commands
const clickOp = (o = {}) => async (t, a) => {
  const at = await (async () => { try { return await point(t, a); } catch (e) { if (e.code !== 'covered' || !a.force) throw e; const [r, f] = split(a.target); await page(t, f, 'jsClick', r); return { what: a.target, forced: true }; } })();
  if (!at.forced) await mouse(t, at, { ...o, count: a.count ?? o.count, hold: a.hold, modifiers: mods(a.mods) });
  return { did: `${a.hold ? 'held' : o.verb ?? 'clicked'} ${at.what}${at.forced ? ' (from script)' : ''}`, at };
};
// fill and select set the value directly; the cursor still goes there first, so the user sees where. Never a reason to fail.
const visit = async (t, a) => { if ((await alive(t))?.active) try { await glide(t, await point(t, a)); } catch {} };
const setCheck = want => async (t, a) => {
  const [r, f] = split(a.target), is = async () => (await page(t, f, 'state', r)).on;
  if (await is() === want) return { did: `already ${want ? 'checked' : 'unchecked'}` };
  let at; try { at = await point(t, a); await mouse(t, at); } catch (e) { if (e.code !== 'covered') throw e; }
  for (let i = 0; i < 6; i++) { if (await is() === want) return { did: `${want ? 'checked' : 'unchecked'} ${at?.what ?? a.target}`, at }; await sleep(120); }
  await page(t, f, 'jsClick', r); await sleep(200);
  if (await is() !== want) throw Error(`could not ${want ? 'check' : 'uncheck'} ${a.target}`);
  return { did: `${want ? 'checked' : 'unchecked'} ${a.target} (from script)` };
};
// act: changes the page (needs the site to be allowed, gets lifted shield + settle). The rest only read.
const ACT = {
  click: clickOp(), rclick: clickOp({ button: 'right', verb: 'right-clicked' }), mclick: clickOp({ button: 'middle', verb: 'middle-clicked' }), dblclick: clickOp({ count: 2, verb: 'double-clicked' }), tripleclick: clickOp({ count: 3, verb: 'triple-clicked' }), hold: clickOp(),
  hover: async (t, a) => { const at = await point(t, a); await glide(t, at); return { did: `hovering ${at.what}`, at }; },
  drag: async (t, a) => { const to = await point(t, a.to); let from = await point(t, a.from); const to2 = a.to.target ? await point(t, a.to) : to; if (a.from.target) from = await point(t, a.from); await drag(t, from, to2); return { did: `dragged ${from.what} to ${to.what}`, at: to2 }; },
  type: async (t, a) => {
    let at; if (a.target || a.x != null) { at = await point(t, a); await mouse(t, at); }
    const f = await page(t, 0, 'focused'); if (!f.editable && !a.force) throw Error('no text field has focus, so nothing was typed: pass the field (`ttw type <ref> "text"`), or add --force for pages that listen for keys themselves');
    await typeText(t, a.text, a.slow); if (a.enter) await key(t, 'enter');
    return { did: `typed ${JSON.stringify(a.text.slice(0, 60))}${a.enter ? ' and pressed Enter' : ''}`, at };
  },
  key: async (t, a) => { for (let i = 0; i < (a.repeat ?? 1); i++) for (const k of a.keys) await key(t, k); return { did: `pressed ${a.keys.join(' ')}${a.repeat > 1 ? ` ×${a.repeat}` : ''}` }; },
  fill: async (t, a) => { await visit(t, a); const [r, f] = split(a.target), x = await page(t, f, 'fill', r, a.text); if (x.rich) { if (a.text) await cdp(t, 'Input.insertText', { text: a.text }); else await key(t, 'delete'); } return { did: `filled ${typeof a.target === 'string' ? a.target : `"${a.target.name}"`} with ${a.secret || a.hide ? 'the saved value' : JSON.stringify(x.value ?? a.text.slice(0, 80))}` }; },
  select: async (t, a) => { await visit(t, a); const [r, f] = split(a.target); return { did: `selected "${(await page(t, f, 'select', r, a.text)).value}"` }; },
  check: setCheck(true), uncheck: setCheck(false),
  upload: async (t, a) => {
    const d = await attach(t);
    if (a.target === 'chooser') {
      if (!d.chooser) throw Error('no file picker was opened: click the upload button first, or pass the file input\'s ref');
      const { object } = await cdp(t, 'DOM.resolveNode', { backendNodeId: d.chooser }); d.chooser = null;
      const r = await cdp(t, 'Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, functionDeclaration: 'function(l){const d=new DataTransfer();for(const f of l)d.items.add(new File([Uint8Array.from(atob(f.data),c=>c.charCodeAt(0))],f.name,{type:f.type}));this.files=d.files;for(const t of ["input","change"])this.dispatchEvent(new Event(t,{bubbles:true}));return this.files.length}', arguments: [{ value: a.files }] }, 30000);
      return { did: `attached ${r.result.value} file(s) to the page's file picker` };
    }
    const k = d.shot ?? 1, [r, f] = split(a.target), x = await page(t, a.x != null ? 0 : f, 'files', r, a.files, a.x != null ? { x: a.x / k, y: a.y / k } : null);
    return { did: `${x.how} ${a.files.map(f => f.name).join(', ')} (${x.to})` };
  },
  eval: async (t, a) => ({ value: await evaluate(t, a.js) }),
  dialog: async (t, a) => { (await attach(t)).answer = { accept: a.accept, text: a.text }; return { did: `the next page dialog will be ${a.accept ? 'accepted' : 'cancelled'}` }; },
  calltool: async (t, a) => ({ value: await evaluate(t, `(async () => { ${MCTX} const t = (await list()).find(t => t.name === ${JSON.stringify(a.name)}); if (!t) throw Error('this page offers no tool named ' + ${JSON.stringify(a.name)}); const i = ${JSON.stringify(a.input)}; return await (mc?.executeTool ? mc.executeTool(t, i) : navigator.modelContextTesting.executeTool(t.name, i)); })()`) }),
};
const READ = {
  state: async (t, a) => {
    const [from, f] = split(a.from), v = await page(t, f, 'view');
    const parts = from ? [tag(await page(t, f, 'tree', { ...a, from }), f)] : (await eachFrame(t, 'tree', a)).filter(x => !x.f.frameId || x.r.length > 20).map(({ f, r }) => f.frameId ? `--- frame ${f.frameId} ${f.url.slice(0, 100)}\n${tag(r, f.frameId)}` : r);
    return { text: parts.join('\n'), view: v };
  },
  text: async (t, a) => { const [from, f] = split(a.from); return { text: from ? await page(t, f, 'text', { from }) : (await eachFrame(t, 'text', {})).filter(x => !x.f.frameId || x.r.length > 80).map(({ f, r }) => f.frameId ? `\n--- frame ${f.url.slice(0, 100)}\n${r}` : r).join('\n') }; },
  find: async (t, a) => ({ lines: (await eachFrame(t, 'find', { query: a.query })).flatMap(({ f, r }) => r.map(h => ({ s: h.s, line: tag(h.line, f.frameId) }))).sort((a, b) => b.s - a.s).slice(0, 20).map(h => h.line) }),
  digest: async (t, a) => ({ value: await evaluate(t, a.js) }),
  shot: async (t, a) => shot(t, a),
  scroll: async (t, a) => {
    const [r, f] = split(a.target); if (a.target && !a.dx && !a.dy) { await page(t, f, 'scroll', r, 0, 0); return { did: `scrolled to ${a.target}` }; }
    const before = JSON.stringify(await page(t, 0, 'view'));
    if (a.x != null || a.target) {
      const at = await point(t, a), was = await page(t, 0, 'pane', at.x, at.y, 0, 0);
      await cdp(t, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: a.dx, deltaY: a.dy }, 3000).catch(() => {}); await sleep(300);
      if (was != null && await page(t, 0, 'pane', at.x, at.y, 0, 0) === was) await page(t, 0, 'pane', at.x, at.y, a.dx, a.dy);
      return { did: `scrolled at ${at.what}` };
    }
    if (!await page(t, 0, 'scroll', null, a.dx, a.dy)) { // the page itself doesn't scroll: it's an inner pane, so use the wheel over the middle
      const v = await page(t, 0, 'view'); await cdp(t, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: v.w / 2, y: v.h / 2, deltaX: a.dx, deltaY: a.dy }, 3000).catch(() => {}); await sleep(300);
    }
    const v = await page(t, 0, 'view'); return { did: `now at ${v.y} of ${v.max}px${JSON.stringify(v) === before ? ' (an inner pane may have scrolled, or this is the end)' : ''}` };
  },
  where: async t => { const x = await alive(t); return { url: x.url, title: x.title, tab: t }; },
  console: async (t, a) => { const d = await attach(t), re = a.pattern && new RegExp(a.pattern, 'i'), l = d.console.filter(m => (!a.errors || /error|assert/.test(m.level)) && (!re || re.test(m.text))); if (a.clear) d.console = []; return { list: l.slice(-(a.limit ?? 50)), total: l.length }; },
  network: async (t, a) => {
    const d = await attach(t);
    if (a.id) { const r = d.net.get(a.id); if (!r) throw Error(`no request ${a.id}`); const b = await cdp(t, 'Network.getResponseBody', { requestId: a.id }).catch(e => ({ body: `(body not available: ${e.message})` })); return { req: r, body: b.base64Encoded ? '(binary)' : b.body.slice(0, a.max ?? 20000) }; }
    const re = a.pattern && new RegExp(a.pattern, 'i'), l = [...d.net.values()].filter(r => a.all || re || /^(XHR|Fetch|Document|WebSocket|EventSource)$/.test(r.type)).filter(r => (!re || re.test(r.url)) && (!a.failed || r.error || r.status >= 400));
    if (a.clear) d.net.clear(); return { list: l.slice(-(a.limit ?? 40)).map(({ body, ...r }) => r), total: l.length };
  },
  wait: async (t, a, run) => {
    const until = Date.now() + (a.timeout ?? 15000), d = await attach(t);
    for (;;) {
      if (a.for === 'download') { const l = await downloads(run); if (l.length && l.every(x => x.state !== 'in_progress')) return { did: 'download finished', downloads: l }; }
      else if (a.for === 'idle') { if (![...d.net.values()].some(r => r.ms == null && Date.now() - r.t < 10000 && !/WebSocket|EventSource/.test(r.type)) && (await alive(t))?.status !== 'loading') return { did: 'the page is idle' }; }
      else if ((await eachFrame(t, 'has', { [a.for]: a.value }).catch(() => [])).some(x => x.r)) return { did: `found ${a.for} ${JSON.stringify(a.value)}` };
      if (Date.now() > until) throw Error(`waited ${(a.timeout ?? 15000) / 1000}s: no ${a.for}${a.value ? ` ${JSON.stringify(a.value)}` : ''}`);
      await sleep(300);
    }
  },
  tools: async t => ({ value: await evaluate(t, `(async () => { ${MCTX} return (await list()).map(t => ({ name: t.name, description: String(t.description ?? '').slice(0, 500), input: t.inputSchema })); })()`) }),
  downloads: async (t, a, run) => ({ downloads: await downloads(run) }),
  resize: async (t, a) => { await attach(t); if (a.off) { await cdp(t, 'Emulation.clearDeviceMetricsOverride'); return { did: 'back to the real window size' }; } await cdp(t, 'Emulation.setDeviceMetricsOverride', { width: a.w, height: a.h, deviceScaleFactor: 0, mobile: !!a.mobile }); await sleep(200); return { did: `this tab now renders at ${a.w}×${a.h}` }; },
  back: async t => go(t, () => chrome.tabs.goBack(t)), forward: async t => go(t, () => chrome.tabs.goForward(t)), reload: async t => go(t, () => chrome.tabs.reload(t)),
  open: async (t, a) => { http(a.url); const r = await go(t, () => chrome.tabs.update(t, { url: a.url })); return { did: `opened ${r.url} "${r.title}"${r.slow ? ' (still loading)' : ''}`, ...r }; },
};
const RUN = { // about the run's set of tabs, not one page
  begin, end,
  tabs: async run => { await tabOf(run).catch(() => {}); return { tabs: (await Promise.all((runs[run]?.tabs ?? []).map(alive))).filter(Boolean).map(t => ({ id: t.id, url: t.url || t.pendingUrl, title: t.title, current: t.id === runs[run].cur })) }; },
  tabnew: async (run, a) => { if (!runs[run]) throw Error('this run has ended'); const t = await newTab('about:blank'); await adopt(run, t.id); runs[run].cur = t.id; await saveRuns(); return a.url ? { ...await READ.open(t.id, a), tab: t.id } : { did: `new tab ${t.id}`, tab: t.id }; },
  tabuse: async (run, a) => { const id = await tabOf(run, a.id); runs[run].cur = id; await saveRuns(); if (a.front) await chrome.tabs.update(id, { active: true }); const t = await alive(id); return { did: `now on tab ${id}: ${t.url} "${t.title}"` }; },
  tabclose: async (run, a) => { const id = await tabOf(run, a.id); if (!runs[run].own.includes(id)) throw Error(`tab ${id} is the user's own tab: leave it open`); await chrome.tabs.remove(id); await sleep(100); return { did: `closed tab ${id}` }; },
  gifstart: async run => { gifs[run] = { frames: [] }; return { did: 'recording: every action adds a frame. Finish with `ttw gif stop`' }; },
  gifstop: gifEnd,
};
async function command({ run, op, args = {}, policy = {} }) {
  await loaded;
  if (RUN[op]) { const blocked = args.url && inList(hostOf(args.url), policy.deny ?? []); if (blocked) throw Error(`blocked by the user: ${hostOf(args.url)}`); return withNotes(run, await RUN[op](run, args)); }
  const act = ACT[op], f = act ?? READ[op]; if (!f) throw Error(`unknown command ${op}`);
  const t = await tabOf(run, args.tab), tab = await alive(t), url = tab.pendingUrl || tab.url || '', host = hostOf(url);
  // Checked here, right before acting, so clicking through to a blocked or not-yet-approved site doesn't get past it.
  if (op !== 'open' && op !== 'back' && op !== 'where' && inList(host, policy.deny ?? [])) throw Error(`${host} is on the user's blocked sites. Go back or stop.`);
  if (op === 'open' && inList(hostOf(args.url), policy.deny ?? [])) throw Error(`blocked by the user: ${hostOf(args.url)}`);
  const target = op === 'open' ? hostOf(args.url) : act ? host : null;
  if (target && policy.hosts && !inList(target, policy.hosts) && (act || policy.nav)) throw Object.assign(Error(`not approved yet: ${target}`), { code: 'site', host: target });
  if (args.onHost && args.onHost !== host) throw Error('the page changed before the saved login could be filled');
  await attach(t);
  if (!act) { if (op === 'scroll') await fx(t, 'lift'); try { return withNotes(run, await f(t, args, run), t); } finally { if (op === 'scroll') fx(t, 'drop'); } }
  runs[run].acted = Date.now(); await fx(t, 'lift');
  let r; try { r = await f(t, args, run); } finally { fx(t, 'drop'); }
  if (runs[run]) runs[run].acted = Date.now();
  const s = op === 'eval' || op === 'dialog' ? {} : await settle(t, url);
  if (r.did && gifs[run]) await gifFrame(run, t, r.did, r.at);
  return withNotes(run, { ...r, ...(s ?? { closed: true }) }, t);
}
function withNotes(run, r, t) { // things that happened on the side: dialogs, new tabs, downloads
  const notes = runs[run]?.notes ?? [], d = t != null && dbg.get(t); if (runs[run]) runs[run].notes = [];
  if (d) for (const x of d.dialogs.splice(0)) notes.push('PAGE DIALOG ' + x);
  return { ...r, ...(notes.length ? { notes } : {}) };
}
