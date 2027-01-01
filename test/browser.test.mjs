// node --test test/   (no deps). Policy the agent can't argue with (sites, plans, upload folders), the command queue, and the schedule math.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { Bridge, Allowed, perform, loadFiles } from '../runner/browser.mjs';
import { nextRun, expand, slug, Store } from '../runner/library.mjs';

const dir = mkdtempSync(join(tmpdir(), 'ttw-'));
const mkRun = (mode, answers = []) => ({ id: 'r', mode, sites: new Set(), planned: false, asked: [], ask(q) { this.asked.push(q.text); return Promise.resolve(answers.shift() ?? null); } });
// Behaves like engine.js: refuses to act on a host the policy doesn't list.
const fake = host => ({ sent: [], async send(c) { this.sent.push(c); const { hosts } = c.policy; if (c.op === 'click' && hosts && !hosts.some(d => host === d || host.endsWith('.' + d))) throw Object.assign(Error('no'), { code: 'site', host }); return { did: c.op }; } });
const ctx = (bridge, file = 'a.json') => ({ bridge, deny: ['chase.com'], allowed: new Allowed(join(dir, file)), dirs: [dir] });

test('auto acts without asking; ask waits once per site; a refusal is final', async () => {
  let run = mkRun('auto'), c = ctx(fake('www.shop.com')); await perform(run, 'click', {}, c); assert.equal(run.asked.length, 0);
  run = mkRun('ask', ['Allow for this run']); await perform(run, 'click', {}, c); await perform(run, 'click', {}, c); assert.deepEqual(run.asked, ['Allow actions on shop.com?']);
  run = mkRun('ask', ['Don’t allow']); await assert.rejects(perform(run, 'click', {}, c), /did not allow/);
  run = mkRun('ask'); await assert.rejects(perform(run, 'click', {}, c), /did not allow/); // no answer = no
  run = mkRun('ask', ['Always allow']); await perform(run, 'click', {}, c); run = mkRun('ask'); await perform(run, 'click', {}, ctx(fake('shop.com'))); assert.equal(run.asked.length, 0); // remembered on disk
});
test('plan mode: read-only until approved, then only the approved sites', async () => {
  const c = ctx(fake('a.com'), 'b.json'), run = mkRun('plan');
  await perform(run, 'state', {}, c); for (const op of ['click', 'open', 'eval', 'tabnew', 'type']) await assert.rejects(perform(run, op, { url: 'https://a.com' }, c), /approved plan/, op);
  run.planned = true; run.sites.add('a.com'); await perform(run, 'click', {}, c); assert.equal(run.asked.length, 0);
  await assert.rejects(perform(run, 'tabnew', { url: 'https://evil.com' }, c), /did not allow/); assert.match(run.asked[0], /evil\.com/);
});
test('only http(s) opens; uploads only come from the allowed folders, symlinks resolved', async () => {
  await assert.rejects(perform(mkRun('auto'), 'open', { url: 'file:///etc/hosts' }, ctx(fake('x'))), /http/);
  const inside = join(dir, 'in'); mkdirSync(inside); writeFileSync(join(inside, 'abc123-a.txt'), 'hi'); writeFileSync(join(dir, 'secret'), 's'); symlinkSync(join(dir, 'secret'), join(inside, 'link'));
  assert.deepEqual(loadFiles([join(inside, 'abc123-a.txt')], [inside]), [{ name: 'a.txt', type: 'text/plain', data: 'aGk=' }]);
  for (const f of [join(dir, 'secret'), join(inside, '..', 'secret'), join(inside, 'link'), '/etc/hosts']) assert.throws(() => loadFiles([f], [inside]), /only files the user attached/, f);
});
test('bridge: hands a command to the polling browser, matches the reply, reports a missing extension', async () => {
  const b = new Bridge(); await assert.rejects(b.send({ op: 'x' }), /not connected/);
  const res = () => Object.assign(new EventEmitter(), { writeHead(c) { this.code = c; }, end(s) { this.body = s; this.writableEnded = true; } });
  let r = res(); b.poll('A', r); let p = b.send({ op: 'one' }); const c = JSON.parse(r.body); assert.equal(c.op, 'one'); b.reply({ id: c.id, result: 7 }); assert.equal(await p, 7);
  p = b.send({ op: 'two' }); r = res(); b.poll('A', r); b.reply({ id: JSON.parse(r.body).id, error: 'bad', code: 'site', host: 'h' }); await assert.rejects(p, e => e.message === 'bad' && e.host === 'h'); // queued until the next poll
  const ra = res(), rb = res(); b.poll('A', ra); b.poll('B', rb); p = b.send({ op: 'three' }, { client: 'A' }); assert.ok(ra.body && !rb.body); b.reply({ id: JSON.parse(ra.body).id, result: 1 }); await p; b.waiting.get('B').done();
});
test('schedules land on local calendar times', () => {
  const t = (...a) => new Date(...a).getTime(), f = t(2026, 0, 31, 9, 0);
  assert.equal(nextRun(f, 'once', f - 1), f); assert.equal(nextRun(f, 'once', f), null);
  assert.equal(nextRun(f, 'daily', t(2026, 5, 10, 12)), t(2026, 5, 11, 9)); // same wall-clock time across DST
  assert.equal(nextRun(f, 'monthly', f), t(2026, 1, 28, 9)); assert.equal(nextRun(f, 'monthly', t(2026, 1, 28, 9)), t(2026, 2, 31, 9)); // clamps, then recovers
  assert.equal(nextRun(t(2026, 0, 2, 9), 'weekdays', t(2026, 0, 2, 10)), t(2026, 0, 5, 9)); assert.equal(nextRun(t(2026, 0, 3, 9), 'weekdays', 0), t(2026, 0, 5, 9)); // Friday -> Monday; a Saturday start moves
  assert.equal(nextRun(f, 'weekly', t(2026, 1, 1)), t(2026, 1, 7, 9)); assert.equal(nextRun(t(2024, 1, 29, 9), 'annually', t(2024, 1, 29, 9)), t(2025, 1, 28, 9));
  assert.equal(nextRun(f, 'hourly', f + 1), f + 3600e3);
});
test('shortcuts expand, and a store survives a reload', () => {
  const l = [{ name: 'news', prompt: 'Read the news.' }, { name: 'form', prompt: 'Fill it.', steps: [{ do: 'click' }] }];
  assert.equal(expand('/news only sports', l).task, 'Read the news.\nonly sports'); assert.match(expand('/form', l).task, /ttw replay form/); assert.equal(expand('/nope x', l).task, '/nope x'); assert.equal(expand('see /news', l).task, 'see /news');
  assert.equal(slug('My Daily Check!'), 'my-daily-check');
  const s = new Store(join(dir, 's.json')), x = s.put({ a: 1 }); s.put({ id: x.id, b: 2 }); assert.deepEqual(new Store(join(dir, 's.json')).list, [{ a: 1, id: x.id, b: 2 }]); s.del(x.id); assert.equal(new Store(join(dir, 's.json')).list.length, 0);
});

test('a dropped poll counts as gone, and ready() brings the browser back', async () => {
  const b = new Bridge(), res = () => { const h = {}; return { on: (e, f) => { h[e] = f; }, drop: () => h.close(), writeHead() {}, end(x) { this.got = x; } }; };
  const old = res(); b.poll('a', old); assert.ok(b.connected && await b.ready());
  old.drop(); b.last -= 6000; b.seen.set('a', b.last); assert.equal(b.connected, false);
  let opened = 0; const fresh = res(); assert.ok(await b.ready(() => { opened++; b.poll('b', fresh); })); assert.equal(opened, 1);
  const p = b.send({ op: 'x' }, { client: 'a' }), c = JSON.parse(fresh.got); assert.equal(c.op, 'x'); b.reply({ id: c.id, result: 7 }); assert.equal(await p, 7);
});

test('a damaged site list stops the runner instead of blocking nothing', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'ttw-')), 'blocked.json'); assert.deepEqual(new Allowed(f).list, []);
  for (const bad of ['["chase.c', '', '{}']) { writeFileSync(f, bad); assert.throws(() => new Allowed(f), /Fix or delete it/); }
});
