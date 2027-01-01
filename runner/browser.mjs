// The runner's side of the browser bridge: queues commands for the extension's engine (which long-polls GET /bridge),
// and holds the policy the agent can't argue with: blocked sites, per-site approval, plan approval, upload folders.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, sep } from 'node:path';

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.md': 'text/markdown', '.html': 'text/html', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
export const ACTS = new Set(['click', 'rclick', 'mclick', 'dblclick', 'tripleclick', 'hold', 'hover', 'drag', 'type', 'key', 'fill', 'select', 'check', 'uncheck', 'upload', 'eval', 'dialog', 'calltool']);
const NAV = new Set(['open', 'tabnew']);

export class Bridge {
  constructor() { this.waiting = new Map(); this.queue = []; this.pending = new Map(); this.last = 0; this.seen = new Map(); }
  // The extension always has a poll open, except for a moment between two. Closing Chrome's last window on a Mac stops the
  // extension while Chrome lives on, so a poll that dropped has to count as gone soon, not when it would have timed out.
  get connected() { return this.waiting.size > 0 || Date.now() - this.last < 5000; }
  async ready(open, ms = 45000) { // waits for a live poll; if there is none, has `open` bring Chrome back
    const until = async t => { for (const end = Date.now() + t; !this.waiting.size && Date.now() < end;) await new Promise(r => setTimeout(r, 100)); return this.waiting.size > 0; };
    return await until(3000) || (await open?.(), until(open ? ms : 0));
  }
  touch(client) { this.last = Date.now(); this.seen.set(client, this.last); }
  // GET /bridge?client=…: hands over the next command for that browser, or 204 after 20 s.
  poll(client, res) {
    this.touch(client); this.client = client;
    const i = this.queue.findIndex(c => !c.client || c.client === client || !this.fresh(c.client));
    if (i >= 0) return this.hand(res, this.queue.splice(i, 1)[0], client);
    this.waiting.get(client)?.done();
    const t = setTimeout(() => w.done(), 20000), w = { res, done: () => { clearTimeout(t); this.touch(client); if (this.waiting.get(client) === w) this.waiting.delete(client); if (!res.writableEnded) { res.writeHead(204); res.end(); } } };
    this.waiting.set(client, w); res.on('close', () => { clearTimeout(t); if (this.waiting.get(client) === w) this.waiting.delete(client); });
    w.t = t;
  }
  fresh(client) { return this.waiting.has(client) || Date.now() - (this.seen.get(client) ?? 0) < 5000; }
  hand(res, cmd, client) { this.touch(client); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(cmd)); }
  send(cmd, { client, timeout = 60000 } = {}) {
    if (!this.connected) return Promise.reject(Error('the Take the Wheel extension is not connected. Open Chrome; if it is open, reload the extension in chrome://extensions and check the token in its panel.'));
    if (client && !this.fresh(client)) client = undefined; // that service worker is gone; its replacement has a new id
    const c = { id: randomUUID(), client: client ?? this.client, ...cmd };
    const p = new Promise((ok, no) => {
      const t = setTimeout(() => { this.pending.delete(c.id); this.queue = this.queue.filter(q => q !== c); no(Error('the browser did not answer in time')); }, timeout);
      this.pending.set(c.id, { ok, no, t });
    });
    const w = this.waiting.get(c.client);
    if (w) { this.waiting.delete(c.client); clearTimeout(w.t); this.hand(w.res, c, c.client); } else this.queue.push(c);
    return p;
  }
  reply({ id, result, error, code, host }) { // POST /bridge
    const p = this.pending.get(id); if (!p) return; this.pending.delete(id); clearTimeout(p.t);
    error ? p.no(Object.assign(Error(error), { code, host })) : p.ok(result);
  }
}

// A list of sites the user keeps: "Always allow" (permission mode "ask"), and sites to stay off (empty unless they add some).
export class Allowed {
  constructor(file) { // only a missing file is an empty list: a damaged one must not quietly mean "nothing is blocked"
    this.file = file; try { this.list = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw Error(`${file} can't be read (${e.message}). Fix or delete it.`); this.list = []; }
    if (!Array.isArray(this.list)) throw Error(`${file} should hold a list of sites. Fix or delete it.`);
  }
  add(h) { if (!this.list.includes(h)) { this.list.push(h); this.save(); } }
  remove(h) { this.list = this.list.filter(x => x !== h); this.save(); }
  save() { writeFileSync(this.file + '.tmp', JSON.stringify(this.list)); renameSync(this.file + '.tmp', this.file); console.error(`${new Date().toISOString()} ${basename(this.file)}: ${this.list.join(', ') || '(empty)'}`); } // the log shows when a list changed
}

// Local files may only reach a page from these folders (what the user attached, screenshots, GIFs, this run's downloads).
export function loadFiles(paths, dirs) {
  const roots = dirs.map(d => { try { return realpathSync(d) + sep; } catch { return null; } }).filter(Boolean);
  let total = 0;
  return paths.map(p => {
    let real; try { real = realpathSync(p); } catch { throw Error(`no such file: ${p}`); }
    if (!roots.some(r => real.startsWith(r))) throw Error(`only files the user attached (or this run made) can be uploaded, not ${p}`);
    if ((total += statSync(real).size) > 25e6) throw Error('uploads are limited to 25 MB at a time');
    return { name: basename(real).replace(/^[0-9a-f]{6}-/, ''), type: MIME[extname(real).toLowerCase()] ?? 'application/octet-stream', data: readFileSync(real).toString('base64') };
  });
}

export const siteOf = h => h.replace(/^www\./, '');

// Runs one command for a run under its permission mode. run: { id, mode: 'auto'|'ask'|'plan', sites:Set, planned, client, ask }.
//   full  acts anywhere, no confirmations (the agent is told not to ask either)
//   auto  acts anywhere; the agent asks before consequential steps the task didn't call for
//   ask   the first action on each new site waits for the user's OK
//   plan  nothing can act or navigate until the user approved a plan; then only its sites, others are asked about
export async function perform(run, op, args, { bridge, deny, allowed, dirs, secrets }) {
  if (run.mode === 'plan' && !run.planned && (ACTS.has(op) || NAV.has(op))) throw Error('this run needs an approved plan first: `ttw plan "<what you will do, step by step>" --sites example.com,other.com`');
  if (args?.secret) { // the value goes from the Keychain to the page; the agent never sees it, and the engine re-checks the site as it fills
    const { url } = await bridge.send({ run: run.id, op: 'where', args: { tab: args.tab }, policy: { deny: [] } }, { client: run.client }), host = new URL(url).hostname;
    args = { ...args, text: secrets.forHost(args.secret, host), secret: true, onHost: host };
  }
  if (op === 'upload') args = { ...args, files: loadFiles(args.files ?? [], dirs) };
  if (op === 'open' || op === 'tabnew') if (args.url && !/^https?:\/\//i.test(args.url)) throw Error(`only http(s) URLs can be opened, got "${args.url}"`);
  for (;;) {
    const hosts = ['auto', 'full'].includes(run.mode) ? null : [...run.sites, ...allowed.list];
    // tabnew navigates as part of one command, so its URL is checked here rather than in the page's tab
    const host = op === 'tabnew' && args.url && new URL(args.url).hostname;
    const ok = !host || !hosts || run.mode !== 'plan' || hosts.some(d => host === d || host.endsWith('.' + d));
    try {
      if (!ok) throw Object.assign(Error(), { code: 'site', host });
      return await bridge.send({ run: run.id, op, args, policy: { deny, hosts, nav: run.mode === 'plan' } }, { client: run.client, timeout: Math.max(60000, (args.timeout ?? 0) + 15000) });
    } catch (e) {
      if (e.code !== 'site') throw e;
      const site = siteOf(e.host), a = await run.ask({ text: `Allow actions on ${site}?`, options: ['Allow for this run', 'Always allow', 'Don’t allow'] });
      if (a === 'Always allow') allowed.add(site); else if (a === 'Allow for this run') run.sites.add(site);
      else throw Error(`the user did not allow actions on ${site}. Don't retry; continue without it or stop.`);
    }
  }
}
