// Take the Wheel runner: side panel -> claude -p -> opencli. Node >= 20, no deps.
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, delimiter } from 'node:path';
import { guardArgs, deniedHost } from './guard.mjs';
import { tap, stats, emit } from './telemetry.mjs';
import { APPROVED, region, check as bedrockCheck } from './bedrock.mjs';
import { wordLimit, countWords, stripMeta } from './writing.mjs';

const HERE = import.meta.dirname, PORT = 19826, SESSION = 'task';
// Optional per-machine settings, one KEY=VALUE per line (e.g. LABCTL_VISION_URL for oMLX on another machine).
// Real environment variables win. The agent's tools (labctl) inherit these through ENV below.
const ENV_FILE = join(homedir(), '.take-the-wheel', 'env');
if (existsSync(ENV_FILE)) for (const l of readFileSync(ENV_FILE, 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
}
const TOKEN_FILE = join(HERE, '.token');
if (!existsSync(TOKEN_FILE)) writeFileSync(TOKEN_FILE, randomBytes(16).toString('hex'), { mode: 0o600 });
const TOKEN = readFileSync(TOKEN_FILE, 'utf8').trim();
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
const DENY = JSON.parse(readFileSync(join(HERE, 'denylist.json'), 'utf8'));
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
const SANDBOX = join(homedir(), '.take-the-wheel', 'sandbox');
mkdirSync(SANDBOX, { recursive: true });
const SHOTS = join(homedir(), '.take-the-wheel', 'shots'); // the only folder the agent may Read (screenshots from `ttw look`)
mkdirSync(SHOTS, { recursive: true });
const ENV = { ...process.env, PATH: `${join(HERE, 'bin')}${delimiter}${process.env.PATH}` }; // puts `ttw` on the agent's PATH
// When the runner is started from inside a Claude Code session, don't let the agent inherit that session
// (remote-control bridge, messaging socket, session ids): it attaches the child to it and bloats every run.
for (const k of Object.keys(ENV)) if (k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k === 'CLAUDE_EFFORT' || k.startsWith('CLAUDE_CODE_')) delete ENV[k];
const guard = (allowed, ttwActs) => guardArgs(allowed, { shots: SHOTS, denySites: DENY, ttwActs }); // guard.mjs explains why --allowedTools alone isn't enough
// Which backend the agent's claude runs on: the user's Claude Code login, or Amazon Bedrock with an approved model.
// model 'local' = the oMLX vision model itself as the agent (oMLX also serves the Anthropic API), so only one model is ever loaded.
const modelFor = (provider, model, vision = visionCfg()) => {
  if (model === 'local') return { model: vision.model, local: true, env: {
    ANTHROPIC_BASE_URL: vision.url.replace(/\/v1$/, ''), ANTHROPIC_AUTH_TOKEN: VISION_KEY || 'none', ANTHROPIC_API_KEY: '',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', API_TIMEOUT_MS: '600000',
    // No thinking: the chat template drops old thinking from the history, so it never matches oMLX's prefix
    // cache and every turn re-read the whole conversation (23 s -> 130 s per step on a quiz). Off, the cache grows each turn.
    MAX_THINKING_TOKENS: '0' } };
  const alias = ['sonnet', 'opus'].includes(model) ? model : 'haiku';
  return provider === 'bedrock' ? { model: APPROVED[alias], env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: region() } } : { model: alias, env: {} };
};
let child = null;

const WIN = process.platform === 'win32'; // npm global installs are .cmd shims on Windows; spawn/execFile need shell:true to resolve them
const run = (cmd, args) => new Promise(r => execFile(cmd, args, { timeout: 20000, shell: WIN }, (e, out, err) => r(String(out || '') + String(err || ''))));
const unbind = () => run('opencli', ['browser', '--session', SESSION, 'unbind']);
const denied = url => deniedHost(url, DENY);
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const clip = (s, n = 300) => (s = String(s ?? '')).length > n ? s.slice(0, n) + '…' : s;
const readBody = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });

// Human-readable steps (Comet-style), derived from the agent's commands and ttw digests at no extra token cost.
const OC = { bind: 'Taking control of the tab', click: 'Clicking', dblclick: 'Clicking', check: 'Checking a box', uncheck: 'Unchecking a box',
  fill: 'Typing', type: 'Typing', select: 'Choosing an option', scroll: 'Scrolling', back: 'Going back', state: 'Reading the page',
  extract: 'Reading the page', find: 'Reading the page', get: 'Reading the page', eval: 'Reading the page', frames: 'Reading the page' };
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
    } else if ((m = part.match(/^ttw fill (\S+) (.+)/))) steps.push(`⌨ Typing ${m[2]} into "${st.labels[m[1]] ?? m[1]}"`);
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
    const reason = lines.find(l => /^(refused|unknown id|WARNING|The browser stopped|no ADVANCE|usage:)|failed:/.test(l)) || lines[0];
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

function startTask(res, { task, tabUrl = '', provider = 'claude', model = 'haiku', maxBudgetUsd = 0.5, sessionId, effort = 'low', search = false, lab = false, localVision = false, useVision = true, visionUrl, visionModel }) {
  const vision = visionCfg({ visionUrl, visionModel });
  if (!['low', 'medium', 'high'].includes(effort)) effort = 'low';
  // Submitting is only unlocked by the user's own words.
  const allowFinish = /\b(submit|finish|turn (it )?in|hand (it )?in)\b/i.test(task) && !/\b(don'?t|do not|never|without|not)\b[^.]{0,25}\b(submit|finish)/i.test(task);
  const m = modelFor(provider, model, vision);
  if (provider === 'bedrock' || m.local) search = false; // WebSearch is an Anthropic server tool: not on Bedrock or oMLX
  if (search) task = `SEARCH MODE is on. ${task}`;
  // Lab mode: the panel already bound `instructions` and `vm` to their tabs (focus-switch +
  // bind has to happen from the extension, which is the only side with chrome.tabs/windows
  // access) before this request was sent, so the agent must not bind/unbind either itself.
  const tab = lab
    ? `Sessions "instructions" and "vm" are already bound to their tabs.`
    : `Current tab: ${tabUrl || 'unknown'}. First run: opencli browser --session ${SESSION} bind`;
  const grantRead = useVision && !(lab && localVision); // local vision mode: labctl's own vision instead; useVision off: no vision at all
  // Without this, "Read is denied" would otherwise look like a bug to the agent instead of a
  // deliberate setting -- it needs to know up front, not discover it via a denied tool call.
  const visionNote = !useVision ? ' Vision is OFF: the Read tool is unavailable. Accomplish this using only text (state/extract/find) -- never attempt a screenshot.'
    : lab && localVision ? ' Local vision is ON: the Read tool is unavailable here, use `labctl vm look`/`locate` for everything visual.' : '';
  const wrapped = sessionId
    ? `Follow-up in the same conversation. ${lab ? tab : `${tab} again (the tab was released between messages)`} and re-read the page before acting.${visionNote} User: ${task}`
    : `${lab ? '' : `Session name: ${SESSION}. `}${tab}.${visionNote} Task: ${task}`;
  const tools = ['Bash', ...(grantRead ? ['Read'] : []), ...(search ? ['WebSearch'] : [])].join(',');
  const g = guard(['Bash(opencli browser --session task *)', 'Bash(ttw *)', ...(lab ? ['Bash(opencli browser --session instructions *)', 'Bash(opencli browser --session vm *)', 'Bash(labctl *)'] : []), ...(grantRead ? [`Read(/${SHOTS}/**)`] : []), ...(search ? ['WebSearch'] : [])], m.local);
  child = spawn('claude', ['-p', wrapped, ...(sessionId ? ['--resume', sessionId] : []),
    '--model', m.model, '--effort', effort,
    '--system-prompt', (lab ? PROMPT_LAB : PROMPT) + (m.local ? LOCAL_TOOL_NOTE : ''), '--tools', tools,
    ...g.args,
    '--permission-mode', 'dontAsk', '--max-turns', '60', '--max-budget-usd', String(Number(maxBudgetUsd) || 0.5),
    '--system-prompt-snapshot', 'off', // follow-ups use the current prompt, not the one recorded when the conversation began
    '--strict-mcp-config', '--disable-slash-commands', // no MCP connectors or skills: the agent uses neither, and they cost tokens every turn
    '--output-format', 'stream-json', '--verbose'],
    { cwd: SANDBOX, env: { ...ENV, ...m.env, ...g.env, TTW_RUN_ID: randomBytes(6).toString('hex'), TTW_ALLOW_FINISH: allowFinish ? '1' : '0', ...visionEnvFor(vision) }, stdio: ['ignore', 'pipe', 'pipe'], shell: WIN });
  const me = child;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = tap({ mode: lab ? 'lab' : 'task', provider, model: m.model, effort, resume: !!sessionId }, ev => res.write(`data: ${JSON.stringify(ev)}\n\n`));
  send({ kind: 'start', text: `${m.local ? m.model : model}${provider === 'bedrock' && !m.local ? ' (Bedrock)' : ''} · ${effort} effort · search ${search ? 'on' : 'off'}${!useVision ? ' · vision off' : ''}${lab ? ' · lab mode' : ''}${lab && localVision ? ' · local vision' : ''} · $${maxBudgetUsd} cap` });
  let buf = '', errBuf = '';
  const st = { labels: {}, q: '' };
  me.stdout.on('data', d => {
    buf += d; const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) { try { for (const ev of events(JSON.parse(l), st)) send(ev); } catch {} }
  });
  me.stderr.on('data', d => errBuf += d);
  me.on('close', async code => {
    if (code && errBuf.trim()) send({ kind: 'error', text: clip(errBuf, 600) });
    await unbind(); send({ kind: 'end', code }); res.end();
    if (child === me) child = null;
  });
  res.on('close', () => { if (child === me) me.kill('SIGINT'); }); // panel closed -> stop driving
}

// Spawns `claude -p`, streams its events through the same reducer startTask uses (so the
// panel shows live progress for this too, not a silent gap), and resolves with the final
// answer text + cost once it closes. Used by plan mode for both the restricted planning call
// and the full-agent fallback call -- startTask itself is left untouched (proven, don't risk
// it) and does its own independent spawn.
function spawnClaudeCollect({ wrapped, provider, model, effort, systemPrompt, tools, allowedTools, maxBudgetUsd, sessionId, env, send, st }) {
  const g = guard(allowedTools), m = modelFor(provider, model, { url: env.LABCTL_VISION_URL, model: env.LABCTL_VISION_MODEL });
  st.acted = false; // fresh per claude invocation; plan mode reuses one st across the planner and fallback calls
  return new Promise(resolve => {
    const c = spawn('claude', ['-p', wrapped, ...(sessionId ? ['--resume', sessionId] : []),
      '--model', m.model, '--effort', effort,
      '--system-prompt', systemPrompt + (m.local && tools ? LOCAL_TOOL_NOTE : ''), '--tools', tools,
      ...g.args,
      '--permission-mode', 'dontAsk', '--max-turns', '30', '--max-budget-usd', String(Number(maxBudgetUsd) || 0.15),
      '--system-prompt-snapshot', 'off',
      '--strict-mcp-config', '--disable-slash-commands', // same as startTask: no MCP connectors/skills in agent runs
      '--output-format', 'stream-json', '--verbose'],
      { cwd: SANDBOX, env: { ...ENV, ...env, ...m.env, ...g.env, TTW_RUN_ID: randomBytes(6).toString('hex') }, stdio: ['ignore', 'pipe', 'pipe'], shell: WIN });
    child = c; // single-flight guard (`if (child)` on /task) and /stop apply to this too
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
    c.on('close', code => {
      if (child === c) child = null;
      resolve({ finalText, sessionId: newSessionId, cost: resultMsg?.total_cost_usd ?? 0, turns: resultMsg?.num_turns ?? 0, isError: !!resultMsg?.is_error, errBuf, code });
    });
  });
}

// Writing only: no browser, no tools, a short writing prompt; then code checks the answer. A leading line about the
// model/request is stripped, and if a word limit parsed from the task is exceeded, one revision turn cuts it down.
async function runWriting(res, { task, provider = 'claude', model = 'haiku', effort = 'low', maxBudgetUsd = 0.5, sessionId, visionUrl, visionModel }) {
  const vision = visionCfg({ visionUrl, visionModel });
  if (!['low', 'medium', 'high'].includes(effort)) effort = 'low';
  const m = modelFor(provider, model, vision), budget = Number(maxBudgetUsd) || 0.5;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = tap({ mode: 'writing', provider, model: m.model, effort, resume: !!sessionId }, ev => res.write(`data: ${JSON.stringify(ev)}\n\n`));
  res.on('close', () => child?.kill('SIGINT'));
  const st = { labels: {}, q: '' };
  const quiet = ev => ev.kind !== 'text' && ev.kind !== 'done' && send(ev); // only the checked final text reaches the log
  const limit = wordLimit(task);
  send({ kind: 'start', text: `${m.local ? m.model : model} · ${effort} effort · writing only${limit ? ` · ${limit}-word limit` : ''} · $${budget} cap` });
  send({ kind: 'step', text: '✍ Writing…' });
  const common = { provider, model, effort, systemPrompt: PROMPT_WRITING, tools: '', allowedTools: [], env: visionEnvFor(vision), send: quiet, st };
  const r = await spawnClaudeCollect({ ...common, wrapped: task, sessionId, maxBudgetUsd: budget });
  let text = stripMeta(r.finalText), words = countWords(text), cost = r.cost, turns = r.turns;
  if (limit && words > limit && !r.isError && r.code === 0) {
    send({ kind: 'step', text: `✂ ${words} words, over the ${limit}-word limit: one revision` });
    const r2 = await spawnClaudeCollect({ ...common, sessionId: r.sessionId, maxBudgetUsd: Math.max(0.05, budget - cost),
      wrapped: `That is ${words} words; the limit is ${limit}. Rewrite it in about ${Math.floor(limit * 0.9)} words. Keep every required part of the assignment; cut wording, not content. Reply with only the revised deliverable.` });
    const t2 = stripMeta(r2.finalText);
    if (t2) { text = t2; words = countWords(t2); }
    cost = r2.cost >= cost ? r2.cost : cost + r2.cost; turns += r2.turns; // claude's cost is cumulative over a resumed session
  }
  send({ kind: 'done', text, cost, turns, error: !text, subtype: text ? 'success' : r.code ? 'stopped' : 'error', words, limit });
  res.end();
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
async function runPlanTask(res, body) {
  const { task, provider = 'claude', model = 'haiku', effort = 'low', maxBudgetUsd = 0.75, sessionId, localVision = false, useVision = true, visionUrl, visionModel } = body;
  const vision = visionCfg({ visionUrl, visionModel });
  const visionEnv = { ...visionEnvFor(vision) };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = tap({ mode: 'plan', provider, model: modelFor(provider, model, vision).model, effort, resume: !!sessionId }, ev => res.write(`data: ${JSON.stringify(ev)}\n\n`));
  res.on('close', () => child?.kill('SIGINT')); // panel closed -> stop driving, whichever phase is active
  const st = { labels: {}, q: '' };
  send({ kind: 'start', text: `${model} · ${effort} effort · plan mode${!useVision ? ' · vision off' : ''}${localVision ? ' · local vision' : ''} · $${maxBudgetUsd} cap` });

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
      allowedTools: ['Bash(opencli browser --session task *)', 'Bash(opencli browser --session instructions *)', 'Bash(opencli browser --session vm *)', 'Bash(ttw *)', 'Bash(labctl *)', ...(grantRead ? [`Read(/${SHOTS}/**)`] : [])],
      maxBudgetUsd: Math.max(0.1, (Number(maxBudgetUsd) || 0.75) - planRun.cost), env: visionEnv, send, st,
    });
    send({ kind: 'done', text: fb.finalText, cost: planRun.cost + fb.cost, turns: planRun.turns + fb.turns, error: fb.isError, subtype: fb.isError ? 'error' : 'success' });
    res.end();
  }

  send({ kind: 'step', text: '📝 Planning this step...' });
  const planBudget = Math.min(0.15, Number(maxBudgetUsd) || 0.75);
  planRun = await spawnClaudeCollect({
    wrapped: `Sessions "instructions" and "vm" are already bound. Plan the next part of this task: ${task}`,
    provider, model, effort, systemPrompt: PROMPT_PLAN, tools: 'Bash', sessionId,
    allowedTools: ['Bash(opencli browser --session instructions *)', 'Bash(labctl vm look *)'],
    maxBudgetUsd: planBudget, env: visionEnv, send, st,
  });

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
    child = c;
    let buf = '', last = null;
    c.stdout.on('data', d => {
      buf += d; const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) {
        if (!l.trim()) continue;
        try { const j = JSON.parse(l); j.progress ? send({ kind: 'step', text: j.answer ? `${stepText(j.step)} → ${j.answer}` : stepText(j.step) }) : (last = j); } catch {}
      }
    });
    c.on('close', () => { if (child === c) child = null; resolveExec(last ?? { ok: false, error: 'exec-plan produced no result' }); });
  });

  if (execResult.ok) {
    send({ kind: 'done', text: `Plan executed successfully (${execResult.stepsRun} steps, $${planRun.cost.toFixed(3)}). This section's VM actions are done — check the lab's own Verify/Next button yourself, or ask me to continue.`, cost: planRun.cost, turns: planRun.turns, subtype: 'success' });
    return res.end();
  }
  send({ kind: 'step', text: `✗ Plan failed at step ${execResult.failedStep}: ${execResult.actual || execResult.error}. Falling back to the full agent to diagnose and fix.` });
  return fallback(execResult);
}

http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && !origin.startsWith('chrome-extension://')) return json(res, 403, { error: 'bad origin' });
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: 'bad token' });
  const path = new URL(req.url, 'http://x').pathname;
  if (req.method === 'GET' && path === '/health') {
    const [doc, ver] = await Promise.all([run('opencli', ['doctor']), run('claude', ['--version'])]);
    return json(res, 200, { ok: !/\[(MISSING|FAIL)\]/.test(doc) && /\d/.test(ver), opencli: doc.trim(), claude: ver.trim(), busy: !!child,
      vision: { url: VISION_URL, model: VISION_MODEL } }); // defaults shown as placeholders in the panel
  }
  if (req.method === 'POST' && path === '/task') {
    const body = await readBody(req);
    if (!body.task?.trim()) return json(res, 400, { error: 'empty task' });
    if (body.sessionId && !/^[0-9a-f-]{36}$/.test(body.sessionId)) return json(res, 400, { error: 'bad sessionId' });
    if (denied(body.tabUrl)) return json(res, 403, { error: `denylisted site: ${new URL(body.tabUrl).hostname}` });
    if (child) return json(res, 409, { error: 'a task is already running' });
    if (body.writing) return runWriting(res, body);
    return startTask(res, body);
  }
  if (req.method === 'POST' && path === '/lab/plan') {
    const body = await readBody(req);
    if (!body.task?.trim()) return json(res, 400, { error: 'empty task' });
    if (body.sessionId && !/^[0-9a-f-]{36}$/.test(body.sessionId)) return json(res, 400, { error: 'bad sessionId' });
    if (child) return json(res, 409, { error: 'a task is already running' });
    return runPlanTask(res, body);
  }
  if (req.method === 'POST' && path === '/lab/bind') {
    const body = await readBody(req);
    if (!LAB_SESSIONS.includes(body.session)) return json(res, 400, { error: `session must be one of: ${LAB_SESSIONS.join(', ')}` });
    // Binds whatever tab is currently active -- the panel must have focused the right
    // window/tab (chrome.windows.update + chrome.tabs.update) immediately before this call.
    const out = await run('opencli', ['browser', '--session', body.session, 'bind']);
    try { return json(res, 200, JSON.parse(out)); } catch { return json(res, 502, { error: out.trim() }); }
  }
  if (req.method === 'POST' && path === '/lab/vision/unload') {
    // Reloading takes a few seconds, so free the model's memory as soon as the user unchecks Local vision.
    // Over HTTP (oMLX's unload endpoint), so it also works when oMLX runs on another machine.
    const v = visionCfg(await readBody(req));
    const out = await fetch(`${v.url}/models/${encodeURIComponent(v.model)}/unload`, { method: 'POST', headers: visionHeaders })
      .then(r => r.text()).catch(e => String(e));
    return json(res, 200, { unloaded: true, out: out.trim().slice(0, 200) });
  }
  if (req.method === 'POST' && path === '/lab/vision/test') {
    // Settings "Test" button: is the server reachable, and does it have the model?
    const v = visionCfg(await readBody(req));
    const base = v.url;
    try {
      const r = await fetch(base + '/models', { headers: visionHeaders, signal: AbortSignal.timeout(6000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}${r.status === 401 ? ' (set LABCTL_VISION_KEY)' : ''}`);
      const names = (await r.json()).data?.map(m => m.id) ?? [];
      return json(res, 200, { reachable: true, base, model: v.model, hasModel: names.includes(v.model), models: names.length });
    } catch (e) { return json(res, 200, { reachable: false, base, model: v.model, error: String(e.message || e).slice(0, 120) }); }
  }
  if (req.method === 'POST' && path === '/bedrock/check') {
    const r = await bedrockCheck((await readBody(req)).model);
    emit('check', { k: 'bedrock_check', ...r });
    return json(res, 200, r);
  }
  if (req.method === 'GET' && path === '/stats') return json(res, 200, await stats(new URL(req.url, 'http://x').searchParams.get('session')));
  if (req.method === 'POST' && path === '/stop') {
    // SIGINT first so claude saves the session; a run stuck in a slow model call (local 12B) ignores it for minutes, so then kill it.
    if (child) { const c = child; c.kill('SIGINT'); setTimeout(() => c.exitCode === null && c.kill('SIGKILL'), 3000); }
    await unbind();
    for (const s of LAB_SESSIONS) await run('opencli', ['browser', '--session', s, 'unbind']);
    return json(res, 200, { stopped: true });
  }
  json(res, 404, { error: 'not found' });
}).listen(PORT, '127.0.0.1', () => console.log(`Take the Wheel runner on http://127.0.0.1:${PORT}\nToken (paste into the side panel): ${TOKEN}`));
