// In-page library for engine.js. Runs in the extension's isolated world of any frame (injected on demand), so the page
// can't see or tamper with it. Elements get stable refs (r1, r2 …) that live as long as the element does.
globalThis.__ttwPage ??= (() => {
  const byId = new Map(), ids = new WeakMap(); let n = 0;
  const ref = el => { let id = ids.get(el); if (!id) { id = 'r' + ++n; ids.set(el, id); byId.set(id, new WeakRef(el)); } return id; };
  const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
  const clip = (s, k) => s.length > k ? s.slice(0, k - 1) + '…' : s;
  const OURS = 'ttw-fx, ttw-pick';

  // Composed tree: open and closed shadow roots, slotted content.
  const root = el => { try { return chrome.dom.openOrClosedShadowRoot(el); } catch { return el.shadowRoot; } };
  const kids = el => el.localName === 'slot' && el.assignedNodes().length ? el.assignedNodes() : [...(root(el) ?? el).childNodes];
  function* walk(el) { yield el; for (const k of kids(el)) if (k.nodeType === 1) yield* walk(k); }
  const parent = el => el.assignedSlot ?? el.parentElement ?? el.getRootNode()?.host ?? null;
  const contains = (a, b) => { for (let e = b; e; e = parent(e)) if (e === a) return true; return false; };

  // `display: contents` elements have no box, so checkVisibility() calls them hidden although their children show.
  const boxless = el => getComputedStyle(el).display === 'contents';
  const gone = el => !el.checkVisibility() && !boxless(el); // nothing in here can be visible (visibility:hidden can be undone by a child, so it doesn't count)
  const shown = el => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1 && el.checkVisibility({ visibilityProperty: true }); };
  const ROLE = { a: 'link', button: 'button', select: 'combobox', textarea: 'textbox', img: 'image', summary: 'button', nav: 'navigation', main: 'main', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading', li: 'listitem', tr: 'row', td: 'cell', th: 'columnheader', iframe: 'iframe', dialog: 'dialog', video: 'video', audio: 'audio', canvas: 'canvas', option: 'option' };
  const INPUT = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', image: 'button', range: 'slider', file: 'file input', search: 'searchbox', number: 'spinbutton' };
  const role = el => clean(el.getAttribute('role')).split(' ')[0] || (el.localName === 'input' ? INPUT[el.type] ?? 'textbox' : el.isContentEditable && !el.parentElement?.isContentEditable ? 'textbox' : ROLE[el.localName] ?? '');
  const editable = el => el.isContentEditable || el.localName === 'textarea' || el.localName === 'input' && !/^(checkbox|radio|button|submit|reset|image|file|range|color)$/.test(el.type);
  const secret = el => el.type === 'password' || /cc-|one-time-code|password/.test(el.autocomplete || '');
  function name(el) {
    const by = clean((el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(i => el.getRootNode().getElementById?.(i)?.textContent).join(' '));
    return by || clean(el.getAttribute('aria-label')) || clean([...(el.labels ?? [])].map(l => l.innerText).join(' '))
      || (el.localName === 'input' && /^(button|submit|reset)$/.test(el.type) ? clean(el.value) : '')
      || (editable(el) || el.localName === 'select' ? '' : clean(el.innerText || (root(el)?.textContent ?? '')))
      || clean(el.alt || el.getAttribute('placeholder') || el.title || el.querySelector?.('img[alt], svg title')?.alt || el.querySelector?.('svg title')?.textContent || el.name || '');
  }
  const ACT = new Set(['link', 'button', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'slider', 'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'option', 'treeitem', 'file input', 'listbox', 'gridcell']);
  const interactive = el => ACT.has(role(el)) || el.hasAttribute('onclick') || el.tabIndex >= 0 && el.hasAttribute('tabindex')
    || getComputedStyle(el).cursor === 'pointer' && !(parent(el) && getComputedStyle(parent(el)).cursor === 'pointer');

  function describe(el) {
    const bits = [role(el) || 'clickable', JSON.stringify(clip(name(el), 120)), `[${ref(el)}]`];
    if (el.checked || el.getAttribute('aria-checked') === 'true') bits.push('checked');
    if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true') bits.push('selected');
    if (el.getAttribute('aria-expanded')) bits.push(el.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'collapsed');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') bits.push('disabled');
    if (editable(el) || el.localName === 'select') bits.push('= ' + JSON.stringify(secret(el) ? (el.value ? '(hidden)' : '') : clip(clean(el.localName === 'select' ? el.selectedOptions[0]?.text : el.value ?? el.innerText), 100)));
    if (el.localName === 'select') bits.push('options: ' + clip([...el.options].map(o => clean(o.text)).join(' | '), 300));
    if (el.localName === 'a' && el.href) bits.push(clip(el.href.startsWith(location.origin + '/') ? el.href.slice(location.origin.length) : el.href, 150));
    return bits.join(' ');
  }

  // Page outline: what can be acted on, plus headings and text in between (unless only=interactive).
  function tree({ only, from, all } = {}) {
    const out = [], start = from ? get(from) : document.body ?? document.documentElement;
    let text = '';
    const flush = () => { if (clean(text) && !only) out.push(clip(clean(text), 400)); text = ''; };
    (function go(el, inside) {
      if (el.matches(OURS) || /^(script|style|noscript|template|head)$/.test(el.localName)) return;
      const vis = all || shown(el), showsText = all || boxless(el) || el.checkVisibility({ visibilityProperty: true });
      if (!all && gone(el) && el.localName !== 'input') return;
      const r = role(el), act = (vis || el.type === 'file' || /^(checkbox|radio)$/.test(el.type) && [...(el.labels ?? [])].some(shown)) && interactive(el);
      if (act || r === 'heading' || r === 'iframe' || r === 'canvas' && vis || r === 'image' && vis && el.getBoundingClientRect().width > 60) {
        flush();
        if (!only || act) out.push((r === 'heading' ? '# ' + clip(name(el), 200) : r === 'iframe' ? `iframe [${ref(el)}] ${clip(el.src, 100)}` : describe(el)));
        if (r === 'heading' && !act) { for (const k of kids(el)) if (k.nodeType === 1) for (const x of walk(k)) if (interactive(x)) out.push(describe(x)); return; }
        if (act && /^(link|button|option|combobox|textbox|tab|menuitem)$/.test(r)) { // name already covers its text; only nested controls add anything
          for (const k of kids(el)) if (k.nodeType === 1 && el.localName !== 'select') for (const x of walk(k)) if (ACT.has(role(x)) && shown(x)) out.push('  ' + describe(x));
          return;
        }
        inside = act;
      }
      for (const k of kids(el)) {
        if (k.nodeType === 3) { if (!inside && showsText) text += k.data; } else if (k.nodeType === 1) go(k, inside);
      }
      if (!/^(inline|contents)/.test(getComputedStyle(el).display)) flush(); else text += ' ';
    })(start, false);
    flush();
    return out.join('\n');
  }

  // Readable text as light markdown, links included; the main article when there is one.
  function text({ from } = {}) {
    const start = from ? get(from) : [...document.querySelectorAll('article, main, [role=main]')].sort((a, b) => b.innerText.length - a.innerText.length).find(e => e.innerText.length > 400) ?? document.body;
    let out = '';
    (function go(el) {
      if (el.matches(OURS) || /^(script|style|noscript|template|svg|select)$/.test(el.localName) || gone(el)) return;
      const seen = getComputedStyle(el).visibility === 'visible';
      const d = getComputedStyle(el).display, block = !/^(inline|contents)/.test(d), h = el.localName.match(/^h([1-6])$/);
      if (block) out += /^(td|th)$/.test(el.localName) ? ' | ' : '\n';
      if (h) out += '#'.repeat(+h[1]) + ' ';
      if (el.localName === 'li') out += '- ';
      if (el.localName === 'a' && el.href.startsWith('http')) { const t = clean(el.innerText); if (t) out += ` [${t}](${el.href}) `; return; }
      if (el.localName === 'img' && el.alt) out += ` (image: ${clean(el.alt)}) `;
      for (const k of kids(el)) { if (k.nodeType === 3) { if (seen) out += /^pre/.test(getComputedStyle(el).whiteSpace) ? k.data : k.data.replace(/\s+/g, ' '); } else if (k.nodeType === 1) go(k); }
      if (block && !/^(td|th)$/.test(el.localName)) out += '\n';
    })(start);
    return out.replace(/[ \t]+/g, ' ').replace(/\) (?=[.,;:!?)])/g, ')').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // Finds elements from words like "search box" or "add to cart button". ponytail: word overlap, no model; the agent can read `ttw state` when it misses.
  const SYN = { box: 'textbox searchbox', field: 'textbox', input: 'textbox', bar: 'searchbox', dropdown: 'combobox', menu: 'combobox menuitem button', toggle: 'switch checkbox', upload: 'file input', attach: 'file input', login: 'log in sign in', signin: 'log in sign in', basket: 'cart', picture: 'image', icon: 'button image' };
  function find({ query, limit = 20 }) {
    const words = s => clean(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean), q = words(query).filter(w => !/^(the|a|an|of|for|to|in|on)$/.test(w)), hits = [];
    for (const el of walk(document.documentElement)) {
      if (el.matches(OURS)) continue;
      const act = interactive(el); if (!act && !/^(heading|image|listitem|cell|row)$/.test(role(el))) continue;
      if (!shown(el) && el.type !== 'file') continue;
      const nm = name(el).toLowerCase(), hay = new Set(words([role(el), nm.slice(0, 300), el.id, el.name, el.className?.baseVal ?? el.className, el.getAttribute('data-testid'), el.type, el.getAttribute('placeholder')].join(' ').replace(/([a-z])([A-Z])/g, '$1 $2')));
      let s = 0;
      for (const w of q) { if (hay.has(w)) s += 2; else if ((SYN[w] ?? '').split(' ').some(x => x && hay.has(x))) s += 1.5; else if (w.length > 2 && [...hay].some(x => x.startsWith(w) || x.length > 2 && w.startsWith(x))) s += 1; }
      if (!s) continue;
      if (nm === clean(query).toLowerCase()) s += 5; else if (nm.includes(clean(query).toLowerCase())) s += 2;
      hits.push([s + (act ? 1 : 0) - Math.min(nm.length, 400) / 400, el]);
    }
    const best = Math.max(0, ...hits.map(h => h[0]));
    return hits.filter(h => h[0] >= best / 2).sort((a, b) => b[0] - a[0]).slice(0, limit).map(([s, el]) => ({ s, line: describe(el) }));
  }

  function css(el) {
    const esc = CSS.escape, one = s => { try { return el.getRootNode().querySelectorAll(s).length === 1; } catch { return false; } };
    for (const a of ['data-testid', 'data-test', 'name', 'aria-label']) { const v = el.getAttribute(a), s = v && `${el.localName}[${a}=${JSON.stringify(v)}]`; if (s && one(s)) return s; }
    if (el.id && one('#' + esc(el.id))) return '#' + esc(el.id);
    const parts = [];
    for (let e = el; e?.parentElement && e !== document.body; e = e.parentElement) {
      if (e !== el && e.id && one('#' + esc(e.id))) { parts.unshift('#' + esc(e.id)); return parts.join(' > '); }
      const same = [...e.parentElement.children].filter(x => x.localName === e.localName);
      parts.unshift(e.localName + (same.length > 1 ? `:nth-of-type(${same.indexOf(e) + 1})` : ''));
    }
    return ['body', ...parts].join(' > ');
  }
  const deep = sel => { const hit = document.querySelector(sel); if (hit) return hit; for (const el of walk(document.documentElement)) { const r = root(el), h = r?.querySelector(sel); if (h) return h; } return null; };
  // target: a ref, a CSS selector, or {css, role, name} from a recording (the name wins when the selector now hits something else).
  function get(t) {
    if (t && typeof t === 'object') {
      let el = null; try { el = deep(t.css); } catch {}
      if (el && (!t.name || name(el) === t.name)) return el;
      const same = [...walk(document.documentElement)].filter(e => role(e) === t.role && name(e) === t.name && shown(e));
      if (same.length === 1) return same[0];
      if (el && t.role === role(el) && !same.length && editable(el)) return el;
      throw Error(`can't find ${t.role || 'element'} "${t.name}" on this page${same.length > 1 ? ` (${same.length} match)` : ''}`);
    }
    if (/^r\d+$/.test(t)) { const el = byId.get(t)?.deref(); if (!el?.isConnected) throw Error(`${t} is gone (the page changed): run \`ttw state\` or \`ttw find\` again`); return el; }
    let el; try { el = deep(t); } catch { throw Error(`not a ref or a CSS selector: ${t}`); }
    if (!el) throw Error(`nothing matches ${t}`);
    return el;
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const wrap = f => async (...a) => { try { return { ok: await f(...a) }; } catch (e) { return { err: e.message }; } };
  const topAt = (x, y) => { let e = document.elementFromPoint(x, y); for (let r; e && (r = root(e)) && (r = r.elementFromPoint?.(x, y)) && r !== e;) e = r; return e; };
  // Where to click for this element, in this frame's viewport, and whether something else is in the way.
  async function locate(t) {
    let el = get(t); const what = clip(`${role(el) || el.localName} "${name(el)}"`, 100);
    const target = el;
    if (!shown(el) && /^(checkbox|radio|file)$/.test(el.type)) el = [...(el.labels ?? [])].find(shown) ?? el;
    if (!shown(el)) return { what, hidden: true, ref: ref(target) };
    let r = el.getBoundingClientRect();
    if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); await sleep(60); }
    let last; for (let i = 0; i < 10; i++) { r = el.getBoundingClientRect(); const k = [r.x, r.y, r.width].join(); if (k === last) break; last = k; await sleep(50); } // wait out animations
    r = [...el.getClientRects()].find(q => q.width > 1 && q.height > 1) ?? r; // a wrapped link's box centre can miss its text
    const tries = [[.5, .5], [.2, .5], [.8, .5], [.5, .2], [.5, .8]].map(([a, b]) => [r.x + r.width * a, r.y + r.height * b]).filter(([x, y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight);
    let over = null;
    for (const [x, y] of tries) {
      const h = topAt(x, y);
      if (h && (contains(el, h) || contains(h, el) && h.contains(el) && !interactive(h) || h.closest?.('label')?.control === target)) return { what, x, y, ref: ref(target), w: r.width, h: r.height };
      over ??= h;
    }
    const [x, y] = tries[0] ?? [r.x + r.width / 2, r.y + r.height / 2];
    return { what, x, y, ref: ref(target), covered: over ? clip(`${over.localName}${over.id ? '#' + over.id : ''} "${clean(over.innerText)}"`, 100) : 'the edge of the page' };
  }
  const fire = (el, ...types) => types.forEach(t => el.dispatchEvent(new Event(t, { bubbles: true, composed: true })));
  function fill(t, value) {
    const el = get(t);
    if (el.localName === 'select') return select(t, value);
    if (!editable(el) && !/^(range|color)$/.test(el.type)) { const inner = [...walk(el)].find(editable); if (!inner) throw Error(`${role(el) || el.localName} is not a text field`); return fill(ref(inner), value); }
    if (el.disabled || el.readOnly) throw Error('the field is disabled or read-only');
    el.focus();
    if (el.isContentEditable) { const s = getSelection(); s.selectAllChildren(el); return { rich: true }; } // engine.js types over the selection
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
    fire(el, 'input', 'change');
    if (el.value !== value && el.value.replace(/\D/g, '') !== value.replace(/\D/g, '')) throw Error(secret(el) ? 'the field did not take the value' : `the field now holds "${clip(el.value, 80)}" instead`);
    return { value: secret(el) ? '(hidden)' : el.value };
  }
  function select(t, value) {
    const el = get(t); if (el.localName !== 'select') throw Error('not a native dropdown: click it, then click the option');
    const v = clean(value).toLowerCase(), os = [...el.options], o = os.find(o => clean(o.text).toLowerCase() === v || o.value.toLowerCase() === v) ?? os.find(o => clean(o.text).toLowerCase().includes(v));
    if (!o) throw Error(`no option "${value}". Options: ${clip(os.map(o => clean(o.text)).join(' | '), 400)}`);
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex').set.call(el, o.index); fire(el, 'input', 'change');
    return { value: clean(o.text) };
  }
  const state = t => { const el = get(t), i = el.matches('input') ? el : el.querySelector?.('input[type=checkbox],input[type=radio]') ?? el.control ?? el; return { on: i.checked ?? ['aria-checked', 'aria-pressed', 'aria-selected'].some(a => i.getAttribute(a) === 'true') }; };
  const jsClick = t => { get(t).click(); return true; };
  // Files arrive as base64 and become real File objects, so this works in any frame and for drop zones too.
  function files(t, list, at) {
    const dt = new DataTransfer();
    for (const f of list) dt.items.add(new File([Uint8Array.from(atob(f.data), c => c.charCodeAt(0))], f.name, { type: f.type }));
    let el = at ? topAt(at.x, at.y) : get(t);
    const input = el.type === 'file' ? el : el.control?.type === 'file' ? el.control : at ? null : [...walk(el)].find(e => e.type === 'file');
    if (input) { if (!input.multiple && list.length > 1) throw Error('this input takes one file'); input.files = dt.files; fire(input, 'input', 'change'); return { how: 'attached', to: name(input) }; }
    for (const type of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: at?.x, clientY: at?.y }));
    return { how: 'dropped', to: role(el) || el.localName };
  }
  const focused = () => { let e = document.activeElement; for (let r; e && (r = root(e)?.activeElement);) e = r; return { editable: !!e && (editable(e) || e.localName === 'iframe'), what: e ? clip(`${role(e) || e.localName} "${editable(e) ? clean(e.getAttribute('aria-label') || e.placeholder || e.name) : ''}"`, 80) : '' }; };
  const has = ({ text: s, selector }) => selector ? !!deep(selector) : (document.body?.innerText ?? '').toLowerCase().includes(s.toLowerCase()) || [...walk(document.documentElement)].some(e => root(e)?.textContent?.toLowerCase().includes(s.toLowerCase()));
  const scroll = (t, dx, dy) => { let el = t ? get(t) : document.scrollingElement; if (t && !dx && !dy) { el.scrollIntoView({ block: 'center', behavior: 'instant' }); return true; } const b = [el.scrollLeft, el.scrollTop].join(); el.scrollBy({ left: dx, top: dy, behavior: 'instant' }); return b !== [el.scrollLeft, el.scrollTop].join(); };
  // Scrolls the innermost scrollable box under a point; for tabs where the wheel event itself didn't move anything.
  const pane = (x, y, dx, dy) => { for (let e = topAt(x, y); e; e = parent(e)) { const b = e.scrollTop + e.scrollLeft; if (/auto|scroll/.test(getComputedStyle(e).overflow + getComputedStyle(e).overflowY) || e === document.scrollingElement) { if (!dx && !dy) return e.scrollTop + e.scrollLeft; e.scrollBy({ left: dx, top: dy, behavior: 'instant' }); if (e.scrollTop + e.scrollLeft !== b) return e.scrollTop + e.scrollLeft; } } return null; };
  const view = () => ({ x: Math.round(scrollX), y: Math.round(scrollY), w: innerWidth, h: innerHeight, max: Math.max(0, (document.scrollingElement?.scrollHeight ?? 0) - innerHeight) });

  // A child frame can't know where it sits in its parent, so it posts a token up and the parent finds the matching iframe.
  const probe = token => { window.parent.postMessage({ __ttw: token }, '*'); return true; };
  const awaitProbe = (token, x, y) => new Promise((res, rej) => {
    const t = setTimeout(() => { removeEventListener('message', on); rej(Error('could not place the frame on the page')); }, 3000);
    const on = async e => {
      if (e.data?.__ttw !== token) return; e.stopImmediatePropagation(); clearTimeout(t); removeEventListener('message', on, true);
      const f = [...walk(document.documentElement)].find(i => /^i?frame$/.test(i.localName) && i.contentWindow === e.source); if (!f) return rej(Error('frame not found'));
      const pos = () => { const r = f.getBoundingClientRect(), s = getComputedStyle(f), k = f.offsetWidth ? r.width / f.offsetWidth : 1; return { x: r.x + (f.clientLeft + parseFloat(s.paddingLeft) + x) * k, y: r.y + (f.clientTop + parseFloat(s.paddingTop) + y) * k }; };
      let p = pos(); if (p.x < 0 || p.y < 0 || p.x >= innerWidth || p.y >= innerHeight) { scrollBy({ left: p.x - innerWidth / 2, top: p.y - innerHeight / 2, behavior: 'instant' }); await sleep(60); p = pos(); }
      res(p);
    };
    addEventListener('message', on, true);
  });
  const api = { tree, text, find, locate, fill, select, state, jsClick, files, focused, has, scroll, pane, view, probe, awaitProbe };
  return { ...Object.fromEntries(Object.entries(api).map(([k, f]) => [k, wrap(f)])), raw: { css, role, name, interactive, secret, editable, parent, topAt, describe, clean } };
})();
