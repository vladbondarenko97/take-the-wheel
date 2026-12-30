// Animated GIF encoder (no deps). frames: [{ data: RGBA Uint8ClampedArray, delay: ms }], all w×h. One shared 255-colour palette.
globalThis.encodeGif = (frames, w, h) => {
  const hist = new Map(), key = (d, i) => (d[i] >> 3) << 10 | (d[i + 1] >> 3) << 5 | d[i + 2] >> 3;
  for (const f of frames) for (let i = 0; i < f.data.length; i += 16) { const k = key(f.data, i); hist.set(k, (hist.get(k) ?? 0) + 1); }
  const pal = [...hist].sort((a, b) => b[1] - a[1]).slice(0, 255).map(([k]) => [k >> 10, k >> 5 & 31, k & 31].map(v => v << 3 | v >> 2)); // ponytail: most-used colours, not median cut; photos band a little
  while (pal.length < 256) pal.push([0, 0, 0]);
  const near = new Map(), idx = (d, i) => {
    const k = key(d, i); let b = near.get(k); if (b !== undefined) return b;
    let best = 1e9; for (let p = 0; p < 256; p++) { const c = pal[p], e = (c[0] - d[i]) ** 2 + (c[1] - d[i + 1]) ** 2 + (c[2] - d[i + 2]) ** 2; if (e < best) { best = e; b = p; } }
    near.set(k, b); return b;
  };
  const out = [], u16 = v => out.push(v & 255, v >> 8), str = s => { for (const c of s) out.push(c.charCodeAt(0)); };
  str('GIF89a'); u16(w); u16(h); out.push(0xf7, 0, 0); for (const c of pal) out.push(...c);
  out.push(0x21, 0xff, 11); str('NETSCAPE2.0'); out.push(3, 1, 0, 0, 0);
  for (const f of frames) {
    out.push(0x21, 0xf9, 4, 0); u16(Math.round(f.delay / 10)); out.push(0, 0, 0x2c); u16(0); u16(0); u16(w); u16(h); out.push(0, 8);
    let acc = 0, bits = 0, size = 9, next = 258, dict = new Map(), block = [];
    const emit = c => { acc |= c << bits; bits += size; while (bits >= 8) { block.push(acc & 255); acc >>= 8; bits -= 8; if (block.length === 255) { out.push(255); for (const b of block) out.push(b); block = []; } } };
    emit(256);
    let cur = idx(f.data, 0);
    for (let i = 4; i < f.data.length; i += 4) {
      const p = idx(f.data, i), k = cur << 8 | p, code = dict.get(k);
      if (code !== undefined) { cur = code; continue; }
      emit(cur);
      if (next < 4096) { dict.set(k, next); if (next === 1 << size && size < 12) size++; next++; } else { emit(256); dict = new Map(); next = 258; size = 9; }
      cur = p;
    }
    emit(cur); emit(257); if (bits) block.push(acc & 255);
    if (block.length) { out.push(block.length); for (const b of block) out.push(b); }
    out.push(0);
  }
  out.push(0x3b);
  return Uint8Array.from(out);
};
