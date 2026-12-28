/**
 * Candidate strategies — shared by every Agent adapter.
 *
 * Each strategy is one genuinely different direction for rewriting a draft.
 * The fixed system contract lives in prompts.js; the directive below is the
 * only variable between the parallel calls, so the versions differ in
 * substance (structure, emphasis) and not just in wording.
 */

/**
 * @typedef {object} Strategy
 * @property {string} id stable identifier used by the API and retry logic
 * @property {{zh: string, en: string}} label short name shown on the candidate tab
 * @property {{zh: string, en: string}} description one-line explanation of the direction
 * @property {string} directive appended to the shared system contract
 */

/** @type {readonly Strategy[]} */
export const STRATEGIES = Object.freeze([
  Object.freeze({
    id: 'concise',
    label: { zh: '精准直给', en: 'Direct & tight' },
    description: {
      zh: '删去废话和歧义，保留原稿结构，让目标一眼可见',
      en: 'Cuts filler and ambiguity; keeps the original shape, makes the goal obvious',
    },
    directive: [
      'Direction for THIS version: clarity through subtraction.',
      'Keep the draft\'s overall shape and tone unless restructuring is required to remove real ambiguity.',
      'Delete filler, repetition, hedging and vague wording; replace vague verbs or nouns with concrete ones that the draft itself already implies.',
      'Put the core goal and the expected deliverable in the first sentences, and make every explicit constraint easy to scan.',
      'Prefer plain sentences or a short list over heavy templates. Do not add sections, headings, roles or acceptance checklists the draft does not need.',
      'This version should normally be shorter or only slightly longer than the draft.',
    ].join(' '),
  }),
  Object.freeze({
    id: 'structured',
    label: { zh: '结构清晰', en: 'Structured brief' },
    description: {
      zh: '整理成目标、要求、交付物的紧凑任务说明，显式标出假设',
      en: 'Turns the draft into a compact brief: goal, requirements, deliverable, explicit assumptions',
    },
    directive: [
      'Direction for THIS version: a compact, well-organized engineering task brief.',
      'Organize the rewritten prompt under a few short Markdown headings chosen to fit the task, for example Goal, Requirements, Deliverable, Acceptance criteria, Output format — include only the ones that add value.',
      'Keep every fact the draft gives under the right heading; surface requirements that the stated goal logically entails so the executor knows what a complete answer must contain.',
      'Never invent stack choices, file names, APIs, numbers, scope or preferences. If a missing detail would materially change the result, write it as one clearly labeled assumption (for example "Assumption: …") or leave it as an open point for the executor to confirm; do not present a guess as the user\'s decision.',
      'Do not add a role-play persona or generic advice. Keep each section to one or two tight lines.',
    ].join(' '),
  }),
  Object.freeze({
    id: 'outcome',
    label: { zh: '目标导向', en: 'Outcome-first' },
    description: {
      zh: '先讲清最终要达成的结果，再补上可验证的完成标准与边界情况',
      en: 'Leads with the end state, then adds checkable done-criteria and implied edge cases',
    },
    directive: [
      'Direction for THIS version: rewrite around the outcome the user actually wants.',
      'Open with the end state in one or two direct sentences, then state how the executor will know the job is done: concrete, externally checkable acceptance criteria grounded in the draft\'s own goal and explicit requirements.',
      'Add only the edge cases, failure modes or compatibility concerns that are clearly implied by that goal and the facts in the draft. Label any criterion you inferred rather than received as an assumption.',
      'When the deliverable\'s format matters, say what form the result should take; do not prescribe step-by-step implementation unless the draft asks for a plan.',
      'Keep it natural and compact — a focused outcome statement, not a generic QA checklist. Do not invent numbers, limits, tools or scope.',
    ].join(' '),
  }),
]);

/** @type {readonly string[]} */
export const STRATEGY_IDS = Object.freeze(STRATEGIES.map((strategy) => strategy.id));

/**
 * Pick the strategies a request asks for, in canonical order.
 * @param {{count?: number, only?: readonly string[]}} [options]
 * @returns {Strategy[]}
 */
export function selectStrategies(options = {}) {
  if (Array.isArray(options.only) && options.only.length > 0) {
    const wanted = new Set(options.only);
    const picked = STRATEGIES.filter((strategy) => wanted.has(strategy.id));
    return picked.length > 0 ? picked : [...STRATEGIES];
  }
  const raw = Number.isInteger(options.count) ? options.count : STRATEGIES.length;
  const count = Math.min(STRATEGIES.length, Math.max(1, raw));
  return STRATEGIES.slice(0, count);
}

/**
 * Localized label/description for one strategy.
 * @param {Strategy} strategy
 * @param {'zh' | 'en'} locale
 */
export function describeStrategy(strategy, locale) {
  const lang = locale === 'en' ? 'en' : 'zh';
  return { label: strategy.label[lang], description: strategy.description[lang] };
}
