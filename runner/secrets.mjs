// Logins and API keys the user saved. macOS: the login Keychain; elsewhere: a 0600 file. The agent only ever sees names and
// sites: `ttw fill r3 --secret work-login` makes the runner put the value in, and only on the site it was saved for.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

export class Secrets {
  constructor(file, service = 'take-the-wheel', mac = process.platform === 'darwin') { this.file = file; this.service = service; this.mac = mac; try { this.items = JSON.parse(readFileSync(file, 'utf8')); } catch { this.items = {}; } }
  save() { writeFileSync(this.file, JSON.stringify(this.items), { mode: 0o600 }); }
  list() { return Object.entries(this.items).filter(([n]) => !n.startsWith('_')).map(([name, { site }]) => ({ name, site })); }
  set(name, site, value) {
    if (!/^[\w.-]{1,40}$/.test(name)) throw Error('use letters, digits, dots and dashes for the name');
    if (!value || /[\r\n]/.test(value)) throw Error('the value is empty or has a line break');
    if (this.mac) { // hex over stdin: the value never appears in the process list
      const r = spawnSync('security', ['-i'], { input: `add-generic-password -U -a ${name} -s ${this.service} -X ${Buffer.from(value).toString('hex')}\n`, encoding: 'utf8' });
      if (r.status !== 0 || this.read(name) !== value) throw Error('the Keychain refused to save it');
    }
    this.items[name] = { site, ...(this.mac ? {} : { value }) }; this.save();
  }
  read(name) {
    if (!this.mac) return this.items[name]?.value;
    const r = spawnSync('security', ['find-generic-password', '-a', name, '-s', this.service, '-g'], { encoding: 'utf8' }); // -g, unlike -w, says whether it printed text or hex
    const m = r.stderr.match(/^password: (?:0x([0-9A-F]+)|"([\s\S]*)"$)/m); return r.status === 0 && m ? m[1] ? Buffer.from(m[1], 'hex').toString() : m[2] : undefined;
  }
  // For filling a page: only on the site it belongs to, so a look-alike page can't collect it.
  forHost(name, host) {
    const it = this.items[name]; if (!it || name.startsWith('_')) throw Error(`no saved login called ${name} (see \`ttw secrets\`)`);
    if (!it.site || !(host === it.site || host.endsWith('.' + it.site))) throw Error(`${name} is saved for ${it.site}, not for ${host}`);
    return this.read(name) ?? (() => { throw Error(`could not read ${name}`); })();
  }
  del(name) { if (this.mac && this.items[name]) spawnSync('security', ['delete-generic-password', '-a', name, '-s', this.service]); delete this.items[name]; this.save(); }
}
