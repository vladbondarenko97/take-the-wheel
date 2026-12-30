// Lets the user point at something for the agent: click an element, or drag a box. The last expression is what executeScript returns.
new Promise(done => {
  const P = globalThis.__ttwPage.raw, host = document.createElement('ttw-pick'); host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;cursor:crosshair';
  const box = document.createElement('div'); box.style.cssText = 'position:fixed;border:2px solid #7b5cff;background:#7b5cff22;border-radius:4px;pointer-events:none';
  const tip = document.createElement('div'); tip.textContent = 'Click an element or drag a box · Esc to cancel'; tip.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);background:#111d;color:#fff;font:600 13px system-ui;padding:8px 14px;border-radius:99px;pointer-events:none';
  host.attachShadow({ mode: 'closed' }).append(box, tip); document.documentElement.append(host);
  let start = null, el = null, r = null;
  const draw = q => { r = q; Object.assign(box.style, { left: q.x + 'px', top: q.y + 'px', width: q.width + 'px', height: q.height + 'px' }); };
  const under = e => { host.style.pointerEvents = 'none'; const x = P.topAt(e.clientX, e.clientY); host.style.pointerEvents = ''; return x; };
  const finish = v => { removeEventListener('keydown', esc, true); host.remove(); setTimeout(() => done(v), 60); }; // let the overlay leave the screen before the screenshot
  const esc = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); finish(null); } };
  addEventListener('keydown', esc, true); window.focus();
  host.onpointerdown = e => { start = [e.clientX, e.clientY]; e.preventDefault(); };
  host.onpointermove = e => {
    if (start && Math.hypot(e.clientX - start[0], e.clientY - start[1]) > 6) { el = null; draw({ x: Math.min(e.clientX, start[0]), y: Math.min(e.clientY, start[1]), width: Math.abs(e.clientX - start[0]), height: Math.abs(e.clientY - start[1]) }); }
    else if (!start) { el = under(e); if (el) draw(el.getBoundingClientRect()); }
  };
  host.onpointerup = e => {
    if (!start) return; el ??= Math.hypot(e.clientX - start[0], e.clientY - start[1]) <= 6 ? under(e) : null;
    if (el) draw(el.getBoundingClientRect());
    const rect = r && { x: r.x, y: r.y, w: r.width, h: r.height };
    finish({ rect, dpr: devicePixelRatio, url: location.href, ...(el ? { css: P.css(el), role: P.role(el) || el.localName, text: P.clean(el.innerText || el.value).slice(0, 600) } : {}) });
  };
});
