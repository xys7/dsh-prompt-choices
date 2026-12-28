/**
 * Pure text utilities shared by every adapter: normalization, conservative
 * reply cleanup, and the deterministic fidelity guard.
 *
 * No imports from any Agent host — this module only knows about strings.
 */

/** @param {unknown} value */
export function normalizeNewlines(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n');
}

/** @param {string} value */
export function countChars(value) {
  return Array.from(value).length;
}

/* --------------------------------------------------------------------------
 * Reply cleanup
 * ------------------------------------------------------------------------ */

const LEADING_LABEL = /^(?:优化后的?提示词|优化后的?版本|优化稿|改进后的?提示词|改写后的?提示词|重写后的?提示词|修订后的?提示词|最终提示词|提示词|(?:the\s+)?(?:optimized|rewritten|improved|revised|final)\s+prompt|prompt|output)\s*[:：]\s*/i;

/**
 * Remove only unambiguous packaging that weaker models wrap around a rewrite:
 * outer code fences, `<prompt>` tags, and a single leading label such as
 * "优化后的提示词：". The inner text is never reworded.
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeCandidate(raw) {
  let text = normalizeNewlines(raw)
    .replace(/^\uFEFF/, '')
    .trim();
  if (text === '') return '';

  // A fence that wraps the entire reply is packaging; a fence inside the text
  // is content and stays untouched.
  for (let pass = 0; pass < 2; pass += 1) {
    const match = text.match(/^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1\s*$/);
    if (match === null) break;
    const inner = match[2].trim();
    if (inner === '' || inner.includes('\n```')) break;
    text = inner;
  }

  const tag = text.match(/^<prompt>\s*\n?([\s\S]*?)\n?\s*<\/prompt>$/);
  if (tag !== null && tag[1].trim() !== '') text = tag[1].trim();

  const firstBreak = text.indexOf('\n');
  const firstLine = firstBreak === -1 ? text : text.slice(0, firstBreak);
  const label = firstLine.match(LEADING_LABEL);
  if (label !== null) {
    const restOfLine = firstLine.slice(label[0].length).trim();
    const rest = firstBreak === -1 ? '' : text.slice(firstBreak + 1).trim();
    const combined = [restOfLine, rest].filter((part) => part !== '').join('\n').trim();
    // Drop the label only when real content follows it; a draft that merely
    // starts with "提示词：" is not expected to be the model's entire reply.
    if (combined !== '') text = combined;
  }

  return text.trim();
}

/* --------------------------------------------------------------------------
 * Hard-fact extraction
 * ------------------------------------------------------------------------ */

const FILE_EXTENSIONS = 'ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|md|mdx|py|go|rs|java|kt|kts|scala|rb|php|cs|c|cc|cpp|h|hpp|swift|m|mm|dart|lua|r|json5|jsonl|xml|yaml|yml|toml|ini|cfg|conf|properties|gradle|sh|bash|zsh|fish|ps1|bat|cmd|css|scss|sass|less|html|htm|vue|svelte|sql|graphql|gql|proto|lock|txt|csv|tsv|log|env|pem|crt|key|png|jpg|jpeg|gif|svg|webp|ico|pdf|zip|tgz|gz|tar|rar|wasm|dll|so|dylib|exe|apk|ipa|jar|class|map';
const FILE_NAME_RE = new RegExp(`(?:^|[\\s(\\[{\"'\\u201c])([\\w.-]*[\\w-]\\.(?:${FILE_EXTENSIONS}))(?=$|[\\s)\\]}\"'\\u201d,;:，。；：])`, 'gi');
const PATH_CANDIDATE_RE = /(?:~|\.{1,2})?\/?(?:[\w@.+-]+\/)+[\w@.+-]*|[A-Za-z]:\\[^\s]+/g;
const LOOKS_LIKE_PATH = /(?:^[~.]?\/)|^(?:\/|~\/|\.\/|\.\.\/)|(?:\/[\w@.+-]+\/)|(?:\.[A-Za-z0-9]{1,8}$)|(?:[/\\].+[/\\])|(?:^[A-Za-z]:\\)/;

/**
 * @typedef {object} Fact
 * @property {string} value exact text that must survive the rewrite
 * @property {'code' | 'code-block' | 'url' | 'variable' | 'mention' | 'command' | 'path' | 'filename' | 'version' | 'number' | 'identifier'} kind
 */

/**
 * Extract the concrete, checkable facts in a prompt: code, URLs, paths,
 * variables, references, numbers/versions and non-natural-language
 * identifiers. Wording around them may change; these tokens may not.
 * @param {string} input
 * @returns {Fact[]}
 */
export function extractFacts(input) {
  const source = normalizeNewlines(input);
  /** @type {Map<string, Fact['kind']>} */
  const facts = new Map();
  /** @param {string} value @param {Fact['kind']} kind */
  const add = (value, kind) => {
    const token = value.trim();
    if (token === '' || facts.has(token)) return;
    facts.set(token, kind);
  };

  // Work on a masked copy for the non-code patterns so identifiers inside
  // code are not extracted twice with a different meaning.
  const masked = source.split('');
  /** @param {number} start @param {number} end */
  const mask = (start, end) => {
    for (let i = start; i < end; i += 1) if (masked[i] !== '\n') masked[i] = ' ';
  };

  // Fenced code blocks (``` or ~~~): the body must survive verbatim.
  for (const match of source.matchAll(/^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm)) {
    const body = match[2].replace(/\n+$/, '');
    if (body.trim() !== '') add(body, 'code-block');
    mask(match.index, match.index + match[0].length);
  }
  // Inline code spans: the content (not the backticks) is the hard token, so
  // a rewrite that drops only the backticks is not punished if the token stays.
  for (const match of source.matchAll(/`([^`\n]+)`/g)) {
    const start = match.index;
    const end = start + match[0].length;
    if (masked.slice(start, end).every((ch) => ch === ' ' || ch === '\n')) continue;
    add(match[1].trim(), 'code');
    mask(start, end);
  }

  let rest = masked.join('');

  // {{variables}} — placeholders for later runtime input.
  rest = rest.replace(/\{\{[^{}\n]*\}\}/g, (token) => {
    add(token, 'variable');
    return ' '.repeat(token.length);
  });

  // URLs.
  rest = rest.replace(/https?:\/\/[^\s<>"'`，。；、]+/g, (token) => {
    const trimmed = token.replace(/[.,;:!?)\]}]+$/, '');
    add(trimmed, 'url');
    return ' '.repeat(token.length);
  });

  // @mentions such as @file or @folder references typed in the draft.
  for (const match of rest.matchAll(/(?:^|(?<=[\s(（]))@[\w./-]+/g)) add(match[0].trim(), 'mention');

  // A leading slash command (e.g. "/plan …").
  const command = rest.trimStart().match(/^\/[A-Za-z][\w-]*(?=\s|$)/);
  if (command !== null) add(command[0], 'command');

  // Path-like tokens outside code. Only keep things that really look like a
  // path or file name (a bare "and/or" or "read/write" stays soft wording).
  for (const match of rest.matchAll(PATH_CANDIDATE_RE)) {
    const token = match[0].replace(/[.,;:!?)\]}]+$/, '');
    if (token.length < 3) continue;
    if (LOOKS_LIKE_PATH.test(token) && /[A-Za-z]/.test(token)) add(token, 'path');
  }
  for (const match of rest.matchAll(FILE_NAME_RE)) {
    const token = match[1].replace(/^[^\w.]+/, '');
    if (token !== '' && /[A-Za-z]/.test(token) && !/^\d+(?:\.\d+)+$/.test(token)) add(token, 'filename');
  }

  // Versions: v1.2.3 or bare 1.2.3.
  rest = rest.replace(/\bv\d+(?:\.\d+){0,3}\b/gi, (token) => {
    add(token, 'version');
    return ' '.repeat(token.length);
  });
  rest = rest.replace(/\b\d+(?:\.\d+){1,3}\b/g, (token) => {
    add(token, 'version');
    return ' '.repeat(token.length);
  });

  // Numbers, percentages, ratios.
  for (const match of rest.matchAll(/\d+(?:[.,:]\d+)*%?/g)) add(match[0], 'number');

  // Environment-style and snake_case identifiers outside code.
  for (const match of rest.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) add(match[0], 'identifier');
  for (const match of rest.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)) add(match[0], 'identifier');

  // camelCase / PascalCase identifiers such as getUserById or HttpClient.
  for (const match of rest.matchAll(/\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+\b/g)) add(match[0], 'identifier');
  for (const match of rest.matchAll(/\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b/g)) add(match[0], 'identifier');

  // Named function / method calls outside code, e.g. run( or array.sort(.
  for (const match of rest.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) add(match[1], 'identifier');

  return Array.from(facts, ([value, kind]) => ({ value, kind }));
}

/**
 * Deterministically compare a rewrite with its draft.
 *
 * `ok` is false when any hard fact disappeared; such a candidate must not be
 * applied. `introduced` lists concrete tokens (code, URLs, paths, versions)
 * that were not in the draft — a prompt for the user to review, not proof of
 * invention (a model may legitimately turn an implicit task into an explicit
 * check, but it must not silently invent specifics).
 * @param {string} draft
 * @param {string} candidate cleaned candidate text
 */
export function checkFidelity(draft, candidate) {
  const original = normalizeNewlines(draft);
  const rewritten = normalizeNewlines(candidate);
  const facts = extractFacts(original);
  const missing = facts.filter((fact) => !rewritten.includes(fact.value));

  const originalValues = new Set(facts.map((fact) => fact.value));
  const introducedKinds = new Set(['code', 'code-block', 'url', 'path', 'filename', 'version', 'variable', 'mention']);
  const introduced = extractFacts(rewritten)
    .filter((fact) => introducedKinds.has(fact.kind))
    .filter((fact) => !originalValues.has(fact.value) && !original.includes(fact.value))
    .filter((fact) => !/^[\s.,;:!?\-_=+*/\\|<>~^]+$/.test(fact.value));

  return { ok: missing.length === 0, missing, introduced };
}

/**
 * Whether a rewrite inflated far beyond its draft. Long drafts get a little
 * more room; tiny drafts need enough space for a useful brief.
 * @param {string} draft
 * @param {string} candidate
 */
export function lengthReport(draft, candidate) {
  const before = countChars(normalizeNewlines(draft).trim());
  const after = countChars(candidate);
  const limit = Math.max(Math.round(before * 2.4) + 160, before + 700);
  return { before, after, inflated: after > limit, limit };
}
