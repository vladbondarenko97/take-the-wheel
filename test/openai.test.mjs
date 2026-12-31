// The translator between the agent (Anthropic's API) and OpenAI-style servers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { toChat, toEvents, toMessage, serve } from '../runner/openai.mjs';
const sse = l => (async function* () { const s = l.map(x => `data: ${typeof x === 'string' ? x : JSON.stringify(x)}\n\n`).join(''); for (let i = 0; i < s.length; i += 7) yield new TextEncoder().encode(s.slice(i, i + 7)); })(); // cut in odd places
const d = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });

test('a tool call and its answer, with a picture, both ways', async () => {
  const msg = await toMessage(toEvents(sse([d({ reasoning_content: 'hmm' }), d({ content: 'Looking é' }), d({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'Bash', arguments: '{"comm' } }] }), d({ tool_calls: [{ index: 1, id: 'c2', function: { name: 'Read', arguments: '{}' } }] }), d({ tool_calls: [{ index: 0, function: { arguments: 'and":"ttw look"}' } }] }), d({}, 'tool_calls'), { choices: [], usage: { prompt_tokens: 100, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 60 } } }, '[DONE]']), 'm'));
  assert.deepEqual(msg.content, [{ type: 'text', text: 'Looking é' }, { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ttw look' } }, { type: 'tool_use', id: 'c2', name: 'Read', input: {} }]);
  assert.equal(msg.stop_reason, 'tool_use'); assert.deepEqual(msg.usage, { input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 9 });
  const c = toChat({ max_tokens: 9, system: [{ type: 'text', text: 'x-anthropic-billing-header: a' }, { type: 'text', text: 'Be brief' }], tools: [{ name: 'Bash', input_schema: {} }, { type: 'web_search_20250305', name: 'web_search' }], tool_choice: { type: 'any' },
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: msg.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA' } }] }, { type: 'tool_result', tool_use_id: 'c2', content: 'no', is_error: true }] }] }, 'm');
  assert.deepEqual(c.messages.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'user']); assert.equal(c.messages[0].content, 'Be brief'); assert.equal(c.messages[2].reasoning_content, 'hmm');
  assert.equal(c.messages[4].content, 'ERROR: no'); assert.equal(c.messages[5].content[0].image_url.url, 'data:image/png;base64,AA'); assert.equal(c.tools.length, 1); assert.equal(c.tool_choice, 'required');
});
test('errors and a server that cannot see pictures', async () => {
  let seen = [], mode = 'blind';
  const up = http.createServer((q, r) => { let b = ''; q.on('data', x => b += x); q.on('end', () => { seen.push([q.url, q.headers.authorization, b]); if (mode === 'limit') { r.writeHead(429, { 'retry-after': '3' }); return r.end('slow down'); } if (b.includes('image_url')) { r.writeHead(400); return r.end('this model does not support image input'); } r.writeHead(200); r.end(`data: ${JSON.stringify(d({ content: 'ok' }, 'stop'))}\n\ndata: [DONE]\n\n`); }); });
  await new Promise(r => up.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${up.address().port}/v1`;
  const us = http.createServer(async (q, r) => { let b = ''; for await (const x of q) b += x; serve(q, r, JSON.parse(b), { base, key: 'k', model: 'm' }); }); await new Promise(r => us.listen(0, '127.0.0.1', r));
  const ask = content => fetch(`http://127.0.0.1:${us.address().port}/v1/messages`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content }] }) });
  const pic = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA' } }];
  assert.equal((await (await ask(pic)).json()).content[0].text, 'ok'); assert.equal(seen.length, 2); assert.match(seen[1][2], /cannot see pictures/); assert.equal(seen[0][0] + seen[0][1], '/v1/chat/completionsBearer k');
  await (await ask(pic)).text(); assert.equal(seen.length, 3, 'remembers it');
  mode = 'limit'; const r = await ask('hi'); assert.equal(r.status, 429); assert.equal(r.headers.get('retry-after'), '3'); assert.equal((await r.json()).error.type, 'rate_limit_error');
  up.close(); up.closeAllConnections(); const g = await ask('hi'); assert.equal(g.status, 502); us.close(); us.closeAllConnections();
});
