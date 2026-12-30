// Saved prompts ("shortcuts", some with recorded steps) and scheduled tasks. Plain JSON files; the date math is pure so it can be tested.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export class Store { // a list of { id, … } in one JSON file
  constructor(file) { this.file = file; try { this.list = JSON.parse(readFileSync(file, 'utf8')); } catch { this.list = []; } }
  save() { writeFileSync(this.file + '.tmp', JSON.stringify(this.list, null, 1)); renameSync(this.file + '.tmp', this.file); }
  put(x) { x = { ...x, id: x.id ?? randomUUID() }; const i = this.list.findIndex(y => y.id === x.id); if (i < 0) this.list.push(x); else x = this.list[i] = { ...this.list[i], ...x }; this.save(); return x; }
  del(id) { this.list = this.list.filter(x => x.id !== id); this.save(); }
}

export const REPEATS = ['once', 'hourly', 'daily', 'weekdays', 'weekly', 'monthly', 'annually'];
// First time after `now` for a task first due at `first` (ms). Local calendar time, so 9:00 stays 9:00 across DST; null = never again.
export function nextRun(first, repeat, now) {
  if (first > now) return repeat === 'weekdays' ? skipWeekend(new Date(first)).getTime() : first;
  if (repeat === 'once' || !REPEATS.includes(repeat)) return null;
  const f = new Date(first), at = n => {
    const d = new Date(f);
    if (repeat === 'hourly') return first + n * 3600e3;
    if (repeat === 'daily' || repeat === 'weekdays') d.setDate(f.getDate() + n);
    if (repeat === 'weekly') d.setDate(f.getDate() + 7 * n);
    if (repeat === 'monthly' || repeat === 'annually') { const m = f.getMonth() + n * (repeat === 'monthly' ? 1 : 12); d.setDate(1); d.setMonth(m); d.setDate(Math.min(f.getDate(), new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); } // the 31st becomes the 30th or 28th
    return d.getTime();
  };
  const step = { hourly: 3600e3, daily: 86400e3, weekdays: 86400e3, weekly: 7 * 86400e3, monthly: 31 * 86400e3, annually: 366 * 86400e3 }[repeat];
  for (let n = Math.max(1, Math.floor((now - first) / step) - 1); ; n++) {
    const t = at(n); if (t <= now) continue;
    if (repeat === 'weekdays' && [0, 6].includes(new Date(t).getDay())) continue;
    return t;
  }
}
const skipWeekend = d => { while ([0, 6].includes(d.getDay())) d.setDate(d.getDate() + 1); return d; };

// "/name rest of the message" -> the saved prompt plus the rest.
export function expand(task, shortcuts) {
  const m = task.match(/^\/([\w-]+)\s*([\s\S]*)$/); if (!m) return { task };
  const s = shortcuts.find(x => x.name === m[1]); if (!s) return { task };
  const replay = s.steps?.length ? `\nThe user recorded this workflow. Replay it first with \`ttw replay ${s.name}\` (no thinking needed; add --set "Field=new value" for each value that should differ), then finish or fix by hand whatever it reports.` : '';
  return { task: s.prompt + (m[2] ? `\n${m[2]}` : '') + replay, shortcut: s };
}
export const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'shortcut';
export const stepLine = s => s.do === 'open' ? `open ${s.url}` : s.do === 'user' ? `the user ${s.name}` : s.do === 'say' ? `(user says: ${s.text})` : `${s.do} ${s.role ?? ''} "${s.name ?? ''}"${s.text != null ? ` = "${s.text}"` : ''}${s.keys ? ' ' + s.keys.join(' ') : ''}`;
