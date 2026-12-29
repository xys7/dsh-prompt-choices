/**
 * DSH adapter for the shared prompt-choices engine.
 *
 * This is the only file that knows about DeepSeek Harness: it reads the model
 * route the user selected in DSH, calls that route through the host's own
 * `ctx.llm` service (so no API key or endpoint is configured here), and lets
 * the browser talk to it through one authenticated route on DSH's own server.
 *
 * Nothing is written to the session log, and the draft is never sent as a
 * chat message: optimization is a side call, like DSH's own title generator.
 */
import {
  EngineError, normalizeRequest, runOptimization, classifyFailure,
} from '../../engine/index.js';

/** One exact path; registered on DSH's authenticated HTTP carrier. */
export const ROUTE_PATH = '/plugin/prompt-choices/optimize';

/** Request body ceiling in bytes (a 6000-char draft plus JSON overhead). */
const MAX_BODY_BYTES = 128 * 1024;
/** Default per-candidate timeout in milliseconds. */
const DEFAULT_TIMEOUT_MS = 90_000;
/** Output token cap for one candidate rewrite. */
const DEFAULT_MAX_TOKENS = 4096;

/** Second authenticated route: read/save the profile-level optimizer-model setting. */
export const MODEL_CONFIG_PATH = '/plugin/prompt-choices/model-config';
/** Request body ceiling for the tiny model-config route. */
const MAX_CONFIG_BODY_BYTES = 8 * 1024;

/**
 * Accept only a complete provider/model pair as a fixed optimizer model;
 * everything else (including null/absence) means "follow the session".
 * @param {unknown} value
 * @returns {{provider: string, model: string} | null}
 */
export function normalizeFixedModel(value) {
  if (value === null || typeof value !== 'object') return null;
  if (typeof value.provider !== 'string' || value.provider === '') return null;
  if (typeof value.model !== 'string' || value.model === '') return null;
  return { provider: value.provider, model: value.model };
}

/** Read a plain value or a Schemastery volatile reference. */
function readConfigValue(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try { return value.get(); } catch { return undefined; }
  }
  return value;
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.headersSent) return;
  const body = JSON.stringify(payload);
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(body);
  } catch {
    // The browser went away; nothing to deliver.
  }
}

/** Begin an NDJSON progressive response: one candidate per line as it settles. */
function beginStream(res) {
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-accel-buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  return (event) => {
    if (res.writableEnded) return;
    try { res.write(`${JSON.stringify(event)}\n`); } catch { /* browser went away */ }
  };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new EngineError('payload-too-large', 'The request body is too large.', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Resolve the model route for a request: the browser may name the session's
 * currently displayed selection (read from DSH's own model projection); if it
 * omitted or sent an incomplete one, fall back to the live agent's own model
 * and then to DSH's configured default. Never reads credentials.
 * @param {any} ctx host context
 * @param {any} body raw request
 * @param {string | undefined} sessionId
 */
export function resolveModel(ctx, body, sessionId) {
  const pick = (candidate) => {
    if (candidate === null || typeof candidate !== 'object') return undefined;
    if (typeof candidate.provider !== 'string' || candidate.provider === '') return undefined;
    if (typeof candidate.model !== 'string' || candidate.model === '') return undefined;
    return {
      provider: candidate.provider,
      model: candidate.model,
      ...(typeof candidate.reasoningEffort === 'string' && candidate.reasoningEffort !== ''
        ? { reasoningEffort: candidate.reasoningEffort }
        : {}),
    };
  };
  // 1. The live agent's own model selection for the displayed session is
  //    authoritative: it includes a model switched in the composer before the
  //    first message of a new session is sent.
  if (typeof sessionId === 'string' && sessionId !== '') {
    const agents = ctx.get('agents');
    const agent = agents?.get?.(sessionId);
    try {
      const live = pick(agent?.model?.current?.());
      if (live !== undefined) return live;
    } catch { /* fall through */ }
  }
  // 2. The page's reading of DSH's own `modelSelection` projection, for a
  //    session whose agent is not live in this web process. It only names a
  //    provider/model route already configured in DSH; no endpoint or key.
  const fromPage = pick(body?.model);
  if (fromPage !== undefined) return fromPage;
  // 3. DSH's configured default model route.
  try {
    const fallback = pick(ctx.get('agentDefaultModel')?.currentSelection?.());
    if (fallback !== undefined) return fallback;
  } catch { /* no default route */ }
  return undefined;
}

/**
 * Pick the cheapest reasoning effort the model itself advertises for a
 * side-call rewrite. A session may be running at max effort for hard agent
 * work; spending that on a prompt rewrite would be slow and could exhaust the
 * output budget before any text arrives. The model's own effort list is
 * ordered from least to greatest, so the first entry is the right one.
 * Returns undefined when the route exposes no reasoning control or the lookup
 * fails — the adapter default then applies.
 * @param {any} llm
 * @param {{provider: string, model: string}} model
 * @param {AbortSignal | undefined} signal
 */
async function leastReasoningEffort(llm, model, signal) {
  try {
    if (typeof llm.resolveModelInfo !== 'function') return undefined;
    const info = await llm.resolveModelInfo(model.provider, model.model, signal);
    const efforts = info?.reasoning?.efforts;
    if (!Array.isArray(efforts) || efforts.length === 0) return undefined;
    const id = efforts[0]?.id;
    return typeof id === 'string' && id !== '' ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One model call through DSH's llm service. Collects text deltas and the
 * authoritative block text; resolves when the stream finishes.
 * @returns {Promise<{text: string, truncated: boolean, model: string}>}
 */
async function callModel(ctx, { system, user, model, signal, maxTokens }) {
  const llm = ctx.get('llm');
  if (llm === undefined) throw Object.assign(new Error('This DSH profile does not mount the model service.'), { code: 'NO_ADAPTER' });
  const effort = await leastReasoningEffort(llm, model, signal);
  if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
  const call = {
    provider: model.provider,
    model: model.model,
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    maxTokens,
    ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    signal,
  };
  const partials = new Map();
  const order = [];
  const ensure = (index, kind) => {
    let entry = partials.get(index);
    if (entry === undefined) {
      entry = { kind, text: '', closed: false };
      partials.set(index, entry);
      order.push(index);
    }
    return entry;
  };
  let finish;
  let failure;
  for await (const chunk of llm.stream(call)) {
    switch (chunk?.type) {
      case 'text-delta': {
        const entry = ensure(chunk.index, 'text');
        if (!entry.closed) entry.text += chunk.text;
        break;
      }
      case 'block-end': {
        const entry = ensure(chunk.index, chunk.block.type);
        if (!entry.closed) {
          entry.closed = true;
          if (chunk.block.type === 'text') entry.text = chunk.block.text;
        }
        break;
      }
      case 'finish': {
        finish = chunk.reason;
        if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') failure = chunk.reason.failure;
        break;
      }
      default:
        break;
    }
  }
  if (failure !== undefined) {
    const error = new Error(failure.message || 'The model call failed.');
    if (typeof failure.code === 'string') error.code = failure.code;
    throw error;
  }
  if (finish === undefined) throw Object.assign(new Error('The model stream ended without a result.'), { code: 'stream-ended' });
  const text = order
    .map((index) => partials.get(index))
    .filter((entry) => entry !== undefined && entry.kind === 'text')
    .map((entry) => entry.text)
    .join('');
  return { text, truncated: finish.kind === 'max-tokens', model: `${model.provider}/${model.model}` };
}

/** Text of one model-visible message content array. */
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('\n').trim();
}

/** Keep the head AND tail of a long turn; a tail truncation loses the reference. */
function clipTurn(text, limit = 600) {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return `${chars.slice(0, half).join('')} … ${chars.slice(chars.length - half).join('')}`;
}

/**
 * Read the tail of a live session's model-visible transcript as read-only
 * context. Returns [] when the session is not live or nothing usable exists;
 * context is an enhancement, never a reason to fail the optimization.
 *
 * When `draft` is given, a turn whose text is the draft currently being
 * optimized is skipped: it is already sent separately as the original prompt
 * and would otherwise be duplicated as "conversation so far".
 * @param {any} ctx
 * @param {string} sessionId
 * @param {string} [draft]
 * @returns {Promise<Array<{role: 'user'|'assistant', text: string}>>}
 */
export async function readRecentTurns(ctx, sessionId, draft) {
  try {
    const agent = ctx.get('agents')?.get?.(sessionId);
    if (agent === undefined || agent === null) return [];
    const events = await agent.session.readEvents();
    const wanted = typeof draft === 'string' ? draft.trim() : '';
    const turns = [];
    for (let i = events.length - 1; i >= 0 && turns.length < 4; i -= 1) {
      const event = events[i];
      if (event === null || typeof event !== 'object') continue;
      let role;
      let content;
      if (event.type === 'user/message') { role = 'user'; content = textOfContent(event.data?.content); }
      else if (event.type === 'assistant/message') { role = 'assistant'; content = textOfContent(event.data?.message?.content); }
      else continue;
      if (content === '') continue;
      // The message being optimized is sent separately as the draft; do not
      // repeat it (or an identical earlier copy) as "recent conversation".
      if (role === 'user' && wanted !== '' && content.trim() === wanted) continue;
      // Keep both ends of a long turn: the tail often carries the actual ask.
      turns.push({ role, text: clipTurn(content, 600) });
    }
    return turns.reverse();
  } catch {
    return [];
  }
}

/**
 * The profile-level fixed optimizer model currently in effect, or null when
 * the optimizer should follow the session's model. Reads injected options
 * first (tests / apply closures) and the plain `optimizerModel` config field.
 * @param {{getOptimizerModel?: () => unknown, optimizerModel?: unknown}} [options]
 * @returns {{provider: string, model: string} | null}
 */
export function configuredOptimizerModel(options) {
  if (options === null || typeof options !== 'object') return null;
  const raw = typeof options.getOptimizerModel === 'function' ? options.getOptimizerModel() : options.optimizerModel;
  return normalizeFixedModel(readConfigValue(raw));
}

/**
 * Make sure a fixed optimizer model can actually be called before spending a
 * request on it. A model that DSH's own catalog no longer lists (provider gone,
 * account signed out, model removed) is reported with its own code instead of
 * a generic model failure. Catalog lookup failures are not fatal here: the
 * real model call surfaces the authoritative provider error.
 * @param {any} ctx host context
 * @param {{provider: string, model: string}} fixed
 */
export async function assertFixedModelAvailable(ctx, fixed) {
  const llm = ctx.get('llm');
  const label = `${fixed.provider}/${fixed.model}`;
  try {
    if (typeof llm?.listProviders === 'function') {
      const providers = llm.listProviders();
      if (Array.isArray(providers) && providers.length > 0
        && !providers.some((provider) => provider !== null && typeof provider === 'object' && provider.id === fixed.provider)) {
        throw new EngineError('optimizer-model-unavailable', `The configured optimizer model "${label}" is not available in DSH.`, 503);
      }
    }
    // An adapter that advertises a non-empty catalog but omits this model is
    // authoritative enough to stop early. An empty catalog is only advisory
    // (core routing can still accept unlisted ids), so the real call decides.
    if (typeof llm?.listModels === 'function') {
      const models = await llm.listModels(fixed.provider);
      if (Array.isArray(models) && models.length > 0
        && !models.some((model) => model !== null && typeof model === 'object' && model.id === fixed.model)) {
        throw new EngineError('optimizer-model-unavailable', `The configured optimizer model "${label}" is not in the available model catalog.`, 503);
      }
    } else if (typeof llm?.isModelInCatalog === 'function') {
      const listed = await llm.isModelInCatalog(fixed.provider, fixed.model);
      if (listed === false) {
        throw new EngineError('optimizer-model-unavailable', `The configured optimizer model "${label}" is not in the available model catalog.`, 503);
      }
    }
  } catch (error) {
    if (error instanceof EngineError) throw error;
    // A transient catalog failure must not block a route that may still work.
  }
}

/**
 * Describe the available-model catalog for the optimizer-model picker. Uses
 * DSH's own `modelController.catalog()` (the same provider-grouped list the
 * composer model menu reads), and falls back to the LLM registry when that
 * service is not mounted.
 * @param {any} ctx host context
 * @returns {Promise<object | undefined>}
 */
export async function readModelCatalog(ctx) {
  try {
    const controller = ctx.get?.('modelController');
    if (controller !== null && controller !== undefined && typeof controller.catalog === 'function') {
      const catalog = await controller.catalog();
      if (catalog !== null && typeof catalog === 'object' && Array.isArray(catalog.groups)) return catalog;
    }
  } catch { /* fall through to the registry */ }
  try {
    const llm = ctx.get?.('llm');
    if (llm === undefined || typeof llm.listProviders !== 'function') return undefined;
    const providers = llm.listProviders();
    if (!Array.isArray(providers)) return undefined;
    const groups = [];
    const failures = [];
    for (const provider of providers) {
      if (provider === null || typeof provider !== 'object' || typeof provider.id !== 'string') continue;
      try {
        const models = typeof llm.listModels === 'function' ? await llm.listModels(provider.id) : [];
        const entries = (Array.isArray(models) ? models : [])
          .filter((model) => model !== null && typeof model === 'object' && typeof model.id === 'string' && model.id !== '')
          .map((model) => ({ id: model.id, name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id }));
        if (entries.length > 0) groups.push({ id: provider.id, name: typeof provider.name === 'string' && provider.name !== '' ? provider.name : provider.id, models: entries });
      } catch (error) {
        failures.push({ id: provider.id, name: typeof provider.name === 'string' ? provider.name : provider.id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { default: undefined, routableProviders: groups.map((group) => group.id), groups, failures };
  } catch {
    return undefined;
  }
}

/**
 * Answer the optimizer-model configuration route: GET returns the saved
 * setting plus DSH's available-model catalog; PUT persists a new choice in
 * this profile's plugin config through DSH's own config editor.
 * @param {any} ctx host context
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{getOptimizerModel?: () => unknown, saveOptimizerModel?: (next: object|null) => Promise<void>}} [options]
 */
export async function handleModelConfigRequest(ctx, req, res, options = {}) {
  if (req.method !== 'GET' && req.method !== 'PUT') {
    try { res.writeHead(405, { allow: 'GET, PUT' }).end(); } catch { /* gone */ }
    return;
  }
  try {
    if (req.method === 'GET') {
      const model = configuredOptimizerModel(options);
      const catalog = await readModelCatalog(ctx);
      sendJson(res, 200, { ok: true, model, ...(catalog !== undefined ? { catalog } : {}) });
      return;
    }
    const raw = await readBody(req, MAX_CONFIG_BODY_BYTES);
    let body;
    try { body = JSON.parse(raw); } catch { throw new EngineError('invalid-json', 'The request body is not valid JSON.', 400); }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new EngineError('invalid-body', 'The request body must be a JSON object.', 400);
    }
    let next = null;
    if (body.model !== null && body.model !== undefined) {
      next = normalizeFixedModel(body.model);
      if (next === null) throw new EngineError('invalid-model', 'The optimizer model must name a provider and a model.', 400);
      const catalog = await readModelCatalog(ctx);
      if (catalog !== undefined && Array.isArray(catalog.groups)) {
        const listed = catalog.groups.some((group) => group && Array.isArray(group.models)
          && group.id === next.provider && group.models.some((model) => model && model.id === next.model));
        if (!listed) throw new EngineError('optimizer-model-unavailable', `The model "${next.provider}/${next.model}" is not in the available model catalog.`, 409);
      }
    }
    if (typeof options.saveOptimizerModel !== 'function') {
      throw Object.assign(new Error('This DSH profile exposes no configuration editor.'), { code: 'model-config-no-editor', status: 409 });
    }
    await options.saveOptimizerModel(next);
    sendJson(res, 200, { ok: true, model: next });
  } catch (error) {
    const mapped = error instanceof EngineError
      ? { status: error.status || 500, error: { code: error.code, message: error.message } }
      : typeof error?.code === 'string' && error.code === 'model-config-no-editor'
        ? { status: 409, error: { code: error.code, message: error.message || 'Configuration cannot be saved in this profile.' } }
        : { status: 500, error: { code: 'model-config-failed', message: error instanceof Error ? error.message : 'The optimizer model setting could not be saved.' } };
    sendJson(res, mapped.status, { ok: false, error: mapped.error });
  }
}

/**
 * Answer one browser request end to end.
 * @param {any} ctx host context carrying `llm`
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{maxTokens?: number, timeoutMs?: number}} [options]
 */
export async function handleRequest(ctx, req, res, options = {}) {
  const maxTokens = Number.isFinite(options.maxTokens) && options.maxTokens > 0 ? Math.floor(options.maxTokens) : DEFAULT_MAX_TOKENS;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  if (req.method !== 'POST') {
    try { res.writeHead(405, { allow: 'POST' }).end(); } catch { /* gone */ }
    return;
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const onClose = () => { if (!res.writableEnded) controller.abort(); };
  res.on('close', onClose);
  try {
    const raw = await readBody(req, MAX_BODY_BYTES);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new EngineError('invalid-json', 'The request body is not valid JSON.', 400);
    }
    const request = normalizeRequest(body);
    // The browser names the session it is showing (if any); the host resolves
    // the actual route from DSH's own live agent / configured default, never
    // from client-supplied credentials or endpoints.
    // Optimizer model: an explicit per-run pin (sent by the client for the
    // whole lifetime of a run, including single retries) wins; otherwise a
    // fixed model saved in this profile's plugin config applies; otherwise
    // follow the DSH session's current model exactly as before.
    const configured = configuredOptimizerModel(options);
    const pinned = normalizeFixedModel(body.optimizerModel);
    const fixed = pinned ?? configured;
    let model;
    if (fixed !== null) {
      // Early availability check applies to the model saved in this profile's
      // config (also when the run pins the same route). A run that pins a
      // different route (e.g. a single retry of a run started before the
      // setting changed) keeps whatever route it began with; the provider call
      // itself reports any real failure.
      if (configured !== null && fixed.provider === configured.provider && fixed.model === configured.model) {
        await assertFixedModelAvailable(ctx, fixed);
      }
      model = { provider: fixed.provider, model: fixed.model };
    } else {
      model = resolveModel(ctx, body, typeof body.sessionId === 'string' ? body.sessionId : undefined)
        ?? request.model;
    }
    if (model === undefined) throw new EngineError('model-unavailable', 'No model route is selected for this session. Choose one in DSH first.', 503);
    // Optional read-only context: the last few human/assistant text turns of
    // the displayed session, so a draft like "continue above" or "把刚才那个改成…"
    // resolves correctly. Never persisted, capped by the engine, and only
    // attached when the browser explicitly asked for it.
    let context;
    if (body.withContext === true && typeof body.sessionId === 'string' && body.sessionId !== '') {
      context = await readRecentTurns(ctx, body.sessionId, request.draft);
    }
    const modelLabel = `${model.provider}/${model.model}`;
    // Progressive mode (opt-in with `stream: true`): send one NDJSON event per
    // candidate the moment its strategy settles, so a fast version is visible
    // and usable while slower ones are still generating. The final `done`
    // event carries the same complete result as the plain JSON mode, which
    // stays the default for older clients.
    const progressive = body.stream === true;
    const writeEvent = progressive ? beginStream(res) : undefined;
    const result = await runOptimization({
      request: { ...request, model, ...(context && context.length > 0 ? { context } : {}) },
      signal: controller.signal,
      ...(progressive ? {
        onCandidate: (candidate) => writeEvent({ type: 'candidate', candidate, model: modelLabel }),
      } : {}),
      generate: (call) => callModel(ctx, {
        system: call.system,
        user: call.user,
        model: call.model,
        signal: call.signal,
        maxTokens,
      }),
    });
    if (progressive) {
      writeEvent({ type: 'done', ok: true, ...result, model: modelLabel });
      if (!res.writableEnded) res.end();
    } else {
      sendJson(res, 200, { ok: true, ...result, model: modelLabel });
    }
  } catch (error) {
    const mapped = timedOut
      ? { status: 504, error: { code: 'model-timeout', message: 'The model did not answer in time.' } }
      : error instanceof EngineError
        ? { status: error.status || 500, error: { code: error.code, message: error.message } }
        : { status: 502, error: classifyFailure(error) };
    if (res.headersSent) {
      // Progressive response already started: report the failure as the last event.
      if (!res.writableEnded) {
        try {
          res.write(`${JSON.stringify({ type: 'error', ok: false, ...mapped.error })}\n`);
          res.end();
        } catch { /* browser went away */ }
      }
    } else {
      sendJson(res, mapped.status, { ok: false, error: mapped.error });
    }
  } finally {
    clearTimeout(timer);
    res.off('close', onClose);
  }
}

/** The route lives on DSH's browser HTTP carrier; the plugin activates with it. */
export const inject = ['webServer'];

/**
 * DSH host plugin entry.
 * @param {any} ctx
 * @param {{maxTokens?: number, timeoutMs?: number, optimizerModel?: {provider: string, model: string} | null}} [config]
 */
export function apply(ctx, config = {}) {
  const options = {
    maxTokens: Number.isFinite(config.maxTokens) && config.maxTokens > 0 ? Math.floor(config.maxTokens) : DEFAULT_MAX_TOKENS,
    timeoutMs: Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? Math.floor(config.timeoutMs) : DEFAULT_TIMEOUT_MS,
    // Profile-level optimizer model: null/absent follows the DSH session's
    // current model; a {provider, model} pair pins the optimizer to it.
    getOptimizerModel: () => readConfigValue(config.optimizerModel),
    /** Persist a new choice in the active profile's plugin config. */
    saveOptimizerModel: async (next) => {
      const entry = ctx.fiber?.entry;
      const editor = ctx.get?.('configEditor');
      if (entry === undefined || entry === null || editor === undefined || editor === null || typeof editor.edit !== 'function') {
        throw Object.assign(new Error('This DSH profile exposes no configuration editor.'), { code: 'model-config-no-editor' });
      }
      try {
        await editor.edit(entry, (current) => ({
          ...(current !== null && typeof current === 'object' ? current : {}),
          optimizerModel: next === null ? null : { provider: next.provider, model: next.model },
        }));
      } catch (error) {
        throw Object.assign(new Error(error instanceof Error ? error.message : 'The optimizer model setting could not be saved.'), { code: 'model-config-failed' });
      }
    },
  };
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    handler: (req, res) => {
      // The route keeps DSH's default "required" admission: only the
      // authenticated page can reach it; no anonymous flag is set here.
      void handleRequest(ctx, req, res, options);
    },
  }), 'prompt-choices: HTTP route');
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: MODEL_CONFIG_PATH,
    handler: (req, res) => {
      void handleModelConfigRequest(ctx, req, res, options);
    },
  }), 'prompt-choices: model config route');
}
