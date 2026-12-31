// The panel's side tools: attachments, the page picker, dictation, shortcuts, workflow recording, schedules. Uses panel.js's globals.
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.filter(k => k != null)); return e; };
const toolErr = e => log(cur(), '✗ ' + e.message, 'err');
const activeTab = async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
const b64 = blob => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result.split(',')[1]); r.onerror = () => no(r.error); r.readAsDataURL(blob); });

// ---- attachments
window.drawChips = () => $('chips').replaceChildren(...attachments.map(a => el('div', { className: 'chip', title: a.text ?? '' }, el('span', { textContent: a.label }), el('button', { textContent: '×', title: 'Remove', onclick: () => { attachments = attachments.filter(x => x !== a); drawChips(); } }))));
async function addFiles(list) {
  for (const f of list) try {
    if (f.size > 25e6) throw new Error(`${f.name} is over 25 MB`);
    const { file } = await api('POST', '/files', { name: f.name || 'pasted.png', data: await b64(f) }); attachments.push({ file, label: f.name || 'pasted image' }); drawChips();
  } catch (e) { toolErr(e); }
}
$('attach').onclick = () => $('fileIn').click();
$('fileIn').onchange = () => { addFiles([...$('fileIn').files]); $('fileIn').value = ''; };
$('task').addEventListener('paste', e => { const f = [...e.clipboardData.files]; if (f.length) { e.preventDefault(); addFiles(f); } });
const composer = document.querySelector('.composer');
composer.addEventListener('dragover', e => { e.preventDefault(); composer.classList.add('drop'); });
composer.addEventListener('dragleave', () => composer.classList.remove('drop'));
composer.addEventListener('drop', e => { e.preventDefault(); composer.classList.remove('drop'); addFiles([...e.dataTransfer.files]); });

// ---- point at something on the page
$('pick').onclick = async () => {
  try {
    const tab = await activeTab(), target = { tabId: tab.id };
    await chrome.scripting.executeScript({ target, files: ['page.js'] });
    const [{ result: p }] = await chrome.scripting.executeScript({ target, files: ['picker.js'] }); if (!p?.rect) return;
    const img = await createImageBitmap(await (await fetch(await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }))).blob()), k = p.dpr;
    const x = Math.max(0, p.rect.x * k - 8), y = Math.max(0, p.rect.y * k - 8), w = Math.min(img.width - x, p.rect.w * k + 16), h = Math.min(img.height - y, p.rect.h * k + 16);
    if (w < 2 || h < 2) throw new Error('that is off screen');
    const c = new OffscreenCanvas(w, h); c.getContext('2d').drawImage(img, x, y, w, h, 0, 0, w, h);
    const { file } = await api('POST', '/files', { name: 'picked.png', data: await b64(await c.convertToBlob()) });
    attachments.push({ file, label: p.css ? `${p.role} “${p.text.slice(0, 30)}”` : 'part of the page', text: p.css ? `The user pointed at this element on ${p.url}: ${p.role}, CSS selector ${p.css}, text: “${p.text}” (picture attached).` : `The user marked a part of ${p.url} (picture attached).` });
    drawChips(); $('task').focus();
  } catch (e) { toolErr(/Cannot access|extensions gallery/.test(e.message) ? new Error('Chrome does not allow this on the current page') : e); }
};

// ---- dictation
let hearing = null;
function listen(button, onText) {
  if (hearing) { hearing.stop(); return; }
  const r = hearing = new webkitSpeechRecognition(); r.continuous = true; r.lang = navigator.language;
  r.onresult = e => { for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) onText(e.results[i][0].transcript.trim()); };
  r.onerror = e => { if (e.error === 'not-allowed') chrome.tabs.create({ url: 'mic.html' }); else if (e.error !== 'no-speech' && e.error !== 'aborted') toolErr(new Error(`dictation: ${e.error}`)); }; // a side panel can't show Chrome's microphone prompt
  r.onend = () => { hearing = null; button.classList.remove('on'); }; button.classList.add('on'); r.start();
}
$('mic').onclick = () => listen($('mic'), t => { const v = $('task').value; $('task').value = v + (v && !/\s$/.test(v) ? ' ' : '') + t; });

// ---- shortcuts, with a "/" menu in the task box
let shorts = [];
const say = s => { $('toolMsg').textContent = s; };
const loadShorts = async () => { try { shorts = await api('GET', '/shortcuts'); } catch { shorts = []; } };
function drawShorts() {
  $('shortsList').replaceChildren(...(shorts.length ? shorts.map(s => el('div', { className: 'item' }, el('b', { textContent: `/${s.name}` }), s.steps ? ` · ⏺ ${s.steps.length} steps` : '', el('small', { textContent: s.prompt }),
    el('div', { className: 'acts' }, el('button', { textContent: 'Run', onclick: () => { $('task').value = `/${s.name}`; $('shorts').hidden = true; go(); } }),
      el('button', { textContent: 'Edit', onclick: () => { $('shId').value = s.id; $('shName').value = s.name; $('shUrl').value = s.url ?? ''; $('shPrompt').value = s.prompt; $('shPrompt').focus(); } }),
      el('button', { textContent: 'Schedule', onclick: () => { toggle('sched'); $('scTitle').value = s.title ?? s.name; $('scTask').value = `/${s.name}`; $('scUrl').value = s.url ?? ''; } }),
      el('button', { textContent: 'Delete', onclick: async () => { if (confirm(`Delete /${s.name}?`)) { await api('DELETE', `/shortcuts/${s.id}`).catch(toolErr); refresh(); } } }))))
    : [el('p', { className: 'hint', textContent: 'None yet.' })]));
}
$('shortsForm').onsubmit = async e => { e.preventDefault(); try { await api('POST', '/shortcuts', { id: $('shId').value || undefined, name: $('shName').value, url: $('shUrl').value.trim(), prompt: $('shPrompt').value, ...(pendingSteps ? { steps: pendingSteps } : {}) }); pendingSteps = null; $('shortsForm').reset(); refresh(); } catch (err) { alert(err.message); } };
$('shortsForm').onreset = () => { $('shId').value = ''; pendingSteps = null; };
let pendingSteps = null;
async function distill(button, body) { // one small model call writes the reusable prompt
  const was = button.textContent; button.disabled = true; button.textContent = 'Writing…';
  try { return await api('POST', '/distill', { ...body, provider: $('provider').value, model: $('model').value }); } finally { button.disabled = false; button.textContent = was; }
}
const fillShort = d => { $('shId').value = ''; $('shName').value = d.name; $('shUrl').value = d.url; $('shPrompt').value = d.prompt; $('shPrompt').focus(); };
$('saveConvo').onclick = async () => { if (!cur().sessionId) return alert('This conversation has nothing to save yet.'); try { fillShort(await distill($('saveConvo'), { sessionId: cur().sessionId })); } catch (e) { alert(e.message); } };

let sel = 0;
const matches = () => { const m = $('task').value.match(/^\/([\w-]*)$/); return m ? shorts.filter(s => s.name.startsWith(m[1])).slice(0, 8) : []; };
function drawSlash() { const l = matches(); sel = Math.min(sel, Math.max(0, l.length - 1)); $('slash').hidden = !l.length; $('slash').replaceChildren(...l.map((s, i) => el('button', { type: 'button', className: i === sel ? 'sel' : '', textContent: `/${s.name}  ${s.prompt}`, onclick: () => pickSlash(s) }))); }
function pickSlash(s) { $('task').value = `/${s.name} `; drawSlash(); $('task').focus(); }
$('task').addEventListener('input', async () => { if ($('task').value === '/') await loadShorts(); drawSlash(); });
$('task').addEventListener('keydown', e => {
  const l = matches(); if ($('slash').hidden || !l.length || e.metaKey || e.ctrlKey) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { sel = (sel + (e.key === 'ArrowDown' ? 1 : l.length - 1)) % l.length; drawSlash(); e.preventDefault(); }
  else if (e.key === 'Enter' || e.key === 'Tab') { pickSlash(l[sel]); e.preventDefault(); } else if (e.key === 'Escape') $('slash').hidden = true;
});

// ---- record a workflow
const drawRec = r => { $('recbar').hidden = !r; if (r) $('recText').textContent = `⏺ Recording this tab: ${r.steps.length} step${r.steps.length === 1 ? '' : 's'}. Passwords and card numbers are never recorded.`; };
chrome.storage.session.get('rec').then(s => drawRec(s.rec));
chrome.storage.session.onChanged.addListener(c => { if (c.rec) drawRec(c.rec.newValue); if (c.prefill?.newValue) prefill(c.prefill.newValue); });
$('recStart').onclick = async () => { const t = await activeTab(); if (!/^https?:/.test(t?.url ?? '')) return alert('Open the web page where the workflow starts first.'); $('shorts').hidden = true; await chrome.runtime.sendMessage({ record: t.id }); };
$('recMic').onclick = () => listen($('recMic'), t => chrome.runtime.sendMessage({ step: { do: 'say', text: t } }));
$('recCancel').onclick = () => { hearing?.stop(); chrome.runtime.sendMessage({ record: 0 }); };
$('recStop').onclick = async () => {
  hearing?.stop(); const steps = await chrome.runtime.sendMessage({ record: 0 }); if (steps.length < 2) return alert('Nothing was recorded.');
  toggle('shorts'); fillShort({ name: 'my-workflow', url: steps[0].url, prompt: 'Writing the instructions…' }); pendingSteps = steps;
  try { const d = await distill($('recStart'), { steps }); fillShort(d); pendingSteps = steps; } catch (e) { $('shPrompt').value = ''; $('shPrompt').placeholder = `Describe the workflow (${e.message})`; }
};

// ---- schedules
const local = ms => new Date(ms - new Date(ms).getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
const when = ms => new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
async function drawSched() {
  let list = []; try { list = await api('GET', '/schedules'); } catch (e) { say(e.message); }
  $('schedList').replaceChildren(...(list.length ? list.map(s => el('div', { className: 'item' }, el('b', { textContent: s.title }),
    el('small', { textContent: `${s.repeat} · ${s.on === false ? 'paused' : s.next ? 'next ' + when(s.next) : 'finished'}${s.last ? ` · last ${when(s.last.at)}: ${s.last.status}` : ''}` }), el('small', { textContent: s.last?.text ?? s.task }),
    el('div', { className: 'acts' }, el('button', { textContent: 'Run now', onclick: () => api('POST', `/schedules/${s.id}/run`, {}).then(() => { adoptRuns(); drawSched(); }, e => say(e.message)) }),
      el('button', { textContent: s.on === false ? 'Resume' : 'Pause', onclick: () => api('POST', '/schedules', { id: s.id, on: s.on === false }).then(drawSched, e => say(e.message)) }),
      el('button', { textContent: 'Edit', onclick: () => { $('scId').value = s.id; $('scTitle').value = s.title; $('scTask').value = s.task; $('scUrl').value = s.url; $('scWhen').value = local(s.next ?? s.first); $('scRepeat').value = s.repeat; } }),
      el('button', { textContent: 'Delete', onclick: () => confirm(`Delete “${s.title}”?`) && api('DELETE', `/schedules/${s.id}`).then(drawSched, e => say(e.message)) }))))
    : [el('p', { className: 'hint', textContent: 'None yet.' })]));
}
$('schedForm').onsubmit = async e => {
  e.preventDefault(); const st = readSettings();
  try {
    await api('POST', '/schedules', { id: $('scId').value || undefined, title: $('scTitle').value.trim(), task: $('scTask').value, url: $('scUrl').value.trim(), first: new Date($('scWhen').value).getTime(), repeat: $('scRepeat').value, on: true,
      settings: { model: st.model, effort: st.effort, maxBudgetUsd: Number(st.budget), permission: st.permission, search: st.search, useVision: st.useVision, provider: $('provider').value, ...visionBody() } });
    $('schedForm').reset(); say(''); drawSched();
  } catch (err) { say('✗ ' + err.message); }
};
$('schedForm').onreset = () => { $('scId').value = ''; setTimeout(() => { $('scWhen').value = local(Date.now() + 3600e3); }); };
$('scFromConvo').onclick = async () => { if (!cur().sessionId) return say('This conversation has nothing to schedule yet.'); try { const d = await distill($('scFromConvo'), { sessionId: cur().sessionId }); $('scTitle').value = d.title; $('scTask').value = d.prompt; $('scUrl').value = d.url; } catch (e) { say('✗ ' + e.message); } };

// ---- drawers, settings, prefill from the right-click menu
async function refresh() { await loadShorts(); drawShorts(); }
function toggle(id) { for (const d of ['shorts', 'sched']) $(d).hidden = d !== id || !$(d).hidden; if (!$('shorts').hidden) refresh(); if (!$('sched').hidden) { drawSched(); $('scWhen').value ||= local(Date.now() + 3600e3); } }
$('shortsBtn').onclick = () => toggle('shorts'); $('schedBtn').onclick = () => toggle('sched');
const drawAllowed = async () => { let l = []; try { l = await api('GET', '/allowed'); } catch {} $('allowed').replaceChildren(l.length ? 'Always allowed: ' : '', ...l.map(h => el('button', { textContent: `${h} ×`, title: 'Ask again on this site', onclick: () => api('DELETE', `/allowed/${encodeURIComponent(h)}`).then(drawAllowed, toolErr) }))); };
const chipList = (id, label, items, path, draw) => $(id).replaceChildren(items.length ? label : '', ...items.map(([k, t]) => el('button', { textContent: `${t} ×`, title: 'Remove', onclick: () => api('DELETE', `/${path}/${encodeURIComponent(k)}`).then(draw, e => { $('siteMsg').textContent = '✗ ' + e.message; }) })));
const drawSites = async () => { try { chipList('blockedList', 'Blocked: ', (await api('GET', '/blocked')).map(h => [h, h]), 'blocked', drawSites); chipList('secretList', 'Saved logins: ', (await api('GET', '/secrets')).map(s => [s.name, `${s.name} (${s.site})`]), 'secrets', drawSites); } catch {} };
const submit = (form, f, msg) => { $(form).onsubmit = async e => { e.preventDefault(); $(msg).textContent = '…'; try { $(msg).textContent = await f() ?? ''; } catch (err) { $(msg).textContent = '✗ ' + err.message; } }; };
submit('blockForm', async () => { await api('POST', '/blocked', { site: $('blockIn').value }); $('blockForm').reset(); drawSites(); }, 'siteMsg');
submit('secretForm', async () => { await api('POST', '/secrets', { name: $('seName').value.trim(), site: $('seSite').value, value: $('seValue').value }); $('secretForm').reset(); drawSites(); }, 'siteMsg');
submit('endpointForm', async () => {
  $('epResult').textContent = 'testing… (a slow server can take a minute)';
  const r = await api('POST', '/providers', { id: editing.id, name: $('epName').value, url: $('epUrl').value, model: $('epModel').value, key: $('epKey').value || undefined, test: true });
  await loadProviders(r.id); editProvider(prov());
  return r.ok ? `✓ ${r.model} answered` : !r.model && r.models.length ? `${r.detail} in the Model box` : `✗ saved, but the test failed: ${r.detail}`;
}, 'epResult');
let sure; $('epDelete').onclick = async () => {
  if (!editing.id) return editProvider(prov() ?? null);
  if (sure !== editing.id) { sure = editing.id; $('epDelete').textContent = 'Delete it and its key?'; return; }
  sure = null; try { await api('DELETE', `/providers/${editing.id}`); await loadProviders('claude'); editProvider(null); } catch (e) { $('epResult').textContent = '✗ ' + e.message; }
};
$('gear').addEventListener('click', () => { $('shorts').hidden = $('sched').hidden = true; drawAllowed(); drawSites(); sure = null; loadProviders().then(() => { if (!editing || editing.id) editProvider(prov() ?? null); }); });
loadProviders();
function prefill(t) { chrome.storage.session.remove('prefill'); $('task').value = t; $('task').focus(); }
chrome.storage.session.get('prefill').then(s => s.prefill && prefill(s.prefill));
