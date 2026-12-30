importScripts('gif.js', 'engine.js');
const RUNNER = 'http://127.0.0.1:19826';
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

// ---- bridge to the runner: long-poll for commands, post results back. The 20 s polls keep this service worker alive;
// the alarm brings it back if Chrome stops it anyway.
const CLIENT = crypto.randomUUID();
chrome.storage.session.set({ client: CLIENT });
const token = async () => (await chrome.storage.local.get('token')).token ?? await fetch('token.json').then(r => r.json()).then(t => (chrome.storage.local.set({ token: t }), t)).catch(() => undefined); // left there by the runner
async function tell(path, body) {
  return fetch(RUNNER + path, { method: 'POST', headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
}
async function handle(c) {
  let out; try { out = { result: c.op === 'notify' ? await notify(c.args) : c.op === 'reload' ? (setTimeout(() => chrome.runtime.reload(), 500), {}) : await command(c) }; } catch (e) { out = { error: e.message, code: e.code, host: e.host }; }
  await tell('/bridge', { id: c.id, ...out });
}
(async function poll() {
  for (;;) {
    try {
      const t = await token(); if (!t) throw 0;
      const r = await fetch(`${RUNNER}/bridge?client=${CLIENT}`, { headers: { authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(28000) });
      if (r.status === 200) handle(await r.json()); else if (r.status !== 204) throw 0;
    } catch { await chrome.storage.session.get('client'); await sleep(2000); }
  }
})();
chrome.alarms.create('wake', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {});

// ---- notifications: when a run finishes or asks something and the panel isn't there to show it
async function notify({ id, title, text, options = [], quiet }) {
  if (quiet && (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length) return false;
  await chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/icon128.png', title, message: text.slice(0, 300), requireInteraction: !!options.length, buttons: options.slice(0, 2).map(title => ({ title })) });
  if (options.length) await chrome.storage.session.set({ ['ask:' + id]: options });
  return true;
}
chrome.notifications.onButtonClicked.addListener(async (id, i) => {
  const k = 'ask:' + id, o = (await chrome.storage.session.get(k))[k]; if (o) tell('/answer', { id, answer: o[i] }); chrome.notifications.clear(id);
});
chrome.notifications.onClicked.addListener(async id => {
  chrome.notifications.clear(id); const w = await chrome.windows.getLastFocused(); chrome.windows.update(w.id, { focused: true }); chrome.sidePanel.open({ windowId: w.id }).catch(() => {});
});

// ---- entry points outside the panel
chrome.runtime.onInstalled.addListener(() => chrome.contextMenus.removeAll(() => {
  chrome.contextMenus.create({ id: 'ask', title: 'Ask Take the Wheel about “%s”', contexts: ['selection'] });
  chrome.contextMenus.create({ id: 'link', title: 'Open and read this link with Take the Wheel', contexts: ['link'] });
  chrome.contextMenus.create({ id: 'page', title: 'Ask Take the Wheel about this page', contexts: ['page'] });
}));
chrome.contextMenus.onClicked.addListener((i, tab) => {
  chrome.sidePanel.open({ windowId: tab.windowId }); // first: it only works while the click still counts as a user gesture
  chrome.storage.session.set({ prefill: i.menuItemId === 'ask' ? `About this text from ${i.pageUrl}:\n“${i.selectionText}”\n\n` : i.menuItemId === 'link' ? `Open ${i.linkUrl} and summarize it.` : 'Summarize this page.' });
});
chrome.commands.onCommand.addListener(c => { if (c === 'stop') tell('/stop', {}); });

// ---- messages from pages (fx.js, recorder.js) and the panel
let labTab = null; // lab mode drives this tab through OpenCLI
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  const id = sender.tab?.id;
  if (m === 'ttw:hello') { loaded.then(() => reply({ on: drives(id) || id === labTab, noShield: id === labTab })); return true; }
  if (m === 'ttw:stop' && id != null) { tell('/stop', id === labTab ? {} : { run: runOf(id) }); return; }
  if (m?.lab !== undefined && id == null) { const was = labTab; labTab = m.lab; if (was != null) fx(was, 'off'); if (labTab != null) fx(labTab, 'on', { noShield: true }); return; }
  if (m?.step) { if (id != null) recordStep(id, m.step); else rec().then(r => r && recordStep(r.tab, m.step)); return; } // from the panel: spoken narration
  if (m?.record !== undefined && id == null) { (m.record ? startRecording(m.record) : stopRecording()).then(reply); return true; }
});

// ---- workflow recording: recorder.js reports what the user does in the tab; navigations are added here
const rec = async () => (await chrome.storage.session.get('rec')).rec;
let recQueue = Promise.resolve();
const recordStep = (tabId, step) => recQueue = recQueue.then(async () => {
  const r = await rec(); if (!r || r.tab !== tabId) return;
  const last = r.steps.at(-1), prev = r.steps.at(-2);
  if (step.do === 'fill' && last?.do === 'key' && prev?.css === step.css && prev.text === step.text) return; // the change event that follows Enter
  if (last && step.do === last.do && step.do === 'fill' && last.css === step.css) last.text = step.text; else r.steps.push(step);
  await chrome.storage.session.set({ rec: r });
});
const injectRecorder = tabId => chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['page.js', 'recorder.js'] }).catch(() => {});
async function startRecording(tabId) { const t = await chrome.tabs.get(tabId); await chrome.storage.session.set({ rec: { tab: tabId, steps: [{ do: 'open', url: t.url }] } }); await injectRecorder(tabId); return true; }
async function stopRecording() { await recQueue; const r = await rec(); await chrome.storage.session.remove('rec'); if (r) chrome.tabs.sendMessage(r.tab, { rec: 'off' }).catch(() => {}); return r?.steps ?? []; }
chrome.webNavigation.onCommitted.addListener(async d => {
  const r = await rec(); if (r?.tab !== d.tabId) return;
  if (!d.frameId && (/typed|auto_bookmark|generated|keyword/.test(d.transitionType) || d.transitionQualifiers.includes('from_address_bar'))) recordStep(d.tabId, { do: 'open', url: d.url });
});
chrome.webNavigation.onDOMContentLoaded.addListener(async d => { if ((await rec())?.tab === d.tabId) injectRecorder(d.tabId); });

// ---- dev auto-reload (unpacked installs only): snapshot our files when the extension loads; panel.js compares them with
// disk and reloads when they change.
const DEV_FILES = ['manifest.json', 'background.js', 'engine.js', 'page.js', 'gif.js', 'fx.js', 'picker.js', 'recorder.js', 'panel.html', 'panel.js', 'panel-tools.js'];
async function snapshot() {
  if ((await chrome.management.getSelf()).installType !== 'development') return;
  const devSnapshot = {};
  for (const f of DEV_FILES) devSnapshot[f] = await (await fetch(f, { cache: 'no-store' })).text();
  chrome.storage.local.set({ devSnapshot });
}
chrome.runtime.onInstalled.addListener(snapshot);
chrome.runtime.onStartup.addListener(snapshot);
