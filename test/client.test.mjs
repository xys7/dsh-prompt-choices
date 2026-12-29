import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SOURCE = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');

/**
 * Load client.js in an isolated VM with a fake React and a fake fetch. The
 * module factory only defines functions and returns its registration, so a
 * tiny React stub is enough to reach the exported test surface.
 */
function loadClient() {
  const pending = [];
  const fetch = (url, init) => new Promise((resolve, reject) => {
    const entry = { url, init, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, signal: init?.signal, resolve, reject, aborted: false };
    if (init.signal !== undefined) {
      init.signal.addEventListener('abort', () => {
        entry.aborted = true;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }, { once: true });
    }
    pending.push(entry);
  });
  let registration;
  // When non-null, hooks route to a tiny persistent hook runtime so a test can
  // render the same component across several prop snapshots (item 3 below).
  const hookRuntime = { current: null };
  const React = {
    createElement: (type, props, ...children) => ({ $$el: true, type, props: { ...(props || {}), children } }),
    Fragment: Symbol('Fragment'),
    Component: class { constructor(props) { this.props = props; } },
    useCallback: (fn) => fn,
    useEffect: (fn, deps) => (hookRuntime.current === null ? undefined : hookRuntime.current.useEffect(fn, deps)),
    useRef: (value) => (hookRuntime.current === null ? { current: value } : hookRuntime.current.useRef(value)),
    useState: (value) => (hookRuntime.current === null ? [value, () => {}] : hookRuntime.current.useState(value)),
    useSyncExternalStore: (_subscribe, getSnapshot) => {
      // Optionally emulate React's dev-runtime invariant: getSnapshot() must
      // return the same reference until the store actually changes, otherwise
      // React re-renders forever and finally throws (which unmounts the slot).
      if (hookRuntime.current !== null && hookRuntime.current.strictSnapshots === true) {
        const first = getSnapshot();
        const second = getSnapshot();
        if (!Object.is(first, second)) throw new Error('The result of getSnapshot should be cached to avoid an infinite loop');
        return second;
      }
      return getSnapshot();
    },
  };
  const keyListeners = new Map();
  const sandbox = {
    console,
    fetch,
    AbortController,
    setTimeout,
    clearTimeout,
    navigator: {},
    addEventListener: (type, fn) => {
      if (!keyListeners.has(type)) keyListeners.set(type, new Set());
      keyListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => { keyListeners.get(type)?.delete(fn); },
    requestAnimationFrame: () => 0,
    TextDecoder,
    Map, Set, Promise, JSON, Object, Array, Number, Math, String, RegExp, Error, Uint16Array,
  };
  sandbox.window = sandbox;
  sandbox.__ModuleLoader__ = { load(entry) { registration = entry; } };
  sandbox.__DPC_TEST__ = true;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'client.js' });
  assert.equal(registration.id, 'dsh-prompt-choices');
  const registrationValue = registration.factory((name) => {
    if (name === 'react') return React;
    throw new Error(`unexpected require ${name}`);
  });
  assert.ok(registrationValue.__test__, 'test surface must be exposed when __DPC_TEST__ is set');
  /** Dispatch a synthetic keydown to every listener the client registered (capture or bubble). */
  const dispatchKey = (event) => {
    let prevented = false;
    let stopped = false;
    const full = {
      altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false,
      target: { tagName: 'BODY' },
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
      ...event,
    };
    for (const fn of [...(keyListeners.get('keydown') ?? [])]) fn(full);
    return { prevented, stopped };
  };
  return { ...registrationValue.__test__, pending, registration: registrationValue, hookRuntime, dispatchKey, sandbox };
}

/** A fake NDJSON response whose events the test can push one at a time. */
function createNdjsonStream() {
  const encoder = new TextEncoder();
  const queue = [];
  let waiting = null;
  let ended = false;
  return {
    response: {
      status: 200,
      headers: new Headers({ 'content-type': 'application/x-ndjson; charset=utf-8' }),
      body: {
        getReader() {
          return {
            async read() {
              if (queue.length > 0) return { done: false, value: queue.shift() };
              if (ended) return { done: true, value: undefined };
              return new Promise((resolve) => { waiting = resolve; });
            },
          };
        },
      },
      async json() { throw new Error('stream response has no JSON body'); },
    },
    /** Push one or more NDJSON events (objects or raw strings); a newline is appended. */
    push(...events) {
      for (const event of events) queue.push(encoder.encode(`${typeof event === 'string' ? event : JSON.stringify(event)}\n`));
      if (waiting !== null) { const resolve = waiting; waiting = null; resolve({ done: false, value: queue.shift() }); }
    },
    end() { ended = true; if (waiting !== null) { const resolve = waiting; waiting = null; resolve({ done: true, value: undefined }); } },
  };
}

/** Flatten a stub React element tree into its text-bearing nodes. */
function flatten(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const child of node) flatten(child, out); return out; }
  if (node.$$el !== true) return out;
  const { type, props } = node;
  if (type === Symbol.for('ignored')) return out;
  if (typeof type === 'function') {
    if (type.prototype && type.prototype.render) {
      // Class component (EntryBoundary): render its current state tree.
      const instance = new type(props);
      instance.props = props;
      if (instance.state === undefined) instance.state = {};
      return flatten(instance.render(), out);
    }
    return flatten(type(props), out);
  }
  if (typeof type === 'symbol') return flatten(props.children, out); // Fragment
  return flatten(props.children, out);
}

/** Mount the plugin's two slot entries against a fake DSH slot context. */
function mount(client, active = 'zh') {
  const entries = {};
  const ctx = {
    effect: (fn) => fn(),
    locale: (() => { const stable = { active }; return { register: () => () => {}, subscribe: () => () => {}, getSnapshot: () => stable }; })(),
    slots: {
      inject: (_name, factory) => factory(),
      register: (definition, component) => { entries[definition.name] = component; return () => {}; },
    },
  };
  client.registration.apply(ctx);
  return entries;
}

function renderEntry(entry, props) {
  return flatten(entry(props));
}

const MODEL = { provider: 'p', model: 'm' };
const STRATEGIES = [
  { id: 'concise', label: '精准直给', description: '' },
  { id: 'structured', label: '结构清晰', description: '' },
  { id: 'outcome', label: '目标导向', description: '' },
];
const response = (candidates) => ({ status: 200, json: async () => ({ ok: true, candidates, model: 'p/m' }) });
const candidatesFor = (draft) => STRATEGIES.map((s) => ({
  id: s.id, label: s.label, description: '', prompt: `${s.label}：${draft}`, ok: true, issues: [],
}));

test('a run started in session A completes after visiting B and is there when A comes back', async () => {
  const client = loadClient();
  const { store, recordFor, startRun } = client;
  const draftA = '把 src/app.ts 的 retry 改成 3 次';
  const runA = startRun({ draft: draftA, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A' });
  assert.equal(client.pending.length, 1);
  const requestA = client.pending[0];
  assert.equal(recordFor('A').phase, 'running');
  // "Switch" to B: DSH would mount B's components; nothing about A is reset or aborted here.
  assert.equal(requestA.signal.aborted, false);
  assert.equal(recordFor('A').phase, 'running');
  // A's response arrives late while the user is in B.
  requestA.resolve(response(candidatesFor(draftA)));
  await runA;
  const a = store.runs.get('A');
  assert.equal(a.phase, 'done');
  assert.equal(a.busy, false);
  assert.equal(a.baseDraft, draftA);
  assert.ok(STRATEGIES.every((s) => a.candidates[s.id].ok === true));
  assert.equal(a.selected, 'concise');
  // B has no run yet, so B's button is idle rather than showing A's panel.
  assert.equal(recordFor('B').phase, 'idle');
  assert.deepEqual(Object.keys(recordFor('B').candidates), []);
});

test('runs in two sessions are independent; cancelling A never aborts B', async () => {
  const client = loadClient();
  const { recordFor, startRun, cancelRun } = client;
  const runA = startRun({ draft: '草稿 A', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A' });
  const runB = startRun({ draft: '草稿 B', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'B' });
  assert.equal(client.pending.length, 2);
  const [requestA, requestB] = client.pending;
  assert.notEqual(recordFor('A').controller, recordFor('B').controller);
  // Only the explicit "取消" aborts; closing the panel does not (separate test).
  cancelRun('A');
  assert.equal(requestA.signal.aborted, true);
  assert.equal(requestB.signal.aborted, false);
  assert.equal(recordFor('A').phase, 'idle');
  assert.equal(recordFor('A').hidden, false);
  assert.equal(recordFor('B').phase, 'running');
  await runA;
  assert.equal(recordFor('A').phase, 'idle');
  assert.equal(recordFor('A').candidates.requestId, undefined);
  assert.deepEqual(Object.keys(recordFor('A').candidates), []);
  requestB.resolve(response(candidatesFor('草稿 B')));
  await runB;
  assert.equal(recordFor('B').phase, 'done');
  assert.equal(recordFor('A').phase, 'idle');
});

test('a late response after an explicit cancel or a newer run in the same session is ignored', async () => {
  const client = loadClient();
  const { recordFor, startRun, cancelRun } = client;
  const first = startRun({ draft: '旧草稿', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A' });
  const request1 = client.pending[0];
  cancelRun('A');
  // Resolve the aborted request's promise anyway (a misbehaving transport).
  request1.resolve(response(candidatesFor('旧草稿')));
  await first;
  assert.equal(recordFor('A').phase, 'idle');
  assert.deepEqual(Object.keys(recordFor('A').candidates), []);

  const second = startRun({ draft: '第一轮', rev: 2, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A' });
  const request2 = client.pending[1];
  const third = startRun({ draft: '第二轮', rev: 3, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A' });
  const request3 = client.pending[2];
  request2.resolve(response(candidatesFor('第一轮')));
  await second;
  assert.equal(recordFor('A').phase, 'running', 'stale first reply must not settle the newer run');
  request3.resolve(response(candidatesFor('第二轮')));
  await third;
  assert.equal(recordFor('A').phase, 'done');
  assert.equal(recordFor('A').baseDraft, '第二轮');
  assert.ok(Object.values(recordFor('A').candidates).every((c) => c.prompt.includes('第二轮')));
});

test('failed and partial runs settle into the owning session only', async () => {
  const client = loadClient();
  const { recordFor, startRun } = client;
  const run = startRun({ draft: '草稿', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A' });
  const request = client.pending[0];
  request.resolve({ status: 200, json: async () => ({ ok: true, model: 'p/m', candidates: [
    { id: 'concise', label: '精准直给', prompt: 'ok 版本', ok: true, issues: [] },
    { id: 'structured', label: '结构清晰', prompt: '', ok: false, issues: [{ code: 'rate-limited', severity: 'error', message: 'busy' }] },
    { id: 'outcome', label: '目标导向', prompt: '', ok: false, issues: [{ code: 'truncated', severity: 'error' }] },
  ] }) });
  await run;
  const a = recordFor('A');
  assert.equal(a.phase, 'done');
  assert.equal(a.selected, 'concise');
  assert.equal(a.note.tone, 'warn');
  assert.match(a.note.text, /1 个版本已就绪/);
  assert.equal(recordFor('B').phase, 'idle');
});

test('writeDraft passes only the command token, not the whole claim object', () => {
  const client = loadClient();
  const calls = [];
  const actions = { setDraft: (value) => { calls.push(value); } };
  client.writeDraft(actions, '/goal 改写后的文本', {
    text: '/goal 原稿',
    references: [{ source: 'file', ref: 'a', offset: 6, length: 4, label: 'a', clipboardText: 'a.ts' }],
    command: { name: 'goal', token: '/goal ', hint: 'x', attachments: true },
  }, '/goal ');
  assert.equal(calls.length, 1);
  // Compare structurally: the arrays/objects were created inside the VM realm.
  assert.equal(JSON.stringify(calls[0]), JSON.stringify({ text: '/goal 改写后的文本', references: [], command: { token: '/goal ' } }));
});

/** Props a fake DSH composer gives the panel entry for one session's live draft. */
function panelProps(sessionId, world) {
  return {
    sessionId, inputActions: { setDraft: (value) => { world.writes.push({ sessionId, value }); } },
    useInput: (selector) => selector(world.drafts[sessionId]),
  };
}

test('panel renders the completed run of the session it belongs to, with no stale overwrite', async () => {
  const client = loadClient();
  const entries = mount(client);
  assert.ok(entries['conversation.input.right'], 'button entry registered');
  assert.ok(entries['conversation.input.overlay'], 'panel entry registered');
  const drafts = {
    A: { draft: '把 src/app.ts 的 retry 改成 3 次', draftRev: 1, phase: 'plain', occurrences: [], claim: undefined },
    B: { draft: '做点别的', draftRev: 1, phase: 'plain', occurrences: [], claim: undefined },
  };
  const world = { drafts, writes: [] };
  // While B is visible, A's panel entry must not show A's results.
  const draftA = drafts.A.draft;
  const run = client.startRun({ draft: draftA, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draftA, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draftA)));
  await run;
  const panelB = renderEntry(entries['conversation.input.overlay'], panelProps('B', world));
  assert.equal(panelB.length, 0, 'panel is closed for session B');
  const panelA = renderEntry(entries['conversation.input.overlay'], panelProps('A', world));
  const textA = panelA.join('');
  assert.match(textA, /选择一份改写稿/);
  // The first ready candidate (concise) is selected and its rewritten prompt is shown.
  assert.ok(textA.includes('精准直给：把 src/app.ts 的 retry 改成 3 次'), 'selected candidate prompt is rendered');
  assert.ok(textA.includes('用这一版替换输入框'), 'apply button text present');
  assert.ok(!textA.includes('做点别的'));
  // Replace in A writes only A's composer, never B's.
  const button = panelA.find((node) => node === '用这一版替换输入框');
  assert.ok(button, 'apply button offered for a ready, faithful candidate');
  assert.equal(world.writes.length, 0);
});

test('panel warns (yellow) instead of blocking when a rewrite drops a soft number', async () => {
  const client = loadClient();
  const draft = '把超时改成 30 秒，重试 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  // Use the real engine to produce the candidate shape the host would return.
  const { buildCandidate, STRATEGIES: ENGINE_STRATEGIES } = await import('../engine/index.js');
  const candidate = buildCandidate(ENGINE_STRATEGIES[0], draft, JSON.stringify({ prompt: '把超时改成若干秒，重试 3 次' }), { locale: 'zh' });
  assert.equal(candidate.ok, true);
  assert.ok(candidate.warnings.some((w) => w.code === 'missing-numbers'));
  assert.equal(candidate.warnings.find((w) => w.code === 'missing-numbers').tokens[0].category, 'quantity');
  // Chinese unit 秒 classifies the bare 30 as a quantity (带单位数值).
  const candidate2 = candidate;
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response([candidate2, { ...candidate2, id: 'structured' }, { ...candidate2, id: 'outcome' }]));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  // Warnings are folded into one expandable strip whose collapsed summary
  // already says what kind of change happened (not just a count).
  const collapsed = harness.text(harness.render());
  assert.ok(collapsed.includes('改写有 1 项提醒：数字可能被改了（点开核对）'), 'collapsed summary names the kind of change');
  assert.ok(!collapsed.includes('改写稿没有原样保留原稿里的这些数字'), 'details hidden while collapsed');
  assert.ok(collapsed.includes('用这一版替换输入框'), 'soft number loss does not block replacement');
  assert.ok(!collapsed.includes('因此不能替换'));
  assert.ok(!collapsed.includes('已保留原稿中的具体事实'), 'positive confirmation suppressed while warnings exist');
  // Expand.
  const toggle = harness.buttons(harness.render()).find((b) => String(b.props.className ?? '').includes('dpc-warn-toggle'));
  assert.ok(toggle, 'warning strip toggle exists');
  assert.equal(toggle.props['aria-expanded'], false);
  toggle.props.onClick();
  const expanded = harness.text(harness.render());
  assert.ok(expanded.includes('数字可能被改了'), 'plain-language title appears after expanding');
  assert.ok(expanded.includes('改写稿没有原样保留原稿里的这些数字'), 'detail explains what it means');
  assert.ok(expanded.includes('原稿里的：'), 'evidence is labelled as coming from the draft');
  assert.ok(expanded.includes('30（带单位数值）'), 'the numbers are listed with a human-readable kind');
  assert.ok(expanded.includes('这只是提醒，不会阻止你使用这一版'), 'advice states it does not block');
});

test('multiple warnings fold into one strip and token lists state the remainder instead of cutting silently', () => {
  const client = loadClient();
  const draft = '写个脚本';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const tokens = Array.from({ length: 11 }, (_, i) => ({ value: `N${i + 1}`, kind: 'number', category: 'count' }));
  const candidate = {
    id: 'concise', label: '精准直给', description: '', prompt: '写一个稳定的脚本并加上日志、参数校验、错误处理、重试与取消，输出完整代码。'.repeat(1) + '附'.repeat(600), ok: true, issues: [],
    warnings: [
      { code: 'missing-numbers', tokens },
      { code: 'new-concrete-tokens', tokens: [{ value: '/api/x', kind: 'url' }] },
      { code: 'length-inflated', limit: 50 },
    ],
  };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response([candidate, { ...candidate, id: 'structured' }, { ...candidate, id: 'outcome' }]));
  return run.then(async () => {
    const harness = createPanelHarness(client, 'A', world);
    const collapsed = harness.buttons(harness.render());
    const strips = collapsed.filter((b) => String(b.props.className ?? '').includes('dpc-warn-toggle'));
    assert.equal(strips.length, 1, 'all warnings share one strip');
    assert.ok(harness.text(strips[0]).includes('改写有 3 项提醒：数字可能被改了、多出了原稿没有的内容 等'), 'several warnings are summarized by name');
    strips[0].props.onClick();
    const expanded = harness.text(harness.render());
    assert.ok(expanded.includes('多出了原稿没有的内容'));
    assert.ok(expanded.includes('篇幅比原稿长了很多'));
    assert.ok(expanded.includes('改写稿里出现了原稿没有提到的具体内容'));
    // 11 missing numbers: 8 shown + explicit "3 more not shown", never a silent cut.
    assert.ok(expanded.includes('N8'));
    assert.ok(!expanded.includes('N9'));
    assert.ok(expanded.includes('还有 3 处未显示'));
  });
});

test('panel shows truncation, not a dropped-fact claim, when the reply hit the token limit', async () => {
  const client = loadClient();
  const entries = mount(client);
  const draft = '帮我排查登录失败：\n1. 先看浏览器控制台报错\n2. 再检查服务端日志里的 requestId';
  const drafts = { A: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined } };
  const world = { drafts, writes: [] };
  const { buildCandidate, STRATEGIES: ENGINE_STRATEGIES } = await import('../engine/index.js');
  const candidate = buildCandidate(ENGINE_STRATEGIES[1], draft, JSON.stringify({ prompt: '## 目标\n排查登录失败。\n- 先看浏览器控制台报错\n- 再检查服务端日志里的 requestId' }), { locale: 'zh', truncated: true });
  assert.equal(candidate.ok, false);
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response([candidate, { ...candidate, id: 'concise' }, { ...candidate, id: 'outcome' }]));
  await run;
  const text = renderEntry(entries['conversation.input.overlay'], panelProps('A', world)).join('');
  assert.ok(text.includes('模型输出达到长度上限'), 'truncation is the headline issue');
  assert.ok(!text.includes('可能丢失了原稿里的具体内容'), 'not misreported as dropped facts');
  assert.ok(!text.includes('用这一版替换输入框'), 'truncated output cannot be applied');
});

test('panel offers to put the original draft back when the composer lost it', async () => {
  const client = loadClient();
  const entries = mount(client);
  const original = '把 src/app.ts 的 retry 改成 3 次';
  // The composer is empty when the user comes back — the reported data-loss case.
  const drafts = { A: { draft: '', draftRev: 2, phase: 'plain', occurrences: [], claim: undefined } };
  const world = { drafts, writes: [] };
  const run = client.startRun({ draft: original, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: original, references: [] } });
  client.pending[0].resolve(response(candidatesFor(original)));
  await run;
  const text = renderEntry(entries['conversation.input.overlay'], panelProps('A', world)).join('');
  assert.ok(text.includes('输入框里的草稿现在是空的'), 'loss notice shown');
  assert.ok(text.includes('把原草稿放回输入框'), 'restore action offered');
  assert.ok(!text.includes('用这一版替换输入框'), 'replace is withheld while the composer is empty');

  // Same scenario, but find and click the restore button in the full rendered tree.
  // Walk the real component output, expanding EntryBoundary (the registered wrapper).
  const expand = (node) => {
    if (Array.isArray(node)) return node.map(expand);
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      if (node.type.prototype && node.type.prototype.render) {
        const instance = new node.type({ ...node.props, children: node.props.children?.[0] });
        instance.props = { ...node.props, children: node.props.children?.[0] };
        instance.state = instance.state ?? {};
        return expand(instance.render ? instance.render() : instance.props.children);
      }
      return expand(node.type(node.props));
    }
    if (Array.isArray(node.props?.children)) return { ...node, props: { ...node.props, children: node.props.children.map(expand) } };
    return node;
  };
  const toText = (node) => {
    if (Array.isArray(node)) return node.map(toText).join('');
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (node && node.$$el === true && Array.isArray(node.props?.children)) return node.props.children.map(toText).join('');
    return '';
  };
  const buttons = [];
  const walk = (node) => {
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    if (!node || typeof node !== 'object') return;
    if (node.type === 'button') buttons.push(node);
    if (Array.isArray(node.props?.children)) for (const child of node.props.children) walk(child);
  };
  const expanded = expand(entries['conversation.input.overlay'](panelProps('A', world)));
  walk(expanded);
  const restore = buttons.find((node) => toText(node) === '把原草稿放回输入框');
  assert.ok(restore, 'restore button exists in the rendered panel');
  restore.props.onClick();
  assert.equal(world.writes.length, 1);
  assert.equal(world.writes[0].sessionId, 'A');
  const written = world.writes[0].value;
  assert.equal(typeof written === 'string' ? written : written.text, original);
});

/**
 * Minimal persistent hook runtime for one stateful panel render tree. Only
 * the hooks the panel uses are implemented: useState/useRef/useEffect.
 */
function createHookRuntime() {
  const stores = new Map();
  let current = null;
  const storeFor = (key) => {
    let store = stores.get(key);
    if (store === undefined) {
      store = { hooks: new Map(), index: 0, effects: [], pendingEffects: [] };
      stores.set(key, store);
    }
    return store;
  };
  return {
    begin(key = 'default') { current = storeFor(key); current.index = 0; current.pendingEffects = []; },
    useState(initial) {
      const state = current;
      const i = state.index; state.index += 1;
      if (!state.hooks.has(i)) state.hooks.set(i, { value: typeof initial === 'function' ? initial() : initial });
      const slot = state.hooks.get(i);
      return [slot.value, (next) => { state.hooks.set(i, { value: typeof next === 'function' ? next(slot.value) : next }); }];
    },
    useRef(initial) {
      const state = current;
      const i = state.index; state.index += 1;
      if (!state.hooks.has(i)) state.hooks.set(i, { value: { current: initial } });
      return state.hooks.get(i).value;
    },
    useEffect(fn, deps) {
      const state = current;
      const i = state.index; state.index += 1;
      const prev = state.hooks.get(i);
      const changed = prev === undefined || deps === undefined || prev.deps === undefined
        || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed && prev !== undefined && typeof prev.cleanup === 'function') {
        try { prev.cleanup(); } catch { /* ignore */ }
      }
      state.hooks.set(i, { deps, cleanup: prev?.cleanup });
      if (changed) state.pendingEffects.push({ index: i, fn });
    },
    flush() {
      for (const { index, fn } of current.pendingEffects.splice(0)) {
        const cleanup = fn();
        const slot = current.hooks.get(index);
        if (slot !== undefined) slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
      }
    },
  };
}

/** Render the panel entry as a persistent component with live props. */
function createPanelHarness(client, sessionId, world) {
  const entries = mount(client, world.locale === 'en' ? 'en' : 'zh');
  const React = client.React;
  const runtime = createHookRuntime();
  client.hookRuntime.current = runtime;
  let lastTree = null;
  const expandNode = (node) => {
    if (Array.isArray(node)) return node.map(expandNode);
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      if (node.type.prototype && node.type.prototype.render) {
        const instance = new node.type(node.props);
        instance.props = node.props;
        instance.state = instance.state ?? {};
        return expandNode(instance.render());
      }
      runtime.begin(`screen:${sessionId}:${node.type}`);
      const out = node.type(node.props);
      runtime.flush();
      lastTree = out;
      return expandNode(out);
    }
    if (Array.isArray(node.props?.children)) return { ...node, props: { ...node.props, children: node.props.children.map(expandNode) } };
    return node;
  };
  return {
    render(nextWorld = world) {
      client.hookRuntime.current = runtime;
      const props = {
        sessionId, inputActions: { setDraft: (value) => { nextWorld.writes.push({ sessionId, value }); } },
        useInput: (selector) => selector(nextWorld.input),
        useSession: (selector) => selector(nextWorld.session ?? {}),
        useSessions: (selector) => selector(nextWorld.sessions ?? { phase: 'ready', ids: ['A', 'B'], byId: { A: {}, B: {} } }),
      };
      const out = entries['conversation.input.overlay'](props);
      const expanded = expandNode(out);
      lastTree = out;
      return expanded;
    },
    text(node) {
      const t = (n) => {
        if (n === null || n === undefined) return '';
        if (Array.isArray(n)) return n.map(t).join('');
        if (typeof n === 'string' || typeof n === 'number') return String(n);
        if (n.$$el === true && Array.isArray(n.props?.children)) return n.props.children.map(t).join('');
        return '';
      };
      return t(node);
    },
    buttons(node) {
      const out = [];
      const walk = (n) => {
        if (n === null || n === undefined || typeof n !== 'object') return;
        if (Array.isArray(n)) { for (const c of n) walk(c); return; }
        if (n.type === 'button') out.push(n);
        if (Array.isArray(n.props?.children)) for (const c of n.props.children) walk(c);
      };
      walk(node);
      return out;
    },
  };
}

const LONG_DRAFT = '把 src/app.ts 的 retry 改成 3 次，超时 30 秒，参考 https://example.com/docs/v2 ，并更新 {{component_name}}。请给出修复步骤。';
const LONG_STRATEGIES = STRATEGIES.map((item) => ({ ...item }));

function tick() { return new Promise((resolve) => setTimeout(resolve, 0)); }

/** Pending requests that actually start an optimization (not optimizer-model config reads). */
function optimizeCalls(client) {
  return client.pending.filter((entry) => entry.url === '/plugin/prompt-choices/optimize');
}

test('submit watch reports only a confirmed commit, never manual clearing or a failed send', () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const { observe: w } = client.createSubmitWatch();
  // Normal send: plain -> sending (draft frozen) -> plain with committed draft cleared.
  assert.equal(w('plain', draft), false);
  assert.equal(w('sending', draft), false);
  assert.equal(w('plain', ''), true);
  // Manual deletion never enters a frozen phase.
  const { observe: m } = client.createSubmitWatch();
  assert.equal(m('plain', draft), false);
  assert.equal(m('plain', ''), false);
  // Failed or refused send: frozen phase, then plain with the draft retained.
  const { observe: f } = client.createSubmitWatch();
  assert.equal(f('sending', draft), false);
  assert.equal(f('plain', draft), false);
  // Slash-command path: adjudicating -> submitting -> plain with commit.
  const { observe: c } = client.createSubmitWatch();
  assert.equal(c('adjudicating', '/goal 做某事'), false);
  assert.equal(c('submitting', '/goal 做某事'), false);
  assert.equal(c('plain', ''), true);
  // Typed-during-flight suffix survives the commit: reported once, new tail is not a commit.
  const { observe: t } = client.createSubmitWatch();
  assert.equal(t('sending', draft), false);
  assert.equal(t('plain', '接着写'), true);
  assert.equal(t('plain', ''), false);
});

test('panel closes by itself after a confirmed send, keeps the results, and lets an in-flight run finish', async () => {
  const client = loadClient();
  const draft = LONG_DRAFT;
  const { buildCandidate, STRATEGIES: ENGINE_STRATEGIES } = await import('../engine/index.js');
  const candidates = ENGINE_STRATEGIES.map((strategy) => buildCandidate(strategy, draft, JSON.stringify({ prompt: `请按要求处理：${draft}` }), { locale: 'zh' }));
  assert.ok(candidates.every((c) => c.ok === true));
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: LONG_STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidates));
  await run;
  assert.equal(client.recordFor('A').phase, 'done');

  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const harness = createPanelHarness(client, 'A', world);
  // Baseline: panel open, DSH input still plain and holding the draft.
  let tree = harness.render();
  assert.ok(harness.text(tree).includes('选择一份改写稿'));
  assert.equal(harness.buttons(tree).filter((b) => harness.text(b) === '用这一版替换输入框').length, 1);

  // DSH freezes the composer while sending.
  world.input = { draft, draftRev: 2, phase: 'sending', occurrences: [], claim: undefined };
  tree = harness.render();
  assert.ok(harness.text(tree).includes('选择一份改写稿'), 'still open while the send is in flight');

  // Send accepted: DSH commits the draft (clears the editor, returns to plain).
  world.input = { draft: '', draftRev: 3, phase: 'plain', occurrences: [], claim: undefined };
  harness.render();
  await tick();
  tree = harness.render();
  const a = client.recordFor('A');
  assert.equal(a.phase, 'done', 'results are kept after a confirmed send');
  assert.equal(a.hidden, true, 'panel is tucked away');
  assert.equal(a.sent, true);
  assert.ok(candidates.every((c) => a.candidates[c.id]?.prompt === c.prompt), 'all three candidates survive the send');
  assert.ok(!harness.text(tree).includes('选择一份改写稿'), 'panel no longer rendered');
  // The forced-empty composer must NOT be misread as draft loss: no restore notice ever appears.
  assert.ok(!harness.text(tree).includes('把原草稿放回输入框'));
  // The toolbar can bring the same results back; no new request is made.
  assert.equal(optimizeCalls(client).length, 1);
  client.reopenRun('A');
  tree = harness.render();
  assert.ok(harness.text(tree).includes('选择一份改写稿'), 'reopened panel shows the kept results');
  assert.equal(optimizeCalls(client).length, 1, 'reopening never re-requests');

  // An in-flight run is NOT aborted by a confirmed send; it finishes in the background
  // and its result is stored hidden, reopenable from the toolbar.
  const client2 = loadClient();
  const world2 = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const pendingRun = client2.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: LONG_STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  const harness2 = createPanelHarness(client2, 'A', world2);
  harness2.render();
  world2.input = { draft, draftRev: 2, phase: 'sending', occurrences: [], claim: undefined };
  harness2.render();
  world2.input = { draft: '', draftRev: 3, phase: 'plain', occurrences: [], claim: undefined };
  harness2.render();
  await tick();
  assert.equal(client2.pending[0].signal.aborted, false, 'the send must not abort the background run');
  assert.equal(client2.recordFor('A').phase, 'running');
  assert.equal(client2.recordFor('A').hidden, true);
  assert.equal(client2.recordFor('A').sent, true);
  // Even when the run finishes while the panel is hidden, it stays hidden (no pop-up) and keeps candidates.
  client2.pending[0].resolve(response(candidates));
  await pendingRun;
  const a2 = client2.recordFor('A');
  assert.equal(a2.phase, 'done');
  assert.equal(a2.hidden, true, 'a background completion never re-opens a tucked-away panel');
  assert.equal(a2.sent, true, 'the sent label stays');
  assert.ok(STRATEGIES.every((id) => a2.candidates[id.id]?.ok === true));
  const text2 = harness2.text(harness2.render());
  assert.ok(!text2.includes('选择一份改写稿'));
  client2.reopenRun('A');
  const shown = harness2.text(harness2.render());
  assert.ok(shown.includes('选择一份改写稿'));
  assert.ok(shown.includes('请按要求处理'));
});

test('panel stays open when a send fails or the draft is merely cleared by hand', async () => {
  const client = loadClient();
  const entries = mount(client);
  const draft = LONG_DRAFT;
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const { buildCandidate, STRATEGIES: ENGINE_STRATEGIES } = await import('../engine/index.js');
  const candidates = ENGINE_STRATEGIES.map((strategy) => buildCandidate(strategy, draft, JSON.stringify({ prompt: `请按要求处理：${draft}` }), { locale: 'zh' }));
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: LONG_STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidates));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  harness.render();

  // Failed / refused send: frozen phase then back to plain with the draft still there.
  world.input = { draft, draftRev: 2, phase: 'sending', occurrences: [], claim: undefined };
  harness.render();
  world.input = { draft, draftRev: 3, phase: 'plain', occurrences: [], claim: undefined };
  harness.render();
  await tick();
  assert.equal(client.recordFor('A').phase, 'done', 'failed send keeps the panel');
  assert.ok(harness.text(harness.render()).includes('选择一份改写稿'));

  // User clears the text by hand (no frozen phase): not a send, panel stays.
  world.input = { draft: '', draftRev: 4, phase: 'plain', occurrences: [], claim: undefined };
  harness.render();
  await tick();
  assert.equal(client.recordFor('A').phase, 'done', 'manual clearing is not a send');
  const text = harness.text(harness.render());
  assert.ok(text.includes('选择一份改写稿'));
});

test('panel auto-closes for B after its own send, without touching session A', async () => {
  const client = loadClient();
  const draftA = '把 src/app.ts 的 retry 改成 3 次';
  const draftB = '把 src/server.py 的 timeout 改成 30 秒';
  const { buildCandidate, STRATEGIES: ENGINE_STRATEGIES } = await import('../engine/index.js');
  const make = (draft) => ENGINE_STRATEGIES.map((strategy) => buildCandidate(strategy, draft, JSON.stringify({ prompt: `请按要求处理：${draft}` }), { locale: 'zh' }));
  const runA = client.startRun({ draft: draftA, rev: 1, model: MODEL, locale: 'zh', strategies: LONG_STRATEGIES, sessionId: 'A', origin: { text: draftA, references: [] } });
  client.pending[0].resolve(response(make(draftA)));
  await runA;
  const runB = client.startRun({ draft: draftB, rev: 1, model: MODEL, locale: 'zh', strategies: LONG_STRATEGIES, sessionId: 'B', origin: { text: draftB, references: [] } });
  client.pending[1].resolve(response(make(draftB)));
  await runB;
  assert.equal(client.recordFor('A').phase, 'done');
  assert.equal(client.recordFor('B').phase, 'done');

  // B's panel watches B's own send only.
  const world = { input: { draft: draftB, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const harness = createPanelHarness(client, 'B', world);
  harness.render();
  world.input = { draft: draftB, draftRev: 2, phase: 'sending', occurrences: [], claim: undefined };
  harness.render();
  world.input = { draft: '', draftRev: 3, phase: 'plain', occurrences: [], claim: undefined };
  harness.render();
  await tick();
  assert.equal(client.recordFor('B').hidden, true, 'B panel tucked away by its own send');
  assert.equal(client.recordFor('B').phase, 'done', 'B results kept');
  assert.equal(client.recordFor('A').phase, 'done', 'A untouched');
  assert.equal(client.recordFor('A').hidden, false, 'A panel still visible');
  assert.ok(client.recordFor('A').baseDraft.includes('retry 改成 3 次'));
});

test('clicking "重新生成" starts a second run with the current draft and refreshes the candidates', async () => {
  const client = loadClient();
  const draft = LONG_DRAFT;
  const world = { input: { draft, draftRev: 7, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const { buildCandidate, STRATEGIES: ENGINE_STRATEGIES } = await import('../engine/index.js');
  const make = (prefix) => ENGINE_STRATEGIES.map((strategy) => buildCandidate(strategy, draft, JSON.stringify({ prompt: `${prefix}：请按要求处理：${draft}` }), { locale: 'zh' }));
  const first = make('第一版').map((c) => ({ ...c, prompt: c.prompt.replace('第一版', '') }));
  const run = client.startRun({
    draft, rev: world.input.draftRev, model: MODEL, locale: 'zh', strategies: LONG_STRATEGIES, sessionId: 'A',
    origin: { text: draft, references: [] },
  });
  assert.equal(client.pending.length, 1);
  client.pending[0].resolve(response(first));
  await run;
  assert.equal(client.recordFor('A').phase, 'done');

  const harness = createPanelHarness(client, 'A', world);
  let tree = harness.render();
  assert.ok(harness.text(tree).includes('请按要求处理'));
  const buttons = harness.buttons(tree);
  const regen = buttons.find((b) => harness.text(b) === '重新生成');
  assert.ok(regen, 'regenerate button is rendered');
  assert.equal(regen.props.disabled, false);

  // Clicking must not throw (it previously threw ReferenceError: rev is not defined)
  // and must issue a fresh request owned by the same session.
  const optimizeRequests = () => client.pending.filter((entry) => entry.url === '/plugin/prompt-choices/optimize' && entry.init?.method !== 'GET');
  assert.doesNotThrow(() => regen.props.onClick());
  assert.equal(optimizeRequests().length, 2, 'a second optimize request was sent');
  const second = optimizeRequests()[1];
  assert.equal(second.body.draft, draft);
  assert.deepEqual(second.body.model, MODEL);
  assert.deepEqual(second.body.strategies, ['concise', 'structured', 'outcome']);
  assert.equal(second.body.sessionId, 'A');
  assert.equal(client.recordFor('A').phase, 'running');
  assert.equal(client.recordFor('A').busy, true);
  assert.ok(Object.values(client.recordFor('A').candidates).every((c) => c.pending === true), 'old candidates replaced by pending placeholders');

  // The running panel reflects progress (loading text) and the regenerate control is busy.
  tree = harness.render();
  const text = harness.text(tree);
  assert.ok(text.includes('正在用') || text.includes('生成中'), 'loading state is shown');
  const during = harness.buttons(tree).find((b) => harness.text(b) === '重新生成');
  assert.equal(during, undefined, 'regenerate link is hidden while a new run is in flight');

  // The second run's result replaces the first run's candidates.
  second.resolve(response(make('第二版')));
  await tick();
  tree = harness.render();
  assert.equal(client.recordFor('A').phase, 'done');
  const finalText = harness.text(tree);
  assert.ok(finalText.includes('第二版'), 'new candidates are displayed');
  assert.ok(!finalText.includes('请按要求处理：请按要求处理'), 'old candidates are gone');
});

test('closing the panel never aborts or discards: a live run finishes hidden and can be reopened', async () => {
  const client = loadClient();
  const { recordFor, startRun, closeRun, reopenRun, toastOf } = client;
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const run = startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  const request = client.pending[0];
  closeRun('A', { locale: 'zh' });
  assert.equal(request.signal.aborted, false, 'closing the panel must not abort the request');
  assert.equal(recordFor('A').phase, 'running');
  assert.equal(recordFor('A').hidden, true);
  assert.match(toastOf('A'), /已收起优化面板，生成会在后台继续/);
  // The run finishes while hidden: results are stored, panel stays hidden.
  request.resolve(response(candidatesFor(draft)));
  await run;
  assert.equal(recordFor('A').phase, 'done');
  assert.equal(recordFor('A').hidden, true);
  assert.ok(STRATEGIES.every((s) => recordFor('A').candidates[s.id]?.ok === true));
  assert.equal(client.pending.length, 1, 'no re-request happened');
  // Reopen: same record, panel visible again.
  reopenRun('A');
  assert.equal(recordFor('A').hidden, false);
  assert.equal(client.pending.length, 1);
  // Closing a finished run keeps it reopenable too.
  closeRun('A', { locale: 'zh' });
  assert.equal(recordFor('A').hidden, true);
  assert.equal(recordFor('A').phase, 'done');
  assert.match(toastOf('A'), /已收起优化面板；结果仍保留/);
  reopenRun('A');
  assert.equal(recordFor('A').hidden, false);
});

test('explicit cancel is the only abort: it returns the record to idle with nothing left to reopen', async () => {
  const client = loadClient();
  const { recordFor, startRun, cancelRun } = client;
  const run = startRun({ draft: '草稿', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: '草稿', references: [] } });
  const request = client.pending[0];
  cancelRun('A', 'zh');
  assert.equal(request.signal.aborted, true);
  assert.equal(recordFor('A').phase, 'idle');
  assert.equal(recordFor('A').hidden, false);
  assert.equal(recordFor('A').busy, false);
  assert.equal(recordFor('A').requestId, 2);
  await run;
  assert.equal(recordFor('A').phase, 'idle');
  assert.deepEqual(Object.keys(recordFor('A').candidates), []);
});

test('button entry shows the reopen link for a tucked-away run and brings the panel back', async () => {
  const client = loadClient();
  const entries = mount(client);
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  const buttonProps = {
    sessionId: 'A',
    useInput: (selector) => selector(world.input),
    useProjection: () => undefined,
    inputActions: { setDraft: () => {} },
  };
  // Visible, finished run: normal "优化" button.
  let text = renderEntry(entries['conversation.input.right'], buttonProps).join('');
  assert.ok(text.includes('优化'));
  client.closeRun('A', { locale: 'zh' });
  text = renderEntry(entries['conversation.input.right'], buttonProps).join('');
  assert.ok(text.includes('重新打开优化结果'), 'reopen label appears when parked');
  // Clicking the button reopens instead of starting a new run.
  const tree = entries['conversation.input.right'](buttonProps);
  const collect = (n, out = []) => {
    if (!n || typeof n !== 'object') return out;
    if (Array.isArray(n)) { n.forEach((c) => collect(c, out)); return out; }
    out.push(n);
    if (Array.isArray(n.props?.children)) n.props.children.forEach((c) => collect(c, out));
    return out;
  };
  collect(tree);
  // Find the actual rendered button by walking the function components.
  const seen = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.$$el !== true) return;
    if (typeof node.type === 'function') {
      if (node.type.prototype && node.type.prototype.render) { const inst = new node.type(node.props); inst.props = node.props; inst.state = inst.state ?? {}; visit(inst.render()); return; }
      visit(node.type(node.props));
      return;
    }
    if (node.type === 'button') seen.push(node);
    if (Array.isArray(node.props?.children)) node.props.children.forEach(visit);
  };
  visit(tree);
  const reopenButton = seen.find((b) => JSON.stringify(b.props.children).includes('重新打开优化结果'));
  assert.ok(reopenButton, 'reopen button rendered');
  reopenButton.props.onClick();
  assert.equal(client.recordFor('A').hidden, false);
  assert.equal(client.pending.length, 1, 'reopening never triggers a new request');
  text = renderEntry(entries['conversation.input.right'], buttonProps).join('');
  assert.ok(!text.includes('重新打开优化结果'));
});

test('resting runs are capped by LRU, running runs are never evicted', async () => {
  const client = loadClient();
  const { recordFor, startRun, store, MAX_RESTING_RUNS } = client;
  assert.equal(MAX_RESTING_RUNS, 8);
  // Create 8 finished runs for s0..s7.
  for (let i = 0; i < 8; i += 1) {
    const id = `s${i}`;
    const run = startRun({ draft: `draft ${i}`, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: id });
    client.pending[client.pending.length - 1].resolve(response(candidatesFor(`draft ${i}`)));
    await run;
  }
  assert.equal(store.runs.size, 8);
  // One running run on a 9th session survives the cap, pushing the oldest RESTING one out.
  const live = startRun({ draft: 'live', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'live' });
  assert.equal(store.runs.has('live'), true);
  assert.equal(store.runs.size, 9, 'running run is kept in addition to resting cap');
  // Touch s1 so it becomes most recent; then add another resting run -> s0 (oldest) is evicted, s1 stays.
  const run1 = startRun({ draft: 'again', rev: 2, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 's1' });
  client.pending[client.pending.length - 1].resolve(response(candidatesFor('again')));
  await run1;
  assert.equal(store.runs.has('s0'), true, 'touching s1 makes it recent; no eviction yet at 8 resting');
  const run8 = startRun({ draft: 'new', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 's8' });
  client.pending[client.pending.length - 1].resolve(response(candidatesFor('new')));
  await run8;
  // 9 resting exist now -> oldest resting (s0) evicted, live still present.
  assert.equal(store.runs.size, 9, '8 resting + 1 running');
  assert.equal(store.runs.has('s0'), false, 'oldest resting run evicted');
  assert.equal(store.runs.has('s1'), true, 'touched session kept');
  assert.equal(store.runs.has('live'), true, 'running run never evicted');
  assert.equal(store.runs.has('s8'), true);
  live.catch(() => {});
  client.cancelRun('live');
});

test('a deleted session is dropped (and aborted) once DSH reports the list ready; pending lists drop nothing', async () => {
  const client = loadClient();
  const { recordFor, startRun, store, pruneSessions } = client;
  const runA = startRun({ draft: 'A', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A' }).catch(() => {});
  const runB = startRun({ draft: 'B', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'B' });
  client.pending[1].resolve(response(candidatesFor('B')));
  await runB;
  const pendingList = { phase: 'pending', ids: [], byId: {} };
  pruneSessions(pendingList);
  assert.equal(store.runs.has('A'), true, 'a pending session list must not drop anything');
  assert.equal(store.runs.has('B'), true);
  // Ready list where A was deleted but B remains (byId may also carry retained subagent ids).
  pruneSessions({ phase: 'ready', ids: ['B'], byId: { B: {}, C: {} } });
  assert.equal(store.runs.has('A'), false, 'deleted session removed');
  assert.equal(client.pending[0].signal.aborted, true, 'in-flight run of the deleted session is aborted');
  assert.equal(store.runs.has('B'), true, 'surviving session kept');
  await runA;
  // A session present only in byId (retained subagent) is not treated as deleted.
  const runC = startRun({ draft: 'C', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'C' });
  client.pending[client.pending.length - 1].resolve(response(candidatesFor('C')));
  await runC;
  pruneSessions({ phase: 'ready', ids: ['B'], byId: { B: {}, C: {} } });
  assert.equal(store.runs.has('C'), true);
});

test('a run without a real session id is refused and the button is inert', () => {
  const client = loadClient();
  const { recordFor, startRun, store } = client;
  startRun({ draft: '无会话', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: '' });
  startRun({ draft: '无会话', rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: undefined });
  assert.equal(client.pending.length, 0, 'no request without a session');
  assert.equal(store.runs.size, 0);
  assert.equal(recordFor(undefined).phase, 'idle');
  // The frozen IDLE constant cannot be polluted by a stray patch.
  assert.equal(Object.isFrozen(recordFor(undefined)), true);
  const entries = mount(client);
  const text = renderEntry(entries['conversation.input.right'], {
    sessionId: undefined,
    useInput: (selector) => selector({ draft: '草稿', draftRev: 1, phase: 'plain', occurrences: [] }),
    useProjection: () => undefined,
    inputActions: { setDraft: () => {} },
  });
  const tree = entries['conversation.input.right']({
    sessionId: undefined,
    useInput: (selector) => selector({ draft: '草稿', draftRev: 1, phase: 'plain', occurrences: [] }),
    useProjection: () => undefined,
    inputActions: { setDraft: () => {} },
  });
  const buttons = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.$$el !== true) return;
    if (typeof node.type === 'function') {
      if (node.type.prototype && node.type.prototype.render) { const i = new node.type(node.props); i.props = node.props; i.state = i.state ?? {}; visit(i.render()); return; }
      visit(node.type(node.props)); return;
    }
    if (node.type === 'button') buttons.push(node);
    if (Array.isArray(node.props?.children)) node.props.children.forEach(visit);
  };
  visit(tree);
  const optimize = buttons.filter((b) => String(b.props.className ?? '').includes('dpc-btn') && !String(b.props.className ?? '').includes('dpc-btn-arrow'));
  const arrow = buttons.filter((b) => String(b.props.className ?? '').includes('dpc-btn-arrow'));
  assert.equal(optimize.length, 1);
  assert.equal(optimize[0].props.disabled, true, 'optimize button is inert without a session');
  assert.equal(arrow.length, 1, 'model picker arrow rendered');
  assert.equal(arrow[0].props.disabled, true, 'model picker is inert without a session');
  buttons[0].props.onClick();
  assert.equal(client.pending.length, 0);
  assert.equal(text.length >= 0, true);
});

// ---------------------------------------------------------------- part 二 UX
test('progressive streaming shows a finished version before slower ones finish, and keeps it after done', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const [concise, structured, outcome] = candidatesFor(draft);
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  const req = client.pending[0];
  assert.equal(req.body.stream, true, 'client asks the host for progressive mode');
  const stream = createNdjsonStream();
  req.resolve(stream.response);
  // Only 'concise' has settled so far.
  stream.push({ type: 'candidate', candidate: concise, model: 'p/m' });
  await tick(); await tick(); await tick();
  const mid = client.recordFor('A');
  assert.equal(mid.candidates.concise.ok, true, 'finished candidate delivered while others pending');
  assert.equal(mid.candidates.structured.pending, true);
  assert.equal(mid.candidates.outcome.pending, true);
  assert.equal(mid.selected, 'concise', 'first usable version is previewed immediately');
  assert.equal(mid.phase, 'running', 'run stays live until the slow strategies settle');
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const harness = createPanelHarness(client, 'A', world);
  const midText = harness.text(harness.render());
  assert.ok(midText.includes('精准直给'), 'finished tab is labelled');
  assert.ok(midText.includes('1/3 个版本已就绪，其余仍在生成…'), 'live status is announced');
  assert.ok(harness.buttons(harness.render()).some((b) => harness.text(b) === '用这一版替换输入框'), 'a ready version is usable before all finish');
  // Remaining strategies arrive, then the final done event.
  stream.push(
    { type: 'candidate', candidate: structured, model: 'p/m' },
    { type: 'candidate', candidate: outcome, model: 'p/m' },
    { type: 'done', ok: true, candidates: [concise, structured, outcome], model: 'p/m' },
  );
  stream.end();
  await run;
  const end = client.recordFor('A');
  assert.equal(end.phase, 'done');
  assert.equal(end.streaming, false);
  assert.equal(end.selected, 'concise');
  assert.ok(STRATEGIES.every((s) => end.candidates[s.id]?.ok === true));
  const endText = harness.text(harness.render());
  assert.ok(endText.includes('3 个版本已生成。'));
});

test('an explicit choice is never overridden by a later progressive arrival', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const [concise, structured, outcome] = candidatesFor(draft);
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  const req = client.pending[0];
  const stream = createNdjsonStream();
  req.resolve(stream.response);
  stream.push({ type: 'candidate', candidate: structured, model: 'p/m' });
  await tick(); await tick(); await tick();
  assert.equal(client.recordFor('A').selected, 'structured', 'first usable shown while concise is pending');
  // User explicitly picks concise (still pending) — as the tab click does.
  const harness = createPanelHarness(client, 'A', world);
  harness.render();
  const tab = harness.buttons(harness.render()).find((b) => b.props.role === 'tab' && harness.text(b).includes('精准直给'));
  tab.props.onClick();
  assert.equal(client.recordFor('A').focused, 'concise');
  // New usable arrivals must not steal the preview.
  stream.push(
    { type: 'candidate', candidate: concise, model: 'p/m' },
    { type: 'candidate', candidate: outcome, model: 'p/m' },
    { type: 'done', ok: true, candidates: [concise, structured, outcome], model: 'p/m' },
  );
  stream.end();
  await run;
  assert.equal(client.recordFor('A').selected, 'concise', 'explicit pick survives later arrivals and final settlement');
  harness.render();
  const after = harness.text(harness.render());
  assert.ok(after.includes('精准直给：把 src/app.ts 的 retry 改成 3 次'));
});

test('a failed strategy can be retried alone without touching the other candidates', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const [concise, , outcome] = candidatesFor(draft);
  const failedStructured = { id: 'structured', label: '结构清晰', description: '', prompt: '', ok: false, issues: [{ code: 'rate-limited', severity: 'error', message: 'busy' }] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response([concise, failedStructured, outcome]));
  await run;
  const before = { concise: client.recordFor('A').candidates.concise, outcome: client.recordFor('A').candidates.outcome };
  assert.equal(client.recordFor('A').note.tone, 'warn');
  assert.match(client.recordFor('A').note.text, /2 个版本已就绪/);
  // Retrying a ready candidate is refused.
  await client.retryCandidate('A', 'concise');
  assert.equal(optimizeCalls(client).length, 1, 'ready candidate needs no retry');
  // Open the failed tab: it offers a per-version retry (and the other two stay listed).
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const harness = createPanelHarness(client, 'A', world);
  harness.render();
  const failedTab = harness.buttons(harness.render()).find((b) => b.props.role === 'tab' && harness.text(b).includes('结构清晰 · 未通过'));
  assert.ok(failedTab, 'failed tab is rendered as failed');
  failedTab.props.onClick();
  const retryButton = harness.buttons(harness.render()).find((b) => harness.text(b) === '只重试这一版');
  assert.ok(retryButton, 'the failed version offers a single-version retry button');
  retryButton.props.onClick();
  assert.equal(optimizeCalls(client).length, 2);
  const retryReq = optimizeCalls(client)[1];
  assert.deepEqual(retryReq.body.strategies, ['structured']);
  assert.equal(retryReq.body.draft, draft);
  assert.deepEqual(retryReq.body.model, MODEL);
  assert.equal(client.recordFor('A').retrying.structured, true);
  assert.equal(client.recordFor('A').candidates.structured.pending, true, 'only that tab goes back to pending');
  assert.equal(client.recordFor('A').candidates.concise, before.concise, 'ready candidate untouched');
  assert.equal(client.recordFor('A').candidates.outcome, before.outcome, 'other ready candidate untouched');
  // While retrying, the busy flag stays so closing/should not lose the other results.
  assert.equal(client.recordFor('A').phase, 'running');
  const during = harness.text(harness.render());
  assert.ok(during.includes('结构清晰 · 生成中…'));
  // Resolve the retry with a good candidate for structured.
  const fixed = { ...concise, id: 'structured', label: '结构清晰', prompt: '结构清晰：分三步把 src/app.ts 的 retry 改成 3 次' };
  retryReq.resolve(response([fixed]));
  await tick(); await tick();
  const after = client.recordFor('A');
  assert.equal(after.phase, 'done');
  assert.equal(after.busy, false);
  assert.equal(after.retrying.structured, undefined);
  assert.equal(after.candidates.structured.ok, true);
  assert.equal(after.candidates.structured.prompt, fixed.prompt);
  assert.equal(after.candidates.concise, before.concise);
  assert.equal(after.note, null, 'all three usable now: the partial warning is cleared');
  const text = harness.text(harness.render());
  assert.ok(text.includes('分三步把 src/app.ts 的 retry 改成 3 次'), 'the retried version is previewed after success');
});

test('a single retry failure keeps the other candidates and puts the failure back on its own tab', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const [concise, , outcome] = candidatesFor(draft);
  const failedStructured = { id: 'structured', label: '结构清晰', description: '', prompt: '', ok: false, issues: [{ code: 'rate-limited', severity: 'error', message: 'busy' }] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response([concise, failedStructured, outcome]));
  await run;
  const retryPromise = client.retryCandidate('A', 'structured');
  client.pending[1].resolve({ status: 200, json: async () => ({ ok: false, error: { code: 'rate-limited', message: 'busy' } }) });
  await retryPromise;
  const after = client.recordFor('A');
  assert.equal(after.phase, 'done');
  assert.equal(after.candidates.structured.ok, false);
  assert.equal(after.candidates.structured.issues[0].code, 'rate-limited');
  assert.equal(after.candidates.concise.ok, true);
  assert.equal(after.candidates.outcome.ok, true);
  assert.match(after.note.text, /这一版重试失败/);
  assert.match(after.note.text, /限流/);
});

test('cancel aborts an in-flight single retry as well and resets the record', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const [concise, , outcome] = candidatesFor(draft);
  const failedStructured = { id: 'structured', label: '结构清晰', description: '', prompt: '', ok: false, issues: [{ code: 'rate-limited', severity: 'error' }] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response([concise, failedStructured, outcome]));
  await run;
  const retryPromise = client.retryCandidate('A', 'structured');
  const retryReq = client.pending[1];
  client.cancelRun('A', 'zh');
  assert.equal(retryReq.signal.aborted, true, 'explicit cancel aborts the retry request too');
  assert.equal(client.recordFor('A').phase, 'idle');
  await retryPromise;
  assert.equal(client.recordFor('A').phase, 'idle', 'late retry settlement is ignored after cancel');
});

test('two-level send fallback: an accepted submission echo with an empty composer auto-closes the panel', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  // Baseline: a previously accepted prompt is already listed; no auto-close may trigger from it.
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [], session: { pendingSubmissions: [{ requestId: 'old-1', text: '上一条消息', attachments: [] }] } };
  const harness = createPanelHarness(client, 'A', world);
  harness.render();
  assert.equal(client.recordFor('A').hidden, false, 'existing echoes are not a send');
  // Attachment-only send: no 'sending' phase change is observed, the draft stays
  // empty, but DSH reports a new accepted submission echo.
  world.session = { pendingSubmissions: [{ requestId: 'old-1', text: '上一条消息', attachments: [] }, { requestId: 'new-2', text: '', attachments: [{ type: 'image' }] }] };
  harness.render();
  await tick();
  const rec = client.recordFor('A');
  assert.equal(rec.hidden, true, 'panel tucked away on the authoritative echo');
  assert.equal(rec.sent, true);
  assert.equal(rec.phase, 'done', 'results kept');
  // Self-heal: an error must not leave stale entries blocking retries.
  assert.equal(harness.text(harness.render()).includes('选择一份改写稿'), false);
});

test('send fallback does not fire while the sent text is still in the composer or for a running turn with a typed draft', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const run = client.startRun({ draft, rev: 1, model: 'p/m', locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [], session: { pendingSubmissions: [] } };
  const harness = createPanelHarness(client, 'A', world);
  harness.render();
  // Echo appears while the composer still holds exactly the sent text (not committed yet).
  world.session = { pendingSubmissions: [{ requestId: 'r1', text: draft, attachments: [] }] };
  harness.render();
  await tick();
  assert.equal(client.recordFor('A').hidden, false, 'not a send until the commit is observed');
  // After commit the composer no longer holds it.
  world.input = { draft: '', draftRev: 2, phase: 'plain', occurrences: [], claim: undefined };
  harness.render();
  await tick();
  assert.equal(client.recordFor('A').hidden, true, 'the same echo confirms the send once committed');
  assert.equal(client.recordFor('A').sent, true);
});

test('actionable toast: reopening through the toast button restores the panel without re-requesting', async () => {
  const client = loadClient();
  const entries = mount(client);
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  client.closeRun('A', { locale: 'zh' });
  const entry = client.toastEntryOf('A');
  assert.equal(entry.action, '撤销收起');
  assert.match(entry.text, /结果仍保留/);
  assert.equal(client.pending.length, 1);
  const buttonProps = {
    sessionId: 'A',
    useInput: (selector) => selector({ draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }),
    useProjection: () => undefined, inputActions: { setDraft: () => {} },
  };
  const text = renderEntry(entries['conversation.input.right'], buttonProps).join('');
  assert.ok(text.includes('撤销收起'), 'toast action button label is rendered');
  assert.ok(text.includes('结果仍保留'));
  client.runToastAction('A');
  assert.equal(client.recordFor('A').hidden, false, 'undo restores the panel');
  assert.equal(client.toastOf('A'), null, 'toast dismissed after its action');
  assert.equal(client.pending.length, 1, 'undo never re-requests');
});

test('auto-close after a successful send offers an undo-style reopen in the toast', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  harness.render();
  world.input = { draft, draftRev: 2, phase: 'sending', occurrences: [], claim: undefined };
  harness.render();
  world.input = { draft: '', draftRev: 3, phase: 'plain', occurrences: [], claim: undefined };
  harness.render();
  await tick();
  assert.equal(client.recordFor('A').hidden, true);
  const entry = client.toastEntryOf('A');
  assert.equal(entry.action, '撤销收起');
  client.runToastAction('A');
  assert.equal(client.recordFor('A').hidden, false);
  // Reopened after a send: the sent flag keeps the lost-draft warning away, and
  // all three results are still usable (apply is offered again as a fresh copy).
  const reopened = harness.render();
  assert.ok(!harness.text(reopened).includes('把原草稿放回输入框'));
  assert.equal(client.recordFor('A').sent, true);
});

// --------------------------------------------------- part 二: compare, keys, a11y
test('tabs carry difference badges (+ / −) versus the draft and an accessible suffix', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const rewritten = '请把 src/app.ts 里的 retry 重试次数改成 3 次，并补充超时处理。';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(STRATEGIES.map((s) => ({ id: s.id, label: s.label, prompt: `${rewritten}`, description: '', ok: true, issues: [] }))));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  const tree = harness.render();
  const tabs = harness.buttons(tree).filter((b) => b.props.role === 'tab');
  assert.equal(tabs.length, 3);
  for (const tab of tabs) {
    const text = harness.text(tab);
    assert.match(text, /\+\d+/, 'added-character badge is shown on each ready tab');
    assert.match(text, /−\d+/, 'removed-character badge is shown on each ready tab');
    const summary = client.diffSummary(draft, rewritten);
    assert.ok(tab.props['aria-label'].includes(`新增 ${summary.added} 字、删除 ${summary.removed} 字`), 'screen readers hear the diff summary');
    assert.ok(tab.props['aria-label'].includes('版本：'), 'existing accessible name prefix kept');
  }
  // A failed tab gets a warning badge instead of diff badges.
  const client2 = loadClient();
  const run2 = client2.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client2.pending[0].resolve(response([
    { id: 'concise', label: '精准直给', prompt: rewritten, description: '', ok: true, issues: [] },
    { id: 'structured', label: '结构清晰', prompt: '', description: '', ok: false, issues: [{ code: 'truncated', severity: 'error' }] },
    { id: 'outcome', label: '目标导向', prompt: rewritten, description: '', ok: true, issues: [], warnings: [{ code: 'missing-numbers', tokens: [{ value: '30', kind: 'number' }] }, { code: 'length-inflated', limit: 50 }] },
  ]));
  await run2;
  const h2 = createPanelHarness(client2, 'A', world);
  const tabs2 = h2.buttons(h2.render()).filter((b) => b.props.role === 'tab');
  assert.match(h2.text(tabs2[1]), /!1/, 'failed tab shows a warning badge');
  assert.match(h2.text(tabs2[2]), /!2/, 'a tab with two warnings shows a warning badge with count');
  assert.ok(tabs2[2].props.title.includes('2 项提醒'));
});

test('side-by-side compare view lists every version against the draft and lets the user pick a column', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  // concise and outcome settle; structured still pending while streaming.
  const [concise, structured, outcome] = candidatesFor(draft);
  const stream = createNdjsonStream();
  client.pending[0].resolve(stream.response);
  stream.push({ type: 'candidate', candidate: concise, model: 'p/m' }, { type: 'candidate', candidate: outcome, model: 'p/m' });
  await tick(); await tick(); await tick();
  const harness = createPanelHarness(client, 'A', world);
  harness.render();
  // Switch to compare via its segmented button.
  const compareBtn = harness.buttons(harness.render()).find((b) => harness.text(b) === '并排对比');
  assert.ok(compareBtn, 'compare view toggle exists');
  compareBtn.props.onClick();
  let text = harness.text(harness.render());
  assert.ok(text.includes('并排查看各版本相对原稿的差异'), 'compare hint shown');
  assert.ok(text.includes('结构清晰'), 'pending column title shown');
  assert.ok(text.includes('还在生成…'), 'pending column placeholder shown');
  assert.ok(text.includes('精准直给：把 src/app.ts 的 retry 改成 3 次'), 'ready column shows its rewrite');
  assert.ok(text.includes('目标导向：把 src/app.ts 的 retry 改成 3 次'), 'second ready column shows its rewrite');
  // Pick the outcome column by clicking its header.
  const cols = harness.buttons(harness.render()).filter((b) => b.props.className === 'dpc-colhead');
  assert.equal(cols.length, 3);
  cols[2].props.onClick();
  assert.equal(client.recordFor('A').selected, 'outcome', 'column header selects that version');
  // Finish the stream: structured is ready, compare still works and no pending placeholder remains.
  stream.push({ type: 'candidate', candidate: structured, model: 'p/m' }, { type: 'done', ok: true, candidates: [concise, structured, outcome], model: 'p/m' });
  stream.end();
  await run;
  text = harness.text(harness.render());
  assert.ok(!text.includes('还在生成…'));
  assert.ok(text.includes('结构清晰：把 src/app.ts 的 retry 改成 3 次'));
  assert.ok(text.includes('当前版本'), 'current column marker shown');
});

test('keyboard: Alt+↑/↓ cycles versions, C cycles views, Enter adopts a stable version', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  harness.render();
  // Alt+ArrowDown moves to the next version; Alt+ArrowUp moves back.
  let result = client.dispatchKey({ key: 'ArrowDown', altKey: true });
  assert.equal(result.prevented, true);
  assert.equal(client.recordFor('A').selected, 'structured');
  assert.equal(client.recordFor('A').focused, 'structured', 'keyboard switch counts as an explicit pick');
  client.dispatchKey({ key: 'ArrowDown', altKey: true });
  assert.equal(client.recordFor('A').selected, 'outcome');
  client.dispatchKey({ key: 'ArrowUp', altKey: true });
  assert.equal(client.recordFor('A').selected, 'structured');
  // C cycles highlight -> plain -> compare -> highlight.
  harness.render();
  assert.equal(harness.buttons(harness.render()).find((b) => harness.text(b) === '改动高亮').props['aria-pressed'], 'true');
  client.dispatchKey({ key: 'c' });
  assert.equal(harness.buttons(harness.render()).find((b) => harness.text(b) === '纯文本').props['aria-pressed'], 'true', 'C switches to plain');
  client.dispatchKey({ key: 'C' });
  assert.equal(harness.buttons(harness.render()).find((b) => harness.text(b) === '并排对比').props['aria-pressed'], 'true', 'C again switches to compare');
  client.dispatchKey({ key: 'c' });
  assert.equal(harness.buttons(harness.render()).find((b) => harness.text(b) === '改动高亮').props['aria-pressed'], 'true', 'C wraps back to highlight');
  // Typing shortcuts inside an editable element outside the panel is ignored.
  harness.render();
  const beforeOutside = harness.buttons(harness.render()).map((b) => [b.props.role ?? '', harness.text(b), b.props['aria-pressed']]);
  result = client.dispatchKey({ key: 'c', target: { tagName: 'TEXTAREA' } });
  assert.equal(result.prevented, false);
  const afterOutside = harness.buttons(harness.render()).map((b) => [b.props.role ?? '', harness.text(b), b.props['aria-pressed']]);
  assert.deepEqual(afterOutside, beforeOutside, 'C typed in an outside editor is not a shortcut');
  // Enter on the panel body adopts the selected stable version.
  result = client.dispatchKey({ key: 'Enter', target: { tagName: 'DIV' } });
  assert.equal(result.prevented, true);
  assert.equal(world.writes.length, 1, 'Enter wrote the chosen version');
  assert.ok(String(world.writes[0].value).includes('结构清晰：把 src/app.ts 的 retry 改成 3 次'));
  // Enter never overwrites a draft edited after generation: explicit click only.
  const client2 = loadClient();
  const world2 = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run2 = client2.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client2.pending[0].resolve(response(candidatesFor(draft)));
  await run2;
  world2.input = { draft: draft + '，另外加日志', draftRev: 2, phase: 'plain', occurrences: [], claim: undefined };
  const harness2 = createPanelHarness(client2, 'A', world2);
  harness2.render();
  const blocked = client2.dispatchKey({ key: 'Enter', target: { tagName: 'DIV' } });
  assert.equal(blocked.prevented, false);
  assert.equal(world2.writes.length, 0, 'Enter does not overwrite a changed draft');
  // The explicit "replace anyway" button still works.
  const replaceAnyway = harness2.buttons(harness2.render()).find((b) => harness2.text(b) === '仍然替换当前内容');
  replaceAnyway.props.onClick();
  assert.equal(world2.writes.length, 1, 'explicit click still replaces');
});

test('Escape tucks the panel away even after keyboard shortcuts; Enter on a focused button is not an adopt shortcut', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  harness.render();
  // Enter while a button has focus keeps native button activation: no shortcut adopt.
  const onButton = client.dispatchKey({ key: 'Enter', target: { tagName: 'BUTTON' } });
  assert.equal(onButton.prevented, false);
  assert.equal(onButton.stopped, false, 'native button activation is not stopped by the panel');
  assert.equal(world.writes.length, 0, 'no shortcut adopt happens');
  // Alt+Arrow still switches versions from anywhere.
  client.dispatchKey({ key: 'ArrowDown', altKey: true });
  assert.equal(client.recordFor('A').selected, 'structured');
  // Esc tucks away (keeps results and the background run).
  const esc = client.dispatchKey({ key: 'Escape' });
  assert.equal(esc.prevented, true);
  assert.equal(client.recordFor('A').hidden, true);
  assert.equal(client.recordFor('A').phase, 'done');
  // React re-renders on the store change; the effect cleanup then removes the listeners.
  harness.render();
  assert.equal(client.recordFor('A').selected, 'structured', 'closed panel ignores shortcuts');
  assert.equal(client.dispatchKey({ key: 'ArrowDown', altKey: true }).prevented, false);
  assert.equal(client.dispatchKey({ key: 'c' }).prevented, false);
});

test('dialog is marked as a modal with an accessible live region and shortcut help', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  const tree = harness.render();
  const all = [];
  const collect = (n) => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(collect); return; } all.push(n); if (Array.isArray(n.props?.children)) n.props.children.forEach(collect); };
  collect(tree);
  const dialog = all.find((n) => n.props?.role === 'dialog');
  assert.ok(dialog, 'dialog element rendered');
  assert.equal(dialog.props['aria-modal'], 'true');
  assert.equal(dialog.props.tabIndex, -1);
  const text = harness.text(tree);
  // The harness navigator is `{}` (unknown platform) -> falls back to Alt.
  assert.ok(text.includes('快捷键（面板打开时）：Alt+↑/↓ 切换版本（随时可用，输入框内也生效）· Esc 收起 · C 轮换视图、Enter 采用当前版本（需焦点不在输入框，点一下面板即可）'), 'shortcut help is visible');
  const shortcutLine = all.find((n) => n.props?.['aria-label'] === '键盘快捷键说明');
  assert.ok(shortcutLine, 'shortcut line carries its accessible label');
  const client2 = loadClient();
  const run2 = client2.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client2.pending[0].resolve(response(candidatesFor(draft)));
  await run2;
  const world2 = { input: { draft: '', draftRev: 2, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const h2 = createPanelHarness(client2, 'A', world2);
  const tree2 = h2.render();
  // Live region carries the latest status/note text for screen readers.
  const all2 = [];
  const collect2 = (n) => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(collect2); return; } all2.push(n); if (Array.isArray(n.props?.children)) n.props.children.forEach(collect2); };
  collect2(tree2);
  const live = all2.find((n) => n.props?.['aria-live'] === 'polite');
  assert.ok(live, 'polite live region exists');
  assert.ok(h2.text(live).includes('3 个版本已生成'), 'live region announces completion');
});

test('i18n coverage: zh and en dictionaries expose identical keys and identical placeholders', () => {
  const client = loadClient();
  const { zh, en } = client.DICT;
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(enKeys, zhKeys, 'en dictionary must mirror zh exactly');
  const placeholders = (value) => [...String(value).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
  for (const key of zhKeys) {
    assert.ok(zh[key].trim() !== '' && en[key].trim() !== '', `non-empty value for ${key}`);
    assert.equal(placeholders(en[key]), placeholders(zh[key]), `placeholder mismatch in ${key}`);
  }
  // Every static t('...') key used by the client exists in the dictionary.
  const staticKeys = [...new Set([...SOURCE.matchAll(/\bt\('([a-z][a-z0-9.\-]+)'/g)].map((m) => m[1]))];
  const derived = ['strategy.concise.label', 'strategy.structured.label', 'strategy.outcome.label', 'num.count', 'num.quantity', 'num.duration', 'num.percent', 'num.time', 'issue.model-failed'];
  for (const key of staticKeys) {
    if (derived.includes(key)) continue;
    assert.ok(key in zh, `zh dictionary has key ${key}`);
    assert.ok(key in en, `en dictionary has key ${key}`);
  }
});

test('a broken progressive stream keeps the versions that already arrived and marks the rest retryable', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const [concise] = candidatesFor(draft);
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  const stream = createNdjsonStream();
  client.pending[0].resolve(stream.response);
  stream.push({ type: 'candidate', candidate: concise, model: 'p/m' });
  await tick(); await tick(); await tick();
  assert.equal(client.recordFor('A').candidates.concise.ok, true);
  // The transport dies before the remaining strategies settle.
  stream.push('{"type":"error","ok":false,"code":"network","message":"socket closed"}\n');
  await tick(); await tick(); await tick();
  const rec = client.recordFor('A');
  assert.equal(rec.phase, 'done');
  assert.equal(rec.busy, false);
  assert.equal(rec.candidates.concise.ok, true, 'usable version survives the broken stream');
  assert.equal(rec.candidates.structured.ok, false, 'unsettled strategy is marked failed, not stuck pending');
  assert.equal(rec.candidates.outcome.ok, false);
  assert.match(rec.note.text, /已保留 1 个可用版本/);
  // The structured failure can now be retried alone; only that strategy is re-requested.
  const retryPromise = client.retryCandidate('A', 'structured');
  const retryReq = client.pending[1];
  assert.deepEqual(retryReq.body.strategies, ['structured']);
  retryReq.resolve(response([{ ...concise, id: 'structured', label: '结构清晰', prompt: '结构清晰：把 src/app.ts 的 retry 改成 3 次' }]));
  await retryPromise;
  assert.equal(client.recordFor('A').candidates.structured.ok, true);
  // concise untouched, outcome still retryable.
  assert.equal(client.recordFor('A').candidates.concise.prompt, concise.prompt);
  assert.equal(client.recordFor('A').candidates.outcome.ok, false);
});

test('focus moves into the panel on open (when not editing) and returns to the opener on close', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  // Minimal DOM stub: the opener holds focus before open, the panel takes it.
  const opener = { tagName: 'BUTTON', isConnected: true, focused: false, focus() { this.focused = true; } };
  const tab = { tagName: 'BUTTON', isConnected: true, focused: false, focus() { this.focused = true; } };
  const panelNode = {
    contains: (n) => n === panelNode || n === tab,
    querySelector: (sel) => (sel.includes('tabindex') ? tab : null),
    querySelectorAll: () => [],
    focus() { this.focused = true; },
    focused: false,
  };
  client.sandbox.document = { activeElement: opener, body: { tagName: 'BODY' } };
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  const tree = harness.render();
  const dialogs = [];
  const walk = (n) => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(walk); return; } if (n.props?.role === 'dialog') dialogs.push(n); (Array.isArray(n.props?.children) ? n.props.children : []).forEach(walk); };
  walk(tree);
  assert.equal(dialogs.length, 1);
  // The fake React does not assign ref.current for host elements: emulate that here.
  const refObj = dialogs[0].props.ref;
  refObj.current = panelNode;
  // Close then reopen so the focus effect runs with the DOM node attached.
  client.closeRun('A', { locale: 'zh' });
  harness.render();
  client.reopenRun('A');
  client.sandbox.document.activeElement = opener;
  harness.render();
  assert.equal(tab.focused, true, 'focus lands on the first focusable control when opened from a non-editor');
  client.closeRun('A', { locale: 'zh' });
  harness.render();
  assert.equal(opener.focused, true, 'focus returns to the opener when the panel closes');

  // Tab is trapped inside the panel while open.
  client.reopenRun('A');
  harness.render();
  const focusables = [{ focus() { this.focused = true; }, focused: false }, { focus() { this.focused = true; }, focused: false }];
  panelNode.querySelectorAll = () => focusables;
  client.sandbox.document.activeElement = focusables[1];
  let tabEvent = client.dispatchKey({ key: 'Tab', target: focusables[1] });
  assert.equal(tabEvent.prevented, true, 'Tab on the last focusable wraps');
  assert.equal(focusables[0].focused, true, 'focus wraps to the first control');
  client.sandbox.document.activeElement = focusables[0];
  tabEvent = client.dispatchKey({ key: 'Tab', target: focusables[0], shiftKey: true });
  assert.equal(tabEvent.prevented, true, 'Shift+Tab on the first focusable wraps');
  assert.equal(focusables[1].focused, true, 'focus wraps to the last control');
});

test('diff highlighting is encoded twice: semantic ins/del plus visible +/− symbols', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  const tree = harness.render();
  const all = [];
  const collect = (n) => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(collect); return; } all.push(n); if (Array.isArray(n.props?.children)) n.props.children.forEach(collect); };
  collect(tree);
  const added = all.filter((n) => n.type === 'ins');
  assert.ok(added.length > 0, 'added text is marked with <ins>');
  for (const node of added) {
    assert.ok(harness.text(node).startsWith('+'), 'added text carries a visible + prefix');
    assert.ok(node.props['aria-label'].length > 0);
  }
  for (const node of added) assert.ok(node.props['aria-label'].includes('新增'));
});


// Regression for the "模型调用失败" report: in a real browser EVERY response
// (plain JSON included) exposes a ReadableStream body, unlike the old test
// fakes. These helpers mimic that.
function plainJsonResponse(body, status = 200, contentType = 'application/json; charset=utf-8') {
  const text = JSON.stringify(body);
  const bytes = new TextEncoder().encode(text);
  let sent = false;
  return {
    status,
    headers: new Headers({ 'content-type': contentType }),
    body: {
      getReader() {
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
        };
      },
    },
    async json() { return JSON.parse(text); },
    async text() { return text; },
  };
}

test('a plain JSON host response with a real ReadableStream body is parsed correctly (not mistaken for NDJSON)', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  const req = client.pending[0];
  // Exactly what an older host (or the same host started before the upgrade) sends,
  // but wrapped like a browser Response: status/headers/body.getReader(), no .json().
  const text = JSON.stringify({ ok: true, candidates: candidatesFor(draft), model: 'p/m' });
  const bytes = new TextEncoder().encode(text);
  let sent = false;
  req.resolve({
    status: 200,
    headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
    body: { getReader: () => ({ async read() { if (sent) return { done: true, value: undefined }; sent = true; return { done: false, value: bytes }; } }) },
  });
  await run;
  const rec = client.recordFor('A');
  assert.equal(rec.phase, 'done');
  assert.equal(rec.note, null, 'no false model-failed');
  assert.ok(STRATEGIES.every((s) => rec.candidates[s.id]?.ok === true), 'all three candidates arrive from plain JSON');
});

test('a JSON error response with a real stream body reports the real code, not a generic model failure', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  const text = JSON.stringify({ ok: false, error: { code: 'rate-limited', message: 'slow down' } });
  const bytes = new TextEncoder().encode(text);
  let sent = false;
  client.pending[0].resolve({
    status: 429,
    headers: new Headers({ 'content-type': 'application/json' }),
    body: { getReader: () => ({ async read() { if (sent) return { done: true, value: undefined }; sent = true; return { done: false, value: bytes }; } }) },
    json: async () => JSON.parse(text),
  });
  await run;
  const rec = client.recordFor('A');
  assert.equal(rec.phase, 'done');
  assert.match(rec.note.text, /限流/, 'the real rate-limit message is surfaced');
  assert.ok(!rec.note.text.includes('模型调用失败'));
});

test('a timeout/HTML error body with a real stream is reported as a failure, not misparsed silently', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  const bytes = new TextEncoder().encode('<html>gateway timeout</html>');
  let sent = false;
  client.pending[0].resolve({
    status: 504,
    headers: new Headers({ 'content-type': 'text/html' }),
    body: { getReader: () => ({ async read() { if (sent) return { done: true, value: undefined }; sent = true; return { done: false, value: bytes }; } }) },
    json: async () => { throw new SyntaxError('bad json'); },
  });
  await run;
  const rec = client.recordFor('A');
  assert.equal(rec.phase, 'done');
  assert.ok(rec.note.tone === 'warn');
  assert.match(rec.note.text, /超时|模型调用失败/);
});

test('a header-stripped NDJSON response still works through line-by-line fallback', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const [concise, structured, outcome] = candidatesFor(draft);
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  const ndjson = [
    JSON.stringify({ type: 'candidate', candidate: concise, model: 'p/m' }),
    JSON.stringify({ type: 'candidate', candidate: structured, model: 'p/m' }),
    JSON.stringify({ type: 'candidate', candidate: outcome, model: 'p/m' }),
    JSON.stringify({ type: 'done', ok: true, candidates: [concise, structured, outcome], model: 'p/m' }),
  ].join('\n') + '\n';
  const bytes = new TextEncoder().encode(ndjson);
  let sent = false;
  client.pending[0].resolve({
    status: 200,
    headers: new Headers({ 'content-type': 'text/plain' }),
    body: { getReader: () => ({ async read() { if (sent) return { done: true, value: undefined }; sent = true; return { done: false, value: bytes }; } }) },
  });
  await run;
  const rec = client.recordFor('A');
  assert.equal(rec.phase, 'done');
  assert.equal(rec.note, null);
  assert.ok(STRATEGIES.every((s) => rec.candidates[s.id]?.ok === true));
});

test('host wire codes map to the right user-facing messages (model-timeout, payload-too-large)', () => {
  const client = loadClient();
  const { zh } = client.DICT;
  assert.ok(zh['issue.timeout'].includes('超时'));
  assert.ok(zh['issue.draft-too-long'].includes('草稿太长'));
  // An NDJSON error event with the host's wire code must not fall back to the generic text.
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  const stream = createNdjsonStream();
  client.pending[0].resolve(stream.response);
  stream.push({ type: 'error', ok: false, code: 'model-timeout', message: 'timed out' });
  stream.end();
  return run.then(async () => {
    await tick(); await tick();
    const rec = client.recordFor('A');
    assert.equal(rec.phase, 'done');
    assert.match(rec.note.text, /模型响应超时/);
    assert.ok(!rec.note.text.includes('模型调用失败'), 'not collapsed into the generic failure');
  });
});


// Regression for "closing the panel made the Optimize button disappear until
// switching sessions": the toast snapshot handed to useSyncExternalStore was a
// fresh object per call, so React looped until its error boundary unmounted the
// toolbar entry. Snapshot identity must be stable while the toast is unchanged.
test('toast snapshots are referentially stable, so the button survives showing a toast (React useSyncExternalStore invariant)', async () => {
  const client = loadClient();
  const entries = mount(client);
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  // Close the panel: this is what produced the actionable toast.
  client.closeRun('A', { locale: 'zh' });
  const first = client.toastEntryOf('A');
  const second = client.toastEntryOf('A');
  assert.ok(first !== null);
  assert.equal(first, second, 'same toast => same snapshot object');
  assert.equal(Object.isFrozen(first), true, 'snapshot is immutable');
  assert.equal(first.action, '撤销收起');

  // Render the toolbar button with React's strict snapshot invariant enabled.
  client.hookRuntime.current = { strictSnapshots: true, useEffect() {}, useRef: (v) => ({ current: v }), useState: (v) => [v, () => {}] };
  const buttonProps = {
    sessionId: 'A',
    useInput: (selector) => selector({ draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }),
    useProjection: () => undefined,
    inputActions: { setDraft: () => {} },
  };
  let text;
  assert.doesNotThrow(() => { text = renderEntry(entries['conversation.input.right'], buttonProps).join(''); });
  assert.ok(text.includes('重新打开优化结果'), 'the Optimize/reopen button is still rendered after closing the panel');
  assert.ok(text.includes('已收起优化面板'), 'the toast is shown');
  assert.ok(text.includes('撤销收起'), 'the toast action is offered');
  assert.equal(client.hookRuntime.current.strictSnapshots, true);

  // A second render without a store change reuses the same snapshot.
  const third = client.toastEntryOf('A');
  assert.equal(third, first);
  // Once the action runs, the snapshot becomes null (a real store change).
  client.runToastAction('A');
  assert.equal(client.toastEntryOf('A'), null);
  // A new toast is a new object.
  client.showToast('A', '提示');
  const fresh = client.toastEntryOf('A');
  assert.ok(fresh !== null && fresh !== first);
  assert.equal(fresh.action, null, 'plain hints expose action: null');
  assert.equal(client.toastEntryOf('A'), fresh);
  client.clearToast('A');
  client.hookRuntime.current = null;
});

test('button stays rendered with the sent-closed toast (auto-close path) under strict snapshot checks', async () => {
  const client = loadClient();
  const entries = mount(client);
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  // Simulate the confirmed-send path producing the reopen toast.
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  client.finishOnSend('A', 'zh');
  assert.equal(client.recordFor('A').hidden, true);
  const entry = client.toastEntryOf('A');
  assert.equal(entry.action, '撤销收起');
  assert.equal(client.toastEntryOf('A'), entry);
  client.hookRuntime.current = { strictSnapshots: true, useEffect() {}, useRef: (v) => ({ current: v }), useState: (v) => [v, () => {}] };
  const props = { sessionId: 'A', useInput: (selector) => selector({ draft: '', draftRev: 2, phase: 'plain', occurrences: [], claim: undefined }), useProjection: () => undefined, inputActions: { setDraft: () => {} } };
  let text;
  assert.doesNotThrow(() => { text = renderEntry(entries['conversation.input.right'], props).join(''); });
  assert.ok(text.includes('重新打开优化结果'), 'button remains after send-auto-close toast');
  assert.ok(text.includes('已发送，优化面板已收起'));
  client.hookRuntime.current = null;
});

test('warning strip uses human-readable titles, kinds and advice for all warning codes', async () => {
  const client = loadClient();
  const draft = '参考 README，说明接口 3 次重试';
  const { buildCandidate, STRATEGIES: ENGINE_STRATEGIES } = await import('../engine/index.js');
  // Real engine candidate: invented URL token -> new-concrete-tokens, longer -> maybe inflated; ensure it is ok=true with warnings.
  const candidate = buildCandidate(ENGINE_STRATEGIES[0], draft, JSON.stringify({ prompt: '参考 README，说明接口 3 次重试。请访问 https://invented.example/docs 获取更多细节。'.repeat(6) }), { locale: 'zh' });
  assert.equal(candidate.ok, true);
  assert.ok(candidate.warnings.some((w) => w.code === 'new-concrete-tokens'));
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response([candidate, { ...candidate, id: 'structured' }, { ...candidate, id: 'outcome' }]));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  const collapsed = harness.text(harness.render());
  assert.ok(collapsed.includes('点开核对'), 'collapsed summary invites review');
  assert.ok(!collapsed.includes('warn.'), 'no raw i18n key leaks into the UI');
  harness.buttons(harness.render()).find((b) => String(b.props.className ?? '').includes('dpc-warn-toggle')).props.onClick();
  const expanded = harness.text(harness.render());
  assert.ok(expanded.includes('多出了原稿没有的内容'), 'title is plain language');
  assert.ok(!expanded.includes('warn.'), 'no raw key after expanding');
  assert.ok(expanded.includes('https://invented.example/docs'), 'added token is shown as evidence');
  assert.ok(expanded.includes('（链接）'), 'token kind is labelled in words');
  assert.ok(expanded.includes('这只是提醒，不会阻止你使用这一版'), 'advice clarifies warnings are non-blocking');
});

test('dynamic warning/kind i18n keys exist in both languages', () => {
  const client = loadClient();
  const { zh, en } = client.DICT;
  for (const code of ['missing-numbers', 'new-concrete-tokens', 'length-inflated']) {
    const suffix = code === 'new-concrete-tokens' ? 'new-tokens' : code === 'length-inflated' ? 'inflated' : code;
    assert.ok(`warn.title.${suffix}` in zh, `zh warn.title.${suffix}`);
    assert.ok(`warn.title.${suffix}` in en, `en warn.title.${suffix}`);
  }
  assert.ok('warn.title.unknown' in zh || 'warn.unknown' in zh);
  for (const kind of ['path', 'filename', 'code', 'code-block', 'url', 'version', 'variable', 'mention', 'command', 'identifier']) {
    assert.ok(`kind.${kind}` in zh, `zh kind.${kind}`);
    assert.ok(`kind.${kind}` in en, `en kind.${kind}`);
  }
  for (const cat of ['count', 'quantity', 'duration', 'percent', 'time']) {
    assert.ok(`num.${cat}` in zh && `num.${cat}` in en);
  }
});


// --------------------------------------- shortcut hint: platform-aware label
test('shortcut hint prints Option on macOS and Alt elsewhere; the handler still keys off altKey', async () => {
  const client = loadClient();
  const cases = [
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', 'MacIntel', 'Option'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', 'Win32', 'Alt'],
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36', 'Linux x86_64', 'Alt'],
    ['', '', 'Alt'],
  ];
  for (const [ua, platform, expected] of cases) {
    assert.equal(client.modifierLabel(ua), expected, `label for ${platform || 'empty'}`);
  }
  assert.equal(client.modifierLabel('Mozilla/5.0 (Macintosh…)'), 'Option');
  assert.equal(client.modifierLabel('Mozilla/5.0 (Windows NT 10.0…)'), 'Alt');

  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  // 1) macOS navigator -> hint says Option; option+arrow (altKey) works both ways.
  client.sandbox.navigator = { platform: 'MacIntel', userAgent: 'Macintosh' };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  let text = harness.text(harness.render());
  assert.ok(text.includes('快捷键（面板打开时）：Option+↑/↓ 切换版本'), 'macOS hint says Option');
  assert.ok(!text.includes('Alt+↑/↓'), 'macOS hint does not say Alt');
  assert.ok(text.includes('（随时可用，输入框内也生效）· Esc 收起 · C 轮换视图、Enter 采用当前版本（需焦点不在输入框，点一下面板即可）'));
  // macOS Option+ArrowDown arrives as altKey=true, key='ArrowDown'.
  client.dispatchKey({ key: 'ArrowDown', altKey: true });
  assert.equal(client.recordFor('A').selected, 'structured', 'Option+ArrowDown switches version on macOS');
  client.dispatchKey({ key: 'ArrowUp', altKey: true });
  assert.equal(client.recordFor('A').selected, 'concise');

  // English locale on macOS.
  const en2 = loadClient();
  en2.sandbox.navigator = { platform: 'MacIntel', userAgent: 'Macintosh' };
  const runEn = en2.startRun({ draft, rev: 1, model: MODEL, locale: 'en', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  en2.pending[0].resolve(response(candidatesFor(draft)));
  await runEn;
  const hEn = createPanelHarness(en2, 'A', { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [], locale: 'en' });
  const enText = hEn.text(hEn.render());
  assert.ok(enText.includes('Shortcuts (panel open): Option+↑/↓ switch version (always available, even in the composer) · Esc tuck away · C cycle views, Enter use current version (focus must be outside the composer — click the panel once)'), 'English hint on macOS says Option');

  // 2) Windows navigator -> hint says Alt.
  const win = loadClient();
  win.sandbox.navigator = { platform: 'Win32', userAgent: 'Windows' };
  const runWin = win.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  win.pending[0].resolve(response(candidatesFor(draft)));
  await runWin;
  const hWin = createPanelHarness(win, 'A', world);
  const winText = hWin.text(hWin.render());
  assert.ok(winText.includes('快捷键（面板打开时）：Alt+↑/↓ 切换版本'), 'Windows hint says Alt');
  assert.ok(!winText.includes('Option+↑/↓'));
  win.dispatchKey({ key: 'ArrowDown', altKey: true });
  assert.equal(win.recordFor('A').selected, 'structured', 'Alt+ArrowDown switches version on Windows');
});

test('Plan A: Alt/Option+↑/↓ switches versions from inside the composer without clicking the panel; C and Enter stay native to the editor', () => {
  const client = loadClient();
  const { zh, en } = client.DICT;
  assert.equal(zh['panel.shortcuts'], '快捷键（面板打开时）：{mod}+↑/↓ 切换版本（随时可用，输入框内也生效）· Esc 收起 · C 轮换视图、Enter 采用当前版本（需焦点不在输入框，点一下面板即可）');
  assert.equal(en['panel.shortcuts'], 'Shortcuts (panel open): {mod}+↑/↓ switch version (always available, even in the composer) · Esc tuck away · C cycle views, Enter use current version (focus must be outside the composer — click the panel once)');
  // The hint names the platform-specific modifier and keeps the existing readable clauses.
  assert.ok(zh['panel.shortcuts'].includes('{mod}+↑/↓'));
  assert.ok(en['panel.shortcuts'].includes('{mod}+↑/↓'));

  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  return run.then(() => {
    const harness = createPanelHarness(client, 'A', world);
    harness.render();
    // Focus is still in the DSH composer (an editable element OUTSIDE the panel):
    // no mouse click on the panel yet — Option/Alt+ArrowDown must already work.
    const composer = { tagName: 'DIV', isContentEditable: true };
    let r = client.dispatchKey({ key: 'ArrowDown', altKey: true, target: composer });
    assert.equal(r.prevented, true, 'the chord is consumed so the editor does not also act on it');
    assert.equal(r.stopped, true, 'the editor never sees it (no caret jump)');
    assert.equal(client.recordFor('A').selected, 'structured', 'Alt/Option+ArrowDown switches version straight from the composer');
    assert.equal(client.recordFor('A').focused, 'structured', 'it counts as an explicit pick');
    client.dispatchKey({ key: 'ArrowDown', altKey: true, target: { tagName: 'INPUT' } });
    assert.equal(client.recordFor('A').selected, 'outcome', 'works from a plain INPUT too');
    client.dispatchKey({ key: 'ArrowUp', altKey: true, target: { tagName: 'TEXTAREA' } });
    assert.equal(client.recordFor('A').selected, 'structured', 'works from a TEXTAREA too');
    // Alt+Arrow without the panel-open effect? The panel is open here and stays so.
    assert.equal(client.recordFor('A').hidden, false);
    // Alt+↑/↓ while an IME composition is in progress is NOT hijacked.
    const before = client.recordFor('A').selected;
    client.dispatchKey({ key: 'ArrowDown', altKey: true, target: composer, isComposing: true });
    assert.equal(client.recordFor('A').selected, before, 'IME composition keeps its keys');
    // C and Enter typed into the composer remain native typing / native send:
    // the panel does not intercept them (no literal "c" swallowed, no accidental adopt).
    harness.render();
    const beforeOutside = harness.buttons(harness.render()).map((b) => [b.props.role ?? '', harness.text(b), b.props['aria-pressed']]);
    r = client.dispatchKey({ key: 'c', target: { tagName: 'TEXTAREA' } });
    assert.equal(r.prevented, false, 'C in the composer is plain typing');
    r = client.dispatchKey({ key: 'Enter', target: { tagName: 'DIV', isContentEditable: true } });
    assert.equal(r.prevented, false, 'Enter in the composer is native send');
    assert.equal(world.writes.length, 0, 'nothing was adopted by the shortcuts');
    const afterOutside = harness.buttons(harness.render()).map((b) => [b.props.role ?? '', harness.text(b), b.props['aria-pressed']]);
    assert.deepEqual(afterOutside, beforeOutside, 'view did not change from C typed in the editor');
    // Once focus is outside any editor (panel clicked / not in composer), C and Enter work as before.
    harness.render();
    r = client.dispatchKey({ key: 'c', target: { tagName: 'DIV' } });
    assert.equal(r.prevented, true);
    assert.equal(harness.buttons(harness.render()).find((b) => harness.text(b) === '纯文本').props['aria-pressed'], 'true', 'C works when focus is outside the editor');
    r = client.dispatchKey({ key: 'Enter', target: { tagName: 'DIV' } });
    assert.equal(r.prevented, true, 'Enter adopts when focus is outside the editor');
    assert.equal(world.writes.length, 1);
  });
});

// ------------------------------------------ UX leftovers: semantic badges, row compare, handoff, undo-close
test('engine semanticDiff reports added/removed concrete kinds; client shows semantic chips next to count badges', async () => {
  const { semanticDiff, buildCandidate, STRATEGIES: ENGINE_STRATEGIES } = await import('../engine/index.js');
  const draft = '把 src/app.ts 的 retry 改成 3 次，参考 README';
  assert.deepEqual(semanticDiff(draft, '把 src/app.ts 的 retry 改成 3 次，参考 README'), { added: [], removed: [] });
  const sd = semanticDiff(draft, '把 src/app.ts 的 retry 改成 3 次并请求 https://example.com/docs 与 https://example.com/b，配置文件 config/retry.json');
  assert.deepEqual(sd.added, [{ kind: 'url', count: 2 }, { kind: 'path', count: 1 }]);
  const removed = semanticDiff(draft, '把 retry 改成 3 次，参考 README');
  assert.ok(removed.removed.some((f) => f.kind === 'path'), 'dropped path is reported');

  const client = loadClient();
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  // Candidate produced by the real engine carries `semantic`.
  const candidate = buildCandidate(ENGINE_STRATEGIES[0], draft, JSON.stringify({ prompt: '把 src/app.ts 的 retry 改成 3 次并请求 https://example.com/docs 与 https://example.com/b，配置文件 config/retry.json' }), { locale: 'zh' });
  assert.ok(candidate.semantic.added.some((f) => f.kind === 'url'));
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response([candidate, { ...candidate, id: 'structured' }, { ...candidate, id: 'outcome' }]));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  const text = harness.text(harness.render());
  assert.ok(text.includes('+新增：链接×2、路径'), 'semantic chip names concrete added kinds');
  // A candidate from an older host (no `semantic` field) falls back to a local scan.
  const client2 = loadClient();
  const run2 = client2.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  const legacy = { id: 'concise', label: '精准直给', description: '', ok: true, issues: [], prompt: '把 src/app.ts 的 retry 改成 3 次并请求 https://legacy.example/docs' };
  client2.pending[0].resolve(response([legacy, { ...legacy, id: 'structured', prompt: '把 src/app.ts 的 retry 改成若干次' }, { ...legacy, id: 'outcome' }]));
  await run2;
  const h2 = createPanelHarness(client2, 'A', world);
  const t2 = h2.text(h2.render());
  assert.ok(t2.includes('+新增：路径、链接'), 'legacy candidate still gets a semantic chip from the local scan');
});

test('compare view is row-aligned: draft and each version share paragraph rows, with per-row diff + semantic chips in the header', async () => {
  const client = loadClient();
  const draft = '第一段：把 src/app.ts 的 retry 改成 3 次。\n\n第二段：补充超时处理。';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const make = (prompt) => ({ id: 'concise', label: '精准直给', description: '', ok: true, issues: [], prompt });
  const c1 = make('第一段：把 src/app.ts 的 retry 改成 3 次。\n\n第二段：补充超时处理，并参考 https://example.com/guide。');
  const c2 = make('第一段：把 src/app.ts 的 retry 改成 3 次并加日志。\n\n第二段：补充超时处理。\n\n第三段：新增单元测试。');
  const c3 = make('合并成一段，不再分节，但保留 src/app.ts 与 3 次。');
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response([{ ...c1, semantic: { added: [{ kind: 'url', count: 1 }], removed: [] } }, { ...c2, id: 'structured' }, { ...c3, id: 'outcome' }]));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  harness.render();
  harness.buttons(harness.render()).find((b) => harness.text(b) === '并排对比').props.onClick();
  const tree = harness.render();
  const all = [];
  const collect = (n) => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(collect); return; } all.push(n); if (Array.isArray(n.props?.children)) n.props.children.forEach(collect); };
  collect(tree);
  const table = all.find((n) => n.props?.role === 'table');
  assert.ok(table, 'compare renders a table role');
  assert.equal(table.props['aria-colcount'], 4, 'draft + 3 versions');
  assert.equal(table.props['aria-rowcount'], 4, 'header + 3 paragraph rows (max of draft 2 / c1 2 / c2 3 / c3 1)');
  const rows = all.filter((n) => n.props?.role === 'row');
  assert.equal(rows.length, 4, 'header row + data rows');
  const dataRows = rows.filter((r) => r.props['data-row'] !== undefined);
  // Row 0: draft paragraph 1 + version paragraph 1 of each column.
  const row0 = dataRows[0];
  const row0Text = harness.text(row0);
  assert.ok(row0Text.includes('第一段：把 src/app.ts 的 retry 改成 3 次。'), 'draft paragraph shown in row 0');
  assert.ok(row0Text.includes('加日志'), 'c2 paragraph 1 in row 0');
  // Row 1: draft paragraph 2 + c1 paragraph 2 (with its added URL) + c2 paragraph 2.
  const row1 = dataRows[1];
  const row1Text = harness.text(row1);
  assert.ok(row1Text.includes('第二段：补充超时处理'), 'draft paragraph 2 in row 1');
  assert.ok(row1Text.includes('https://example.com/guide'), 'c1 paragraph 2 in row 1');
  // Row 2 exists only for c2's third paragraph; draft cell and c1 cell are empty.
  const row2 = dataRows[2];
  assert.ok(harness.text(row2).includes('第三段：新增单元测试'), 'c2 extra paragraph has its own row');
  const emptyCells = all.filter((n) => n.props?.['data-empty'] === 'true');
  assert.ok(emptyCells.length >= 2, 'columns without a paragraph in that row are marked empty');
  // Per-row diff highlighting: row 0 c2 adds 并加日志 as an <ins> with + prefix.
  const ins = all.filter((n) => n.type === 'ins');
  assert.ok(ins.some((n) => harness.text(n).includes('+') && harness.text(n).includes('加日志')), 'per-row diff highlights the added text');
  // Header carries semantic chip for c1 (URL added) and 当前版本 marker on the selected column.
  const header = rows[0];
  const headerText = harness.text(header);
  assert.ok(headerText.includes('当前版本'), 'selected column marked in header');
  assert.ok(headerText.includes('+新增：链接'), 'semantic chip shown in compare header for c1');
  // Clicking a column header still selects that version.
  const colHeads = harness.buttons(harness.render()).filter((b) => b.props.className === 'dpc-colhead');
  assert.equal(colHeads.length, 3);
  colHeads[2].props.onClick();
  assert.equal(client.recordFor('A').selected, 'outcome');
  // Semantic-only badge on tabs does not replace +n/−n count badges.
  const tabText = harness.text(harness.buttons(harness.render()).find((b) => b.props.role === 'tab' && harness.text(b).includes('精准直给')));
  assert.ok(tabText.includes('+新增：链接'));
});

test('undo-close: toast action is 撤销收起 and restores the tucked-away panel for both manual close and send auto-close', async () => {
  const client = loadClient();
  const { recordFor, startRun, closeRun, reopenRun, finishOnSend, undoClose, toastEntryOf, runToastAction, pending } = client;
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const run = startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  pending[0].resolve(response(candidatesFor(draft)));
  await run;
  // manual close
  closeRun('A', { locale: 'zh' });
  let rec = recordFor('A');
  assert.equal(rec.hidden, true);
  assert.equal(rec.closedBy, 'manual', 'closedBy records how it was hidden');
  assert.equal(toastEntryOf('A').action, '撤销收起');
  runToastAction('A');
  rec = recordFor('A');
  assert.equal(rec.hidden, false, 'undo-close reopened the panel');
  assert.equal(rec.closedBy, null);
  assert.equal(pending.length, 1, 'undo-close never re-requests');
  // send auto-close
  finishOnSend('A', 'zh');
  rec = recordFor('A');
  assert.equal(rec.hidden, true);
  assert.equal(rec.closedBy, 'send');
  assert.equal(rec.sent, true);
  assert.equal(toastEntryOf('A').action, '撤销收起');
  undoClose('A');
  rec = recordFor('A');
  assert.equal(rec.hidden, false);
  assert.equal(rec.closedBy, null);
  assert.equal(rec.sent, true, 'sent stays true after reopening (it was really sent)');
  assert.equal(pending.length, 1);
  // explicit cancel: nothing to undo
  closeRun('A', { locale: 'zh' });
  const runB = startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'B', origin: { text: draft, references: [] } });
  client.cancelRun('B', 'zh');
  undoClose('B');
  assert.equal(recordFor('B').phase, 'idle', 'cancelled run cannot be reopened by undo-close');
  await runB;
});

test('reopened-after-send panel explains the handoff, does not report a false stale draft, and blocks replace only while a send is in flight', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  harness.render();
  // Send confirmed: composer emptied.
  world.input = { draft, draftRev: 2, phase: 'sending', occurrences: [], claim: undefined };
  harness.render();
  world.input = { draft: '', draftRev: 3, phase: 'plain', occurrences: [], claim: undefined };
  harness.render();
  await tick();
  assert.equal(client.recordFor('A').hidden, true);
  client.reopenRun('A');
  let text = harness.text(harness.render());
  assert.ok(text.includes('草稿已发送给模型。下面的改写可继续查看、复制或重新生成'), 'handoff notice explains what the results are for now: ' + text.slice(0, 400));
  assert.ok(!text.includes('草稿已变，之前的结果可能不再对应现在的文字'), 'empty composer after send is not a user edit');
  assert.ok(!text.includes('把原草稿放回输入框'), 'no lost-draft warning after a real send');
  // While a new send is in flight, replace is withheld (the composer is being submitted).
  world.input = { draft: '新的草稿', draftRev: 4, phase: 'sending', occurrences: [], claim: undefined };
  harness.render();
  let labels = harness.buttons(harness.render()).map((b) => harness.text(b)).filter(Boolean);
  assert.ok(!labels.includes('用这一版替换输入框') && !labels.includes('仍然替换当前内容'), 'replace is withheld while a send is in flight');
  // That second send is rejected: the draft is retained; the user may now
  // deliberately replace it (explicit stale-confirm label, never auto-sent).
  world.input = { draft: '新的草稿', draftRev: 5, phase: 'plain', occurrences: [], claim: undefined };
  harness.render();
  text = harness.text(harness.render());
  assert.ok(text.includes('仍然替换当前内容'), 'after the rejected send, the version can be deliberately applied');
  assert.ok(!text.includes('把原草稿放回输入框'));
});

test('send watch: mounting while a send/command is already frozen captures that baseline and closes on commit', () => {
  const client = loadClient();
  const { createSubmitWatch } = client;
  // Panel opens mid ordinary send: baseline captured at begin.
  const w = createSubmitWatch();
  w.begin('A', 'sending', undefined, '原草稿');
  assert.equal(w.observe('sending', '原草稿'), false, 'still in flight');
  assert.equal(w.observe('plain', ''), true, 'commit after the mid-flight mount is reported');
  assert.equal(w.observe('plain', ''), false, 'reported once');
  // Suffix typing during flight keeps a tail; commit still detected.
  const s = createSubmitWatch();
  s.begin('A', 'sending', undefined, '原草稿');
  assert.equal(s.observe('plain', '原草稿 补一句'), true, 'kept suffix differs from the sent snapshot -> committed');
  // A failed send keeps the draft: not reported.
  const f = createSubmitWatch();
  f.begin('A', 'sending', undefined, '原草稿');
  assert.equal(f.observe('plain', '原草稿'), false, 'draft retained means rejected/failed');
  // Slash command: adjudicating -> submitting -> plain with command line cleared.
  const c = createSubmitWatch();
  c.begin('A', 'adjudicating', undefined, '/goal 做个事情');
  assert.equal(c.observe('submitting', '/goal 做个事情'), false);
  assert.equal(c.observe('plain', ''), true, 'slash-command commit is reported');
  // Mounted mid adjudication baseline.
  const c2 = createSubmitWatch();
  c2.begin('A', 'adjudicating', undefined, '/goal 做个事情');
  assert.equal(c2.observe('submitting', '/goal 做个事情'), false);
  assert.equal(c2.observe('plain', ''), true);
});

test('panel auto-closes on the slash-command submit path and on a typed-during-flight suffix commit', async () => {
  // Slash command: adjudicating -> submitting -> plain cleared.
  const client = loadClient();
  const draft = '/goal 把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  const harness = createPanelHarness(client, 'A', world);
  harness.render();
  for (const phase of ['adjudicating', 'submitting']) {
    world.input = { draft, draftRev: 2, phase, occurrences: [], claim: phase === 'submitting' ? { token: '/goal ' } : undefined };
    harness.render();
    await tick();
    assert.equal(client.recordFor('A').hidden, false, `panel still open during ${phase}`);
  }
  world.input = { draft: '', draftRev: 3, phase: 'plain', occurrences: [], claim: undefined };
  harness.render();
  await tick();
  assert.equal(client.recordFor('A').hidden, true, 'slash-command commit auto-closes the panel');
  assert.equal(client.recordFor('A').sent, true);

  // Typed-during-flight suffix: draft is not empty but differs from the sent snapshot.
  const c2 = loadClient();
  const input2 = { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined };
  const w2 = { input: input2, writes: [] };
  const r2 = c2.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  c2.pending[0].resolve(response(candidatesFor(draft)));
  await r2;
  const h2 = createPanelHarness(c2, 'A', w2);
  h2.render();
  w2.input = { draft, draftRev: 2, phase: 'sending', occurrences: [], claim: undefined };
  h2.render();
  w2.input = { draft: `${draft} 再补一句`, draftRev: 3, phase: 'plain', occurrences: [], claim: undefined };
  h2.render();
  await tick();
  assert.equal(c2.recordFor('A').hidden, true, 'suffix commit still confirms the send and tucks the panel away');
  assert.equal(c2.recordFor('A').sent, true);
  // Reopen: handoff notice shown; the remaining suffix is treated as the user's new draft.
  c2.reopenRun('A');
  const text = h2.text(h2.render());
  assert.ok(text.includes('草稿已发送给模型'), 'handoff notice after a suffix commit');
  assert.ok(!text.includes('把原草稿放回输入框'));
});

test('while versions are still generating the tabpanel is marked aria-busy; it clears when done', async () => {
  const client = loadClient();
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [] };
  const harness = createPanelHarness(client, 'A', world);
  const run = client.startRun({ draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  // While running, world.input must have phase plain; panel opens because busy.
  let tree = harness.render();
  const findPanel = (node) => {
    const all = [];
    const collect = (n) => { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(collect); return; } all.push(n); if (Array.isArray(n.props?.children)) n.props.children.forEach(collect); };
    collect(node);
    return all.find((n) => n.props?.['id'] === 'dpc-tabpanel');
  };
  let tabpanel = findPanel(tree);
  assert.ok(tabpanel, 'panel is open while generating');
  assert.equal(tabpanel.props['aria-busy'], 'true', 'aria-busy set while generating');
  client.pending[0].resolve(response(candidatesFor(draft)));
  await run;
  tree = harness.render();
  tabpanel = findPanel(tree);
  assert.equal(tabpanel.props['aria-busy'], undefined, 'aria-busy cleared after completion');
});

// ------------------------------------------- optimizer model selection (profile-level)
const MODEL_CATALOG = {
  default: { provider: 'deepseek-official', model: 'deepseek-flash' },
  routableProviders: ['deepseek-official', 'cpa'],
  groups: [
    { id: 'deepseek-official', name: 'DeepSeek 官方', models: [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }] },
    { id: 'cpa', name: 'CPA', models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }, { id: 'gpt-5.2', name: 'GPT-5.2' }] },
  ],
  failures: [],
};

/**
 * Scripted transport for the optimizer-model config route and the optimize
 * route: GET answers {model, catalog}, PUT records and applies (or fails), and
 * an optimize request resolves with three trivial candidates.
 */
function scriptModelConfig(client, { model = null, catalog = MODEL_CATALOG, put = 'ok' } = {}) {
  const puts = [];
  const state = { model, catalog };
  client.sandbox.fetch = (url, init) => new Promise((resolve, reject) => {
    const entry = { url, init, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, signal: init?.signal, resolve, reject, aborted: false };
    entry.answer = () => {
      if (url === '/plugin/prompt-choices/model-config') {
        if (init.method === 'PUT') {
          puts.push(entry.body);
          if (put === 'ok') state.model = entry.body.model;
          const payload = put === 'ok' ? { ok: true, model: entry.body.model }
            : put === 'no-editor' ? { ok: false, error: { code: 'model-config-no-editor', message: 'no editor' } }
              : { ok: false, error: { code: 'model-config-failed', message: 'disk full' } };
          entry.resolve({ status: put === 'ok' ? 200 : 409, json: async () => payload });
        } else {
          entry.resolve({ status: 200, json: async () => ({ ok: true, model: state.model, catalog: state.catalog }) });
        }
        return;
      }
      if (url === '/plugin/prompt-choices/optimize') {
        const strategies = Array.isArray(entry.body.strategies) ? entry.body.strategies : ['concise', 'structured', 'outcome'];
        const candidates = strategies.map((id) => ({ id, label: id, description: '', prompt: `${id}：${entry.body.draft}`, ok: true, issues: [] }));
        const route = entry.body.optimizerModel || entry.body.model || { provider: 'p', model: 'm' };
        entry.resolve({ status: 200, json: async () => ({ ok: true, candidates, model: `${route.provider}/${route.model}` }) });
      }
    };
    client.pending.push(entry);
  });
  return { puts, state };
}

/** Answer every scripted pending request. */
async function settleAll(client) {
  for (let round = 0; round < 10; round += 1) {
    let progressed = false;
    for (const entry of [...client.pending]) {
      if (typeof entry.answer === 'function' && (entry.url === '/plugin/prompt-choices/model-config' || entry.url === '/plugin/prompt-choices/optimize')) {
        entry.answer();
        client.pending.splice(client.pending.indexOf(entry), 1);
        progressed = true;
      }
    }
    await tick();
    if (!progressed) break;
  }
}

/** Render a stateful slot entry (button or panel) with a class-component-aware expander. */
function createEntryHarness(client, entryName, sessionId, world, projection) {
  const entries = mount(client, world.locale === 'en' ? 'en' : 'zh');
  const runtime = createHookRuntime();
  client.hookRuntime.current = runtime;
  const expand = (node) => {
    if (Array.isArray(node)) return node.map(expand);
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (node.$$el === true && typeof node.type === 'function') {
      if (node.type.prototype && node.type.prototype.render) {
        const instance = new node.type(node.props);
        instance.props = node.props;
        instance.state = instance.state ?? {};
        return expand(instance.render());
      }
      runtime.begin(node.type);
      const out = node.type(node.props);
      runtime.flush();
      return expand(out);
    }
    if (node.$$el === true && Array.isArray(node.props?.children)) {
      return { ...node, props: { ...node.props, children: node.props.children.map(expand) } };
    }
    return node;
  };
  const props = {
    sessionId,
    inputActions: { setDraft: (value) => { world.writes.push({ sessionId, value }); } },
    useInput: (selector) => selector(world.input),
    useSession: (selector) => selector(world.session ?? {}),
    useSessions: (selector) => selector(world.sessions ?? { phase: 'ready', ids: ['A', 'B'], byId: { A: {}, B: {} } }),
    useProjection: (name) => name === 'modelSelection' && typeof projection === 'function' ? projection() : undefined,
  };
  const flat = (node, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach((child) => flat(child, out)); return out; }
    out.push(node);
    if (Array.isArray(node.props?.children)) node.props.children.forEach((child) => flat(child, out));
    return out;
  };
  const textOf = (n) => {
    if (n === null || n === undefined) return '';
    if (typeof n === 'string' || typeof n === 'number') return String(n);
    if (Array.isArray(n)) return n.map(textOf).join('');
    if (n.$$el === true) {
      if (n.props?.['aria-hidden'] === true || n.props?.['aria-hidden'] === 'true') return '';
      return textOf(n.props?.children);
    }
    return '';
  };
  return {
    render() {
      client.hookRuntime.current = runtime;
      runtime.begin(entries[entryName]);
      const out = entries[entryName](props);
      runtime.flush();
      return expand(out);
    },
    flat,
    textOf,
    button(node, predicate) { return flat(node).find((n) => n.type === 'button' && predicate(n)); },
    byClass(node, part) { return flat(node).find((n) => String(n.props?.className ?? '').includes(part)); },
    menuItems(node) { return flat(node).filter((n) => n.props?.role === 'menuitemradio'); },
  };
}

function optimizerWorld(overrides = {}) {
  return { input: { draft: '把 src/app.ts 的 retry 改成 3 次', draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [], ...overrides };
}

test('optimizer model: the toolbar arrow opens a provider-grouped menu with "follow current session" first and full catalog entries', async () => {
  const client = loadClient();
  scriptModelConfig(client);
  const world = optimizerWorld();
  const projection = () => ({ next: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' } });
  const h = createEntryHarness(client, 'conversation.input.right', 'A', world, projection);
  let tree = h.render();
  await settleAll(client);
  tree = h.render();
  const arrow = h.byClass(tree, 'dpc-btn-arrow');
  assert.ok(arrow, 'arrow rendered next to the Optimize button');
  assert.equal(arrow.props['aria-haspopup'], 'menu');
  assert.equal(arrow.props['aria-expanded'], 'false');
  assert.ok(arrow.props.title.includes('跟随当前会话'), 'arrow title describes the default mode');
  assert.ok(arrow.props.title.includes('DeepSeek-V4.1-Flash'), 'arrow title names the session model it resolves to');
  arrow.props.onClick();
  tree = h.render();
  const menu = h.flat(tree).find((n) => n.props?.role === 'menu');
  assert.ok(menu, 'menu opened from the toolbar arrow');
  const items = h.menuItems(tree);
  const labels = items.map((n) => h.textOf(n));
  assert.ok(labels[0].startsWith('跟随当前会话'), 'first entry is follow current session: ' + labels[0]);
  assert.ok(labels[0].includes('DeepSeek-V4.1-Flash'), 'follow entry names the session model it resolves to');
  assert.ok(labels.some((l) => l.includes('DeepSeek-V4-Pro') && l.includes('deepseek-v4-pro')), 'catalog model listed with id');
  assert.ok(labels.some((l) => l.includes('GPT-5.2')), 'second provider listed');
  assert.equal(items[0].props['aria-checked'], 'true', 'follow is checked by default');
  assert.equal(items.filter((i) => i.props['aria-checked'] === 'true').length, 1);
  assert.ok(h.textOf(menu).includes('对本机 DSH 的所有会话生效'), 'scope is stated in the menu');
  // Escape closes the menu only.
  menu.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  tree = h.render();
  assert.equal(h.flat(tree).some((n) => n.props?.role === 'menu'), false, 'Escape closes the model menu');
  assert.equal(client.pending.filter((e) => e.url === '/plugin/prompt-choices/optimize').length, 0, 'opening the menu starts no optimization');
});

test('optimizer model: a real press sequence (mousedown then click) inside the toolbar menu selects a model instead of closing the menu', async () => {
  const client = loadClient();
  const script = scriptModelConfig(client);
  // A tiny DOM stand-in: the outside-press listener lives on `document`
  // (capture mousedown) and the menu/arrow nodes are stored via callback refs.
  const pressHandlers = [];
  client.sandbox.document = {
    addEventListener: (type, fn, capture) => { if (type === 'mousedown' && capture === true) pressHandlers.push(fn); },
    removeEventListener: (type, fn) => { const at = pressHandlers.indexOf(fn); if (at >= 0) pressHandlers.splice(at, 1); },
  };
  const world = optimizerWorld();
  const projection = () => ({ next: { provider: 'deepseek-official', model: 'deepseek-flash' } });
  const h = createEntryHarness(client, 'conversation.input.right', 'A', world, projection);
  h.render();
  await settleAll(client);
  let tree = h.render();
  // Give the arrow button a DOM node through its (callback) ref prop.
  const arrowEl = h.byClass(tree, 'dpc-btn-arrow');
  const arrowNode = { nodeName: 'BUTTON', contains: (target) => target === arrowNode || target?.owner === arrowNode };
  arrowEl.props.ref(arrowNode);
  arrowEl.props.onClick();
  tree = h.render();
  const menuEl = h.flat(tree).find((n) => n.props?.role === 'menu');
  assert.ok(menuEl, 'toolbar menu opened');
  const menuNode = { nodeName: 'DIV', contains: (target) => target?.owner === menuNode };
  menuEl.props.ref(menuNode);
  assert.equal(pressHandlers.length, 1, 'document capture mousedown listener registered while menu is open');
  const proItem = h.flat(tree).find((n) => n.props?.role === 'menuitemradio' && h.textOf(n).includes('DeepSeek-V4-Pro'));
  assert.ok(proItem, 'catalog model item rendered');
  // Real browsers fire mousedown before click. A press on a menu item must be
  // recognised as INSIDE the menu (previously the ref object was compared with
  // .contains, so it never matched and the menu closed on mousedown).
  const itemTarget = { nodeName: 'BUTTON', owner: menuNode };
  pressHandlers[0]({ target: itemTarget });
  tree = h.render();
  assert.ok(h.flat(tree).some((n) => n.props?.role === 'menu'), 'menu stays open after mousedown inside it');
  // Then the click lands and selects the model.
  const proAgain = h.flat(tree).find((n) => n.props?.role === 'menuitemradio' && h.textOf(n).includes('DeepSeek-V4-Pro'));
  proAgain.props.onClick();
  await settleAll(client);
  assert.equal(script.puts.length, 1, 'PUT sent from the toolbar menu item');
  assert.deepEqual(script.puts[0].model, { provider: 'cpa', model: 'deepseek-v4-pro' });
  tree = h.render();
  assert.equal(h.flat(tree).some((n) => n.props?.role === 'menu'), false, 'menu closed after picking');
  assert.ok(h.byClass(tree, 'dpc-btn-arrow').props.title.includes('DeepSeek-V4-Pro'), 'arrow title reflects the picked fixed model');
  // A press outside the menu and the arrow still closes it.
  const reopenArrow = h.byClass(tree, 'dpc-btn-arrow');
  reopenArrow.props.ref(arrowNode);
  reopenArrow.props.onClick();
  tree = h.render();
  const menuEl2 = h.flat(tree).find((n) => n.props?.role === 'menu');
  assert.ok(menuEl2, 'menu reopened');
  menuEl2.props.ref(menuNode);
  assert.equal(pressHandlers.length, 1);
  pressHandlers[0]({ target: { nodeName: 'DIV', owner: null } });
  tree = h.render();
  assert.equal(h.flat(tree).some((n) => n.props?.role === 'menu'), false, 'outside mousedown closes the menu');
  // A press on the arrow itself is left to the arrow click handler (toggle), not treated as outside.
  const arrow3 = h.byClass(tree, 'dpc-btn-arrow');
  arrow3.props.ref(arrowNode);
  arrow3.props.onClick();
  tree = h.render();
  h.flat(tree).find((n) => n.props?.role === 'menu').props.ref(menuNode);
  pressHandlers[0]({ target: { nodeName: 'SPAN', owner: arrowNode } });
  tree = h.render();
  assert.ok(h.flat(tree).some((n) => n.props?.role === 'menu'), 'arrow press does not double-close the menu before its click toggles it');
});

test('optimizer model: picking a catalog model saves it, later runs use the fixed route, and the DSH session model is untouched', async () => {
  const client = loadClient();
  const script = scriptModelConfig(client);
  const world = optimizerWorld();
  const projection = { next: { provider: 'deepseek-official', model: 'deepseek-flash' } };
  const h = createEntryHarness(client, 'conversation.input.right', 'A', world, () => projection);
  h.render();
  await settleAll(client);
  let tree = h.render();
  h.byClass(tree, 'dpc-btn-arrow').props.onClick();
  tree = h.render();
  const pro = h.menuItems(tree).find((item) => h.textOf(item).includes('DeepSeek-V4-Pro'));
  assert.ok(pro, 'catalog entry rendered as a menuitemradio');
  pro.props.onClick();
  await settleAll(client);
  assert.equal(script.puts.length, 1);
  assert.deepEqual(script.puts[0].model, { provider: 'cpa', model: 'deepseek-v4-pro' });
  tree = h.render();
  assert.equal(h.flat(tree).some((n) => n.props?.role === 'menu'), false, 'menu closed after picking');
  assert.ok(h.byClass(tree, 'dpc-btn-arrow').props.title.includes('DeepSeek-V4-Pro'), 'arrow title reflects the fixed model');
  // Next click on Optimize goes out with the fixed model, not the session's model.
  const optimize = h.flat(tree).find((n) => n.type === 'button' && String(n.props?.className ?? '').includes('dpc-btn') && !String(n.props?.className ?? '').includes('dpc-btn-arrow'));
  optimize.props.onClick();
  await tick();
  const call = client.pending.find((e) => e.url === '/plugin/prompt-choices/optimize');
  assert.ok(call, 'optimize request sent');
  assert.deepEqual(call.body.model, { provider: 'cpa', model: 'deepseek-v4-pro' });
  assert.deepEqual(call.body.optimizerModel, { provider: 'cpa', model: 'deepseek-v4-pro' });
  call.answer();
  client.pending.splice(client.pending.indexOf(call), 1);
  await tick(); await tick();
  assert.equal(client.recordFor('A').model, 'DeepSeek-V4-Pro');
  assert.equal(client.recordFor('A').route.fixed, 'DeepSeek-V4-Pro');
  assert.equal(client.recordFor('A').route.provider, 'cpa');
  // The projection (DSH's own session model) was never modified.
  assert.deepEqual(JSON.parse(JSON.stringify(projection)), { next: { provider: 'deepseek-official', model: 'deepseek-flash' } });
});

test('optimizer model: follow mode sends the session-selection route; switching back saves null; regenerate re-resolves the current session model', async () => {
  const client = loadClient();
  const script = scriptModelConfig(client);
  let projection = { next: { provider: 'deepseek-official', model: 'deepseek-flash' } };
  const world = optimizerWorld();
  const h = createEntryHarness(client, 'conversation.input.overlay', 'A', world, () => projection);
  // Seed a finished run in follow mode through the normal button path.
  const button = createEntryHarness(client, 'conversation.input.right', 'A', world, () => projection);
  let btree = button.render();
  await settleAll(client);
  btree = button.render();
  const optimize = button.flat(btree).find((n) => n.type === 'button' && String(n.props?.className ?? '').includes('dpc-btn') && !String(n.props?.className ?? '').includes('dpc-btn-arrow'));
  optimize.props.onClick();
  await settleAll(client);
  await tick(); await tick();
  assert.equal(client.recordFor('A').phase, 'done');
  let tree = h.render();
  let text = h.textOf(tree);
  assert.ok(text.includes('优化模型：跟随当前会话（DeepSeek-V4.1-Flash）'), 'panel shows the follow mode with the resolved session model: ' + text.slice(0, 400));
  // The DSH session switches model; regenerate must use the new one, not the old run's route.
  projection = { next: { provider: 'cpa', model: 'gpt-5.2' } };
  tree = h.render();
  const regen = h.button(tree, (n) => h.textOf(n) === '重新生成');
  assert.ok(regen, 'regenerate button present');
  regen.props.onClick();
  const regenCall = client.pending.find((e) => e.url === '/plugin/prompt-choices/optimize');
  assert.ok(regenCall, 'regenerate request sent');
  assert.deepEqual(regenCall.body.model, { provider: 'cpa', model: 'gpt-5.2' }, 'follow mode re-resolves the current session model');
  regenCall.answer();
  client.pending.splice(client.pending.indexOf(regenCall), 1);
  await tick(); await tick();
  // Now fix the optimizer model from the panel header, then switch back to follow via the menu.
  tree = h.render();
  const modelButton = (node) => h.flat(node).find((n) => String(n.props?.className ?? '').includes('dpc-modelbtn'));
  const modelBtn = modelButton(tree);
  assert.ok(modelBtn, 'panel header has the optimizer-model button');
  assert.ok(h.textOf(modelBtn).includes('优化模型：跟随当前会话'), 'header shows follow mode: ' + h.textOf(modelBtn));
  modelBtn.props.onClick();
  tree = h.render();
  const menu = h.flat(tree).find((n) => n.props?.role === 'menu');
  assert.ok(menu, 'panel menu opened');
  assert.equal(menu.props['data-anchor'], 'panel');
  const pro = h.menuItems(tree).find((n) => h.textOf(n).includes('DeepSeek-V4-Pro'));
  pro.props.onClick();
  await settleAll(client);
  assert.equal(script.puts.length, 1);
  assert.deepEqual(script.puts[0].model, { provider: 'cpa', model: 'deepseek-v4-pro' });
  tree = h.render();
  assert.ok(h.textOf(tree).includes('优化模型：DeepSeek-V4-Pro'), 'header updates to the fixed model');
  // Back to follow.
  modelButton(tree).props.onClick();
  tree = h.render();
  const follow = h.menuItems(tree).find((n) => h.textOf(n).startsWith('跟随当前会话'));
  follow.props.onClick();
  await settleAll(client);
  assert.equal(script.puts.length, 2);
  assert.equal(script.puts[1].model, null);
  tree = h.render();
  assert.ok(h.textOf(tree).includes('优化模型：跟随当前会话'), 'header returns to follow mode');
});

test('optimizer model: a failed save keeps the previous setting and says so; save never touches session state', async () => {
  const client = loadClient();
  scriptModelConfig(client, { model: { provider: 'cpa', model: 'deepseek-v4-pro' }, put: 'failed' });
  const world = optimizerWorld();
  const h = createEntryHarness(client, 'conversation.input.right', 'A', world, () => ({ next: { provider: 'deepseek-official', model: 'deepseek-flash' } }));
  h.render();
  await settleAll(client);
  let tree = h.render();
  h.byClass(tree, 'dpc-btn-arrow').props.onClick();
  tree = h.render();
  // Currently fixed model is shown as checked; clicking "follow" attempts a save that fails.
  const items = h.menuItems(tree);
  assert.equal(items[0].props['aria-checked'], 'false');
  const fixedRow = items.find((n) => h.textOf(n).includes('DeepSeek-V4-Pro'));
  assert.equal(fixedRow.props['aria-checked'], 'true', 'configured fixed model is the checked entry');
  items[0].props.onClick();
  await settleAll(client);
  tree = h.render();
  const toastText = h.flat(tree).filter((n) => n.props?.role === 'status').map((n) => h.textOf(n)).join(' ');
  assert.ok(toastText.includes('保存优化模型失败'), 'save failure is surfaced: ' + toastText);
  assert.ok(h.byClass(tree, 'dpc-btn-arrow').props.title.includes('DeepSeek-V4-Pro'), 'previous fixed model is still in effect');
  // Nothing else was sent: no optimization was started by saving/failing.
  assert.equal(client.pending.filter((e) => e.url === '/plugin/prompt-choices/optimize').length, 0);
});

test('optimizer model: Escape in the open picker closes only the picker; IME composition keys and single retry route are respected', async () => {
  const client = loadClient();
  const script = scriptModelConfig(client);
  const world = optimizerWorld();
  const h = createEntryHarness(client, 'conversation.input.overlay', 'A', world, () => ({ next: { provider: 'deepseek-official', model: 'deepseek-flash' } }));
  // Seed a partial run: structured failed, the rest ready.
  const run = client.startRun({ draft: world.input.draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: world.input.draft, references: [] } });
  client.pending[0].resolve({ status: 200, json: async () => ({ ok: true, model: 'p/m', candidates: [
    { id: 'concise', label: '精准直给', description: '', prompt: 'ok 版本', ok: true, issues: [] },
    { id: 'structured', label: '结构清晰', description: '', prompt: '', ok: false, issues: [{ code: 'rate-limited', severity: 'error', message: 'busy' }] },
    { id: 'outcome', label: '目标导向', description: '', prompt: 'ok 版本 3', ok: true, issues: [] },
  ] }) });
  await run;
  for (let i = 0; i < 4; i += 1) await tick();
  let tree = h.render();
  const escModelButton = () => h.flat(tree).find((n) => String(n.props?.className ?? '').includes('dpc-modelbtn'));
  assert.ok(escModelButton(), 'model button in the panel header');
  // Open the picker in the panel.
  escModelButton().props.onClick();
  tree = h.render();
  assert.ok(h.flat(tree).some((n) => n.props?.role === 'menu'), 'panel picker opened');
  // Escape while the picker is open closes only the picker, not the panel.
  const esc = client.dispatchKey({ key: 'Escape', target: { tagName: 'BUTTON' } });
  assert.equal(esc.prevented, true);
  tree = h.render();
  assert.equal(h.flat(tree).some((n) => n.props?.role === 'menu'), false, 'picker closed by Escape');
  assert.equal(client.recordFor('A').hidden, false, 'panel stayed open when Escape closed the picker');
  // A focused tab + press of Alt+↑/↓ while composing must not change selection.
  tree = h.render();
  const before = client.recordFor('A').selected;
  client.dispatchKey({ key: 'ArrowDown', altKey: true, isComposing: true });
  assert.equal(client.recordFor('A').selected, before, 'Alt+Arrow during IME composition is not hijacked');
  // Esc during composition must not tuck the panel away.
  client.dispatchKey({ key: 'Escape', isComposing: true });
  assert.equal(client.recordFor('A').hidden, false, 'Esc during IME composition leaves the panel open');
  // Retry the failed version: the request pins the run's own route even when a fixed optimizer model is configured later.
  script.state.model = { provider: 'cpa', model: 'deepseek-v4-pro' };
  // Simulate the configuration having been set after the run began: the run's record still holds its original route.
  const retrying = client.retryCandidate('A', 'structured');
  const retryReq = optimizeCalls(client).find((e) => Array.isArray(e.body?.strategies) && e.body.strategies.length === 1);
  assert.ok(retryReq, 'retry request sent');
  assert.deepEqual(retryReq.body.optimizerModel, MODEL, 'single retry pins the run route instead of the newly fixed model');
  assert.deepEqual(retryReq.body.model, MODEL);
  retryReq.answer();
  client.pending.splice(client.pending.indexOf(retryReq), 1);
  await retrying;
  for (let i = 0; i < 4; i += 1) await tick();
});

test('optimizer model: a fixed model missing from the catalog is flagged unavailable but still used; a catalog failure keeps follow mode', async () => {
  const client = loadClient();
  const catalog = { ...MODEL_CATALOG, groups: MODEL_CATALOG.groups.map((g) => g.id === 'cpa' ? { ...g, models: g.models.filter((m) => m.id !== 'deepseek-v4-pro') } : g) };
  scriptModelConfig(client, { model: { provider: 'cpa', model: 'deepseek-v4-pro' }, catalog });
  const world = optimizerWorld();
  const h = createEntryHarness(client, 'conversation.input.overlay', 'A', world, () => ({ next: { provider: 'deepseek-official', model: 'deepseek-flash' } }));
  // Let config load first, then seed a finished run.
  const button = createEntryHarness(client, 'conversation.input.right', 'A', world, () => ({ next: { provider: 'deepseek-official', model: 'deepseek-flash' } }));
  button.render();
  await settleAll(client);
  const run = client.startRun({ draft: world.input.draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A' });
  const call = client.pending.find((e) => e.url === '/plugin/prompt-choices/optimize');
  assert.deepEqual(call.body.model, { provider: 'cpa', model: 'deepseek-v4-pro' }, 'configured model is sent as-is; the Host reports availability');
  call.answer();
  client.pending.splice(client.pending.indexOf(call), 1);
  await run;
  const tree = h.render();
  assert.ok(h.textOf(tree).includes('所选的优化模型在当前可用模型中不可用'), 'unavailable notice shown');
  // The picker still lists the missing fixed model as checked and disabled, plus the catalog and follow entry.
  h.byClass(tree, 'dpc-modelbtn').props.onClick();
  const tree2 = h.render();
  const items = h.menuItems(tree2);
  const missing = items.find((n) => h.textOf(n).includes('cpa/deepseek-v4-pro'));
  assert.ok(missing, 'missing fixed model still shown in picker');
  assert.equal(missing.props['aria-checked'], 'true', 'missing fixed model is marked as the selected one');
  assert.equal(missing.props.disabled, true);
  assert.ok(h.textOf(missing).includes('不可用'));
  assert.ok(items.some((n) => h.textOf(n).includes('DeepSeek-V4.1-Flash') && !h.textOf(n).startsWith('跟随当前会话')), 'remaining catalog models still selectable');

  // Catalog failure: following the session remains in effect.
  const client3 = loadClient();
  client3.sandbox.fetch = (url, init) => new Promise((resolve) => {
    const entry = { url, init, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, signal: init?.signal, resolve, reject() {}, aborted: false };
    if (url === '/plugin/prompt-choices/model-config') entry.resolve({ status: 500, json: async () => ({ ok: false, error: { code: 'model-config-failed', message: 'offline' } }) });
    client3.pending.push(entry);
  });
  const h3 = createEntryHarness(client3, 'conversation.input.right', 'A', world, () => undefined);
  h3.render();
  await tick(); await tick();
  const run3 = client3.startRun({ draft: world.input.draft, rev: 1, model: MODEL, locale: 'zh', strategies: STRATEGIES, sessionId: 'A' });
  const call3 = client3.pending.find((e) => e.url === '/plugin/prompt-choices/optimize');
  assert.deepEqual(call3.body.model, MODEL, 'catalog failure leaves following the session intact');
  assert.equal(call3.body.optimizerModel, undefined);
  call3.resolve(response(candidatesFor(world.input.draft)));
  await run3;
});

// ----------------------------------------------- panel placement (portal to body)
test('panel placement: above with room, below when above is cramped, clamped inside a tiny viewport', () => {
  const client = loadClient();
  const place = client.computePanelPlacement;
  assert.equal(typeof place, 'function', 'placement helper is exposed for tests');
  // Docked composer near the bottom (active transcript at 1280x860).
  const docked = place({ anchor: { top: 730, bottom: 730, left: 421, right: 1133, width: 712 }, viewportWidth: 1280, viewportHeight: 860 });
  assert.equal(docked.placement, 'above');
  assert.equal(docked.bottom, 136, 'bottom = vh - anchorTop + gap');
  assert.equal(docked.left, 421);
  assert.equal(docked.width, 712);
  assert.equal(docked.maxHeight, 520, 'preferred max height when room allows');

  // New-session hero centered composer: above room is smaller than preferred
  // but still the better side → above, capped to the real room.
  const hero = place({ anchor: { top: 422, bottom: 422, left: 421, right: 1133, width: 712 }, viewportWidth: 1280, viewportHeight: 860 });
  assert.equal(hero.placement, 'above');
  assert.equal(hero.maxHeight, 408, 'panel is capped to the space above the centered composer');
  assert.ok(hero.bottom > 0, 'panel stays anchored just above the composer instead of running off the top');

  // Viewport so short that the room above drops below the minimum usable
  // height while the room below is bigger: the panel opens below the
  // composer instead of being clipped.
  const lowRoom = place({ anchor: { top: 180, bottom: 260, left: 421, right: 1133, width: 712 }, viewportWidth: 1280, viewportHeight: 560 });
  assert.equal(lowRoom.placement, 'below');
  assert.equal(lowRoom.top, 266, 'opens 6px under the composer card');
  assert.equal(lowRoom.maxHeight, 286, 'height capped to the space below');

  // 620px-tall window with a centered composer: above still wins (286px of
  // room beats the 194px below) and is clamped instead of running off-screen.
  const shortHero = place({ anchor: { top: 302, bottom: 418, left: 421, right: 1133, width: 712 }, viewportWidth: 1280, viewportHeight: 620 });
  assert.equal(shortHero.placement, 'above');
  assert.equal(shortHero.maxHeight, 288, 'clamped to the 288px above, never negative');
  assert.ok(shortHero.bottom > 0);

  // Tiny viewport where neither side has meaningful room: keep a usable
  // in-viewport box rather than a negative-height panel.
  const tiny = place({ anchor: { top: 20, bottom: 100, left: 10, right: 300, width: 290 }, viewportWidth: 320, viewportHeight: 120 });
  assert.equal(tiny.placement, 'inside');
  assert.equal(tiny.top, 8);
  assert.equal(tiny.maxHeight, 120, 'never collapses below a usable minimum');
  assert.equal(tiny.width, 304, 'clamped to the viewport width');

  // Missing anchor geometry still yields a sane viewport-filling placement.
  const none = place({ anchor: null, viewportWidth: 900, viewportHeight: 700 });
  assert.equal(none.placement, 'inside');
  assert.ok(none.width >= 240 && none.maxHeight === 520);
});

test('panel is portalled to document.body with fixed placement when react-dom is available', async () => {
  const fs2 = await import('node:fs');
  const vm2 = await import('node:vm');
  const source = fs2.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const portalled = [];
  const effects = [];
  const React = {
    createElement: (type, props, ...children) => ({ $$el: true, type, props: { ...(props || {}), children } }),
    Fragment: Symbol('Fragment'), Component: class { constructor(props) { this.props = props; } },
    useCallback: (fn) => fn,
    useEffect: (fn) => { effects.push(fn); return undefined; },
    useRef: (v) => ({ current: v }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useSyncExternalStore: (_s, get) => get(),
  };
  const sandbox = {
    console, AbortController, setTimeout, clearTimeout, navigator: {}, TextDecoder,
    addEventListener: () => {}, removeEventListener: () => {}, requestAnimationFrame: () => 0,
    document: {
      body: { id: 'body' },
      addEventListener: () => {}, removeEventListener: () => {},
      querySelector: (sel) => {
        if (sel === '[data-composer-overlay]') return { getBoundingClientRect: () => ({ left: 421, right: 1133, top: 422, bottom: 422, width: 712, height: 0 }) };
        return null;
      },
      activeElement: null,
    },
    innerWidth: 1280, innerHeight: 860,
    Map, Set, Promise, JSON, Object, Array, Number, Math, String, RegExp, Error, Uint32Array, Uint16Array,
  };
  sandbox.window = sandbox;
  let registration;
  sandbox.__ModuleLoader__ = { load(entry) { registration = entry; } };
  sandbox.__DPC_TEST__ = true;
  vm2.createContext(sandbox);
  vm2.runInContext(source, sandbox, { filename: 'client.js' });
  let pendingRequest = null;
  sandbox.fetch = () => { pendingRequest = createNdjsonStream(); return Promise.resolve(pendingRequest.response); };
  const app = registration.factory((name) => {
    if (name === 'react') return React;
    if (name === 'react-dom') return { createPortal: (node, container) => { portalled.push({ node, container }); return { $$portal: true, node, container }; } };
    throw new Error('unexpected require ' + name);
  });
  const entries = {};
  app.apply({
    effect: (fn) => fn(), locale: { register: () => () => {}, subscribe: () => () => {}, getSnapshot: () => ({ active: 'zh' }) },
    slots: { inject: (_n, f) => f(), register: (def, component) => { entries[def.name] = component; return () => {}; } },
  });
  const draft = '把 src/app.ts 的 retry 改成 3 次';
  const world = { input: { draft, draftRev: 1, phase: 'plain', occurrences: [], claim: undefined }, writes: [], session: {}, sessions: { phase: 'ready', ids: ['A'], byId: { A: {} } } };
  const client = app.__test__;
  const run = client.startRun({ draft, rev: 1, model: { provider: 'p', model: 'm' }, locale: 'zh', strategies: STRATEGIES, sessionId: 'A', origin: { text: draft, references: [] } });
  pendingRequest.push({ type: 'done', ok: true, candidates: candidatesFor(draft), model: 'p/m' });
  pendingRequest.end();
  await run;

  const Panel = entries['conversation.input.overlay'];
  const expand = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (node.$$portal) return node;
    if (typeof node.type === 'function') {
      if (node.type.prototype && node.type.prototype.render) { const inst = new node.type(node.props); inst.props = node.props; inst.state = {}; return expand(inst.render()); }
      return expand(node.type(node.props));
    }
    if (Array.isArray(node.props?.children)) return { ...node, props: { ...node.props, children: node.props.children.map(expand) } };
    return node;
  };
  const props = {
    sessionId: 'A', inputActions: { setDraft: () => {} },
    useInput: (sel) => sel(world.input), useProjection: () => undefined,
    useSession: (sel) => sel(world.session), useSessions: (sel) => sel(world.sessions),
  };
  const tree = expand(Panel(props));
  const portal = portalled[portalled.length - 1];
  assert.ok(portal, 'createPortal was used for the open panel');
  assert.equal(portal.container.id, 'body', 'panel is portalled to document.body, outside the composer scroll container');
  const findPanel = (n) => {
    if (!n || typeof n !== 'object') return null;
    if (n.type === 'div' && n.props?.className === 'dpc-panel') return n;
    if (Array.isArray(n.props?.children)) { for (const c of n.props.children) { const hit = findPanel(c); if (hit) return hit; } }
    return null;
  };
  const panel = findPanel(portal.node);
  assert.ok(panel, 'panel element is inside the portal');
  assert.equal(panel.props['data-dpc-placement'], 'fixed', 'panel uses fixed placement');
  assert.equal(panel.props['data-dpc-side'], 'above', 'composer high enough → opens above');
  assert.equal(panel.props.style.bottom, '444px', 'bottom = 860 - 422 + 6');
  assert.equal(panel.props.style.left, '421px');
  assert.equal(panel.props.style.width, '712px');
  assert.equal(panel.props.style.maxHeight, '408px', 'height capped to the space above the centered composer');
});
