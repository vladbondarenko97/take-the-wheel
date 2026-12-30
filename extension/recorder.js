// Records what the user does in this frame while a workflow is being recorded. Passwords, one-time codes and card fields are never captured.
(() => {
  if (globalThis.__ttwRec) return; globalThis.__ttwRec = true;
  const P = globalThis.__ttwPage.raw, ac = new AbortController(), o = { capture: true, signal: ac.signal };
  const send = step => { try { chrome.runtime.sendMessage({ step }); } catch { ac.abort(); } };
  const who = el => ({ css: P.css(el), role: P.role(el), name: P.name(el).slice(0, 200) });
  const target = e => { let el = e.composedPath()[0]; if (el.nodeType !== 1) el = el.parentElement; for (let x = el; x; x = P.parent(x)) if (P.interactive(x)) return x; return el; };
  addEventListener('click', e => {
    if (!e.isTrusted) return; const el = target(e);
    if (P.editable(el) || el.localName === 'select' || /^(checkbox|radio|file)$/.test(el.type) || el.localName === 'label' && el.control) return; // their change event says more
    send({ do: 'click', ...who(el) });
  }, o);
  addEventListener('change', e => {
    if (!e.isTrusted) return; const el = e.composedPath()[0];
    if (P.secret(el)) return send({ do: 'user', name: `types their ${P.name(el) || 'secret'}` });
    if (el.type === 'file') return send({ do: 'user', name: `picks a file for ${P.name(el)}` });
    if (el.localName === 'select') return send({ do: 'select', ...who(el), text: P.clean(el.selectedOptions[0]?.text) });
    if (/^(checkbox|radio)$/.test(el.type)) return send({ do: el.checked ? 'check' : 'uncheck', ...who(el) });
    if (P.editable(el)) send({ do: 'fill', ...who(el), text: el.value });
  }, o);
  addEventListener('focusout', e => { const el = e.composedPath()[0]; if (el.isContentEditable && P.clean(el.innerText)) send({ do: 'fill', ...who(el), text: el.innerText.trim() }); }, o);
  addEventListener('keydown', e => {
    if (!e.isTrusted || e.key !== 'Enter' || e.isComposing) return; const el = e.composedPath()[0];
    if (!P.editable(el) || el.localName === 'textarea' || P.secret(el)) return;
    send({ do: 'fill', ...who(el), text: el.value ?? el.innerText.trim() }); send({ do: 'key', keys: ['enter'], css: P.css(el), role: P.role(el), name: P.name(el).slice(0, 200) });
  }, o);
  chrome.runtime.onMessage.addListener(m => { if (m?.rec === 'off') { ac.abort(); globalThis.__ttwRec = false; } });
})();
