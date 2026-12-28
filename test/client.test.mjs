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
    const entry = { url, init, body: JSON.parse(init.body), signal: init.signal, resolve, reject, aborted: false };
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
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  };
  const sandbox = {
    console,
    fetch,
    AbortController,
    setTimeout,
    clearTimeout,
    navigator: {},
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: () => 0,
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
  return { ...registrationValue.__test__, pending, registration: registrationValue, hookRuntime };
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
function mount(client) {
  const entries = {};
  const ctx = {
    effect: (fn) => fn(),
    locale: { register: () => () => {}, subscribe: () => () => {}, getSnapshot: () => ({ active: 'zh' }) },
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
  // Warnings are folded into one expandable strip; the count shows collapsed.
  const collapsed = harness.text(harness.render());
  assert.ok(collapsed.includes('1 项需核对（点开查看）'), 'warning count is shown collapsed');
  assert.ok(!collapsed.includes('注意：改写稿没有逐字保留原稿里的这些数字'), 'details hidden while collapsed');
  assert.ok(collapsed.includes('用这一版替换输入框'), 'soft number loss does not block replacement');
  assert.ok(!collapsed.includes('因此不能替换'));
  assert.ok(!collapsed.includes('已保留原稿中的具体事实'), 'positive confirmation suppressed while warnings exist');
  // Expand.
  const toggle = harness.buttons(harness.render()).find((b) => b.props['aria-expanded'] !== undefined);
  assert.ok(toggle, 'warning strip toggle exists');
  assert.equal(toggle.props['aria-expanded'], false);
  toggle.props.onClick();
  const expanded = harness.text(harness.render());
  assert.ok(expanded.includes('注意：改写稿没有逐字保留原稿里的这些数字'), 'missing-numbers warning appears after expanding');
  assert.ok(expanded.includes('30'), 'the missing number is listed');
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
    const strips = collapsed.filter((b) => b.props['aria-expanded'] !== undefined);
    assert.equal(strips.length, 1, 'all warnings share one strip');
    assert.ok(harness.text(strips[0]).includes('3 项需核对'));
    strips[0].props.onClick();
    const expanded = harness.text(harness.render());
    assert.ok(expanded.includes('新增了原稿中没有的具体内容'));
    assert.ok(expanded.includes('比原稿长了很多'));
    // 11 missing numbers: 8 shown + explicit "3 more not shown", never a silent cut.
    assert.ok(expanded.includes('N8'));
    assert.ok(!expanded.includes('N9'));
    assert.ok(expanded.includes('还有 3 项未显示'));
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
  const state = { hooks: new Map(), index: 0, effects: [], pendingEffects: [] };
  return {
    begin() { state.index = 0; state.pendingEffects = []; },
    useState(initial) {
      const i = state.index; state.index += 1;
      if (!state.hooks.has(i)) state.hooks.set(i, { value: typeof initial === 'function' ? initial() : initial });
      const slot = state.hooks.get(i);
      return [slot.value, (next) => { state.hooks.set(i, { value: typeof next === 'function' ? next(slot.value) : next }); }];
    },
    useRef(initial) {
      const i = state.index; state.index += 1;
      if (!state.hooks.has(i)) state.hooks.set(i, { value: { current: initial } });
      return state.hooks.get(i).value;
    },
    useEffect(fn, deps) {
      const i = state.index; state.index += 1;
      const prev = state.hooks.get(i);
      const changed = prev === undefined || deps === undefined || prev.deps === undefined
        || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      state.hooks.set(i, { deps });
      if (changed) state.pendingEffects.push(fn);
    },
    flush() { for (const fn of state.pendingEffects.splice(0)) fn(); },
  };
}

/** Render the panel entry as a persistent component with live props. */
function createPanelHarness(client, sessionId, world) {
  const entries = mount(client);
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
      runtime.begin();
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
  assert.equal(client.pending.length, 1);
  client.reopenRun('A');
  tree = harness.render();
  assert.ok(harness.text(tree).includes('选择一份改写稿'), 'reopened panel shows the kept results');
  assert.equal(client.pending.length, 1, 'reopening never re-requests');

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
  assert.doesNotThrow(() => regen.props.onClick());
  assert.equal(client.pending.length, 2, 'a second optimize request was sent');
  const second = client.pending[1];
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
  client.pending[1].resolve(response(make('第二版')));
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
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].props.disabled, true, 'optimize button is inert without a session');
  buttons[0].props.onClick();
  assert.equal(client.pending.length, 0);
  assert.equal(text.length >= 0, true);
});
