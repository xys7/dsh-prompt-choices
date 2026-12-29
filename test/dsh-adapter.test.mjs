import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { handleRequest, resolveModel, readRecentTurns } from '../adapters/dsh/host.js';

const MODEL = { provider: 'deepseek-account', model: 'deepseek-v4-flash' };

/** Start the adapter's handler on an ephemeral port (real HTTP, real JSON). */
async function withServer(ctx, options, run) {
  const server = http.createServer((req, res) => { void handleRequest(ctx, req, res, options); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await run(base); } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function post(base, body) {
  const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

/** A fake DSH llm service: streams chunks like a real adapter. */
function fakeLlm(behaviour) {
  return {
    stream(options) {
      return (async function* () {
        const result = await behaviour(options);
        if (result.error) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: result.error, message: result.message ?? 'boom' } } };
          return;
        }
        const text = result.text;
        // Deliberately split across deltas and a final authoritative block-end.
        const cut = Math.floor(text.length / 2);
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: text.slice(0, cut) };
        yield { type: 'text-delta', index: 0, text: text.slice(cut) };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: result.finish ?? 'stop' } };
      })();
    },
  };
}

function ctxWith(llm, extra = {}) {
  const services = { llm, agents: { get: () => undefined }, agentDefaultModel: { currentSelection: () => MODEL }, ...extra };
  return { get: (name) => services[name] };
}

test('POST optimizes with the DSH model route and returns three faithful candidates', async () => {
  const calls = [];
  const llm = fakeLlm(async (options) => {
    calls.push(options);
    const direction = options.system.includes('subtraction') ? 'A'
      : options.system.includes('engineering task brief') ? 'B' : 'C';
    return { text: JSON.stringify({ prompt: `请把 src/auth/login.ts 的 login 函数改为支持重试 3 次（${direction}）。` }) };
  });
  await withServer(ctxWith(llm), {}, async (base) => {
    const { status, body } = await post(base, { draft: '把 src/auth/login.ts 的 login 函数改成支持重试 3 次的版本', model: MODEL, locale: 'zh' });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.candidates.length, 3);
    assert.deepEqual(body.candidates.map((c) => c.id), ['concise', 'structured', 'outcome']);
    assert.ok(body.candidates.every((c) => c.ok === true && c.prompt.includes('src/auth/login.ts')));
    assert.equal(calls.length, 3);
    // Same route and no invented provider settings in the request body
    assert.ok(calls.every((c) => c.provider === MODEL.provider && c.model === MODEL.model && c.maxTokens === 4096));
    assert.ok(calls.every((c) => c.messages[0].role === 'user' && c.system.includes('JSON')));
  });
});

test('side-call uses the least advertised reasoning effort instead of the session max effort', async () => {
  const seen = [];
  const llm = fakeLlm(async (options) => { seen.push(options.reasoningEffort); return { text: '{"prompt":"\u7a33\u5b9a\u6392\u5e8f"}' }; });
  llm.resolveModelInfo = async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'max' }], defaultEffort: 'max' } });
  await withServer(ctxWith(llm), {}, async (base) => {
    const { status } = await post(base, { draft: '写个稳定排序', model: { provider: 'p', model: 'm', reasoningEffort: 'max' } });
    assert.equal(status, 200);
    assert.deepEqual(seen, ['low', 'low', 'low']);
  });
  const seen2 = [];
  const plain = fakeLlm(async (options) => { seen2.push(options.reasoningEffort); return { text: '{"prompt":"稳定排序"}' }; });
  plain.resolveModelInfo = async () => ({});
  await withServer(ctxWith(plain), {}, async (base) => {
    await post(base, { draft: '写个稳定排序', model: { provider: 'p', model: 'm', reasoningEffort: 'max' } });
    assert.deepEqual(seen2, [undefined, undefined, undefined]);
  });
});

test('the live agent model selection wins over a stale page reading', async () => {
  const fakeAgent = { model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } };
  const ctx = ctxWith(fakeLlm(async () => ({ text: '{"prompt":"x"}' })), { agents: { get: (id) => id === 's1' ? fakeAgent : undefined } });
  assert.deepEqual(resolveModel(ctx, { model: MODEL }, 's1'), { provider: 'deepseek', model: 'deepseek-chat' });
  // Unknown session: page reading is used next
  assert.deepEqual(resolveModel(ctx, { model: MODEL }, 's2'), MODEL);
  // Neither: the default route
  assert.deepEqual(resolveModel(ctx, {}, 's2'), MODEL);
});

test('no model route anywhere is a clear 503', async () => {
  const ctx = { get: (name) => name === 'llm' ? fakeLlm(async () => ({ text: '{}' })) : undefined };
  await withServer(ctx, {}, async (base) => {
    const { status, body } = await post(base, { draft: '写个排序', sessionId: 'cold' });
    assert.equal(status, 503);
    assert.equal(body.error.code, 'model-unavailable');
  });
});

test('empty draft, bad JSON and oversized bodies are rejected', async () => {
  const ctx = ctxWith(fakeLlm(async () => ({ text: '{}' })));
  await withServer(ctx, {}, async (base) => {
    assert.equal((await post(base, { draft: '   ' })).body.error.code, 'empty-draft');
    assert.equal((await post(base, { draft: 'x'.repeat(6001) })).status, 413);
    const bad = await fetch(base, { method: 'POST', body: '{oops' });
    assert.equal((await bad.json()).error.code, 'invalid-json');
    const get = await fetch(base);
    assert.equal(get.status, 405);
  });
});

test('partial provider failure returns the working versions and reports the failed code', async () => {
  const llm = fakeLlm(async (options) => options.system.includes('engineering task brief')
    ? { error: 'RATE_LIMIT', message: 'slow down' }
    : { text: '{"prompt":"写一个稳定排序"}' });
  await withServer(ctxWith(llm), {}, async (base) => {
    const { status, body } = await post(base, { draft: '写个稳定排序', model: MODEL });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    const byId = Object.fromEntries(body.candidates.map((c) => [c.id, c]));
    assert.equal(byId.structured.ok, false);
    assert.equal(byId.structured.issues[0].code, 'rate-limited');
    assert.equal(byId.concise.ok, true);
    assert.equal(body.usage.failed, 1);
  });
});

test('a max-tokens finish marks that version as not applicable', async () => {
  const llm = fakeLlm(async () => ({ text: '{"prompt":"写一个稳定排序"', finish: 'max-tokens' }));
  await withServer(ctxWith(llm), {}, async (base) => {
    const { body } = await post(base, { draft: '写个稳定排序', model: MODEL, strategies: ['concise'] });
    assert.equal(body.candidates.length, 1);
    assert.equal(body.candidates[0].ok, false);
  });
});

test('server timeout returns 504 with a stable code', async () => {
  const hangingLlm = { stream(options) { return (async function* () {
    await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
    yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } };
  })(); } };
  await withServer(ctxWith(hangingLlm), { timeoutMs: 60 }, async (base) => {
    const { status, body } = await post(base, { draft: '写个排序', model: MODEL });
    assert.equal(status, 504);
    assert.equal(body.error.code, 'model-timeout');
  });
});

test('crash of the stream surfaces as a mapped model error, not a hung request', async () => {
  const brokenLlm = { stream() { return (async function* () { throw Object.assign(new Error('no credentials'), { code: 'MISSING_CREDENTIAL' }); })(); } };
  await withServer(ctxWith(brokenLlm), {}, async (base) => {
    const { body } = await post(base, { draft: '写个排序', model: MODEL });
    assert.equal(body.ok, true);
    assert.ok(body.candidates.every((c) => c.ok === false && c.issues[0].code === 'model-not-authorized'));
  });
});

test('recent session context is read as text only and never blocks', async () => {
  const session = { readEvents: async () => [
    { type: 'user/message', data: { content: [{ type: 'text', text: '帮我把刚才那个登录页改好看点' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的，我先看了 LoginView。' }] } } },
    { type: 'tool/result', data: { content: [{ type: 'text', text: 'should not be included' }] } },
  ] };
  const ctx = ctxWith(fakeLlm(async () => ({ text: '{"prompt":"x"}' })), { agents: { get: () => ({ session }) } });
  const turns = await readRecentTurns(ctx, 's1');
  assert.deepEqual(turns.map((t) => t.role), ['user', 'assistant']);
  assert.ok(turns[1].text.includes('LoginView'));
  assert.ok(!turns.some((t) => t.text.includes('should not be included')));
  // not live -> [] and no throw
  assert.deepEqual(await readRecentTurns(ctxWith(fakeLlm(async () => ({ text: '' }))), 'gone'), []);
  // broken session read -> []
  const bad = ctxWith(fakeLlm(async () => ({ text: '' })), { agents: { get: () => ({ session: { readEvents: async () => { throw new Error('nope'); } } }) } });
  assert.deepEqual(await readRecentTurns(bad, 's1'), []);
});

test('withContext forwards capped context into every strategy prompt', async () => {
  const systems = [];
  const llm = fakeLlm(async (options) => {
    systems.push(options.messages[0].content[0].text);
    return { text: '{"prompt":"把刚才那个登录页改好看点：请优化 LoginView 的视觉层级（保留原意）。"}' };
  });
  const session = { readEvents: async () => [
    { type: 'user/message', data: { content: [{ type: 'text', text: '上一个话题是登录页的主题色换成蓝色' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已了解，主题色定为蓝色。' }] } } },
  ] };
  const ctx = ctxWith(llm, { agents: { get: () => ({ session }) } });
  await withServer(ctx, {}, async (base) => {
    const without = await post(base, { draft: '把刚才那个登录页改好看点', model: MODEL, sessionId: 's1' });
    assert.equal(without.status, 200);
    assert.ok(systems.every((s) => !s.includes('主题色换成蓝色')));
    systems.length = 0;
    const withCtx = await post(base, { draft: '把刚才那个登录页改好看点', model: MODEL, sessionId: 's1', withContext: true });
    assert.equal(withCtx.status, 200);
    assert.equal(systems.length, 3);
    assert.ok(systems.every((s) => s.includes('最近的对话') && s.includes('主题色换成蓝色') && s.includes('originalPrompt')));
  });
});

test('recent context skips the draft being optimized and keeps both ends of long turns', async () => {
  const long = '开头交代背景。' + '中间细节。'.repeat(180) + '最后请把登录按钮改成蓝色。';
  const session = { readEvents: async () => [
    { type: 'user/message', data: { content: [{ type: 'text', text: '上一个问题：帮我改风格' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: long }] } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '把刚才那个改成蓝色' }] } },
  ] };
  const ctx = ctxWith(fakeLlm(async () => ({ text: '{"prompt":"x"}' })), { agents: { get: () => ({ session }) } });
  const all = await readRecentTurns(ctx, 's1');
  assert.equal(all.length, 3);
  // The long assistant turn keeps head and tail instead of slicing the ask away.
  const assistant = all.find((turn) => turn.role === 'assistant');
  assert.ok(assistant.text.startsWith('开头交代背景。'));
  assert.ok(assistant.text.endsWith('最后请把登录按钮改成蓝色。'));
  assert.ok(assistant.text.includes(' … '));
  assert.ok(Array.from(assistant.text).length <= 600 + 3);
  // The draft currently being optimized is already sent separately: skip it.
  const filtered = await readRecentTurns(ctx, 's1', '把刚才那个改成蓝色');
  assert.deepEqual(filtered.map((t) => t.role), ['user', 'assistant']);
  assert.ok(!filtered.some((t) => t.text === '把刚才那个改成蓝色'));
  // Without a matching draft nothing is skipped.
  const unrelated = await readRecentTurns(ctx, 's1', '另一段草稿');
  assert.equal(unrelated.length, 3);
});

test('stream:true answers as NDJSON: each candidate arrives as soon as its strategy settles', async () => {
  // structured waits until the test releases it; concise and outcome finish first.
  let releaseStructured;
  const gate = new Promise((resolve) => { releaseStructured = resolve; });
  const llm = fakeLlm(async (options) => {
    const prompt = options.messages[0].content[0].text;
    const isStructured = !prompt.includes('subtraction') && !prompt.includes('outcome');
    if (options.system.includes('engineering task brief')) await gate;
    return { text: JSON.stringify({ prompt: `写一个稳定排序（${isStructured ? 'B' : options.system.includes('subtraction') ? 'A' : 'C'}）` }) };
  });
  await withServer(ctxWith(llm), {}, async (base) => {
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft: '写个稳定排序', model: MODEL, stream: true }) });
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-type').includes('application/x-ndjson'));
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const events = [];
    // Read until the first candidate event arrives (while 'structured' is still blocked).
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        events.push(JSON.parse(buffer.slice(0, at)));
        buffer = buffer.slice(at + 1);
      }
      if (events.some((e) => e.type === 'candidate')) break;
    }
    assert.ok(events.length >= 1, 'at least one progressive event arrived before the slow strategy finished');
    assert.equal(events[0].type, 'candidate');
    assert.ok(['concise', 'outcome'].includes(events[0].candidate.id));
    assert.equal(events[0].candidate.ok, true);
    // Now release the slow strategy and collect the rest.
    releaseStructured();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        events.push(JSON.parse(buffer.slice(0, at)));
        buffer = buffer.slice(at + 1);
      }
    }
    const candidates = events.filter((e) => e.type === 'candidate').map((e) => e.candidate.id);
    assert.equal(candidates.length, 3);
    assert.deepEqual([...candidates].sort(), ['concise', 'outcome', 'structured']);
    const last = events[events.length - 1];
    assert.equal(last.type, 'done');
    assert.equal(last.ok, true);
    assert.equal(last.candidates.length, 3);
    assert.equal(last.model, 'deepseek-account/deepseek-v4-flash');
  });
});

test('plain JSON mode stays the default (no stream flag) and is unchanged', async () => {
  const llm = fakeLlm(async () => ({ text: '{"prompt":"写一个稳定排序"}' }));
  await withServer(ctxWith(llm), {}, async (base) => {
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft: '写个稳定排序', model: MODEL }) });
    assert.ok(response.headers.get('content-type').includes('application/json'));
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.candidates.length, 3);
  });
});

// --------------------------------------------- optimizer-model configuration
import {
  MODEL_CONFIG_PATH, apply, handleModelConfigRequest, readModelCatalog, configuredOptimizerModel,
  assertFixedModelAvailable, normalizeFixedModel,
} from '../adapters/dsh/host.js';

const CATALOG = {
  default: { provider: 'deepseek-official', model: 'deepseek-flash' },
  routableProviders: ['deepseek-official', 'cpa'],
  groups: [
    { id: 'deepseek-official', name: 'DeepSeek 官方', models: [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }] },
    { id: 'cpa', name: 'CPA', models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }, { id: 'gpt-5.2', name: 'GPT-5.2' }] },
  ],
  failures: [{ id: 'broken', name: 'Broken provider', message: 'timeout' }],
};

test('the optimizer-model route GET returns follow-session by default plus DSH available-model catalog', async () => {
  const ctx = ctxWith(fakeLlm(async () => ({ text: '{}' })), { modelController: { catalog: async () => CATALOG } });
  await withServer(ctx, {}, async () => {}); // unused helper warm-up; real route below
  const server = http.createServer((req, res) => { void handleModelConfigRequest(ctx, req, res, {}); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(base, { method: 'GET' });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.model, null);
    assert.deepEqual(body.catalog.groups.map((g) => [g.id, g.models.map((m) => m.id)]), [
      ['deepseek-official', ['deepseek-flash']],
      ['cpa', ['deepseek-v4-pro', 'gpt-5.2']],
    ]);
    assert.deepEqual(body.catalog.failures, [{ id: 'broken', name: 'Broken provider', message: 'timeout' }]);
    const notAllowed = await fetch(base, { method: 'POST' });
    assert.equal(notAllowed.status, 405);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the optimizer-model route falls back to the LLM registry when no modelController is mounted', async () => {
  const llm = fakeLlm(async () => ({ text: '{}' }));
  llm.listProviders = () => [{ id: 'deepseek-account', name: 'DeepSeek 账号' }, { id: 'cpa', name: 'CPA' }];
  llm.listModels = async (provider) => provider === 'cpa'
    ? [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }, { id: 'gpt-5.2', name: 'GPT-5.2' }]
    : [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }];
  const catalog = await readModelCatalog(ctxWith(llm));
  assert.deepEqual(catalog.groups.map((g) => g.id), ['deepseek-account', 'cpa']);
  assert.equal(catalog.groups[1].models[0].name, 'DeepSeek-V4-Pro');
  // No model service at all: undefined, the picker still keeps "follow session".
  assert.equal(await readModelCatalog({ get: () => undefined }), undefined);
});

test('PUT persists the chosen optimizer model through DSH configEditor and rejects unknown models', async () => {
  const ctx = ctxWith(fakeLlm(async () => ({ text: '{}' })), { modelController: { catalog: async () => CATALOG } });
  const saved = [];
  const options = { saveOptimizerModel: async (next) => { saved.push(next); } };
  const server = http.createServer((req, res) => { void handleModelConfigRequest(ctx, req, res, options); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const put = (payload) => fetch(base, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    const ok = await put({ model: { provider: 'cpa', model: 'deepseek-v4-pro' } });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, model: { provider: 'cpa', model: 'deepseek-v4-pro' } });
    assert.deepEqual(saved, [{ provider: 'cpa', model: 'deepseek-v4-pro' }]);
    // Back to follow current session: stored as null.
    const reset = await put({ model: null });
    assert.equal(reset.status, 200);
    assert.deepEqual(saved[1], null);
    // Unknown model / incomplete pair: refused, nothing saved.
    const unknown = await put({ model: { provider: 'nope', model: 'ghost' } });
    assert.equal(unknown.status, 409);
    assert.equal((await unknown.json()).error.code, 'optimizer-model-unavailable');
    const incomplete = await put({ model: { provider: 'cpa' } });
    assert.equal(incomplete.status, 400);
    assert.equal((await incomplete.json()).error.code, 'invalid-model');
    const bad = await fetch(base, { method: 'PUT', body: '{oops' });
    assert.equal((await bad.json()).error.code, 'invalid-json');
    assert.equal(saved.length, 2);
    // Without a config editor the save reports its own code and does not pretend success.
    const noEditor = http.createServer((req, res) => { void handleModelConfigRequest(ctx, req, res, {}); });
    await new Promise((resolve) => noEditor.listen(0, '127.0.0.1', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${noEditor.address().port}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: { provider: 'cpa', model: 'deepseek-v4-pro' } }),
      });
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error.code, 'model-config-no-editor');
    } finally {
      await new Promise((resolve) => noEditor.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a fixed optimizer model overrides the session model for every call and never changes the session selection', async () => {
  const calls = [];
  const llm = fakeLlm(async (options) => {
    calls.push(options);
    return { text: JSON.stringify({ prompt: '稳定排序' }) };
  });
  let selected = false;
  const liveAgent = { model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-v4-flash' }), select: () => { selected = true; } } };
  const ctx = ctxWith(llm, { agents: { get: () => liveAgent } });
  const options = { getOptimizerModel: () => ({ provider: 'cpa', model: 'deepseek-v4-pro' }) };
  await withServer(ctx, options, async (base) => {
    const { status, body } = await post(base, { draft: '写个稳定排序', model: { provider: 'deepseek-account', model: 'deepseek-v4-flash' }, sessionId: 's1' });
    assert.equal(status, 200);
    assert.ok(body.ok === true);
    assert.equal(calls.length, 3);
    assert.ok(calls.every((call) => call.provider === 'cpa' && call.model === 'deepseek-v4-pro'));
    assert.equal(body.model, 'cpa/deepseek-v4-pro');
  });
  assert.equal(selected, false, 'optimization never switches the DSH session model');
  // Null / absent configuration keeps following the live session model.
  assert.equal(configuredOptimizerModel({ optimizerModel: null }), null);
  assert.equal(configuredOptimizerModel({ optimizerModel: { provider: 'cpa', model: 'x' } }).model, 'x');
  assert.deepEqual(configuredOptimizerModel({ getOptimizerModel: () => ({ value: { provider: 'p', model: 'm' }, get() { return this.value; } }) }), { provider: 'p', model: 'm' });
  assert.equal(normalizeFixedModel({ provider: '', model: 'm' }), null);
});

test('a fixed model that left DSH catalog fails clearly before any model call is spent', async () => {
  const calls = [];
  const llm = fakeLlm(async (options) => { calls.push(options); return { text: '{"prompt":"x"}' }; });
  llm.listProviders = () => [{ id: 'cpa', name: 'CPA' }];
  llm.isModelInCatalog = async (provider, model) => provider === 'cpa' && model === 'deepseek-v4-pro';
  const ctx = ctxWith(llm);
  await withServer(ctx, { getOptimizerModel: () => ({ provider: 'cpa', model: 'removed-model' }) }, async (base) => {
    const { status, body } = await post(base, { draft: '写个稳定排序' });
    assert.equal(status, 503);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'optimizer-model-unavailable');
    assert.ok(body.error.message.includes('cpa/removed-model'));
  });
  await withServer(ctx, { getOptimizerModel: () => ({ provider: 'signed-out', model: 'any' }) }, async (base) => {
    const { status, body } = await post(base, { draft: '写个稳定排序' });
    assert.equal(status, 503);
    assert.equal(body.error.code, 'optimizer-model-unavailable');
  });
  assert.equal(calls.length, 0, 'no request spent on an unavailable fixed model');
  // An explicit per-run pin (e.g. a single retry of a run started with another model) wins over the saved setting.
  const pinned = [];
  const llm2 = fakeLlm(async (options) => { pinned.push(options); return { text: '{"prompt":"写个稳定排序"}' }; });
  llm2.isModelInCatalog = async () => true;
  const ctx2 = ctxWith(llm2);
  await withServer(ctx2, { getOptimizerModel: () => ({ provider: 'cpa', model: 'deepseek-v4-pro' }) }, async (base) => {
    const { status } = await post(base, { draft: '写个稳定排序', strategies: ['concise'], optimizerModel: { provider: 'deepseek-account', model: 'deepseek-v4-flash' } });
    assert.equal(status, 200);
  });
  assert.equal(pinned[0].provider, 'deepseek-account');
  assert.equal(pinned[0].model, 'deepseek-v4-flash');
  // A broken catalog lookup is not fatal: the model call surfaces the authoritative error.
  await assert.doesNotReject(() => assertFixedModelAvailable(ctxWith({ listProviders: () => [{ id: 'cpa' }], isModelInCatalog: async () => { throw new Error('catalog offline'); } }), { provider: 'cpa', model: 'deepseek-v4-pro' }));
});

test('apply registers the optimize and optimizer-model routes and saves through ctx.configEditor.edit', async () => {
  const routes = [];
  const edits = [];
  const ctx = {
    webServer: { register: (route) => { routes.push(route); return () => {}; } },
    effect: (fn) => fn(),
    fiber: { entry: { id: 'include:prompt-choices' } },
    get: (name) => name === 'configEditor' ? { edit: async (entry, change) => { edits.push({ entry, current: { maxTokens: 4096, timeoutMs: 45000 } }); const next = change({ maxTokens: 4096, timeoutMs: 45000 }, {}); edits[edits.length - 1].next = next; } } : undefined,
    llm: fakeLlm(async () => ({ text: '{}' })),
    agents: { get: () => undefined },
  };
  apply(ctx, { maxTokens: 4096, timeoutMs: 45000, optimizerModel: null });
  assert.deepEqual(routes.map((route) => route.path), ['/plugin/prompt-choices/optimize', MODEL_CONFIG_PATH]);
  assert.ok(routes.every((route) => route.kind === 'exact' && typeof route.handler === 'function'));
  // The save closure keeps other config fields and stores the pair or null.
  const saveOption = routes[1].handler.toString();
  assert.ok(saveOption.includes('handleModelConfigRequest'));
  // Exercise the option closure directly through a fake request context.
  const request = { method: 'PUT', on(event, fn) { if (event === 'data') fn(Buffer.from(JSON.stringify({ model: { provider: 'cpa', model: 'deepseek-v4-pro' } }))); if (event === 'end') fn(); if (event === 'error') return; }, destroy() {} };
  const chunks = [];
  const response = { writableEnded: false, headersSent: false, writeHead(status) { this.status = status; }, end(body) { chunks.push(body); this.writableEnded = true; } };
  routes[1].handler(request, response);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(response.status, 200);
  assert.equal(edits.length, 1);
  assert.deepEqual(edits[0].next, { maxTokens: 4096, timeoutMs: 45000, optimizerModel: { provider: 'cpa', model: 'deepseek-v4-pro' } });
  assert.equal(edits[0].entry.id, 'include:prompt-choices');
});
