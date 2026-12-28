import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRequest, runOptimization, buildCandidate, extractCandidateText,
  EngineError, STRATEGIES, selectStrategies,
} from '../engine/index.js';
import { extractFacts, checkFidelity, sanitizeCandidate } from '../engine/text.js';

const MODEL = { provider: 'deepseek-account', model: 'deepseek-v4-flash' };
const reply = (prompt) => ({ text: JSON.stringify({ prompt }) });

test('three strategies are ordered, distinct, and each carries its own direction', () => {
  assert.deepEqual(STRATEGIES.map((s) => s.id), ['concise', 'structured', 'outcome']);
  const directives = new Set(STRATEGIES.map((s) => s.directive));
  assert.equal(directives.size, 3);
  assert.deepEqual(selectStrategies({ count: 2 }).map((s) => s.id), ['concise', 'structured']);
  assert.deepEqual(selectStrategies({ only: ['outcome'] }).map((s) => s.id), ['outcome']);
});

test('normalizeRequest validates draft and strategy ids', () => {
  assert.throws(() => normalizeRequest({ draft: '   ' }), (e) => e instanceof EngineError && e.code === 'empty-draft');
  assert.throws(() => normalizeRequest({ draft: 'x'.repeat(6001) }), (e) => e.code === 'draft-too-long');
  assert.throws(() => normalizeRequest({ draft: 'hi', strategies: ['nope'] }), (e) => e.code === 'unknown-strategy');
  const ok = normalizeRequest({ draft: '帮我写一个排序函数\r\n要稳定', locale: 'en-US', model: MODEL });
  assert.equal(ok.draft, '帮我写一个排序函数\n要稳定');
  assert.equal(ok.locale, 'en');
  assert.deepEqual(ok.model, MODEL);
  assert.equal(ok.strategies.length, 3);
});

test('runOptimization sends one call per strategy in parallel and keeps all candidates', async () => {
  const pending = [];
  const seen = [];
  const generate = (call) => new Promise((resolve) => {
    seen.push(call);
    pending.push(() => resolve(reply(`rewritten for ${call.id} preserving the draft`)));
  });
  const promise = runOptimization({ request: { draft: '帮我重构这段代码，保持接口不变', model: MODEL }, generate });
  // all three calls must be in flight before any resolves
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pending.length, 3);
  assert.deepEqual(seen.map((c) => c.id), ['concise', 'structured', 'outcome']);
  assert.ok(seen.every((c) => c.system.includes('Direction') && c.system.includes('JSON')));
  assert.ok(seen[0].system !== seen[1].system && seen[1].system !== seen[2].system);
  assert.ok(seen[0].user.includes('"originalPrompt"'));
  assert.deepEqual(seen[0].model, MODEL);
  pending.forEach((resolve) => resolve());
  const result = await promise;
  assert.equal(result.action, 'optimize');
  assert.equal(result.candidates.length, 3);
  assert.ok(result.candidates.every((c) => c.ok === true && c.prompt.startsWith('rewritten for')));
  assert.equal(result.usage.calls, 3);
});

test('a partial failure keeps the candidates that worked and reports the failed one', async () => {
  const generate = async (call) => {
    if (call.id === 'structured') throw Object.assign(new Error('429'), { code: 'RATE_LIMIT' });
    return reply(`version ${call.id}`);
  };
  const result = await runOptimization({ request: { draft: '写一个脚本', model: MODEL }, generate });
  const byId = Object.fromEntries(result.candidates.map((c) => [c.id, c]));
  assert.equal(byId.concise.ok, true);
  assert.equal(byId.outcome.ok, true);
  assert.equal(byId.structured.ok, false);
  assert.equal(byId.structured.prompt, '');
  assert.equal(byId.structured.issues[0].code, 'rate-limited');
  assert.equal(result.usage.failed, 1);
});

test('missing model route fails before any model call', async () => {
  let called = 0;
  await assert.rejects(
    () => runOptimization({ request: { draft: 'hi' }, generate: async () => { called += 1; return reply('x'); } }),
    (e) => e.code === 'model-unavailable',
  );
  assert.equal(called, 0);
});

test('all strategies aborted rejects as aborted (user cancel)', async () => {
  const controller = new AbortController();
  const generate = (call) => new Promise((_, reject) => {
    call.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true });
  });
  const promise = runOptimization({ request: { draft: '写一个脚本', model: MODEL }, generate, signal: controller.signal });
  controller.abort();
  await assert.rejects(() => promise, (e) => e.code === 'aborted');
});

test('fidelity guard blocks a candidate that dropped hard facts', async () => {
  const draft = '请把 `src/api/client.ts` 里的 fetchUser 改成支持重试 3 次，超时 1500ms，参考 https://example.com/docs/v2 ，并更新 {{component_name}}。';
  const generate = async (call) => call.id === 'outcome'
    ? reply('请修改 fetchUser 支持重试 3 次，超时 1500ms，参考 https://example.com/docs/v2 ，并更新 {{component_name}}。')
    : reply(`请修改 \`src/api/client.ts\` 的 fetchUser：支持重试 3 次、超时 1500ms，参考 https://example.com/docs/v2 ，更新 {{component_name}}。(${call.id})`);
  const result = await runOptimization({ request: { draft, model: MODEL }, generate });
  const byId = Object.fromEntries(result.candidates.map((c) => [c.id, c]));
  assert.equal(byId.concise.ok, true);
  assert.equal(byId.outcome.ok, false);
  const missing = byId.outcome.issues.find((i) => i.code === 'missing-facts').tokens.map((t) => t.value);
  assert.deepEqual(missing, ['src/api/client.ts']);
});

test('extractFacts captures code, urls, paths, vars, versions, numbers and identifiers', () => {
  const facts = extractFacts('Edit `src/app/main.ts` and config/settings.json; keep getUserById, MAX_RETRY_COUNT, v2.3.1, 45%, {{token}} and @README.md from https://a.example/x?y=1. Use run() with 13:30.');
  const values = facts.map((f) => f.value);
  for (const expected of ['src/app/main.ts', 'config/settings.json', 'getUserById', 'MAX_RETRY_COUNT', 'v2.3.1', '45%', '{{token}}', '@README.md', 'https://a.example/x?y=1', 'run', '13:30']) {
    assert.ok(values.includes(expected), `expected fact ${expected} in ${JSON.stringify(values)}`);
  }
  // prose connective or/and is not a path
  assert.ok(!extractFacts('please read and/or write the file').some((f) => f.value === 'and/or'));
});

test('code block content is preserved verbatim and checked', () => {
  const draft = '解释下面的代码：\n```ts\nconst x = { a: 1 };\nconsole.log(x.a)\n```\n要中文回答。';
  const facts = extractFacts(draft);
  assert.ok(facts.some((f) => f.kind === 'code-block' && f.value.includes('console.log(x.a)')));
  const broken = checkFidelity(draft, '解释代码并中文回答。');
  assert.equal(broken.ok, false);
  const kept = checkFidelity(draft, '请用中文解释下面这段代码的作用：\n```ts\nconst x = { a: 1 };\nconsole.log(x.a)\n```');
  assert.equal(kept.ok, true);
});

test('warnings flag newly introduced concrete tokens and inflation, without blocking', () => {
  const draft = '写一个登录接口';
  const candidate = buildCandidate(STRATEGIES[0], draft, JSON.stringify({ prompt: '写一个登录接口，使用 /api/auth/login 并返回 JWT，支持刷新令牌；' + '说明'.repeat(400) }), { locale: 'zh' });
  assert.equal(candidate.ok, true);
  assert.ok(candidate.warnings.some((w) => w.code === 'new-concrete-tokens' && w.tokens.some((t) => t.value === '/api/auth/login')));
  assert.ok(candidate.warnings.some((w) => w.code === 'length-inflated'));
});

test('reply parsing handles JSON, wrapped fences, prose and rejects broken JSON', () => {
  assert.deepEqual(extractCandidateText('{"prompt":"abc"}'), { ok: true, prompt: 'abc' });
  assert.deepEqual(extractCandidateText('```json\n{"prompt":"abc"}\n```'), { ok: true, prompt: 'abc' });
  assert.deepEqual(extractCandidateText('Here you go: {"prompt":"abc"} hope that helps'), { ok: true, prompt: 'abc' });
  assert.deepEqual(extractCandidateText('{"variants":["only"]}'), { ok: true, prompt: 'only' });
  assert.equal(extractCandidateText('{"prompt": broken').ok, false);
  assert.equal(extractCandidateText('{"prompt":""}').ok, false);
  assert.equal(extractCandidateText('').ok, false);
  assert.deepEqual(extractCandidateText('优化后的提示词：\n请写一个排序函数'), { ok: true, prompt: '请写一个排序函数' });
  assert.deepEqual(extractCandidateText('```markdown\n# Title\nbody\n```'), { ok: true, prompt: '# Title\nbody' });
  assert.equal(sanitizeCandidate('请把“优化后的版本”写出来'), '请把“优化后的版本”写出来');
});

test('truncated output is not applicable', () => {
  const candidate = buildCandidate(STRATEGIES[0], '写个排序', JSON.stringify({ prompt: '写个稳定排序' }), { locale: 'zh', truncated: true });
  assert.equal(candidate.ok, false);
  assert.ok(candidate.issues.some((i) => i.code === 'truncated'));
  assert.ok(candidate.prompt !== '');
});

test('ordered-list markers are structure, not hard facts: a rewrite into headings is applicable', () => {
  const draft = '帮我排查登录失败的问题：\n1. 先看浏览器控制台报错\n2. 再检查服务端日志里的 requestId\n3. 给出可执行的修复步骤';
  const rewrite = '## 目标\n排查登录失败的问题。\n## 要求\n- 先看浏览器控制台报错\n- 再检查服务端日志里的 requestId\n- 给出可执行的修复步骤';
  const facts = extractFacts(draft);
  assert.ok(!facts.some((f) => f.kind === 'number' && (f.value === '1' || f.value === '2' || f.value === '3')), JSON.stringify(facts));
  assert.ok(facts.some((f) => f.kind === 'identifier' && f.value === 'requestId'));
  const report = checkFidelity(draft, rewrite);
  assert.equal(report.ok, true);
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.missingNumbers, []);
  const candidate = buildCandidate(STRATEGIES[1], draft, JSON.stringify({ prompt: rewrite }), { locale: 'zh' });
  assert.equal(candidate.ok, true);
  assert.deepEqual(candidate.issues, []);
  assert.ok(!(candidate.warnings ?? []).some((w) => w.code === 'missing-facts' || w.code === 'missing-numbers'));
});

test('a real number is soft: dropping or changing it warns but never blocks', () => {
  const dropped = checkFidelity('把超时改成 30 秒，重试 3 次，端口 8080', '把超时改成若干秒，重试 3 次，端口 8080');
  // 8080 contains 30? No: "8080" does not contain the token "30"? It does not; check the boundary rule.
  const changed = checkFidelity('重试 3 次', '重试 10 次');
  assert.equal(changed.ok, true);
  assert.deepEqual(changed.missingNumbers.map((f) => f.value), ['3']);
  const candidate = buildCandidate(STRATEGIES[0], '把超时改成 30 秒', JSON.stringify({ prompt: '把超时改成若干秒' }), { locale: 'zh' });
  assert.equal(candidate.ok, true);
  assert.ok(candidate.warnings.some((w) => w.code === 'missing-numbers' && w.tokens.some((t) => t.value === '30')));
  // A number adjacent to digits must not count as present: "1" is not kept by "10" or "v1".
  const fake = checkFidelity('retry 1 times', 'retry 10 times');
  assert.equal(fake.ok, true);
  assert.deepEqual(fake.missingNumbers.map((f) => f.value), ['1']);
  // The same number with a unit suffix or punctuation is present.
  const kept = checkFidelity('等待 30 秒', '等待 30s 后再试');
  assert.deepEqual(kept.missingNumbers, []);
  assert.ok(dropped.missingNumbers.some((f) => f.value === '30'));
});

test('digits inside paths and file names are not re-extracted as bare numbers', () => {
  const facts = extractFacts('读取 release/v2.3/notes-2026.md 和 config/v2.json 后重试 3 次');
  const numbers = facts.filter((f) => f.kind === 'number').map((f) => f.value);
  assert.ok(numbers.includes('3'), JSON.stringify(facts));
  assert.ok(!numbers.includes('2'), JSON.stringify(facts));
  assert.ok(!numbers.includes('2026'), JSON.stringify(facts));
  const renamed = checkFidelity('读取 release/v2.3/notes-2026.md 后重试 3 次', '读取 release/v3/notes-2027.md 后重试 3 次');
  assert.equal(renamed.ok, false);
  assert.deepEqual(renamed.missing.map((f) => f.value), ['release/v2.3/notes-2026.md']);
});

test('a truncated reply surfaces truncation first, not a dropped-fact claim', () => {
  const draft = '帮我排查登录失败：\n1. 先看浏览器控制台报错\n2. 再检查服务端日志\n3. 给出修复步骤';
  const candidate = buildCandidate(STRATEGIES[1], draft, JSON.stringify({ prompt: '## 目标\n排查登录失败。\n- 先看浏览器控制台报错' }), { locale: 'zh', truncated: true });
  assert.equal(candidate.ok, false);
  // The cut-off reply lost only list items / soft numbers, so truncation is the sole issue.
  assert.deepEqual(candidate.issues.map((i) => i.code), ['truncated']);
  assert.equal(candidate.issues[0].tokens, undefined);
  // Even if hard facts are also missing, the truncated issue must be present and first-checkable.
  const both = buildCandidate(STRATEGIES[1], '请改 src/app.ts', JSON.stringify({ prompt: '请改进应用' }), { locale: 'zh', truncated: true });
  assert.deepEqual(both.issues.map((i) => i.code), ['missing-facts', 'truncated']);
});

test('numeric categories: quantity with a unit, duration, percent, time, bare count', () => {
  const facts = extractFacts('把超时改成 30 秒，重试 3 次，45% 通过，13:30 开始，1500ms，v2.3.1');
  const byValue = Object.fromEntries(facts.map((f) => [f.value, f]));
  assert.equal(byValue['30'].category, 'quantity');
  assert.equal(byValue['3'].category, 'quantity');
  assert.equal(byValue['45%'].category, 'percent');
  assert.equal(byValue['13:30'].category, 'time');
  assert.equal(byValue['1500ms'].category, 'duration');
  assert.equal(byValue['v2.3.1'].kind, 'version', 'versions stay hard facts, not soft numbers');
  const bare = extractFacts('有 12 个');
  assert.equal(bare.find((f) => f.value === '12').category, 'quantity');
  const alone = extractFacts('版本是 12');
  assert.equal(alone.find((f) => f.value === '12').category, 'count');
});

test('numeric soft check understands unit equivalence, full-width digits and Chinese numerals', () => {
  const kept = (draft, rewrite) => assert.deepEqual(checkFidelity(draft, rewrite).missingNumbers.map((f) => f.value), [], `${draft} -> ${rewrite}`);
  const lost = (draft, rewrite) => assert.ok(checkFidelity(draft, rewrite).missingNumbers.length > 0, `${draft} -> ${rewrite}`);
  kept('重试 3 次', '重试三次');
  kept('重试 3 次', '重试三次即可');
  kept('分三步完成', '分为 3 步完成');
  kept('等待十二秒', '等待 12 秒');
  kept('等待 30 秒', '等待 30s 后再试');
  kept('等待 30 秒', '等待 30S 后再试');
  kept('超时 ３０ 秒', '超时 30 秒');
  kept('金额 1,000 元', '金额 1000 元');
  kept('45% 的用户', '45%的用户');
  kept('1500ms 超时', '1500ms 超时');
  kept('三步并作两步', '三步并作两步，快速完成');
  kept('一般来说可行', '一般来说可行');
  lost('重试 3 次', '重试 10 次');
  lost('分两步完成', '一次完成');
  lost('分三步完成', '分四步完成');
  lost('超时 1500ms', '超时 2000ms');
  // 「第一步」is an ordinal, not a quantity: dropping it must not warn.
  assert.deepEqual(checkFidelity('第一步先看日志', '先看日志').missingNumbers, []);
  // Pure Chinese prose that is not about quantity is not extracted and cannot warn.
  assert.equal(extractFacts('一般来说，这样就好').some((f) => f.kind === 'number'), false);
  assert.equal(extractFacts('第一步先看日志').some((f) => f.kind === 'number'), false);
  // A lone 一 before a measure word is the indefinite article, not a count.
  assert.equal(extractFacts('一个人来完成').some((f) => f.kind === 'number'), false);
});
