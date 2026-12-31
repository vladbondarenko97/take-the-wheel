// Lets the agent (which speaks Anthropic's Messages API) use any server that speaks OpenAI's Chat Completions: requests are
// translated on the way out, the streamed answer on the way back.
const textOf = c => typeof c === 'string' ? c : (c ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
const image = b => ({ type: 'image_url', image_url: { url: b.source.type === 'url' ? b.source.url : `data:${b.source.media_type};base64,${b.source.data}` } });
const user = parts => ({ role: 'user', content: parts.every(p => p.type === 'text') ? parts.map(p => p.text).join('\n') : parts });

// A model's reasoning stays here, by tool call: some servers want it back with the next request, while handing it to the agent as
// "thinking" would put blocks in the conversation that Claude rejects when the user switches back to it.
const reasoning = new Map();
export function toChat(b, model) {
  const messages = [], sys = typeof b.system === 'string' ? b.system : textOf((b.system ?? []).filter(x => !/^x-anthropic-/.test(x.text)));
  if (sys) messages.push({ role: 'system', content: sys });
  for (const m of b.messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    if (m.role === 'assistant') {
      const calls = blocks.filter(x => x.type === 'tool_use').map(x => ({ id: x.id, type: 'function', function: { name: x.name, arguments: JSON.stringify(x.input ?? {}) } }));
      const think = calls.map(c => reasoning.get(c.id)).find(Boolean);
      messages.push({ role: 'assistant', content: textOf(blocks) || (calls.length ? null : ''), ...(think ? { reasoning_content: think } : {}), ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    const rest = []; // tool answers must directly follow the call; a picture can only come from the user
    for (const x of blocks) {
      if (x.type === 'text') rest.push({ type: 'text', text: x.text });
      else if (x.type === 'image') rest.push(image(x));
      else if (x.type === 'tool_result') {
        const pics = Array.isArray(x.content) ? x.content.filter(c => c.type === 'image') : [];
        messages.push({ role: 'tool', tool_call_id: x.tool_use_id, content: (x.is_error ? 'ERROR: ' : '') + (textOf(x.content) || (pics.length ? '(the image follows)' : '(no output)')) });
        rest.push(...pics.map(image));
      }
    }
    if (rest.length) messages.push(user(rest));
  }
  const tools = (b.tools ?? []).filter(t => t.input_schema).map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })), c = b.tool_choice;
  return { model, messages, stream: true, stream_options: { include_usage: true }, ...(b.max_tokens ? { max_tokens: b.max_tokens } : {}), ...(b.temperature != null ? { temperature: b.temperature } : {}), ...(b.stop_sequences?.length ? { stop: b.stop_sequences } : {}),
    ...(tools.length ? { tools, ...(c ? { tool_choice: c.type === 'any' ? 'required' : c.type === 'tool' ? { type: 'function', function: { name: c.name } } : c.type } : {}) } : {}) };
}
export const withoutImages = body => ({ ...body, messages: body.messages.map(m => Array.isArray(m.content) ? user(m.content.map(p => p.type === 'image_url' ? { type: 'text', text: '(a picture was here, but this model cannot see pictures: use `ttw state` or `ttw text`)' } : p)) : m) });

// OpenAI's stream (async iterable of bytes) -> Anthropic's stream events.
export async function* toEvents(stream, model) {
  const id = 'msg_' + Math.random().toString(36).slice(2), calls = [], dec = new TextDecoder(); let open = null, index = -1, stop = null, usage = {}, buf = '', thought = '', pinged = Date.now();
  yield { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } };
  const block = function* (type, start) { if (open === type) return; if (open) yield { type: 'content_block_stop', index }; open = type; index++; yield { type: 'content_block_start', index, content_block: start }; };
  for await (const chunk of stream) {
    buf += dec.decode(chunk, { stream: true }); const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) {
      if (!l.startsWith('data:')) continue; const s = l.slice(5).trim(); if (!s || s === '[DONE]') continue;
      const j = JSON.parse(s); if (j.error) throw Error(j.error.message ?? JSON.stringify(j.error));
      if (j.usage) usage = j.usage; const ch = j.choices?.[0]; if (!ch) continue; const d = ch.delta ?? {}, think = d.reasoning_content ?? d.reasoning;
      if (typeof think === 'string' && think) { thought += think; if (Date.now() - pinged > 5000) { pinged = Date.now(); yield { type: 'ping' }; } }
      if (d.content) { yield* block('text', { type: 'text', text: '' }); yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: d.content } }; }
      for (const t of d.tool_calls ?? []) { const c = calls[t.index ?? 0] ??= { id: '', name: '', args: '' }; c.id ||= t.id ?? ''; c.name ||= t.function?.name ?? ''; c.args += t.function?.arguments ?? ''; }
      if (ch.finish_reason) stop = ch.finish_reason;
    }
  }
  for (const [i, c] of calls.entries()) if (c) { c.id ||= `${id}_${i}`; if (thought) { reasoning.set(c.id, thought); if (reasoning.size > 500) reasoning.delete(reasoning.keys().next().value); } }
  if (!stop && !calls.length && index < 0) throw Error('the server closed the answer before sending anything');
  for (const [i, c] of calls.filter(Boolean).entries()) { // sent whole: pieces of several calls can arrive mixed
    yield* block('tool' + i, { type: 'tool_use', id: c.id, name: c.name, input: {} }); yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: c.args || '{}' } };
  }
  if (open) yield { type: 'content_block_stop', index };
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  yield { type: 'message_delta', delta: { stop_reason: calls.length ? 'tool_use' : stop === 'length' ? 'max_tokens' : 'end_turn', stop_sequence: null }, usage: { input_tokens: (usage.prompt_tokens ?? 0) - cached, cache_read_input_tokens: cached, output_tokens: usage.completion_tokens ?? 0 } };
  yield { type: 'message_stop' };
}
export async function toMessage(events) {
  let msg; for await (const e of events) {
    if (e.type === 'message_start') msg = e.message;
    else if (e.type === 'content_block_start') msg.content.push({ ...e.content_block });
    else if (e.type === 'content_block_delta') { const b = msg.content[e.index], d = e.delta; if (d.type === 'text_delta') b.text += d.text; else b.input = JSON.parse(d.partial_json); }
    else if (e.type === 'message_delta') { msg.stop_reason = e.delta.stop_reason; msg.usage = e.usage; }
  }
  return msg;
}

const quirks = new Map(); // server + model -> what it turned out not to accept
// Serves one Anthropic request from an OpenAI server. `base` includes the version (https://api.example.com/v1).
export async function serve(req, res, body, { base, key, model }) {
  const fail = (code, message, headers = {}) => { if (res.headersSent) { res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message } })}\n\n`); return res.end(); } res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify({ type: 'error', error: { type: code === 401 ? 'authentication_error' : code === 429 ? 'rate_limit_error' : code < 500 ? 'invalid_request_error' : 'api_error', message } })); };
  if (/count_tokens/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ input_tokens: Math.ceil(JSON.stringify(body).length / 4) })); } // ponytail: rough guess, the server has no such call
  const gone = new AbortController(); res.on('close', () => gone.abort());
  const q = quirks.get(base + model) ?? {}; quirks.set(base + model, q);
  try {
    const chat = toChat(body, model), pics = chat.messages.some(m => Array.isArray(m.content)); let r;
    for (let i = 0; i < 4; i++) {
      let b = q.blind ? withoutImages(chat) : chat;
      if (q.completionTokens) { const { max_tokens, ...rest } = b; b = { ...rest, max_completion_tokens: max_tokens }; }
      if (q.noUsage) { const { stream_options, ...rest } = b; b = rest; }
      r = await fetch(base + '/chat/completions', { method: 'POST', signal: gone.signal, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(b) });
      if (r.ok) break;
      const text = await r.text(), can = r.status >= 400 && r.status < 500 && ![401, 402, 403, 429].includes(r.status) || r.status === 500 && pics;
      if (can && !q.completionTokens && /max_completion_tokens/.test(text)) q.completionTokens = true;
      else if (can && !q.noUsage && /stream_options/.test(text)) q.noUsage = true;
      else if (can && pics && !q.blind && /image|vision|multimodal|mmproj|content/i.test(text)) q.blind = true;
      else return fail(r.status, text.slice(0, 600), r.headers.get('retry-after') ? { 'retry-after': r.headers.get('retry-after') } : {});
    }
    if (!r.ok) return fail(r.status, 'the server kept refusing the request');
    const ev = toEvents(r.body, model);
    if (!body.stream) { const msg = await toMessage(ev); res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(msg)); }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for await (const e of ev) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  } catch (e) { if (!gone.signal.aborted) fail(502, `could not reach ${new URL(base).host}: ${e.cause?.message ?? e.message}`); }
}
