const RUNNER = 'http://127.0.0.1:19826';
const $ = id => document.getElementById(id);
const auth = () => ({ authorization: `Bearer ${$('token').value.trim()}` });
const api = async (method, path, body) => {
  const r = await fetch(RUNNER + path, { method, headers: { ...auth(), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const j = await r.json(); if (!r.ok || j.error) throw new Error(j.error ?? r.status); return j;
};
// Runs live in the runner. A conversation with a runId has one going; closing the panel only stops watching it.
const anyRunning = () => Object.values(convos).some(c => c.runId);

// Conversations: each keeps its claude session id, so follow-ups resume with full memory instead of re-exploring.
let convos = {}, current = null;
const save = () => chrome.storage.local.set({ convos, current });
const cur = () => convos[current];

// Model / effort / search / budget are saved per conversation; a new one starts with the current values.
const readSettings = () => ({ model: $('model').value, effort: $('effort').value, search: $('search').checked, lab: $('lab').checked, localVision: $('localVision').checked, planMode: $('planMode').checked, useVision: $('useVision').checked, writingOnly: $('writingOnly').checked, permission: $('permission').value, budget: $('budget').value });
function applySettings(st) {
  if (!st) return;
  $('model').value = st.model; $('effort').value = st.effort; $('search').checked = !!st.search; $('lab').checked = !!st.lab; $('localVision').checked = !!st.localVision; $('planMode').checked = !!st.planMode; $('writingOnly').checked = !!st.writingOnly;
  applyProvider();
  $('useVision').checked = st.useVision !== false; // defaults ON, unlike the others -- undefined (older saved settings) must stay ON, not OFF
  $('budget').value = st.budget; $('permission').value = st.permission ?? 'auto';
}
function saveSettings() {
  if (!cur()) return;
  cur().settings = readSettings();
  chrome.storage.local.set({ model: $('model').value, budget: $('budget').value, search: $('search').checked, lab: $('lab').checked, localVision: $('localVision').checked, planMode: $('planMode').checked, useVision: $('useVision').checked, writingOnly: $('writingOnly').checked, permission: $('permission').value }); // defaults for new conversations
  save();
}

function newConvo() {
  const id = crypto.randomUUID();
  convos[id] = { id, title: 'New conversation', sessionId: null, log: [], updated: Date.now(), settings: readSettings() };
  current = id;
  const ids = Object.keys(convos).sort((a, b) => convos[b].updated - convos[a].updated);
  for (const old of ids.slice(40)) if (!convos[old].runId) delete convos[old];
  save(); render();
}

function render(keepScroll = false) {
  const stay = keepScroll && !atBottom(), top = $('log').scrollTop;
  applySettings(cur().settings);
  $('convo').replaceChildren(...Object.values(convos).sort((a, b) => b.updated - a.updated).map(c =>
    Object.assign(document.createElement('option'), { value: c.id, textContent: (c.runId ? '● ' : '') + c.title, selected: c.id === current })));
  $('log').replaceChildren();
  for (const [text, cls, x] of cur().log) addLine(text, cls, x);
  if (!cur().log.length) addLine('Type a task below. Follow-ups in this conversation keep its memory.', 'empty');
  if (stay) { $('log').scrollTop = top; $('jump').hidden = false; } else toBottom();
  $('go').textContent = cur().runId ? 'Queue' : cur().sessionId ? 'Continue' : 'Go'; $('stop').disabled = !cur().runId;
  if (!$('stats').hidden) loadStats(); // after a run finishes or the conversation changes
  $('del').disabled = !!cur().runId;
}

// Minimal, safe markdown -> HTML for the message-like log lines (Claude's own answers, not
// raw command output). Escapes first so nothing in the source text -- including a URL a web
// search quoted verbatim -- can break out of a tag or attribute; the only real `<`/`>`/`"`
// in the result come from the fixed replacement strings below, never from the input.
const escapeHtml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function mdInline(s) {
  s = escapeHtml(s);
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'); // [text](http…) only -- javascript: etc. never matches, stays literal text
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  s = s.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
  return s;
}
const mdToHtml = text => text.split('\n').map(line => {
  const bullet = line.match(/^(\s*)[-*]\s+(.*)$/);
  return bullet ? `${bullet[1]}• ${mdInline(bullet[2])}` : mdInline(line);
}).join('\n');
const MD_CLASSES = new Set(['say', 'result', 'result wait', 'vision', 'q', 'ask']);

// Follow new lines only while the user is at the bottom; otherwise offer a "↓ Latest" button.
const atBottom = () => { const l = $('log'); return l.scrollHeight - l.scrollTop - l.clientHeight < 40; };
const toBottom = () => { $('log').scrollTop = $('log').scrollHeight; $('jump').hidden = true; };
function addLine(text, cls = '', x) {
  const follow = atBottom();
  const d = document.createElement('div');
  d.className = cls;
  if (MD_CLASSES.has(cls)) d.innerHTML = mdToHtml(text); else d.textContent = text;
  if (cls === 'ask') askCard(d, x);
  $('log').append(d);
  if (follow) toBottom(); else $('jump').hidden = false;
  return d;
}

// A question from a run: buttons for its options, a box for anything else, or the answer once there is one.
function askCard(d, x) {
  const acts = document.createElement('div'); acts.className = 'acts'; d.append(acts);
  if (x.closed) { acts.textContent = x.answer != null ? `→ ${x.answer}` : 'no answer in time'; return; }
  const send = async answer => { if (!answer) return; try { await api('POST', '/answer', { id: x.id, answer }); } catch (e) { acts.textContent = '✗ ' + e.message; } };
  for (const o of x.options ?? []) acts.append(Object.assign(document.createElement('button'), { textContent: o, onclick: () => send(o) }));
  const i = Object.assign(document.createElement('input'), { type: x.secret ? 'password' : 'text', placeholder: x.options?.length ? 'or type an answer' : 'your answer' });
  i.onkeydown = e => { if (e.key === 'Enter') send(i.value.trim()); }; acts.append(i);
}

function log(convo, text, cls = '', x) {
  convo.log.push(x ? [text, cls, x] : [text, cls]);
  if (convo.log.length > 400) convo.log.splice(0, convo.log.length - 400);
  if (convo.id === current) addLine(text, cls, x);
}

// The runner leaves its token in this extension's folder; re-read it when the saved one stops working.
async function pair() { const t = await fetch('token.json', { cache: 'no-store' }).then(r => r.json()).catch(() => null); if (t && t !== $('token').value) { $('token').value = t; await chrome.storage.local.set({ token: t }); return true; } }
async function health() {
  try {
    const r = await fetch(`${RUNNER}/health`, { headers: auth() });
    if (r.status === 401 && await pair()) return health();
    const h = await r.json();
    $('dot').className = r.ok && h.ok ? 'ok' : 'bad'; $('tokenRow').hidden = r.status !== 401;
    $('dot').title = r.ok ? `${h.claude || 'claude CLI not found'}\n${h.browser ? 'browser engine connected' : 'browser engine not connected yet (give it a few seconds)'}` : h.error;
    if (h.vision) { $('visionUrl').placeholder = h.vision.url + ' (default)'; $('visionModel').placeholder = h.vision.model + ' (default)'; }
  } catch { $('dot').className = 'bad'; $('dot').title = 'runner not reachable: run `node setup.mjs` once (autostart), or `node runner/runner.mjs`'; }
}

const show = {
  run: (e, c) => { c.runId = e.id; if (c.id === current) render(true); },
  ask: (e, c) => log(c, e.text, 'ask', { id: e.id, options: e.options, secret: e.secret }),
  answered: (e, c) => { const l = c.log.find(l => l[2]?.id === e.id); if (l) Object.assign(l[2], { closed: true, answer: e.answer }); if (c.id === current) render(true); },
  session: (e, c) => { c.sessionId = e.id; },
  start: (e, c) => log(c, `● ${e.text}`, 'step'),
  text: (e, c) => log(c, e.text, 'say'),
  q: (e, c) => log(c, e.text, 'q'),
  step: (e, c) => log(c, e.text, 'step'),
  think: (e, c) => log(c, '💭 ' + e.text, 'think'),
  tool: (e, c) => log(c, '▶ ' + e.text, 'tool'),
  out: (e, c) => log(c, '  ↳ ' + e.text, e.error ? 'err' : 'out'),
  vision: (e, c) => log(c, '👁 ' + e.text, 'vision'),
  error: (e, c) => { if (!c.stopping) log(c, '✗ ' + e.text, 'err'); }, // after Stop it's only the killed agent's stderr
  done: (e, c) => {
    // The final assistant message becomes the result card (it already arrived as a text line).
    const cls = /Waiting for you:/i.test(e.text ?? '') ? 'result wait' : 'result';
    const last = c.log.findLastIndex(([t, k]) => k === 'say' && t === e.text);
    if (last >= 0) c.log.splice(last, 1);
    if (e.text) log(c, e.text, cls);
    // claude reports cost cumulatively over a resumed session; show this run's share and the conversation total.
    const total = e.cost ?? 0, prev = c.cost ?? 0, run = total >= prev ? total - prev : total;
    if (!e.unpriced) c.cost = total;
    // On the local model this is still claude's API-equivalent estimate: what the run would have cost on Claude.
    const price = e.unpriced ? 'cost not tracked' : `$${run.toFixed(3)} est.` + (prev ? ` (conversation $${total.toFixed(3)})` : '');
    const words = e.words != null ? `, ${e.words}${e.limit ? `/${e.limit}` : ''} words` : ''; // writing mode's code check
    if (c.stopping) log(c, `■ stopped by request — ${price}, ${e.turns} turns`, 'step');
    else log(c, `${e.error ? '✗' : '✓'} ${e.subtype === 'success' ? 'done' : e.subtype} — ${price}, ${e.turns} turns${words}`, e.error ? 'err' : 'done');
    if (c.id === current) render(true);
  },
  end: () => {},
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Lab mode drives two tabs at once: the lab platform's own tab (Instructions/Resources —
// real readable DOM) and the VM console's "Open in New Window" popout (a canvas with no DOM,
// driven by labctl). opencli's `bind` always attaches to "whatever tab is currently active",
// and only the extension can change OS-level tab/window focus -- so this focuses each tab in
// turn and binds it to its session name right then, before the agent ever starts.
async function prepareLab() {
  const tabs = await chrome.tabs.query({});
  const instructions = tabs.find(t => t.url?.includes('/LabClient/'));
  const vm = tabs.find(t => t.url?.includes('/VirtualizationClient/') && t.url.includes('vmOnly=1'));
  if (!instructions || !vm) {
    const missing = [!instructions && 'the lab tab', !vm && "the VM's \"Open in New Window\" popout"].filter(Boolean).join(' and ');
    throw new Error(`Lab mode: couldn't find ${missing}. Open the lab, then its Resources tab -> Open in New Window, then try again.`);
  }
  // Small window: the console typically renegotiates the guest's own display resolution to
  // fit it ("Fit Machine to Window"), so this also shrinks every screenshot the vision model
  // has to process -- faster and cheaper per look/locate call, not just tidier on screen.
  await chrome.windows.update(vm.windowId, { width: 800, height: 600 });
  for (const [session, tab] of [['instructions', instructions], ['vm', vm]]) {
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
    await sleep(250); // let Chrome actually finish switching before opencli binds "the active tab"
    const r = await fetch(`${RUNNER}/lab/bind`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ session }) });
    if (!r.ok) throw new Error(`Lab mode: failed to bind ${session}: ${(await r.json()).error ?? r.status}`);
  }
  return { instructionsUrl: instructions.url, vmTabId: vm.id };
}

let attachments = []; // [{ file, label, text? }] for the next message (panel-tools.js fills it)
async function go() {
  const typed = $('task').value.trim(), c = cur(); if (!typed) return;
  $('task').value = ''; $('task').dispatchEvent(new Event('input'));
  if (c.runId) { (c.queue ??= []).push(typed); log(c, `queued: ${typed}`, 'step'); return save(); } // sent as soon as this run ends
  const att = attachments; attachments = []; window.drawChips?.();
  await start(c, typed, att);
}
async function start(c, typed, att = []) {
  const st = c.id === current ? readSettings() : c.settings, writing = st.writingOnly, lab = !writing && st.lab; // writing: text only, no tab
  let tab, labTab = null;
  c.stopping = false; if (!c.sessionId && !c.log.length) c.title = typed.slice(0, 60);
  c.updated = Date.now(); log(c, typed + att.map(a => `\n📎 ${a.label}`).join(''), 'task');
  try {
    if (lab) { const i = await prepareLab(); labTab = i.vmTabId; tab = { url: i.instructionsUrl }; chrome.runtime.sendMessage({ lab: labTab }); }
    else if (!writing) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (writing && att.some(a => a.file)) log(c, 'Writing only has no tools, so attached files are not read. Untick it to use them.', 'err');
    const { client } = await chrome.storage.session.get('client');
    const r = await fetch(`${RUNNER}${lab && st.planMode ? '/lab/plan' : '/task'}`, {
      method: 'POST', headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ task: [typed, ...att.map(a => a.text).filter(Boolean)].join('\n\n'), attachments: att.map(a => a.file).filter(Boolean), convo: c.id, client, tabId: tab?.id, tabUrl: tab?.url, provider: $('provider').value, model: st.model, maxBudgetUsd: Number(st.budget), sessionId: c.sessionId,
        effort: st.effort, search: st.search, permission: st.permission, lab, writing, localVision: st.localVision, useVision: st.useVision, ...visionBody() }),
    });
    if (!r.ok) throw new Error((await r.json()).error);
    c.seq = 0; await watch(c, r);
  } catch (err) { log(c, '✗ ' + err.message, 'err'); save(); }
  if (labTab != null) chrome.runtime.sendMessage({ lab: null });
}
// Shows a run's events as they come. If the stream breaks while the run goes on, picks it up where it left off.
async function watch(c, r) {
  await navigator.locks.request('run-' + (c.runId ?? c.id), async () => { // one panel at a time writes this conversation
    for (let tries = 0; ;) {
      let ended = false;
      try {
        r ??= await fetch(`${RUNNER}/runs/${c.runId}/events?from=${c.seq ?? 0}`, { headers: auth() });
        if (r.status === 404) { log(c, '✗ the runner restarted, so this run ended', 'err'); break; }
        const reader = r.body.pipeThrough(new TextDecoderStream()).getReader(); let buf = '';
        for (;;) {
          const { value, done } = await reader.read(); if (done) break; tries = 0;
          const parts = (buf += value).split('\n\n'); buf = parts.pop();
          for (const p of parts) if (p.startsWith('data: ')) { const e = JSON.parse(p.slice(6)); if (e.seq < (c.seq ?? 0)) continue; c.seq = e.seq + 1; show[e.kind]?.(e, c); if (e.kind === 'end') ended = true; }
          save();
        }
      } catch {}
      if (ended || !c.runId) break; r = null;
      if (++tries > 20) { log(c, '✗ lost the connection to the runner', 'err'); break; } await sleep(1500);
    }
  });
  c.runId = null; c.seq = 0; save(); if (convos[c.id] && c.id === current) render(true);
  const next = !c.stopping && c.queue?.shift(); if (next) start(c, next);
}
// Runs started elsewhere (a schedule, `ttw run`) get a conversation of their own here.
async function adoptRuns() {
  const { adopted = [] } = await chrome.storage.local.get('adopted'); let list; try { list = await api('GET', '/runs'); } catch { return; }
  for (const r of list.reverse()) {
    if (r.convo || adopted.includes(r.id)) continue; adopted.push(r.id);
    const c = convos[r.id] = { id: r.id, title: r.title, sessionId: null, log: [], updated: r.startedAt, runId: r.id, seq: 0, settings: { ...readSettings(), ...r.settings } };
    log(c, r.title, 'task'); watch(c); await chrome.storage.local.set({ adopted: adopted.slice(-200) }); save(); render(true);
  }
}

async function stop() {
  const c = cur(); if (!c.runId) return; c.stopping = true; c.queue = [];
  try { await api('POST', '/stop', { run: c.runId }); log(c, '■ stop sent', 'step'); } catch (err) { log(c, '✗ ' + err.message, 'err'); }
}

let effortByModel = {};
const showEffort = () => { $('effort').value = effortByModel[$('model').value] || 'low'; };
chrome.storage.local.get(['token', 'model', 'budget', 'convos', 'current', 'search', 'lab', 'localVision', 'planMode', 'useVision', 'writingOnly', 'effortByModel', 'permission'], s => {
  if (s.token) $('token').value = s.token;
  if (s.model) $('model').value = s.model;
  if (s.budget) $('budget').value = s.budget;
  $('search').checked = !!s.search;
  applyProvider();
  $('lab').checked = !!s.lab;
  $('localVision').checked = !!s.localVision;
  $('planMode').checked = !!s.planMode;
  $('writingOnly').checked = !!s.writingOnly;
  $('useVision').checked = s.useVision !== false; // defaults ON (see applySettings)
  $('permission').value = s.permission ?? 'auto';
  effortByModel = s.effortByModel || {};
  showEffort();
  convos = s.convos ?? {};
  current = convos[s.current] ? s.current : null;
  if (!current) newConvo(); else render();
  for (const c of Object.values(convos)) if (c.runId) watch(c); // still going from before the panel closed
  health(); adoptRuns(); setInterval(adoptRuns, 10000);
});
$('token').addEventListener('change', () => { chrome.storage.local.set({ token: $('token').value }); health(); });
$('convo').onchange = () => { current = $('convo').value; save(); render(); };
$('new').onclick = newConvo;
$('del').onclick = () => {
  if (!confirm(`Delete "${cur().title}"?`)) return;
  delete convos[current];
  current = Object.values(convos).sort((a, b) => b.updated - a.updated)[0]?.id;
  if (!current) newConvo(); else { save(); render(); }
};
async function loadStats() {
  try {
    const s = await (await fetch(`${RUNNER}/stats?session=${cur().sessionId ?? ''}`, { headers: auth() })).json();
    const $$ = (id, v) => { $(id).textContent = v; };
    const usd = v => v == null ? '–' : `$${v.toFixed(v < 1 ? 3 : 2)}`;
    $$('sSuccess', s.successRate == null ? '–' : `${(s.successRate * 100).toFixed(1)}%`);
    $$('sLatency', s.medianToolMs == null ? '–' : s.medianToolMs < 1000 ? `${s.medianToolMs} ms` : `${(s.medianToolMs / 1000).toFixed(1)} s`);
    $$('sAvg', usd(s.avgTaskCost)); $$('sBlocked', s.blocked); $$('sConvo', usd(s.conversationCost)); $$('sLifetime', usd(s.lifetimeCost));
    $$('sNote', `${s.tasks} task${s.tasks === 1 ? '' : 's'} · ${s.toolCalls} tool call${s.toolCalls === 1 ? '' : 's'} · Claude Code's cost estimates, counted against your plan`);
  } catch { $('sNote').textContent = 'runner not reachable'; }
}
$('statsBtn').onclick = () => { $('stats').hidden = !$('stats').hidden; if (!$('stats').hidden) loadStats(); };
$('gear').onclick = () => { $('settings').hidden = $('visionSettings').hidden = $('siteSettings').hidden = $('providerSettings').hidden = !$('settings').hidden; };
// The user's own providers (kept by the runner, keys in the Keychain) sit next to the two built-in ones. '' in the form = a new one.
let provs = [], editing = null;
const prov = () => provs.find(p => p.id === $('provider').value);
// WebSearch is an Anthropic server tool: none on Bedrock, a local (oMLX) model or another server, so the box is greyed out there.
const applyProvider = () => {
  const p = prov(), b = !!p || $('provider').value === 'bedrock' || $('model').value === 'local'; $('search').disabled = b; if (b) $('search').checked = false;
  $('bedrockTest').hidden = $('provider').value !== 'bedrock'; $('bedrockResult').textContent = '';
  $('model').hidden = !!p; $('pmodel').hidden = !p; $('budget').disabled = !!p?.url; $('budget').title = p?.url ? 'The prices of this provider are not known here, so there is no cap' : '';
  if (p) { $('pmodel').replaceChildren(...[...new Set([p.model, ...p.models ?? []])].map(m => new Option(m || 'choose a model', m))); $('pmodel').value = p.model; }
};
const editProvider = p => { // fills the form: a saved provider, a new one ({}), or null to hide it
  editing = p; $('endpointForm').hidden = !p; if (!p) return;
  $('epName').value = p.name ?? ''; $('epUrl').value = p.url ?? ''; $('epModel').value = p.model ?? ''; $('epKey').value = ''; $('epKey').placeholder = p.hasKey ? 'API key (saved; type to replace)' : 'API key'; $('epDelete').textContent = p.id ? 'Delete' : 'Cancel'; $('epResult').textContent = '';
  $('epModels').replaceChildren(...(p.models ?? []).map(m => new Option(m)));
};
async function loadProviders(pick) {
  provs = await api('GET', '/providers').catch(() => provs); const want = pick ?? (await chrome.storage.local.get('provider')).provider ?? 'claude';
  $('provider').replaceChildren(new Option('Claude Code login', 'claude'), new Option('AWS Bedrock', 'bedrock'), ...provs.map(p => new Option(p.name, p.id)));
  $('provider').value = want; if (!$('provider').value) $('provider').value = 'claude';
  if (pick) chrome.storage.local.set({ provider: pick }); applyProvider();
}
$('provider').onchange = () => { chrome.storage.local.set({ provider: $('provider').value }); applyProvider(); editProvider(prov() ?? null); };
$('provAdd').onclick = () => { editProvider({}); $('epName').focus(); };
$('pmodel').onchange = async () => { const p = prov(); if (!p) return; p.model = $('pmodel').value; try { await api('POST', '/providers', { id: p.id, model: p.model }); } catch (e) { log(cur(), '✗ ' + e.message, 'err'); } if (editing?.id === p.id) { $('epModel').value = p.model; $('epResult').textContent = ''; } };
$('bedrockTest').onclick = async () => {
  const out = $('bedrockResult'); out.className = ''; out.textContent = 'testing…'; $('bedrockTest').disabled = true;
  try {
    const r = await (await fetch(`${RUNNER}/bedrock/check`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ model: $('model').value }) })).json();
    out.className = r.ok ? 'ok' : 'bad';
    out.textContent = r.ok ? `✓ ${r.question} = ${r.answer} · ${r.latencyMs} ms · ${r.inputTokens}+${r.outputTokens} tokens${r.attempts > 1 ? ` · ${r.attempts} attempts (${r.throttled} throttled)` : ''}`
      : `✗ ${r.error || `expected ${r.expected}, got "${r.answer}"`}`;
    out.title = JSON.stringify(r, null, 1);
  } catch { out.className = 'bad'; out.textContent = '✗ runner not reachable'; }
  $('bedrockTest').disabled = false;
};
// Local vision server/model: global settings (not per conversation); empty = the runner's defaults.
const visionBody = () => ({ visionUrl: $('visionUrl').value.trim(), visionModel: $('visionModel').value.trim() });
chrome.storage.local.get(['visionUrl', 'visionModel'], s => { $('visionUrl').value = s.visionUrl || ''; $('visionModel').value = s.visionModel || ''; });
for (const id of ['visionUrl', 'visionModel']) $(id).onchange = () => chrome.storage.local.set({ [id]: $(id).value.trim() });
$('visionTest').onclick = async () => {
  $('visionResult').textContent = '…';
  try {
    const r = await (await fetch(`${RUNNER}/lab/vision/test`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify(visionBody()) })).json();
    $('visionResult').textContent = !r.reachable ? `✗ can't reach ${r.base}` : r.hasModel ? `✓ ${r.model} ready` : `⚠ reachable, but no ${r.model} (${r.models} models)`;
    $('visionResult').title = r.error || r.base;
  } catch (err) { $('visionResult').textContent = '✗ runner not reachable'; }
};
chrome.storage.local.get(['fxCorner', 'details'], s => {
  $('fxCorner').value = s.fxCorner || 'tr';
  $('details').checked = !!s.details; document.body.classList.toggle('details', !!s.details);
});
// Switching model within a conversation picks that model's last effort.
$('model').onchange = () => { showEffort(); applyProvider(); saveSettings(); };
$('effort').onchange = () => { effortByModel[$('model').value] = $('effort').value; chrome.storage.local.set({ effortByModel }); saveSettings(); };
$('useVision').onchange = $('permission').onchange = saveSettings;
$('search').onchange = saveSettings;
$('writingOnly').onchange = saveSettings;
$('lab').onchange = saveSettings;
$('planMode').onchange = saveSettings;
$('localVision').onchange = () => {
  saveSettings();
  // Unchecking means "I'm done with this for now" -- free the ~20GB right away. Reloading
  // later costs ~2s (measured), so there's no reason to keep it warm on the chance of reuse.
  if (!$('localVision').checked) fetch(`${RUNNER}/lab/vision/unload`, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify(visionBody()) }).catch(() => {});
};
$('budget').onchange = saveSettings;
$('details').onchange = () => { chrome.storage.local.set({ details: $('details').checked }); document.body.classList.toggle('details', $('details').checked); };
$('fxCorner').onchange = () => chrome.storage.local.set({ fxCorner: $('fxCorner').value });
$('jump').onclick = toBottom;
$('log').addEventListener('scroll', () => { if (atBottom()) $('jump').hidden = true; });
$('go').onclick = go;
$('stop').onclick = stop;
$('task').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) go(); });
setInterval(health, 15000);

// Dev auto-reload: panel-only edits reload just this panel; anything else reloads the whole extension.
setInterval(async () => {
  const { devSnapshot: snap } = await chrome.storage.local.get('devSnapshot');
  if (anyRunning() || $('task').value || !snap) return; // reloading would lose the draft
  const now = {};
  for (const f in snap) now[f] = await (await fetch(f, { cache: 'no-store' })).text();
  const changed = Object.keys(snap).filter(f => now[f] !== snap[f]);
  if (!changed.length) return;
  if (changed.every(f => f.startsWith('panel.'))) {
    await chrome.storage.local.set({ devSnapshot: { ...snap, ...now } });
    location.reload();
  } else chrome.runtime.reload();
}, 2000);
