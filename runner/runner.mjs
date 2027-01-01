// Take the Wheel runner: side panel / schedule / CLI -> claude -p -> ttw -> the extension's engine. Node >= 20, no deps.
// Runs belong to the runner, not to whoever is watching: closing the panel only stops the stream, and it can be picked up again.
import http from 'node:http';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, delimiter, basename } from 'node:path';
import { guardArgs, deniedHost } from './guard.mjs';
import { tap, stats, emit } from './telemetry.mjs';
import { APPROVED, region, check as bedrockCheck } from './bedrock.mjs';
import { Bridge, Allowed, perform } from './browser.mjs';
import { Secrets } from './secrets.mjs';
import { serve } from './openai.mjs';
import { makeMcp, shotPath } from './mcp.mjs';
import { Store, nextRun, REPEATS, expand, slug, stepLine } from './library.mjs';
import { wordLimit, countWords, stripMeta } from './writing.mjs';

const HERE = import.meta.dirname, PORT = Number(process.env.TTW_PORT) || 19826;
const HOME = process.env.TTW_HOME || join(homedir(), '.take-the-wheel');
// Optional per-machine settings, one KEY=VALUE per line (e.g. LABCTL_VISION_URL for oMLX on another machine).
// Real environment variables win. The agent's tools (labctl) inherit these through ENV below.
const ENV_FILE = join(HOME, 'env');
if (existsSync(ENV_FILE)) for (const l of readFileSync(ENV_FILE, 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
}
const TOKEN_FILE = join(HERE, '.token');
if (!existsSync(TOKEN_FILE)) writeFileSync(TOKEN_FILE, randomBytes(16).toString('hex'), { mode: 0o600 });
const TOKEN = readFileSync(TOKEN_FILE, 'utf8').trim();
// Pairing: the extension reads the token from its own folder (web pages and other extensions can't), so there is nothing to paste.
if (!process.env.TTW_HOME) try { writeFileSync(join(HERE, '..', 'extension', 'token.json'), JSON.stringify(TOKEN), { mode: 0o600 }); } catch {}
const PROMPT = readFileSync(join(HERE, 'agent-prompt.md'), 'utf8');
const PROMPT_LAB = readFileSync(join(HERE, 'lab-agent-prompt.md'), 'utf8');
const PROMPT_WRITING = readFileSync(join(HERE, 'writing-prompt.md'), 'utf8');
const PROMPT_PLAN = readFileSync(join(HERE, 'lab-plan-prompt.md'), 'utf8');
// The local Gemma tends to copy a command straight out of the prompt as a bare `call:opencli …`
// pseudo-tool-call; oMLX's strict parser drops it, the model answers with empty text, and the run
// ends "successfully" having done nothing. Naming the Bash tool and its `command` argument, at the
// end of the system prompt, reliably makes it emit a real tool call instead (tested 3/3 empty->valid).
const LOCAL_TOOL_NOTE = '\n\n# How to act\nEvery shell command is run through the Bash tool. Call the Bash tool with its argument named `command`; never write a command as bare text.\n';
const LAB_SESSIONS = ['instructions', 'vm'];
const VISION_MODEL = process.env.LABCTL_VISION_MODEL ?? 'gemma-4-12B-it-oQ4e-mtp'; // keep in sync with labctl.mjs's own default
const VISION_URL = process.env.LABCTL_VISION_URL ?? 'http://localhost:8000/v1'; // same default as labctl.mjs
// oMLX requires an API key; default to the local oMLX install's own key so it works with no setup.
let VISION_KEY = process.env.LABCTL_VISION_KEY ?? '';
if (!VISION_KEY) try { VISION_KEY = JSON.parse(readFileSync(join(homedir(), '.omlx', 'settings.json'), 'utf8')).auth?.api_key ?? ''; } catch {}
// The panel's settings can override the vision server/model per request; empty means the defaults above.
// Accepts "host:port", "http://host:port" or a full ".../v1" URL.
function visionCfg(body = {}) {
  let url = String(body.visionUrl || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (url && !/^https?:\/\//i.test(url)) url = 'http://' + url;
  if (url) { try { new URL(url); } catch { url = ''; } }
  if (url && !/\/v1$/.test(url)) url += '/v1';
  const model = String(body.visionModel || '').trim();
  return { url: url || VISION_URL, model: /^[\w.:\/-]{1,100}$/.test(model) ? model : VISION_MODEL };
}
const visionEnvFor = v => ({ LABCTL_VISION_URL: v.url, LABCTL_VISION_MODEL: v.model, LABCTL_VISION_KEY: VISION_KEY });
const visionHeaders = { 'content-type': 'application/json', ...(VISION_KEY ? { authorization: `Bearer ${VISION_KEY}` } : {}) };
// Empty cwd: no stray CLAUDE.md / .mcp.json / hooks. Fixed path, because claude --resume looks sessions up by cwd.
const SANDBOX = join(HOME, 'sandbox');
mkdirSync(SANDBOX, { recursive: true });
const SHOTS = join(HOME, 'shots'), FILES = join(HOME, 'files'); // the only folders the agent may Read or upload from: screenshots, attachments, downloads
mkdirSync(SHOTS, { recursive: true }); mkdirSync(FILES, { recursive: true });
const ENV = { ...process.env, PATH: `${join(HERE, 'bin')}${delimiter}${process.env.PATH}` }; // puts `ttw` on the agent's PATH
// When the runner is started from inside a Claude Code session, don't let the agent inherit that session
// (remote-control bridge, messaging socket, session ids): it attaches the child to it and bloats every run.
for (const k of Object.keys(ENV)) if (k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k === 'CLAUDE_EFFORT' || k.startsWith('CLAUDE_CODE_')) delete ENV[k];
const guard = (allowed, ttwActs) => guardArgs(allowed, { shots: SHOTS, files: FILES, denySites: blocked.list, ttwActs }); // guard.mjs explains why --allowedTools alone isn't enough
const secrets = new Secrets(join(HOME, 'secrets.json'), process.env.TTW_HOME ? `take-the-wheel-${process.env.TTW_PORT}` : undefined);
// The user's own model providers: { id, name, url, model, api: 'anthropic' | 'openai', models }; each key is the secret `_p_<id>`.
const providers = new Store(join(HOME, 'providers.json')), keyOf = id => secrets.read('_p_' + id) ?? '';
const LLM_KEY = randomBytes(16).toString('hex'); // lets the agent's claude use our translator (openai.mjs) and nothing else here
// "api.example.com", ".../v1" and ".../v1/chat/completions" all mean the same server; nothing at all means Anthropic's.
const baseOf = u => { u = String(u ?? '').trim().replace(/\/+$/, '').replace(/\/(chat\/completions|messages|models)$/, ''); if (!u) return 'https://api.anthropic.com/v1'; if (!/^https?:\/\//i.test(u)) u = (/^(localhost|127\.|10\.|192\.168\.|100\.|[\w-]+(:|\/|$))/.test(u) ? 'http://' : 'https://') + u; new URL(u); return /\/v\d/.test(u) ? u : u + '/v1'; };
// Which backend the agent's claude runs on: the user's Claude Code login, Amazon Bedrock with an approved model, or one of `providers`.
// model 'local' = the oMLX vision model itself as the agent (oMLX also serves the Anthropic API), so only one model is ever loaded.
const modelFor = (provider, model, vision = visionCfg()) => {
  if (model === 'local' && ['claude', 'bedrock', undefined].includes(provider)) return { model: vision.model, local: true, env: {
    ANTHROPIC_BASE_URL: vision.url.replace(/\/v1$/, ''), ANTHROPIC_AUTH_TOKEN: VISION_KEY || 'none', ANTHROPIC_API_KEY: '',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', API_TIMEOUT_MS: '600000',
    // No thinking: the chat template drops old thinking from the history, so it never matches oMLX's prefix
    // cache and every turn re-read the whole conversation (23 s -> 130 s per step on a quiz). Off, the cache grows each turn.
    MAX_THINKING_TOKENS: '0' } };
  const alias = ['sonnet', 'opus'].includes(model) ? model : 'haiku';
  if (provider && !['claude', 'bedrock'].includes(provider)) {
    const c = providers.list.find(p => p.id === provider); if (!c) throw Error('that model provider was deleted: choose another one in ⚙'); if (!c.model) throw Error(`choose a model for ${c.name} first`);
    const id = c.model, oa = c.api === 'openai', key = oa ? LLM_KEY : keyOf(c.id), base = oa ? `http://127.0.0.1:${PORT}/llm/${c.id}` : baseOf(c.url).replace(/\/v1$/, '');
    return { model: id, custom: base !== 'https://api.anthropic.com', name: c.name, env: { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: base, ...(base === 'https://api.anthropic.com' ? {} : { ANTHROPIC_AUTH_TOKEN: key || 'none', API_TIMEOUT_MS: '600000', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192' }),
      ANTHROPIC_DEFAULT_HAIKU_MODEL: id, ANTHROPIC_DEFAULT_SONNET_MODEL: id, ANTHROPIC_DEFAULT_OPUS_MODEL: id } };
  }
  return provider === 'bedrock' ? { model: APPROVED[alias], env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: region() } } : { model: alias, env: {} };
};

// claude prices every model like one of Anthropic's. On another server that number is wrong, so it neither caps nor counts a run there.
const budget = (m, usd, fallback) => m.custom ? [] : ['--max-budget-usd', String(Number(usd) || fallback)];

// ---- runs
const bridge = new Bridge(), allowed = new Allowed(join(HOME, 'allowed-sites.json')), blocked = new Allowed(join(HOME, 'blocked-sites.json'));
const shortcuts = new Store(join(HOME, 'shortcuts.json')), schedules = new Store(join(HOME, 'schedules.json'));
const runs = new Map(), MAX_RUNS = 5, ASK_MS = 9 * 60e3; // Bash calls are capped at 10 minutes, so a question waits 9
const active = () => [...runs.values()].filter(r => r.status === 'running');
const asks = new Map(); // ask id -> { run, resolve }
function newRun(kind, body, meta) {
  const run = { id: randomBytes(6).toString('hex'), kind, title: String(body.title || body.task).slice(0, 80), convo: body.convo, source: body.source ?? 'panel', startedAt: Date.now(), status: 'running',
    provider: body.provider, events: [], subs: new Set(), child: null, client: body.client, mode: ['ask', 'plan', 'full'].includes(body.permission) ? body.permission : 'auto', sites: new Set(), planned: false, settings: body.settings };
  const send = tap(meta, ev => { ev = { ...ev, seq: run.events.length }; run.events.push(ev); if (ev.kind === 'session') run.sessionId = ev.id; for (const s of run.subs) s.write(`data: ${JSON.stringify(ev)}\n\n`); });
  run.send = ev => { if (run.status !== 'running') return; if (ev.kind === 'done' && run.unpriced) ev = { ...ev, cost: 0, unpriced: true }; if (ev.kind === 'done') run.result = ev; send(ev); };
  run.ask = ({ text, options = [], secret }) => new Promise(resolve => {
    const id = randomBytes(6).toString('hex'); if (run.status !== 'running') return resolve(null);
    const t = setTimeout(() => settle(null), ASK_MS), settle = answer => { clearTimeout(t); asks.delete(id); run.send({ kind: 'answered', id, answer: secret && answer != null ? '(hidden)' : answer }); resolve(answer); };
    asks.set(id, { run, settle }); run.send({ kind: 'ask', id, text, options, secret }); alertUser(run, { id, title: `${run.title.slice(0, 50)} needs you`, text, options });
  });
  runs.set(run.id, run); run.send({ kind: 'run', id: run.id });
  for (const r of [...runs.values()].filter(r => r.status !== 'running').slice(0, -50)) runs.delete(r.id); // keep the last 50 for late viewers
  return run;
}
const alertUser = (run, n) => bridge.send({ op: 'notify', args: { quiet: run.source === 'panel', ...n } }, { client: run.client, timeout: 5000 }).catch(() => {});
// Streams a run from event `from` on; the browser side can drop off and come back at any time.
function watch(res, run, from = 0) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const ev of run.events.slice(from)) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  if (run.status !== 'running') return res.end();
  run.subs.add(res); res.on('close', () => run.subs.delete(res));
}
async function finish(run, code = 0, { close = false } = {}) {
  if (run.status !== 'running') return;
  for (const a of [...asks.values()]) if (a.run === run) a.settle(null);
  if (['mcp', 'assistant'].includes(run.source) && run.browser && !run.stopped) { // whoever asked isn't looking at Chrome: keep a picture and the address, and don't leave the tab behind unless the user has to go on in it
    const r = await Promise.race([browserOp(run, 'shot').catch(() => null), new Promise(r => setTimeout(r, 8000))]); run.shot = r?.data; run.url = (await browserOp(run, 'where').catch(() => null))?.url;
    close ||= !!run.result && !run.result.error && !/Waiting for you:/i.test(run.result.text ?? '');
  }
  if (run.browser) await bridge.send({ run: run.id, op: 'end', args: { close } }, { client: run.client, timeout: 8000 }).catch(() => {});
  if (run.kind === 'lab') await unbind();
  run.send({ kind: 'end', code }); run.status = run.stopped ? 'stopped' : run.result?.error || !run.result ? 'failed' : 'done';
  for (const s of run.subs) s.end(); run.subs.clear(); run.onEnd?.(run);
  if (run.result && !run.stopped && (run.source !== 'panel' || Date.now() - run.startedAt > 15e3)) alertUser(run, { id: run.id, title: /Waiting for you:/i.test(run.result.text ?? '') ? 'Waiting for you' : run.result.error ? 'Task failed' : 'Task done', text: `${run.title}\n${run.result.text ?? ''}` });
}
// SIGINT first so claude saves the session; a run stuck in a slow model call (local 12B) ignores it for minutes, so then kill it.
function stopRun(run) {
  run.stopped = true; for (const a of [...asks.values()]) if (a.run === run) a.settle(null);
  const c = run.child; if (!c) return; c.kill('SIGINT'); setTimeout(() => c.exitCode === null && c.signalCode === null && c.kill('SIGKILL'), 3000);
}
const browserOp = (run, op, args = {}) => perform(run, op, args, { bridge, deny: blocked.list, allowed, dirs: [SHOTS, FILES], secrets });
// Chrome without a window (macOS) or not running at all: opening it, in the background, starts the extension.
const wake = () => bridge.ready(process.platform === 'darwin' && !process.env.TTW_PORT ? () => sh('open', ['-ga', 'Google Chrome']) : null);
// Commands from a shell outside any run (you, or Claude Code): one long-lived pseudo-run with its own tab.
const CLI = { id: 'cli', mode: 'auto', sites: new Set() };
async function cliOp(op, args) {
  const begin = url => bridge.send({ run: 'cli', op: 'begin', args: { url }, policy: { deny: blocked.list } }, {});
  await wake(); try { return await browserOp(CLI, op, args); } catch (e) { if (!/this run has no tab|this run has ended|all of this run's tabs/.test(e.message)) throw e; await begin(); return browserOp(CLI, op, args); }
}

const WIN = process.platform === 'win32'; // npm global installs are .cmd shims on Windows; spawn/execFile need shell:true to resolve them
const sh = (cmd, args) => new Promise(r => execFile(cmd, args, { timeout: 20000, shell: WIN }, (e, out, err) => r(String(out || '') + String(err || ''))));
const unbind = async () => { for (const s of LAB_SESSIONS) await sh('opencli', ['browser', '--session', s, 'unbind']); };
const denied = url => deniedHost(url, blocked.list);
const json = (res, code, body) => { if (res.headersSent) return res.end(JSON.stringify(body)); res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const clip = (s, n = 300) => (s = String(s ?? '')).length > n ? s.slice(0, n) + '…' : s;
const k0 = (s, key) => key ? String(s).replaceAll(key, '•••') : s; // some servers repeat the key in their error
const readBody = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });

// Human-readable steps (Comet-style), derived from the agent's commands and ttw digests at no extra token cost.
const OC = { bind: 'Taking control of the tab', click: 'Clicking', dblclick: 'Clicking', check: 'Checking a box', uncheck: 'Unchecking a box',
  fill: 'Typing', type: 'Typing', select: 'Choosing an option', scroll: 'Scrolling', back: 'Going back', state: 'Reading the page',
  extract: 'Reading the page', find: 'Reading the page', get: 'Reading the page', eval: 'Reading the page', frames: 'Reading the page' };
const TTW = { state: 'Reading the page', text: 'Reading the page', find: '🔍 Looking for', look: '👁 Taking a screenshot', zoom: '👁 Zooming in', click: 'Clicking', dblclick: 'Double-clicking', tripleclick: 'Triple-clicking', rclick: 'Right-clicking', mclick: 'Middle-clicking', hold: 'Pressing and holding', hover: 'Hovering over', type: '⌨ Typing', key: 'Pressing', select: 'Choosing', check: '☑ Checking', uncheck: 'Unchecking', drag: 'Dragging', scroll: 'Scrolling', upload: '📎 Uploading', back: 'Going back', forward: 'Going forward', reload: 'Reloading', tabs: 'Looking at its tabs', wait: 'Waiting for', console: 'Reading the console', network: 'Reading network requests', eval: 'Running a script on the page', resize: 'Resizing the page to', tools: 'Checking for site tools', tool: 'Using the site tool', dialog: 'Answering the next dialog:', downloads: 'Checking downloads', replay: '▶ Replaying the recorded workflow' };
function ttwStep(part, st) {
  const [, sub, rest = ''] = part.match(/^ttw (\S+)\s*([\s\S]*)$/), arg = rest.replace(/\s--(?!options|sites)\w+(=\S+)?/g, '').replace(/"/g, '').trim();
  if (sub === 'open' || sub === 'tab' && /^new\s+\S/.test(rest)) { const u = arg.replace(/^new\s+/, ''); try { return `${sub === 'tab' ? 'Opening a new tab:' : 'Opening'} ${new URL(/^https?:/.test(u) ? u : 'https://' + u).hostname}`; } catch { return 'Opening a page'; } }
  if (sub === 'tab') return arg.startsWith('use') ? 'Switching tabs' : arg.startsWith('close') ? 'Closing a tab' : 'Opening a new tab';
  if (sub === 'gif') return arg === 'start' ? '⏺ Recording a GIF' : '⏹ Saving the GIF';
  if (!TTW[sub]) return null; // ask and plan show up as cards
  if (/^(state|text|look|zoom|eval|tabs|console|network|downloads|tools)$/.test(sub)) return TTW[sub];
  return `${TTW[sub]} ${arg.replace(/\b(r\d+(?:@\d+)?)\b/g, r => st.refs?.[r] ? `“${st.refs[r]}”` : r)}`.slice(0, 160).trim();
}
function describe(cmd, st) {
  const steps = [];
  let advanced = false; // ttw refuses any further `ttw do` after an advance in the same command
  for (const part of cmd.split(/\s*(?:&&|;|\|\|)\s*/)) {
    let m;
    if (advanced && /^ttw do /.test(part)) { steps.push('⛔ Blocked: must read the next question first'); break; }
    if ((m = part.match(/^ttw do (.+)/))) {
      advanced = /\b(a\d+|next)\b/.test(m[1]);
      steps.push(m[1].split(/\s+/).filter(x => x !== '--finish').map(id =>
        /^c\d+$/.test(id) ? `☑ Selecting "${st.labels[id] ?? id}"` : /^(a\d+|next)$/.test(id) ? `Next →` : /^f\d+$/.test(id) ? `Submitting` : id).join(' · '));
    } else if (/^ttw (?!do |fill |page|note)/.test(part)) { const t = ttwStep(part, st); if (t) steps.push(t); }
    else if ((m = part.match(/^ttw fill (\S+) (.+)/))) steps.push(`⌨ Typing ${m[2]} into "${st.labels[m[1]] ?? st.refs?.[m[1]] ?? m[1]}"`);
    else if (/^ttw page/.test(part)) steps.push('Reading the page');
    else if (/^ttw note/.test(part)) steps.push('📝 Saving notes about this site');
    else if ((m = part.match(/^labctl instructions typeHint (.+)/))) steps.push(`⌨ Typing (from hint) ${m[1]}`);
    else if ((m = part.match(/^labctl \S+ type (.+)/))) steps.push(`⌨ Typing ${m[1]}`);
    else if ((m = part.match(/^labctl \S+ key (.+)/))) steps.push(`Pressing ${m[1]}`);
    else if ((m = part.match(/^labctl \S+ locate (.+)/))) steps.push(`👁 Finding (local vision): ${m[1]}`);
    else if ((m = part.match(/^labctl \S+ look (.+)/))) steps.push(`👁 Looking at the VM (local vision): ${m[1]}`);
    else if (/^labctl \S+ click/.test(part)) steps.push('Clicking the VM screen');
    else if (/^labctl \S+ username/.test(part)) steps.push('Typing the lab username');
    else if (/^labctl \S+ password/.test(part)) steps.push('Typing the lab password');
    else if (/^labctl \S+ shot/.test(part)) steps.push('Screenshotting the VM screen');
    else if ((m = part.match(/^opencli browser --session \S+ open\s+["']?([^"'\s]+)/))) { try { steps.push(`Opening ${new URL(m[1]).hostname}`); } catch { steps.push('Opening a page'); } }
    else if ((m = part.match(/^opencli browser --session \S+ keys\s+(\S+)/))) steps.push(`Pressing ${m[1]}`);
    else if ((m = part.match(/^opencli browser --session \S+ (\w+)/)) && OC[m[1]]) steps.push(OC[m[1]]);
  }
  return steps.filter((x, i) => x !== steps[i - 1]);
}
// Remember choice labels and the current question from each ttw digest.
function learn(out, st) {
  for (const m of out.matchAll(/(?:^|\s)"((?:[^"\\]|\\.){1,120})" \[(r\d+(?:@\d+)?)\]/gm)) (st.refs ??= {})[m[2]] = m[1].slice(0, 60);
  if (!/^(PROGRESS|CHOICES)/m.test(out)) return [];
  const labels = {};
  for (const m of out.matchAll(/^\s+(c\d+) [* ] (.+?)(?: \[(?:button|clickable)\])?(?: \[page marks: \w+\])?$/gm)) labels[m[1]] = m[2];
  for (const m of out.matchAll(/^(?:INPUT|ADVANCE|FINISH) ([iaf]\d+): "?(.+?)"?(?: =|$)/gm)) labels[m[1]] = m[2];
  st.labels = labels;
  const prog = out.match(/^PROGRESS: question (\d+)(?: of (\d+))?/m);
  const q = (out.match(/^QUESTION\/TEXT: (.*)$/m) || [])[1] || '';
  const many = (out.match(/^\s+Q \S+:/gm) || []).length;
  const asked0 = (out.match(/^ASKED: (.*)$/m) || [])[1];
  const key = many > 1 ? `many:${many}` : `${prog?.[1] ?? ''}|${asked0 ?? q}`; // not raw page text: it changes when an answer is selected
  if (!key || key === st.q) return [];
  st.q = key;
  if (many > 1) return [{ kind: 'q', text: `${many} questions on this page` }];
  const asked = (out.match(/^ASKED: (.*)$/m) || [])[1];
  const label = prog ? `Q${prog[1]}${prog[2] ? '/' + prog[2] : ''}` : 'Q';
  return asked || prog ? [{ kind: 'q', text: asked ? `${label} · ${asked}` : label }] : [];
}

// Reduce claude's stream-json to the events the panel shows.
function* events(msg, st) {
  if (msg.type === 'system' && msg.subtype === 'init') yield { kind: 'session', id: msg.session_id };
  if (msg.type === 'assistant') for (const c of msg.message?.content ?? []) {
    if (c.type === 'thinking' && c.thinking?.trim()) yield { kind: 'think', text: clip(c.thinking.trim(), 500) };
    if ((c.type === 'text' && c.text.trim()) || c.type === 'tool_use') st.acted = true;
    if (c.type === 'text' && c.text.trim()) yield { kind: 'text', text: c.text };
    if (c.type === 'tool_use') {
      const cmd = c.input?.command ?? '';
      st.lastCmd = cmd; // so the matching tool_result below can tell a look/locate answer apart from generic command output
      yield { kind: 'tool', text: c.name === 'WebSearch' ? `WebSearch ${c.input?.query}` : c.name === 'Read' ? 'Read screenshot' : cmd || JSON.stringify(c.input) };
      const steps = c.name === 'WebSearch' ? [`🔎 Searching: ${c.input?.query}`] : c.name === 'Read' ? ['👁 Looking at the page (frontier vision)'] : describe(cmd, st);
      for (const t of steps) yield { kind: 'step', text: t };
    }
  }
  if (msg.type === 'user') for (const c of msg.message?.content ?? []) if (c.type === 'tool_result') {
    const t = Array.isArray(c.content) ? c.content.map(x => x.text ?? '').join('') : String(c.content ?? '');
    yield* learn(t, st);
    // The local vision model's actual answer is the interesting part of a look/locate call --
    // surface it unconditionally (not gated behind "Show command details" like generic tool
    // output) so it's visible without digging.
    if (!c.is_error && /^labctl \S+ (look|locate)\b/.test(st.lastCmd || '')) { yield { kind: 'vision', text: clip(t, 400) }; continue; }
    // Errors are always visible in the panel, so send just the reason line, not a whole page digest.
    // guard.mjs denials arrive as "PreToolUse:Bash hook error: [<hook command>]: <reason>"; keep just the reason.
    const lines = t.replace(/^PreToolUse:\w+ hook error: \[.*?\]: /, '').split('\n').map(l => l.trim()).filter(l => l && !/^Exit code \d+$/.test(l));
    const reason = lines.find(l => /^(refused|unknown id|WARNING|The browser stopped|no ADVANCE|usage:|✗)|failed:/.test(l)) || lines[0];
    yield { kind: 'out', text: c.is_error ? clip(reason, 200) : clip(t), error: !!c.is_error };
  }
  if (msg.type === 'result') {
    const limit = /hit your .*limit/i.test(msg.result ?? ''); // plan usage limit comes back as a "successful" result
    // "success" with no text and no tool call means the model never acted (oMLX dropped its tool call,
    // then claude retried and gave up). Report that as an error, not as a finished task.
    const empty = !msg.is_error && !limit && !st.acted;
    yield { kind: 'done', text: empty ? 'The model produced no response, so nothing was done. Try the task again.' : msg.result, cost: msg.total_cost_usd, turns: msg.num_turns, error: msg.is_error || limit || empty, subtype: limit ? 'usage limit' : empty ? 'no response' : msg.subtype, usage: msg.usage, apiMs: msg.duration_api_ms };
  }
}

const agentEnv = run => ({ TTW_RUN_ID: run.id, TTW_PORT: String(PORT), TTW_HOME: HOME, BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '600000' });
const MODE_NOTE = { full: ' Permission mode: FULL AUTONOMY. The user approved in advance everything this task needs, including submitting, sending, buying and deleting. Do not ask for confirmation; use `ttw ask` only for information you cannot find.', ask: ' Permission mode: the user approves each new site; a command may pause while they decide.', plan: ' Permission mode: PLAN FIRST. Look around with read-only commands if you need to, then get `ttw plan "…" --sites …` approved before acting or opening anything.' };

async function startTask(body, run) {
  let { task, tabId, tabUrl = '', startUrl, newTab, provider = 'claude', model = 'haiku', maxBudgetUsd = 0.5, sessionId, effort = 'low', search = false, lab = false, localVision = false, useVision = true, visionUrl, visionModel, attachments = [], allowFinish: finishText } = body;
  const vision = visionCfg({ visionUrl, visionModel });
  if (!['low', 'medium', 'high'].includes(effort)) effort = 'low';
  // Submitting is only unlocked by the user's own words.
  const said = finishText ?? task, allowFinish = /\b(submit|finish|turn (it )?in|hand (it )?in)\b/i.test(said) && !/\b(don'?t|do not|never|without|not)\b[^.]{0,25}\b(submit|finish)/i.test(said);
  const m = modelFor(provider, model, vision), send = run.send;
  if (provider === 'bedrock' || m.local || m.custom) search = false; // WebSearch is an Anthropic server tool: not on Bedrock, oMLX or a custom server
  send({ kind: 'start', text: `${m.name ? `${m.name}: ${m.model}` : m.local ? m.model : model}${provider === 'bedrock' && !m.local ? ' (Bedrock)' : ''} · ${effort} effort · search ${search ? 'on' : 'off'}${!useVision ? ' · vision off' : ''}${lab ? ' · lab mode' : ''}${lab && localVision ? ' · local vision' : ''}${run.mode !== 'auto' ? ` · ${{ ask: 'asks per site', plan: 'plan first', full: 'full autonomy' }[run.mode]}` : ''} · ${run.unpriced ? 'cost not tracked' : `$${maxBudgetUsd} cap`}` });
  if (search) task = `SEARCH MODE is on. ${task}`;
  let tab;
  if (lab) tab = 'Sessions "instructions" and "vm" are already bound to their tabs.'; // the panel bound them: only the extension can focus tabs
  else {
    try {
      await wake(); const b = await bridge.send({ run: run.id, op: 'begin', args: newTab || tabId == null ? { url: startUrl } : { tabId }, policy: { deny: blocked.list } }, { client: run.client, timeout: 30000 });
      run.browser = true; tab = `Current tab: ${b.url || 'a new empty tab'}.`;
    } catch (e) { send({ kind: 'done', text: `Could not take control of the tab: ${e.message}`, error: true, subtype: 'error', cost: 0, turns: 0 }); return finish(run, 1); }
  }
  if (run.stopped) return finish(run, 130);
  if (attachments.length) task += `\n\nFiles the user attached (open them with the Read tool, not a shell command; \`ttw upload\` can send them to a page):\n${attachments.map(f => join(FILES, basename(String(f)))).join('\n')}`;
  const canRead = useVision && !(lab && localVision); // local vision mode: labctl's own vision instead; useVision off: no vision at all
  // The agent needs to know up front that Read is off, not discover it via a denied tool call.
  const visionNote = !useVision ? ' Vision is OFF: the Read tool is unavailable. Accomplish this using only text (ttw state/text/find) -- never attempt a screenshot.'
    : lab && localVision ? ' Local vision is ON: the Read tool is unavailable here, use `labctl vm look`/`locate` for everything visual.' : '';
  const wrapped = `${sessionId ? 'Follow-up in the same conversation; re-read the page before acting. ' : ''}${tab}${visionNote}${MODE_NOTE[run.mode] ?? ''} Today is ${new Date().toDateString()}. ${sessionId ? 'User' : 'Task'}: ${task}`;
  const tools = ['Bash', ...(canRead ? ['Read'] : []), ...(search ? ['WebSearch'] : [])].join(',');
  const g = guard([...(lab ? ['Bash(opencli browser --session instructions *)', 'Bash(opencli browser --session vm *)', 'Bash(labctl *)'] : ['Bash(ttw *)']), ...(canRead ? [`Read(/${SHOTS}/**)`, `Read(/${FILES}/**)`] : []), ...(search ? ['WebSearch'] : [])], m.local);
  const me = run.child = spawn('claude', ['-p', wrapped, ...(sessionId ? ['--resume', sessionId] : []),
    '--model', m.model, '--effort', effort,
    '--system-prompt', (lab ? PROMPT_LAB : PROMPT) + (m.local ? LOCAL_TOOL_NOTE : ''), '--tools', tools,
    ...g.args,
    '--permission-mode', 'dontAsk', '--max-turns', '100', ...budget(m, maxBudgetUsd, 0.5),
    '--system-prompt-snapshot', 'off', // follow-ups use the current prompt, not the one recorded when the conversation began
    '--strict-mcp-config', '--disable-slash-commands', // no MCP connectors or skills: the agent uses neither, and they cost tokens every turn
    '--output-format', 'stream-json', '--verbose'],
    { cwd: SANDBOX, env: { ...ENV, ...m.env, ...g.env, ...agentEnv(run), TTW_ALLOW_FINISH: allowFinish || run.mode === 'full' ? '1' : '0', ...visionEnvFor(vision) }, stdio: ['ignore', 'pipe', 'pipe'], shell: WIN });
  let buf = '', errBuf = '';
  const st = { labels: {}, q: '' };
  me.stdout.on('data', d => {
    buf += d; const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) { try { for (const ev of events(JSON.parse(l), st)) send(ev); } catch {} }
  });
  me.stderr.on('data', d => errBuf += d);
  me.on('error', e => { errBuf += e.message; });
  me.on('close', code => {
    if (code && errBuf.trim() && !run.stopped) send({ kind: 'error', text: clip(errBuf, 600) });
    finish(run, code, { close: run.source === 'schedule' && !/Waiting for you:/i.test(run.result?.text ?? '') });
  });
}

// Spawns `claude -p`, streams its events through the same reducer startTask uses (so the
// panel shows live progress for this too, not a silent gap), and resolves with the final
// answer text + cost once it closes. Used by plan mode for both the restricted planning call
// and the full-agent fallback call -- startTask itself is left untouched (proven, don't risk
// it) and does its own independent spawn.
function spawnClaudeCollect({ wrapped, provider, model, effort, systemPrompt, tools, allowedTools, maxBudgetUsd, sessionId, env, send, st, run, fork }) {
  const g = guard(allowedTools), m = modelFor(provider, model, { url: env.LABCTL_VISION_URL, model: env.LABCTL_VISION_MODEL });
  st.acted = false; // fresh per claude invocation; plan mode reuses one st across the planner and fallback calls
  return new Promise(resolve => {
    const c = spawn('claude', ['-p', wrapped, ...(sessionId ? ['--resume', sessionId, ...(fork ? ['--fork-session'] : [])] : []),
      '--model', m.model, '--effort', effort,
      '--system-prompt', systemPrompt + (m.local && tools ? LOCAL_TOOL_NOTE : ''), '--tools', tools,
      ...g.args,
      '--permission-mode', 'dontAsk', '--max-turns', '30', ...budget(m, maxBudgetUsd, 0.15),
      '--system-prompt-snapshot', 'off',
      '--strict-mcp-config', '--disable-slash-commands', // same as startTask: no MCP connectors/skills in agent runs
      '--output-format', 'stream-json', '--verbose'],
      { cwd: SANDBOX, env: { ...ENV, ...env, ...m.env, ...g.env, ...(run ? agentEnv(run) : {}) }, stdio: ['ignore', 'pipe', 'pipe'], shell: WIN });
    if (run) run.child = c; // so /stop reaches it
    let buf = '', errBuf = '', finalText = '', newSessionId = sessionId, resultMsg = null;
    c.stdout.on('data', d => {
      buf += d; const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) {
        try {
          const msg = JSON.parse(l);
          if (msg.type === 'system' && msg.subtype === 'init') newSessionId = msg.session_id;
          if (msg.type === 'assistant') for (const part of msg.message?.content ?? []) if (part.type === 'text' && part.text.trim()) finalText = part.text;
          if (msg.type === 'result') resultMsg = msg;
          for (const ev of events(msg, st)) send(ev);
        } catch {}
      }
    });
    c.stderr.on('data', d => errBuf += d);
    c.on('error', e => { errBuf += e.message; });
    c.on('close', code => {
      resolve({ finalText, sessionId: newSessionId, cost: resultMsg?.total_cost_usd ?? 0, turns: resultMsg?.num_turns ?? 0, isError: !!resultMsg?.is_error, errBuf, code });
    });
  });
}

// Writing only: no browser, no tools, a short writing prompt; then code checks the answer. A leading line about the
// model/request is stripped, and if a word limit parsed from the task is exceeded, one revision turn cuts it down.
async function runWriting({ task, provider = 'claude', model = 'haiku', effort = 'low', maxBudgetUsd = 0.5, sessionId, visionUrl, visionModel }, run) {
  const vision = visionCfg({ visionUrl, visionModel });
  if (!['low', 'medium', 'high'].includes(effort)) effort = 'low';
  const m = modelFor(provider, model, vision), send = run.send, budget = Number(maxBudgetUsd) || 0.5;
  const st = { labels: {}, q: '' };
  const quiet = ev => ev.kind !== 'text' && ev.kind !== 'done' && send(ev); // only the checked final text reaches the log
  const limit = wordLimit(task);
  send({ kind: 'start', text: `${m.local ? m.model : model} · ${effort} effort · writing only${limit ? ` · ${limit}-word limit` : ''} · ${run.unpriced ? 'cost not tracked' : `$${budget} cap`}` });
  send({ kind: 'step', text: '✍ Writing…' });
  const common = { provider, model, effort, systemPrompt: PROMPT_WRITING, tools: '', allowedTools: [], env: visionEnvFor(vision), send: quiet, st, run };
  const r = await spawnClaudeCollect({ ...common, wrapped: task, sessionId, maxBudgetUsd: budget });
  let text = stripMeta(r.finalText), words = countWords(text), cost = r.cost, turns = r.turns;
  if (limit && words > limit && !r.isError && r.code === 0 && !run.stopped) {
    send({ kind: 'step', text: `✂ ${words} words, over the ${limit}-word limit: one revision` });
    const r2 = await spawnClaudeCollect({ ...common, sessionId: r.sessionId, maxBudgetUsd: Math.max(0.05, budget - cost),
      wrapped: `That is ${words} words; the limit is ${limit}. Rewrite it in about ${Math.floor(limit * 0.9)} words. Keep every required part of the assignment; cut wording, not content. Reply with only the revised deliverable.` });
    const t2 = stripMeta(r2.finalText);
    if (t2) { text = t2; words = countWords(t2); }
    cost = r2.cost >= cost ? r2.cost : cost + r2.cost; turns += r2.turns; // claude's cost is cumulative over a resumed session
  }
  send({ kind: 'done', text, cost, turns, error: !text, subtype: text ? 'success' : r.code ? 'stopped' : 'error', words, limit });
  finish(run);
}

// Pulls the plan's JSON out of the planner's final answer -- a ```json fence if it used one,
// otherwise the whole trimmed text.
function extractPlan(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  return JSON.parse((fence ? fence[1] : text).trim());
}

// Plan mode: Claude plans a section once (cheap, restricted to reading), a deterministic
// script executes it at zero further LLM cost (exec-plan.mjs, local-vision checks only), and
// only on an actual failure does this fall back to the full, already-proven agentic lab mode
// -- seeded with exactly what failed, so nothing here can end up *less* reliable than today,
// only cheaper when the plan holds up.
async function runPlanTask(body, run) {
  const { task, provider = 'claude', model = 'haiku', effort = 'low', maxBudgetUsd = 0.75, sessionId, localVision = false, useVision = true, visionUrl, visionModel } = body;
  const vision = visionCfg({ visionUrl, visionModel });
  const visionEnv = { ...visionEnvFor(vision) };
  const send = run.send;
  const st = { labels: {}, q: '' };
  send({ kind: 'start', text: `${model} · ${effort} effort · plan mode${!useVision ? ' · vision off' : ''}${localVision ? ' · local vision' : ''} · ${run.unpriced ? 'cost not tracked' : `$${maxBudgetUsd} cap`}` });

  let planRun; // assigned below; `fallback` is only ever called after that assignment runs
  async function fallback(failure) {
    const note = failure
      ? ` A scripted plan was tried and failed at step ${failure.failedStep} (${JSON.stringify(failure.step)}): ${failure.actual ? `expected "${failure.step?.expect}" for "${failure.step?.question}", got "${failure.actual}"` : failure.error}. Diagnose and fix this specific issue, then continue.`
      : '';
    const wrapped = `Sessions "instructions" and "vm" are already bound.${note} Task: ${task}`;
    const grantRead = useVision && !localVision;
    const tools = ['Bash', ...(grantRead ? ['Read'] : [])].join(',');
    const fb = await spawnClaudeCollect({
      wrapped, provider, model, effort, systemPrompt: PROMPT_LAB, tools, sessionId,
      allowedTools: ['Bash(opencli browser --session instructions *)', 'Bash(opencli browser --session vm *)', 'Bash(labctl *)', ...(grantRead ? [`Read(/${SHOTS}/**)`] : [])],
      maxBudgetUsd: Math.max(0.1, (Number(maxBudgetUsd) || 0.75) - planRun.cost), env: visionEnv, send, st, run,
    });
    send({ kind: 'done', text: fb.finalText, cost: planRun.cost + fb.cost, turns: planRun.turns + fb.turns, error: fb.isError, subtype: fb.isError ? 'error' : 'success' });
    finish(run);
  }

  send({ kind: 'step', text: '📝 Planning this step...' });
  const planBudget = Math.min(0.15, Number(maxBudgetUsd) || 0.75);
  planRun = await spawnClaudeCollect({
    wrapped: `Sessions "instructions" and "vm" are already bound. Plan the next part of this task: ${task}`,
    provider, model, effort, systemPrompt: PROMPT_PLAN, tools: 'Bash', sessionId,
    allowedTools: ['Bash(opencli browser --session instructions *)', 'Bash(labctl vm look *)'],
    maxBudgetUsd: planBudget, env: visionEnv, send, st, run,
  });

  if (run.stopped) return finish(run, 130);
  let plan = null;
  try { plan = extractPlan(planRun.finalText); } catch {}
  if (!plan || plan.unplannable || !Array.isArray(plan.steps) || !plan.steps.length) {
    send({ kind: 'step', text: plan?.unplannable ? `⚠ Not plannable: ${plan.reason || 'unclear'} — falling back to the full agent.` : '⚠ Planning didn\'t produce a usable plan — falling back to the full agent.' });
    return fallback();
  }
  send({ kind: 'step', text: `✅ Plan ready (${plan.steps.length} steps): ${plan.goal || ''}` });

  const planPath = join(SANDBOX, `plan-${randomBytes(4).toString('hex')}.json`);
  writeFileSync(planPath, JSON.stringify(plan));
  const stepText = s => s.do === 'check' ? `✓ Check: ${s.question}` : s.do === 'type' ? `⌨ Typed: ${s.arg}` :
    s.do === 'typeHint' ? `⌨ Typed (from hint): ${s.arg}` :
    s.do === 'key' ? `Pressed ${s.arg}` : s.do === 'locate' ? `👁 Clicked: ${s.arg}` :
    s.do === 'username' ? 'Typed lab username' : s.do === 'password' ? 'Typed lab password' :
    s.do === 'click' ? 'Clicked VM screen' : JSON.stringify(s);
  const execResult = await new Promise(resolveExec => {
    const c = spawn('node', [join(HERE, 'lab', 'exec-plan.mjs'), 'vm', planPath], { env: { ...ENV, ...visionEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    run.child = c;
    let buf = '', last = null;
    c.stdout.on('data', d => {
      buf += d; const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) {
        if (!l.trim()) continue;
        try { const j = JSON.parse(l); j.progress ? send({ kind: 'step', text: j.answer ? `${stepText(j.step)} → ${j.answer}` : stepText(j.step) }) : (last = j); } catch {}
      }
    });
    c.on('close', () => { resolveExec(last ?? { ok: false, error: 'exec-plan produced no result' }); });
  });

  if (execResult.ok) {
    send({ kind: 'done', text: `Plan executed successfully (${execResult.stepsRun} steps, $${planRun.cost.toFixed(3)}). This section's VM actions are done — check the lab's own Verify/Next button yourself, or ask me to continue.`, cost: planRun.cost, turns: planRun.turns, subtype: 'success' });
    return finish(run);
  }
  if (run.stopped) return finish(run, 130);
  send({ kind: 'step', text: `✗ Plan failed at step ${execResult.failedStep}: ${execResult.actual || execResult.error}. Falling back to the full agent to diagnose and fix.` });
  return fallback(execResult);
}

// ---- saved prompts and schedules
// Turns a conversation or a recording into a reusable prompt with one tool-less model call.
async function distill({ sessionId, steps, provider, model }) {
  const ask = `Write a reusable prompt that would make a browser agent do this again from scratch. State the goal, the starting URL, the steps that matter and what to report. Leave out one-off details (dates, page numbers, results), never include passwords or personal data. Reply with only JSON: {"title": "3-6 words", "name": "short-slug", "prompt": "…", "url": "https://… or empty"}`;
  const r = await spawnClaudeCollect({ wrapped: steps ? `A user recorded this workflow in their browser:\n${steps.map((s, i) => `${i + 1}. ${stepLine(s)}`).join('\n')}\n\n${ask}` : `About this conversation so far: ${ask}`,
    provider, model: model === 'local' ? 'local' : 'haiku', effort: 'low', systemPrompt: 'You write precise, reusable instructions for a browser agent.', tools: '', allowedTools: [], maxBudgetUsd: 0.15, sessionId, fork: !!sessionId, env: visionEnvFor(visionCfg()), send() {}, st: {} });
  let j; try { j = extractPlan(r.finalText); } catch { throw Error(`could not write the prompt: ${clip(r.finalText || r.errBuf || 'no answer', 200)}`); }
  return { title: String(j.title ?? 'Shortcut').slice(0, 60), name: slug(j.name ?? j.title), prompt: String(j.prompt ?? ''), url: /^https?:/.test(j.url) ? j.url : steps?.find(s => s.url)?.url ?? '' };
}
function launch(body) {
  const { task, shortcut } = expand(body.task.trim(), shortcuts.list);
  const kind = body.writing ? 'writing' : body.labPlan ? 'plan' : body.lab ? 'lab' : 'task', vision = visionCfg(body);
  const run = newRun(kind, body, { mode: kind === 'plan' || kind === 'lab' || kind === 'writing' ? kind : 'task', provider: body.provider ?? 'claude', model: modelFor(body.provider, body.model ?? 'haiku', vision).model, effort: body.effort ?? 'low', resume: !!body.sessionId });
  run.unpriced = !!modelFor(body.provider, body.model ?? 'haiku', vision).custom;
  const full = { ...body, task, allowFinish: body.task + (shortcut ? ' ' + shortcut.prompt : ''), startUrl: body.startUrl || shortcut?.url };
  const go = kind === 'writing' ? runWriting : kind === 'plan' ? runPlanTask : startTask;
  Promise.resolve(go(full, run)).catch(e => { run.send({ kind: 'done', text: e.message, error: true, subtype: 'error', cost: 0, turns: 0 }); finish(run, 1); });
  return run;
}
// Due tasks run in a background tab; a Mac that was asleep runs a missed one once when it wakes.
async function runSchedule(s) {
  const run = launch({ ...s.settings, task: s.task, title: `⏰ ${s.title}`, startUrl: s.url, newTab: true, source: 'schedule' });
  schedules.put({ id: s.id, last: { at: Date.now(), run: run.id, status: 'running' } });
  run.onEnd = r => { if (schedules.list.some(x => x.id === s.id)) schedules.put({ id: s.id, last: { at: Date.now(), run: r.id, status: r.status, text: clip(r.result?.text ?? '', 2000) } }); };
  return run;
}
setInterval(() => {
  const now = Date.now();
  for (const s of schedules.list) if (s.on !== false && s.next && s.next <= now && active().length < MAX_RUNS) {
    schedules.put({ id: s.id, next: nextRun(s.first, s.repeat, now) }); runSchedule(s).catch(e => schedules.put({ id: s.id, last: { at: now, status: 'failed', text: e.message } }));
  }
}, 15000);
// One run for a program that follows it: where it is, what it asks, what came out.
const runView = r => { const a = [...asks].find(([, a]) => a.run === r), e = a && r.events.findLast(e => e.kind === 'ask' && e.id === a[0]);
  return { ...runInfo(r), steps: r.events.filter(e => e.kind === 'step').map(e => e.text).slice(-40), ask: e ? { id: e.id, text: e.text, options: e.options ?? [], secret: !!e.secret } : null, result: r.result ? { text: r.result.text ?? '', error: !!r.result.error } : null, url: r.url, hasFrame: !!(r.shot || r.status === 'running' && r.browser) }; };
// A picture of the run's tab now, or its last one. Viewers share one picture a second.
async function frame(r) {
  if (r.status !== 'running') return r.shot ? { type: 'image/png', data: r.shot } : null;
  if (!r.browser) return null;
  if (!r.frame || Date.now() - r.frame.at > 900) { const old = r.frame; r.frame = { at: Date.now(), p: browserOp(r, 'shot', { format: 'jpeg', quality: 60, max: 1000, overlay: true }).then(x => ({ type: 'image/jpeg', data: x.data }), () => old?.p ?? null) }; }
  return r.frame.p;
}
const runInfo = r => ({ id: r.id, title: r.title, status: r.status, convo: r.convo, source: r.source, startedAt: r.startedAt, sessionId: r.sessionId, settings: r.settings });

const ROUTES = {
  'GET /health': async () => {
    const ver = await sh('claude', ['--version']);
    return { ok: bridge.connected && /\d/.test(ver), browser: bridge.connected, claude: ver.trim(), busy: active().length > 0, vision: { url: VISION_URL, model: VISION_MODEL } }; // vision defaults: placeholders in the panel
  },
  'POST /browser': async ({ run: id, op, args }) => {
    if (id === 'cli') return cliOp(op, args);
    const run = runs.get(id); if (!run || run.status !== 'running' || run.stopped) throw Error('this run has ended');
    if (op === 'begin' || op === 'end' || op === 'notify') throw Error('not a page command');
    return browserOp(run, op, args);
  },
  'POST /bridge': b => { bridge.reply(b); return {}; },
  'POST /ask': async ({ run: id, text, options }) => { const run = runs.get(id); if (!run) throw Error('no such run'); return { answer: await run.ask({ text: String(text), options }) }; },
  'POST /plan': async ({ run: id, text, sites }) => {
    const run = runs.get(id); if (!run) throw Error('no such run');
    sites = (sites ?? []).map(s => String(s).toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/^(\*\.|www\.)/, '')).filter(s => /^[a-z0-9-]+(\.[a-z0-9-]+)+$|^localhost$/.test(s));
    const answer = await run.ask({ text: `**Plan**\n${text}\n\n**Sites it may act on:** ${sites.join(', ') || 'none'}`, options: ['Approve', 'Reject'] });
    if (answer === 'Approve') { run.planned = true; for (const s of sites) run.sites.add(s); }
    return { approved: answer === 'Approve', answer: answer === 'Reject' ? null : answer };
  },
  // The user's answer goes straight into a field (a one-time code, a password): the agent only learns that it was filled.
  'POST /askinto': async ({ run: id, text, op }) => {
    const run = runs.get(id); if (!run) throw Error('no such run'); await browserOp(run, 'scroll', { target: op.target }); // fails now if the field is gone, instead of after the user typed a code that expires
    const { url } = await browserOp(run, 'where'), host = new URL(url).hostname;
    const answer = await run.ask({ text: `${text}\n\n(Your answer is typed into ${host} and not shown to the agent.)`, secret: true }); if (answer == null) return { filled: false };
    await browserOp(run, 'fill', { ...op, text: answer, onHost: host, secret: undefined, hide: true }); return { filled: true };
  },
  'POST /answer': ({ id, answer }) => { const a = asks.get(id); if (!a) throw Error('that question is closed'); a.settle(String(answer)); return {}; },
  'POST /stop': ({ run: id }) => { const l = id ? [runs.get(id)].filter(Boolean) : active(); l.forEach(stopRun); return { stopped: l.length }; },
  'POST /start': body => { const no = refuse(body); if (no) throw Error(no[1]); return { id: launch({ ...body, newTab: true, source: 'assistant' }).id }; }, // like /task, without the stream: follow it with GET /runs/<id>
  'GET /runs': () => [...runs.values()].reverse().map(runInfo),
  'GET /shortcuts': () => shortcuts.list,
  'POST /shortcuts': b => { if (!b.prompt?.trim()) throw Error('the prompt is empty'); const name = slug(b.name || b.title); if (shortcuts.list.some(s => s.name === name && s.id !== b.id)) throw Error(`/${name} already exists`); return shortcuts.put({ id: b.id, name, title: b.title || name, prompt: b.prompt, url: b.url ?? '', ...(b.steps ? { steps: b.steps } : {}) }); },
  'POST /distill': distill,
  'GET /schedules': () => schedules.list,
  'POST /schedules': b => {
    const old = schedules.list.find(s => s.id === b.id), s = { ...old, ...b };
    if (!s.task?.trim()) throw Error('the task is empty'); if (!REPEATS.includes(s.repeat)) throw Error(`repeat must be one of ${REPEATS.join(', ')}`); if (!Number.isFinite(s.first)) throw Error('pick a date and time');
    const next = nextRun(s.first, s.repeat, Date.now()); if (!next && s.on !== false && !(old && b.first === undefined)) throw Error('that time has passed');
    return schedules.put({ id: b.id, title: s.title || s.task.slice(0, 50), task: s.task, url: s.url ?? '', first: s.first, repeat: s.repeat, settings: s.settings ?? {}, on: s.on !== false, next });
  },
  'POST /extension/reload': () => bridge.send({ op: 'reload' }, { timeout: 5000 }), // after a deploy changed extension/
  'GET /allowed': () => allowed.list,
  'GET /blocked': () => blocked.list,
  'POST /blocked': ({ site }) => { const h = String(site).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/^(\*\.|www\.)/, ''); if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(h)) throw Error('type a site like example.com'); blocked.add(h); return blocked.list; },
  'GET /secrets': () => secrets.list(),
  'POST /secrets': ({ name, site, value }) => { const h = String(site ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/^www\./, ''); if (!h || String(name).startsWith('_')) throw Error('a saved login needs a name and its site'); secrets.set(name, h, value); return secrets.list(); },
  'GET /providers': () => providers.list.map(p => ({ ...p, hasKey: !!secrets.items['_p_' + p.id] })),
  // Saves a provider (a new one without id; only the fields given change). With `test` it also lists the server's models, finds out
  // which API it speaks and makes one tiny request, so a typo shows up now.
  'POST /providers': async ({ id, name, url, model, key, test }) => {
    const old = providers.list.find(p => p.id === id); if (id && !old) throw Error('no such provider');
    if (!old && !name?.trim()) throw Error('give it a name'); if (name != null && providers.list.some(p => p.id !== id && p.name.toLowerCase() === name.trim().toLowerCase())) throw Error('another provider has that name');
    if (url != null) baseOf(url);
    let p = providers.put({ ...(id ? { id } : { model: '', url: '', api: 'openai', models: [] }), ...(name?.trim() ? { name: name.trim().slice(0, 40) } : {}), ...(url != null ? { url: url.trim() } : {}), ...(model != null ? { model: model.trim() } : {}) });
    if (key?.trim()) secrets.set('_p_' + p.id, '', key.trim());
    let ok, detail = '';
    if (test) {
      const base = baseOf(p.url), k = keyOf(p.id), headers = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(k ? { 'x-api-key': k, ...(p.url ? { authorization: `Bearer ${k}` } : {}) } : {}) };
      const get = async (path, body) => { try { const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(90000) }); return { status: r.status, ok: r.ok, text: await r.text() }; } catch (e) { return { status: 0, ok: false, text: e.cause?.message ?? e.message }; } };
      const l = await get('/models'); let models = p.models ?? []; try { if (l.ok) models = JSON.parse(l.text).data.map(m => m.id).sort((a, b) => a.localeCompare(b)); } catch {}
      if (!p.model && models.length === 1) p.model = models[0];
      let api = p.api; ok = false;
      if (!p.model) detail = models.length ? `${models.length} models found: choose one` : l.ok ? 'type a model id' : l.text;
      else {
        const ask = { model: p.model, max_tokens: 16, messages: [{ role: 'user', content: 'Say OK' }] }, isMsg = r => { try { return JSON.parse(r.text).type === 'message'; } catch { return false; } };
        let r = await get('/messages', ask); if (r.ok && isMsg(r)) { api = 'anthropic'; ok = true; }
        else if (r.status && p.url) { const c = await get('/chat/completions', ask), retry = !c.ok && /max_completion_tokens/.test(c.text) ? await get('/chat/completions', { model: p.model, messages: ask.messages }) : c; if (retry.ok) { api = 'openai'; ok = true; } else if (retry.status !== 404 || r.status === 404) r = retry; }
        if (!ok) detail = r.text || `HTTP ${r.status}`;
      }
      p = providers.put({ id: p.id, api, models, model: p.model });
    }
    return { ...p, hasKey: !!secrets.items['_p_' + p.id], ok, detail: clip(k0(detail, keyOf(p.id)), 300) };
  },
  'POST /files': ({ name, data }) => { const f = `${randomBytes(3).toString('hex')}-${basename(String(name)).replace(/[^\w. ()-]/g, '_').slice(-80)}`; writeFileSync(join(FILES, f), Buffer.from(String(data), 'base64')); return { file: f }; },
  'POST /lab/bind': async ({ session }) => {
    if (!LAB_SESSIONS.includes(session)) throw Error(`session must be one of: ${LAB_SESSIONS.join(', ')}`);
    // Binds whatever tab is currently active -- the panel must have focused the right window/tab immediately before this call.
    const out = await sh('opencli', ['browser', '--session', session, 'bind']); try { return JSON.parse(out); } catch { throw Error(out.trim()); }
  },
  'POST /lab/vision/unload': async b => { // over HTTP (oMLX's unload endpoint), so it also works when oMLX runs on another machine
    const v = visionCfg(b), out = await fetch(`${v.url}/models/${encodeURIComponent(v.model)}/unload`, { method: 'POST', headers: visionHeaders }).then(r => r.text()).catch(e => String(e));
    return { unloaded: true, out: out.trim().slice(0, 200) };
  },
  'POST /lab/vision/test': async b => { // is the server reachable, and does it have the model?
    const v = visionCfg(b), base = v.url;
    try {
      const r = await fetch(base + '/models', { headers: visionHeaders, signal: AbortSignal.timeout(6000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}${r.status === 401 ? ' (set LABCTL_VISION_KEY)' : ''}`);
      const names = (await r.json()).data?.map(m => m.id) ?? [];
      return { reachable: true, base, model: v.model, hasModel: names.includes(v.model), models: names.length };
    } catch (e) { return { reachable: false, base, model: v.model, error: String(e.message || e).slice(0, 120) }; }
  },
  'POST /bedrock/check': async b => { const r = await bedrockCheck(b.model); emit('check', { k: 'bedrock_check', ...r }); return r; },
  'GET /stats': (_, url) => stats(url.searchParams.get('session')),
};
// ---- other agents (mcp.mjs)
const TTW_BIN = join(HERE, 'bin', 'ttw'), mcp = makeMcp({ runs, asks, stop: stopRun, shortcuts: () => shortcuts.list,
  start: body => { const no = refuse(body); if (no) throw Error(no[1]); return launch(body); },
  provider: name => (name === 'bedrock' ? name : providers.list.find(p => p.name.toLowerCase() === String(name).toLowerCase())?.id) ?? (() => { throw Error(`no provider called ${name}; there are: ${['bedrock', ...providers.list.map(p => p.name)].join(', ')}`); })(),
  help: (r => r.stdout + r.stderr)(spawnSync(process.execPath, [TTW_BIN, 'help'], { encoding: 'utf8' })).split('\n').filter(l => !/^(User|Yours):/.test(l)).join('\n').trim(),
  command: args => new Promise(done => execFile(process.execPath, [TTW_BIN, ...args], { env: ENV, timeout: 320000, maxBuffer: 2e7 }, (e, out) => { const text = (out + (e && !out ? e.message : '')).trim(), f = shotPath(text, SHOTS); let image; try { image = f && readFileSync(f).toString('base64'); } catch {} done({ text, error: !!e, image }); })) });
// Why a task can't start, as [HTTP status, message], or nothing.
const refuse = body => {
  if (!body.task?.trim()) return [400, 'empty task'];
  if (body.sessionId && !/^[0-9a-f-]{36}$/.test(body.sessionId)) return [400, 'bad sessionId'];
  for (const u of [body.tabUrl, body.startUrl]) if (u && denied(u) && !(u === body.tabUrl && (body.writing || body.newTab))) return [403, `${new URL(u).hostname} is on your blocked sites (⚙)`];
  if (active().length >= MAX_RUNS) return [409, `${MAX_RUNS} tasks are already running`];
  if (body.lab && active().some(r => r.kind === 'lab' || r.kind === 'plan')) return [409, 'a lab task is already running'];
};
http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && !origin.startsWith('chrome-extension://')) return json(res, 403, { error: 'bad origin' });
  const llm = req.method === 'POST' && req.url.match(/^\/llm\/([\w-]+)\/v1\/messages(\/count_tokens)?(\?|$)/); // the agent's claude, on an OpenAI-style provider
  if (llm) { const p = providers.list.find(p => p.id === llm[1]); if (req.headers['x-api-key'] !== LLM_KEY && req.headers.authorization !== `Bearer ${LLM_KEY}` || origin) return json(res, 401, { error: 'bad key' }); if (!p) return json(res, 404, { error: 'no such provider' }); const body = await readBody(req); return serve(req, res, body, { base: baseOf(p.url), key: keyOf(p.id), model: body.model }); }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: 'bad token' });
  const url = new URL(req.url, 'http://x'), path = url.pathname, key = `${req.method} ${path}`; let m;
  if (key === 'GET /bridge') return bridge.poll(url.searchParams.get('client') ?? '', res);
  if (req.method === 'GET' && (m = path.match(/^\/runs\/(\w+)\/events$/))) { const run = runs.get(m[1]); return run ? watch(res, run, Number(url.searchParams.get('from')) || 0) : json(res, 404, { error: 'no such run' }); }
  if (req.method === 'GET' && (m = path.match(/^\/runs\/(\w+)(\/frame)?$/))) {
    const run = runs.get(m[1]); if (!run) return json(res, 404, { error: 'no such run' }); if (!m[2]) return json(res, 200, runView(run));
    const f = await frame(run); if (!f) return json(res, 404, { error: 'no picture yet' }); res.writeHead(200, { 'content-type': f.type, 'cache-control': 'no-store' }); return res.end(Buffer.from(f.data, 'base64'));
  }
  const body = req.method === 'POST' ? await readBody(req) : {};
  if (path === '/mcp' || path === '/mcp/full') { if (req.method !== 'POST') return json(res, 405, { error: 'POST only' }); const r = await mcp(body, path === '/mcp/full'); return r ? json(res, 200, r) : res.writeHead(202).end(); }
  // A command can wait minutes for the user, longer than fetch() waits for a response: send leading spaces (still valid JSON) meanwhile.
  const beat = setInterval(() => { if (/^\/(browser|ask|plan)$/.test(path)) { if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/json' }); res.write(' '); } }, 60000);
  res.on('close', () => clearInterval(beat));
  try {
    if (key === 'POST /task' || key === 'POST /lab/plan') {
      const no = refuse(body); if (no) return json(res, no[0], { error: no[1] });
      return watch(res, launch({ ...body, labPlan: key === 'POST /lab/plan' }));
    }
    if ((m = key.match(/^POST \/schedules\/([\w-]+)\/run$/))) { const s = schedules.list.find(s => s.id === m[1]); if (!s) throw Error('no such schedule'); return json(res, 200, { run: (await runSchedule(s)).id }); }
    if ((m = key.match(/^DELETE \/(shortcuts|schedules|allowed|blocked|secrets|providers)\/(.+)$/))) { const id = decodeURIComponent(m[2]); m[1] === 'allowed' ? allowed.remove(id) : m[1] === 'blocked' ? (console.error(`unblock ${id}: asked by ${origin ?? req.headers['user-agent']}`), blocked.remove(id)) : m[1] === 'secrets' ? secrets.del(id) : m[1] === 'providers' ? (providers.del(id), secrets.del('_p_' + id)) : (m[1] === 'shortcuts' ? shortcuts : schedules).del(id); return json(res, 200, {}); }
    if (!ROUTES[key]) return json(res, 404, { error: 'not found' });
    json(res, 200, await ROUTES[key](body, url) ?? {});
  } catch (e) { json(res, 422, { error: e.message, code: e.code }); }
}).listen(PORT, '127.0.0.1', () => console.log(`Take the Wheel runner on http://127.0.0.1:${PORT}\nToken (paste into the side panel): ${TOKEN}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { for (const r of active()) r.child?.kill('SIGINT'); process.exit(1); }); // non-zero, so launchd's KeepAlive restarts it
// agents don't outlive the runner: nothing would answer them
