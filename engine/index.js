/**
 * Shared optimization engine.
 *
 * Host-agnostic: it receives a single-model-call function from the Agent
 * adapter and only deals in canonical Request / Response data, so a future
 * Codex or Claude Code adapter reuses every strategy, prompt contract, parser
 * and guard without touching them.
 *
 *   Request   { draft, locale?, strategies?: string[], model? }
 *   Candidate { id, label, description, prompt, ok, issues[], warnings?, model? }
 *   Response  { action: 'optimize', candidates: Candidate[], usage: { calls, failed } }
 */
import { STRATEGIES, STRATEGY_IDS, selectStrategies } from './strategies.js';
import {
  normalizeNewlines, sanitizeCandidate, checkFidelity, lengthReport, extractFacts,
} from './text.js';
import {
  normalizeLocale, systemPromptFor, userPromptFor,
} from './prompts.js';

/** Hard ceilings that keep one click cheap and bounded. */
export const LIMITS = Object.freeze({
  /** Longest draft accepted, in characters. */
  maxDraftChars: 6000,
  /** Most recent context turns forwarded to the optimizer. */
  maxContextTurns: 4,
  /** Longest single context turn forwarded. */
  maxContextTurnChars: 600,
});

/** Error carrying a stable code the adapter can map to a user-facing message. */
export class EngineError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {number} [status]
   */
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Validate and canonicalize a raw request from any adapter.
 * @param {any} raw
 */
export function normalizeRequest(raw) {
  const body = raw !== null && typeof raw === 'object' ? raw : {};
  const draft = normalizeNewlines(body.draft);
  if (draft.trim() === '') throw new EngineError('empty-draft', 'The draft is empty.', 400);
  if (Array.from(draft).length > LIMITS.maxDraftChars) {
    throw new EngineError('draft-too-long', `The draft exceeds ${LIMITS.maxDraftChars} characters.`, 413);
  }

  /** @type {string[] | undefined} */
  let only;
  if (Array.isArray(body.strategies)) {
    const wanted = body.strategies.filter((id) => typeof id === 'string');
    if (wanted.some((id) => !STRATEGY_IDS.includes(id))) {
      throw new EngineError('unknown-strategy', 'Unknown strategy id.', 400);
    }
    if (wanted.length > 0) only = wanted;
  }
  const strategies = selectStrategies({ only });
  const locale = normalizeLocale(body.locale);
  // Optional read-only context: a few recent turns so pronouns and "continue
  // above" resolve. Capped hard so one click stays cheap and bounded.
  const context = (Array.isArray(body.context) ? body.context : [])
    .filter((turn) => turn !== null && typeof turn === 'object'
      && (turn.role === 'user' || turn.role === 'assistant')
      && typeof turn.text === 'string' && turn.text.trim() !== '')
    .map((turn) => ({ role: turn.role, text: Array.from(turn.text.trim()).slice(0, LIMITS.maxContextTurnChars).join('') }))
    .slice(-LIMITS.maxContextTurns);
  /** @type {{provider: string, model: string, reasoningEffort?: string} | undefined} */
  let model;
  if (body.model !== null && typeof body.model === 'object'
    && typeof body.model.provider === 'string' && body.model.provider !== ''
    && typeof body.model.model === 'string' && body.model.model !== '') {
    model = {
      provider: body.model.provider,
      model: body.model.model,
      ...(typeof body.model.reasoningEffort === 'string' && body.model.reasoningEffort !== ''
        ? { reasoningEffort: body.model.reasoningEffort }
        : {}),
    };
  }
  return { draft, locale, strategies, model, context };
}

/* --------------------------------------------------------------------------
 * Reply parsing
 * ------------------------------------------------------------------------ */

/**
 * Try to read one JSON object out of a model reply. Handles the raw object,
 * a fence around it, and a single balanced object embedded in prose.
 * @param {string} text
 * @returns {Record<string, unknown> | undefined}
 */
export function parseJsonObject(text) {
  const trimmed = normalizeNewlines(text).trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/^(`{3,}|~{3,})[a-z]*\s*\n([\s\S]*?)\n\1\s*$/i);
  if (fenced !== null) candidates.push(fenced[2].trim());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // try the next shape
    }
  }
  return undefined;
}

/**
 * Turn one raw model reply for a strategy into a cleaned candidate string.
 * Accepts {"prompt":"…"} or, defensively, {"variants":["…"]} with a single item.
 * A reply that is plain prose without JSON braces is used directly after
 * removing obvious packaging; brace-bearing text that is not valid JSON is
 * rejected rather than shown to the user as a prompt.
 * @param {string} raw
 * @returns {{ok: true, prompt: string} | {ok: false, code: string}}
 */
export function extractCandidateText(raw) {
  const trimmed = normalizeNewlines(raw).trim();
  if (trimmed === '') return { ok: false, code: 'empty-reply' };
  const parsed = parseJsonObject(trimmed);
  if (parsed !== undefined) {
    if (typeof parsed.prompt === 'string' && parsed.prompt.trim() !== '') {
      return { ok: true, prompt: normalizeNewlines(parsed.prompt).trim() };
    }
    if (Array.isArray(parsed.variants) && parsed.variants.length === 1
      && typeof parsed.variants[0] === 'string' && parsed.variants[0].trim() !== '') {
      return { ok: true, prompt: normalizeNewlines(parsed.variants[0]).trim() };
    }
    return { ok: false, code: 'unexpected-shape' };
  }
  // Looks like an attempt at JSON but did not parse: never paste it as a prompt.
  if (trimmed.startsWith('{') || (trimmed.startsWith('```') && trimmed.includes('{'))) {
    return { ok: false, code: 'invalid-json' };
  }
  const cleaned = sanitizeCandidate(trimmed);
  if (cleaned === '') return { ok: false, code: 'empty-reply' };
  return { ok: true, prompt: cleaned };
}

/**
 * Build one candidate from a raw model reply, applying the deterministic
 * fidelity guard and length check.
 * @param {import('./strategies.js').Strategy} strategy
 * @param {string} draft
 * @param {string} raw
 * @param {{model?: string, locale?: 'zh'|'en', truncated?: boolean}} [meta]
 */
export function buildCandidate(strategy, draft, raw, meta = {}) {
  const lang = normalizeLocale(meta.locale);
  const base = {
    id: strategy.id,
    label: strategy.label[lang],
    description: strategy.description[lang],
  };
  const extracted = extractCandidateText(raw);
  if (!extracted.ok) {
    return {
      ...base, prompt: '', ok: false,
      issues: [{ code: extracted.code, severity: 'error' }],
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.truncated ? { truncated: true } : {}),
    };
  }
  const prompt = extracted.prompt;
  const fidelity = checkFidelity(draft, prompt);
  const length = lengthReport(draft, prompt);
  const issues = [];
  if (!fidelity.ok) issues.push({ code: 'missing-facts', severity: 'error', tokens: fidelity.missing });
  if (meta.truncated) issues.push({ code: 'truncated', severity: 'error' });
  const warnings = [];
  if (fidelity.missingNumbers.length > 0) warnings.push({ code: 'missing-numbers', tokens: fidelity.missingNumbers });
  if (fidelity.introduced.length > 0) warnings.push({ code: 'new-concrete-tokens', tokens: fidelity.introduced });
  if (length.inflated) warnings.push({ code: 'length-inflated', limit: length.limit });
  // Semantic change summary for badges/UI: which concrete kinds (links, paths,
  // file names, code, identifiers…) appear in one text but not the other.
  // Numbers are excluded here (they are covered by the soft warning) and so
  // are kinds whose values are prose-like (`code-block` is compared by value).
  const semantic = semanticDiff(draft, prompt);
  return {
    ...base,
    prompt,
    ok: fidelity.ok && !meta.truncated,
    issues,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(semantic.added.length > 0 || semantic.removed.length > 0 ? { semantic } : {}),
    ...(meta.model ? { model: meta.model } : {}),
    ...(meta.truncated ? { truncated: true } : {}),
  };
}

/** Kinds counted in the semantic summary (concrete, non-numeric facts only). */
const SEMANTIC_KINDS = new Set(['code', 'url', 'path', 'filename', 'version', 'variable', 'mention', 'command', 'identifier', 'code-block']);

/**
 * Concrete kinds that the rewrite added versus the draft, and kinds it
 * removed. Purely derived from the same extractor the fidelity guard uses, so
 * the badge and the warnings can never disagree about a value.
 * @param {string} draft
 * @param {string} rewrite
 * @returns {{added: Array<{kind: string, count: number}>, removed: Array<{kind: string, count: number}>}}
 */
export function semanticDiff(draft, rewrite) {
  const original = normalizeNewlines(draft);
  const rewritten = normalizeNewlines(rewrite);
  const draftFacts = extractFacts(original).filter((f) => SEMANTIC_KINDS.has(f.kind) && !/^[\s.,;:!?\-_=+*/\\|<>~^]+$/.test(f.value));
  const rewriteFacts = extractFacts(rewritten).filter((f) => SEMANTIC_KINDS.has(f.kind) && !/^[\s.,;:!?\-_=+*/\\|<>~^]+$/.test(f.value));
  const draftValues = new Set(draftFacts.map((f) => f.value));
  const rewriteValues = new Set(rewriteFacts.map((f) => f.value));
  const tally = (list) => {
    const map = new Map();
    for (const f of list) map.set(f.kind, (map.get(f.kind) || 0) + 1);
    return [...map.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([kind, count]) => ({ kind, count }));
  };
  return {
    added: tally(rewriteFacts.filter((f) => !draftValues.has(f.value) && !original.includes(f.value))),
    removed: tally(draftFacts.filter((f) => !rewriteValues.has(f.value) && !rewritten.includes(f.value))),
  };
}

/* --------------------------------------------------------------------------
 * Orchestration
 * ------------------------------------------------------------------------ */

/**
 * Shape a transport/model failure into a stable code an adapter can report.
 * @param {unknown} error
 * @returns {{code: string, message: string}}
 */
export function classifyFailure(error) {
  if (error instanceof EngineError) return { code: error.code, message: error.message };
  const record = error !== null && typeof error === 'object' ? /** @type {any} */ (error) : {};
  const raw = typeof record.code === 'string' ? record.code : '';
  const message = typeof record.message === 'string' && record.message !== '' ? record.message : 'The model call failed.';
  if (raw === 'ABORTED' || record.name === 'AbortError' || record.name === 'TimeoutError') {
    return { code: 'aborted', message: 'The request was cancelled.' };
  }
  if (raw === 'CONTEXT_WINDOW_EXCEEDED') return { code: 'context-too-long', message: 'The draft is too long for the selected model\'s context window.' };
  if (raw === 'RATE_LIMIT' || raw === 'HTTP_429') return { code: 'rate-limited', message: 'The model provider is rate limiting requests. Try again shortly.' };
  if (raw === 'AUTH' || raw === 'MISSING_CREDENTIAL' || raw === 'INVALID_CREDENTIAL' || raw === 'HTTP_401' || raw === 'HTTP_403') {
    return { code: 'model-not-authorized', message: 'The selected model route is not authorized in DSH. Check the model or account in DSH Settings.' };
  }
  if (raw === 'QUOTA' || raw === 'ACCOUNT_QUOTA') return { code: 'quota-exhausted', message: 'The model route has run out of quota.' };
  if (raw === 'NO_ADAPTER') return { code: 'no-adapter', message: 'The selected model route is not available in this DSH session.' };
  if (raw === 'MODEL_UNAVAILABLE' || raw === 'NO_MODEL') return { code: 'model-unavailable', message: 'No model route is selected for this session.' };
  return { code: 'model-failed', message };
}

/**
 * Run optimization for every selected strategy in parallel.
 *
 * @param {object} options
 * @param {any} options.request raw or already-normalized request
 * @param {(call: {id: string, label: string, system: string, user: string, model?: {provider: string, model: string, reasoningEffort?: string}, signal?: AbortSignal}) => Promise<{text: string, truncated?: boolean, model?: string}>} options.generate
 *   Adapter-provided single model call. Rejects with an error carrying a
 *   `code` when the model call fails; must not retry on its own.
 * @param {(candidate: any) => void} [options.onCandidate] called as each
 *   strategy settles, in completion order.
 * @param {AbortSignal} [options.signal]
 */
export async function runOptimization({ request, generate, onCandidate, signal }) {
  const normalized = request && typeof request.draft === 'string' && Array.isArray(request.strategies)
    && request.strategies.every((item) => item !== null && typeof item === 'object' && typeof item.id === 'string')
    ? request
    : normalizeRequest(request);

  if (!normalized.model) throw new EngineError('model-unavailable', 'No model route is selected for this session.', 503);

  const report = typeof onCandidate === 'function' ? onCandidate : () => {};
  let abortedCount = 0;

  const tasks = normalized.strategies.map(async (strategy) => {
    /** @type {{id: string, label: string, description: string}} */
    const base = {
      id: strategy.id,
      label: strategy.label[normalized.locale],
      description: strategy.description[normalized.locale],
    };
    let candidate;
    try {
      const reply = await generate({
        id: strategy.id,
        label: strategy.id,
        system: systemPromptFor(strategy, normalized.locale),
        user: userPromptFor({ draft: normalized.draft, locale: normalized.locale, context: normalized.context }),
        model: normalized.model,
        signal,
      });
      candidate = buildCandidate(strategy, normalized.draft, reply.text, {
        model: reply.model,
        locale: normalized.locale,
        truncated: reply.truncated === true,
      });
    } catch (error) {
      const failure = classifyFailure(error);
      if (failure.code === 'aborted' || signal?.aborted) abortedCount += 1;
      candidate = {
        ...base, prompt: '', ok: false,
        issues: [{ code: failure.code, severity: 'error', message: failure.message }],
      };
    }
    try { report(candidate); } catch { /* a broken observer must not lose the result */ }
    return candidate;
  });

  const candidates = await Promise.all(tasks);
  if (signal?.aborted && abortedCount === candidates.length) {
    throw new EngineError('aborted', 'The request was cancelled.', 499);
  }
  const failed = candidates.filter((candidate) => candidate.ok !== true).length;
  return {
    action: 'optimize',
    candidates,
    usage: { calls: candidates.length, failed },
  };
}

export { STRATEGIES, STRATEGY_IDS, selectStrategies };
