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
  /** @type {Map<string, {kind: Fact['kind'], category?: string}>} */
  const facts = new Map();
  /** @param {string} value @param {Fact['kind']} kind @param {string} [category] */
  const add = (value, kind, category) => {
    const token = value.trim();
    if (token === '' || facts.has(token)) return;
    facts.set(token, { kind, ...(category === undefined ? {} : { category }) });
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
  // Accepted tokens are masked out of the working copy so digits inside file
  // names or paths (v2.json, release-2026) are not extracted again as bare
  // numbers with a different meaning.
  rest = rest.replace(PATH_CANDIDATE_RE, (match) => {
    const token = match.replace(/[.,;:!?)\]}]+$/, '');
    if (token.length < 3) return match;
    if (!(LOOKS_LIKE_PATH.test(token) && /[A-Za-z]/.test(token))) return match;
    add(token, 'path');
    return ' '.repeat(token.length) + match.slice(token.length);
  });
  rest = rest.replace(FILE_NAME_RE, (match, token) => {
    const cleaned = token.replace(/^[^\w.]+/, '');
    if (cleaned === '' || !/[A-Za-z]/.test(cleaned) || /^\d+(?:\.\d+)+$/.test(cleaned)) return match;
    add(cleaned, 'filename');
    const at = match.lastIndexOf(token);
    return match.slice(0, at) + ' '.repeat(token.length) + match.slice(at + token.length);
  });

  // Versions: v1.2.3 or bare 1.2.3. These stay hard facts (they are product
  // or schema identifiers), and the soft-number pass below never sees them.
  rest = rest.replace(/\bv\d+(?:\.\d+){0,3}\b/gi, (token) => {
    add(token, 'version');
    return ' '.repeat(token.length);
  });
  rest = rest.replace(/\b\d+(?:\.\d+){1,3}\b/g, (token) => {
    add(token, 'version');
    return ' '.repeat(token.length);
  });

  // Durations with an explicit unit: 1500ms, 30s, 2h. Classified as a soft
  // quantity rather than a version number (they were previously missed by
  // the bare-number pattern because the letters glue to the digits).
  rest = rest.replace(/\b(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?|min|mins|minutes?|h|hr|hrs|hours?)\b/gi, (match, amount, unit) => {
    add(`${amount}${unit.toLowerCase()}`, 'number', 'duration');
    return ' '.repeat(match.length);
  });

  // Quantities written as Chinese numerals (三步 / 十二个): record them as soft
  // facts so a rewrite that switches between 三 and 3 is checked by the same
  // normaliser. Conservative: only numeral runs directly followed by a unit
  // are treated as quantities; 一般来说 / 第一步 stay plain prose.
  const CN_NUM = '[零〇一二两三四五六七八九十百千万]+';
  for (const match of rest.matchAll(new RegExp(`(?<![第初])(?<![A-Za-z0-9_])(${CN_NUM})(?=[ \\t]*(?:${QUANTITY_UNITS.join('|')}))`, 'g'))) {
    const run = match[1];
    // 「第一步」「初一」are ordinals, not quantities. A lone 「一」 before a
    // measure word is almost always the indefinite article ("一个人"/"一次"), so
    // it is left out to keep the soft warning about real counts only.
    if (run === '一') continue;
    add(run, 'number', 'quantity');
  }

  // Ordered-list markers ("1. " / "2) ") are structure, not
  // facts: a rewrite may turn an enumerated list into headings or bullets.
  // Mask them before the numeric scan so their digits never become hard facts.
  rest = rest.replace(/^[ \t]*(?:\d+[.)、）]|(?<=\()\d+(?=\))|(?<=（)\d+(?=）))(?=[ \t]+|$)/gm, (marker) => ' '.repeat(marker.length));

  // Numbers, percentages, ratios. These are soft facts: a dropped or changed
  // number is surfaced as a warning, never as a hard block (see checkFidelity).
  // Each number is classified so the UI can say WHAT kind of quantity is at
  // stake instead of showing an opaque token: a duration ("30 秒"), a time
  // ("13:30"), a percentage ("45%"), a versioned value, or a bare count.
  for (const match of rest.matchAll(/\d+(?:[.,:]\d+)*%?/g)) {
    const token = match[0];
    const after = rest.slice((match.index ?? 0) + token.length, (match.index ?? 0) + token.length + 12);
    const kind = /%$/.test(token) ? 'percent'
      : /^\d{1,2}:\d{2}$/.test(token) ? 'time'
        : /ms|s|sec|min|hours?|hrs?/i.test(after.split(/[^A-Za-z]/)[0] ?? '') ? 'duration'
          : new RegExp(`^[ \\t]*(?:${QUANTITY_UNITS.join('|')})`).test(after) ? 'quantity'
            : 'count';
    add(token, 'number', kind);
  }

  // Environment-style and snake_case identifiers outside code.
  for (const match of rest.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) add(match[0], 'identifier');
  for (const match of rest.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)) add(match[0], 'identifier');

  // camelCase / PascalCase identifiers such as getUserById or HttpClient.
  for (const match of rest.matchAll(/\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+\b/g)) add(match[0], 'identifier');
  for (const match of rest.matchAll(/\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b/g)) add(match[0], 'identifier');

  // Named function / method calls outside code, e.g. run( or array.sort(.
  for (const match of rest.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) add(match[1], 'identifier');

  return Array.from(facts, ([value, meta]) => ({ value, kind: meta.kind, ...(meta.category === undefined ? {} : { category: meta.category }) }));
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// --- Numeric normalisation for the soft "was this number kept?" check -------
// Units/quantifiers that can directly follow a number in a draft. They also
// decide whether a listed Chinese numeral reads as a quantity.
const QUANTITY_UNITS = ['毫秒', '分钟', '小时', '厘米', '毫米', '公里', '千克', '毫升',
  '秒', '分', '天', '周', '月', '年', '次', '个', '位', '条', '倍', '只', '步', '项', '页', '行', '张', '件', '台', '份', '版', '号', '层', '级', '字', '人', '成', '米', '克', '升', '％', '%'];

// Full-width digits are ordinary CJK typing, not a different number.
const FULLWIDTH_DIGITS = '０１２３４５６７８９';
function normalizeDigits(text) {
  return text.replace(/[０-９]/g, (ch) => String(FULLWIDTH_DIGITS.indexOf(ch)));
}
// CJK counting: 三 / 十二 / 两 are the same quantities as 3 / 12 / 2.
const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function parseChineseNumber(word) {
  if (word === '十') return 10;
  let total = 0, current = 0, seen = false;
  for (const ch of word) {
    if (ch === '十') { current = (current === 0 ? 1 : current) * 10; total += current; current = 0; seen = true; }
    else if (ch === '百') { current = (current === 0 ? 1 : current) * 100; total += current; current = 0; seen = true; }
    else if (ch === '千') { current = (current === 0 ? 1 : current) * 1000; total += current; current = 0; seen = true; }
    else if (ch in CN_DIGIT) { current = current * 10 + CN_DIGIT[ch]; seen = true; }
    else return undefined;
  }
  return seen ? total + current : undefined;
}
/** Replace Chinese numeral runs that stand alone (bounded by non-numeral chars) with Arabic digits. */
function normalizeChineseNumbers(text) {
  return text.replace(/[零〇一二两三四五六七八九十百千]+/g, (run, offset, whole) => {
    // Only convert runs that look like quantities: bounded on both sides by
    // non-number characters (already true by the regex class) and not part
    // of an idiom/word where a digit makes no sense.
    const prev = whole[offset - 1] ?? '';
    const next = whole[offset + run.length] ?? '';
    if (/[A-Za-z0-9_]/.test(prev) || /[A-Za-z0-9_]/.test(next)) return run;
    const value = parseChineseNumber(run);
    if (value === undefined) return run;
    // Avoid re-spelling vocabulary such as 一定 / 一下 / 第一 / 统一: only
    // runs followed by a measure word/unit, or multi-character numbers with a
    // tens/hundreds scale (十二 / 三百), are treated as quantities.
    if (/[第统唯如某任每]/.test(prev)) return run;
    if (new RegExp(`^[ \\t]*(?:${QUANTITY_UNITS.join('|')})`).test(next)) return String(value);
    if (run.length >= 2 && /[十百千万]/.test(run)) return String(value);
    return run;
  });
}
/**
 * Boundary-aware presence test for a bare numeric token. Substring `includes`
 * is wrong in both directions: "1" would be found inside "10", "v1" or "1.5"
 * (a false pass), while a unit suffix or punctuation is ordinary wording.
 * The rewrite is normalised first: full-width digits become ASCII, and Chinese
 * numeral quantities (三步 / 十二个) count as the same number. A number matches
 * only when it is not glued to a preceding letter/digit/dot and not continued
 * by a digit/dot/underscore. time "13:30" and thousands "1,000" are matched
 * by their own literal or by the normalised form.
 * @param {string} text
 * @param {string} value
 */
function numberPresent(text, value) {
  // Canonical duration spelling so unit-equivalent forms compare equal:
  // 1.5s == 1500ms, 5min == 300 秒, 2h == 120 分钟. Milliseconds are kept as
  // decimals of a second; only pure numeric equality is compared.
  const DURATION_RE = /(\d+(?:\.\d+)?)\s*(毫秒|ms|秒钟|秒|s|secs?|seconds?|分钟|mins?|minutes?|小时|hours?|hrs?|h)(?![A-Za-z])/gi;
  const secondsOf = (amount, unit) => {
    const u = String(unit).toLowerCase().replace('毫秒', 'ms').replace('秒钟', 's').replace('秒', 's')
      .replace('分钟', 'min').replace('小时', 'h');
    const n = Number(amount);
    if (u === 'ms') return n / 1000;
    if (u === 's' || u === 'sec' || u === 'secs' || u === 'second' || u === 'seconds') return n;
    if (u === 'min' || u === 'mins' || u === 'minute' || u === 'minutes') return n * 60;
    if (u === 'h' || u === 'hr' || u === 'hrs' || u === 'hour' || u === 'hours') return n * 3600;
    return NaN;
  };
  const canonicalDurations = (t) => t.replace(DURATION_RE, (match, amount, unit) => {
    const secs = secondsOf(amount, unit);
    return Number.isFinite(secs) ? `${Number(secs.toFixed(6))}@s` : match;
  });

  const expanded = normalizeChineseNumbers(normalizeDigits(text));
  const normText = canonicalDurations(expanded);
  // A fact recorded as a Chinese numeral ("三") is the same quantity as its
  // Arabic form; normalise the value the same way the rewrite was normalised.
  const normValue = canonicalDurations(normalizeDigits(String(value)).replace(/[零〇一二两三四五六七八九十百千万]+/g, (run) => {
    const n = parseChineseNumber(run);
    return n === undefined ? run : String(n);
  }));
  // 13:30 / 1,000 / 1.5 must not be split by the boundary class:
  // escape the full token and anchor on non-alphanumeric context only.
  // First try the raw (unit-preserving) text: "30" is present in "30 秒" and
  // "30s" alike; the canonical duration pass below only adds equivalences.
  if (new RegExp(`(?<![0-9A-Za-z_.])${escapeRegExp(normValue)}(?![0-9_.])`).test(expanded)) return true;
  if (new RegExp(`(?<![0-9A-Za-z_.])${escapeRegExp(normValue)}(?![0-9_.])`).test(normText)) return true;
  // Unit-equivalent forms: 1,000 ~ 1000; 30% ~ 30 ％.
  const plain = normValue.replace(/,/g, '');
  if (plain !== normValue && new RegExp(`(?<![0-9A-Za-z_.])${escapeRegExp(plain)}(?![0-9_.])`).test(normText)) return true;
  if (/^\d+%$/.test(normValue)) {
    const n = normValue.slice(0, -1);
    if (new RegExp(`(?<![0-9A-Za-z_.])${escapeRegExp(n)}[ \t]*[%％]`).test(normText)) return true;
  }
  return false;
}

/**
 * Deterministically compare a rewrite with its draft.
 *
 * `ok` is false when any hard fact disappeared; such a candidate must not be
 * applied. Hard facts are code, URLs, paths, file names, variables, mentions,
 * versions, commands and identifiers. Bare numbers are *soft*: they are
 * reported in `missingNumbers` for a yellow review warning but do not block
 * application, because rewriting an enumerated list or phrasing a quantity
 * differently is legitimate. `introduced` lists concrete tokens (code, URLs,
 * paths, versions) that were not in the draft — a prompt for the user to
 * review, not proof of invention.
 * @param {string} draft
 * @param {string} candidate cleaned candidate text
 */
export function checkFidelity(draft, candidate) {
  const original = normalizeNewlines(draft);
  const rewritten = normalizeNewlines(candidate);
  const facts = extractFacts(original);
  const isNumber = (fact) => fact.kind === 'number';
  const missing = facts.filter((fact) => !isNumber(fact) && !rewritten.includes(fact.value));
  const missingNumbers = facts.filter((fact) => isNumber(fact) && !numberPresent(rewritten, fact.value));

  const originalValues = new Set(facts.map((fact) => fact.value));
  const introducedKinds = new Set(['code', 'code-block', 'url', 'path', 'filename', 'version', 'variable', 'mention']);
  const introduced = extractFacts(rewritten)
    .filter((fact) => introducedKinds.has(fact.kind))
    .filter((fact) => !originalValues.has(fact.value) && !original.includes(fact.value))
    .filter((fact) => !/^[\s.,;:!?\-_=+*/\\|<>~^]+$/.test(fact.value));

  return { ok: missing.length === 0, missing, missingNumbers, introduced };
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
