/**
 * dsh-prompt-choices · Client half.
 *
 * One button in the composer's right-hand tool row; one floating panel above
 * the composer card. The panel is local to the browser: a single POST to the
 * plugin's authenticated Host route, no chat message, no session-log writes.
 * Replacing the draft goes through DSH's own public inputActions so undo,
 * draft persistence and reference chips keep working exactly as if the user
 * had typed the result.
 */
window.__ModuleLoader__.load({
  id: 'dsh-prompt-choices',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'prompt-choices';
    const ENDPOINT = '/plugin/prompt-choices/optimize';
    const MAX_DRAFT_CHARS = 6000;

    // ------------------------------------------------------------------ i18n
    const DICT = {
      zh: {
        'button.label': '优化',
        'button.busy': '优化中…',
        'button.aria': '把输入框中的草稿优化成多个可选版本',
        'button.title': '提示词多选：一次生成多个版本，挑一份替换输入框',
        'button.empty': '先输入一些内容',
        'panel.title': '选择一份改写稿',
        'panel.close': '关闭',
        'panel.loading': '正在用 {model} 并行生成 {count} 个版本…',
        'panel.partial': '{ok} 个版本已就绪，{bad} 个未通过检查或生成失败。',
        'panel.all-failed': '这次没有生成可用的版本。',
        'panel.retry-all': '重新生成',
        'panel.cancel': '取消',
        'panel.cancelled': '已取消，输入框未改动。',
        'panel.tabs': '改写版本',
        'panel.tip': '生成时可以继续编辑草稿；若草稿已变，旧结果不会自动覆盖你的新内容。',
        'tab.busy': '{label} · 生成中…',
        'tab.failed': '{label} · 未通过',
        'tab.aria': '版本：{label}',
        'strategy.concise.label': '精准直给',
        'strategy.concise.desc': '删去废话和歧义，保留原稿结构，让目标一眼可见',
        'strategy.structured.label': '结构清晰',
        'strategy.structured.desc': '整理成目标、要求、交付物的紧凑任务说明，显式标出假设',
        'strategy.outcome.label': '目标导向',
        'strategy.outcome.desc': '先讲清最终要达成的结果，再补上可验证的完成标准与边界情况',
        'view.changes': '改动高亮',
        'view.plain': '纯文本',
        'view.all-ok': '已保留原稿中的具体事实（路径、标识符、数字、代码等）。',
        'view.preview-aria': '改写稿预览',
        'view.empty-failed': '这个版本没有可用的结果。',
        'apply.use': '用这一版替换输入框',
        'apply.undo': '撤销，恢复我的原稿',
        'apply.copy': '复制',
        'apply.copied': '已复制',
        'apply.stale': '草稿在生成期间已被修改，未自动替换。只有你点「仍然替换当前内容」才会覆盖。',
        'apply.stale-action': '仍然替换当前内容',
        'apply.adopted-note': '已替换输入框内容，尚未发送。可以继续修改，或直接发送。',
        'apply.undone-note': '已恢复你原来的草稿。',
        'apply.chips-dropped': '有 {count} 个引用标记没能保留，已按纯文本写入。',
        'issue.missing-facts': '这一版可能丢失了原稿里的具体内容，因此不能替换：',
        'issue.generic-readonly': '这一版不可替换。',
        'issue.truncated': '模型输出达到长度上限，结果可能不完整。',
        'issue.empty-reply': '模型没有返回内容。',
        'issue.invalid-json': '模型回复格式无法解析。',
        'issue.unexpected-shape': '模型回复格式不符合约定。',
        'issue.model-failed': '模型调用失败。',
        'issue.rate-limited': '模型服务繁忙（限流），请稍后再试。',
        'issue.model-not-authorized': '当前模型通道未授权，请检查 DSH 设置里的模型或登录状态。',
        'issue.quota-exhausted': '当前模型额度已用尽。',
        'issue.context-too-long': '草稿过长，超出该模型的上下文窗口。',
        'issue.model-unavailable': '当前会话还没有可用的模型，请先在 DSH 中选择模型。',
        'issue.no-adapter': '当前 DSH 没有提供这个模型通道。',
        'issue.aborted': '请求已取消。',
        'issue.timeout': '模型响应超时，请稍后重试。',
        'issue.network': '连接不到 DSH 服务。',
        'issue.untrusted': '请求被 DSH 拒绝，请刷新页面后重试。',
        'issue.draft-too-long': '草稿太长了（最多 {limit} 字），先分块处理。',
        'warn.new-tokens': '注意：改写稿新增了原稿中没有的具体内容，请核对：',
        'warn.inflated': '篇幅比原稿长了很多（超过 {limit} 字），请确认没有注水。',
        'meta.chars': '{before} → {after} 字',
      },
      en: {
        'button.label': 'Optimize',
        'button.busy': 'Optimizing…',
        'button.aria': 'Turn the composer draft into several rewrites to choose from',
        'button.title': 'Prompt choices: one click gives several versions; pick one to replace the draft',
        'button.empty': 'Type something first',
        'panel.title': 'Pick a rewritten prompt',
        'panel.close': 'Close',
        'panel.loading': 'Generating {count} versions in parallel with {model}…',
        'panel.partial': '{ok} versions ready; {bad} failed or needs attention.',
        'panel.all-failed': 'No usable version was produced this time.',
        'panel.retry-all': 'Generate again',
        'panel.cancel': 'Cancel',
        'panel.cancelled': 'Cancelled. The draft is untouched.',
        'panel.tabs': 'Rewrite versions',
        'panel.tip': 'You can keep editing while versions generate; if the draft has changed, an old result never overwrites it by itself.',
        'tab.busy': '{label} · working…',
        'tab.failed': '{label} · check failed',
        'tab.aria': 'Version: {label}',
        'strategy.concise.label': 'Direct & tight',
        'strategy.concise.desc': 'Cuts filler and ambiguity; keeps the original shape, makes the goal obvious',
        'strategy.structured.label': 'Structured brief',
        'strategy.structured.desc': 'Turns the draft into a compact brief: goal, requirements, deliverable, explicit assumptions',
        'strategy.outcome.label': 'Outcome-first',
        'strategy.outcome.desc': 'Leads with the end state, then adds checkable done-criteria and implied edge cases',
        'view.changes': 'Highlight changes',
        'view.plain': 'Plain text',
        'view.all-ok': 'Every concrete fact from the draft is preserved (paths, identifiers, numbers, code…).',
        'view.preview-aria': 'Rewritten prompt preview',
        'view.empty-failed': 'This version has no usable result.',
        'apply.use': 'Use this version',
        'apply.undo': 'Undo — restore my draft',
        'apply.copy': 'Copy',
        'apply.copied': 'Copied',
        'apply.stale': 'The draft changed while versions were generating, so nothing was overwritten. Only "Replace current text anyway" overwrites it.',
        'apply.stale-action': 'Replace current text anyway',
        'apply.adopted-note': 'Draft replaced. Not sent yet — keep editing, or send when ready.',
        'apply.undone-note': 'Your original draft is back.',
        'apply.chips-dropped': '{count} reference chip(s) could not be kept; the draft was written as plain text.',
        'issue.missing-facts': 'This rewrite may have dropped concrete content from your draft, so it cannot be applied:',
        'issue.generic-readonly': 'This version cannot be applied.',
        'issue.truncated': 'The model hit its output limit; the result may be cut off.',
        'issue.empty-reply': 'The model returned nothing.',
        'issue.invalid-json': 'The model reply could not be parsed.',
        'issue.unexpected-shape': 'The model reply did not follow the expected shape.',
        'issue.model-failed': 'The model call failed.',
        'issue.rate-limited': 'The model provider is rate limiting requests. Try again shortly.',
        'issue.model-not-authorized': 'The selected DSH model route is not authorized. Check the model or account in DSH Settings.',
        'issue.quota-exhausted': 'The selected model route has run out of quota.',
        'issue.context-too-long': 'The draft is too long for the selected model\'s context window.',
        'issue.model-unavailable': 'No model is available for this session yet. Pick one in DSH first.',
        'issue.no-adapter': 'This DSH profile does not expose that model route.',
        'issue.aborted': 'The request was cancelled.',
        'issue.timeout': 'The model did not answer in time.',
        'issue.network': 'Could not reach the DSH service.',
        'issue.untrusted': 'The request was rejected by DSH. Refresh the page and try again.',
        'issue.draft-too-long': 'The draft is too long (limit {limit} characters). Split it first.',
        'warn.new-tokens': 'Heads-up: the rewrite introduced concrete tokens that were not in the draft. Check whether that was intended:',
        'warn.inflated': 'This version is much longer than the draft (over {limit} characters). Check for padding.',
        'meta.chars': '{before} → {after} chars',
      },
    };

    // -------------------------------------------------------------------- css
    const CSS = [
      '.dpc-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:28px;padding:0 8px;',
      'border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;',
      'color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:13px;font-weight:500;line-height:1;',
      'white-space:nowrap;cursor:pointer;flex:none;transition:background 100ms ease,color 100ms ease}',
      '@media (hover:hover){.dpc-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,#111827)}}',
      '.dpc-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}',
      '.dpc-btn:disabled{cursor:default;opacity:.45}',
      '.dpc-btn[data-empty="true"]{opacity:.5}',
      '.dpc-btn[data-active="true"]{color:var(--dsw-alias-state-business-primary,#4176e6)}',
      '.dpc-btn svg{display:block;flex:none;width:15px;height:15px}',
      '.dpc-spin{animation:dpc-spin 1s linear infinite}',
      '@keyframes dpc-spin{to{transform:rotate(360deg)}}',
      '@media (prefers-reduced-motion:reduce){.dpc-spin{animation:none}}',
      '.dpc-panel{position:absolute;left:0;right:0;bottom:calc(100% + 6px);z-index:95;box-sizing:border-box;',
      'display:flex;flex-direction:column;gap:8px;max-height:min(58vh,520px);padding:10px 12px 10px;',
      'border:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));border-radius:12px;',
      'background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-card-fill,#fff));',
      'box-shadow:0 12px 32px rgba(0,0,0,.22);color:var(--dsw-alias-label-primary,#111827);font-size:13px;line-height:1.5;text-align:left}',
      '.dpc-head{display:flex;align-items:center;gap:8px;flex:none}',
      '.dpc-title{flex:1;min-width:0;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#111827)}',
      '.dpc-sub{flex:none;max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.dpc-iconbtn{display:inline-flex;align-items:center;justify-content:center;flex:none;height:24px;min-width:24px;padding:0 6px;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap}',
      '@media (hover:hover){.dpc-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,#111827)}}',
      '.dpc-status{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.dpc-status[role="alert"]{color:var(--dsw-alias-state-error-primary,#dc2626)}',
      '.dpc-tabs{display:flex;gap:4px;flex:none;flex-wrap:wrap}',
      '.dpc-tab{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap}',
      '@media (hover:hover){.dpc-tab:hover:not([aria-selected="true"]){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1));color:var(--dsw-alias-label-primary,#111827)}}',
      '.dpc-tab[aria-selected="true"]{border-color:var(--dsw-alias-state-business-primary,#4176e6);color:var(--dsw-alias-label-primary,#111827);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 16%,transparent)}',
      '.dpc-tab[data-bad="true"]{color:var(--dsw-alias-state-warn-primary,#b45309)}',
      '.dpc-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-label-secondary,#888);opacity:.5}',
      '.dpc-tab[data-state="ready"] .dpc-dot{background:var(--dsw-alias-state-success-primary,#15803d);opacity:1}',
      '.dpc-tab[data-state="running"] .dpc-dot{background:var(--dsw-alias-state-business-primary,#4176e6);animation:dpc-pulse 1s ease-in-out infinite}',
      '.dpc-tab[data-state="bad"] .dpc-dot{background:var(--dsw-alias-state-warn-primary,#b45309);opacity:1}',
      '@keyframes dpc-pulse{50%{opacity:.3}}',
      '@media (prefers-reduced-motion:reduce){.dpc-tab[data-state="running"] .dpc-dot{animation:none}}',
      '.dpc-desc{margin:0;flex:none;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.dpc-notice{display:flex;flex-direction:column;gap:4px;flex:none;padding:6px 8px;border-radius:8px;font-size:12px;',
      'background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 9%,transparent);color:var(--dsw-alias-label-primary,#111827);overflow-wrap:anywhere}',
      '.dpc-notice[data-tone="ok"]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#15803d) 9%,transparent)}',
      '.dpc-notice[data-tone="info"]{background:transparent;padding:0;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.dpc-notice strong{font-weight:600}',
      '.dpc-notice code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;overflow-wrap:anywhere}',
      '.dpc-panelbody{display:flex;flex-direction:column;gap:8px;flex:1 1 auto;min-height:0}',
      '.dpc-body{flex:1 1 auto;min-height:64px;overflow-y:auto;overscroll-behavior:contain;padding:8px 10px;border-radius:8px;',
      'border:0.5px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06));',
      'font-size:13px;line-height:1.62;white-space:pre-wrap;overflow-wrap:anywhere}',
      '.dpc-add{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#15803d) 16%,transparent);border-radius:3px;padding:0 1px}',
      '.dpc-del{text-decoration:line-through;color:var(--dsw-alias-label-secondary,#6b7280);opacity:.8}',
      '.dpc-foot{display:flex;align-items:center;gap:8px;flex:none;flex-wrap:wrap}',
      '.dpc-grow{flex:1;min-width:0}',
      '.dpc-meta{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}',
      '.dpc-seg{display:inline-flex;gap:2px;padding:2px;border-radius:999px;border:0.5px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22))}',
      '.dpc-seg button{height:22px;padding:0 9px;border:none;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}',
      '.dpc-seg button[aria-pressed="true"]{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827);box-shadow:0 1px 2px rgba(0,0,0,.12)}',
      '.dpc-ok{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);flex:1;min-width:110px}',
      '.dpc-primary{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 12px;border:none;border-radius:999px;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#2563eb));color:var(--dsw-alias-label-primary-foreground,#fff);font:inherit;font-size:12px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap}',
      '@media (hover:hover){.dpc-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-button-primary-fill,#1d4ed8))}}',
      '.dpc-primary:disabled{opacity:.5;cursor:default}',
      '.dpc-primary:focus-visible,.dpc-tab:focus-visible,.dpc-iconbtn:focus-visible,.dpc-secondary:focus-visible,.dpc-link:focus-visible,.dpc-seg button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}',
      '.dpc-secondary{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 11px;border:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));border-radius:999px;background:transparent;color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap}',
      '@media (hover:hover){.dpc-secondary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}}',
      '.dpc-secondary:disabled{opacity:.5;cursor:default}',
      '.dpc-secondary:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}',
      '.dpc-link{border:none;background:none;padding:0;color:var(--dsw-alias-link,var(--dsw-alias-state-business-primary,#4176e6));font:inherit;font-size:12px;cursor:pointer;text-decoration:underline;text-underline-offset:2px}',
      '.dpc-toast{position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:99;padding:6px 12px;border-radius:999px;font-size:12px;background:var(--dsw-alias-toast-bg,var(--dsw-alias-bg-layer-3,#333));color:var(--dsw-alias-hovercard-label-primary,var(--dsw-alias-label-primary,#111827));border:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));box-shadow:0 6px 20px rgba(0,0,0,.2);pointer-events:none}',
    ].join('');

    // DSH's editor turns every newline in setDraft into its own paragraph, and
    // paragraph spacing then reads as extra blank lines. Promote single line
    // breaks inside a paragraph to blank-line paragraph breaks so the composer
    // shows the same grouping the preview showed: "a\nb" -> "a\n\nb",
    // while existing blank lines ("a\n\nb") stay exactly one blank line.
    function forComposer(text) {
      return String(text)
        .replace(/\r\n?/g, '\n')
        .replace(/\n{2,}/g, '\u0000')
        .replace(/\n/g, '\n\n')
        .replace(/\u0000/g, '\n\n');
    }

    // ------------------------------------------------------------------ icons
    function Sparkle(props) {
      return h('svg', { viewBox: '0 0 16 16', width: 15, height: 15, 'aria-hidden': true, className: props.spinning ? 'dpc-spin' : undefined },
        h('path', { fill: 'currentColor', d: 'M7.2 1.2l1.24 3.36L11.8 5.8 8.44 7.04 7.2 10.4 5.96 7.04 2.6 5.8l3.36-1.24L7.2 1.2zm4.9 6.6l.72 1.95 1.95.72-1.95.72-.72 1.95-.72-1.95-1.95-.72 1.95-.72.72-1.95zM3.6 10.2l.62 1.68 1.68.62-1.68.62-.62 1.68-.62-1.68-1.68-.62 1.68-.62.62-1.68z' }));
    }
    function CloseIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 13, height: 13, 'aria-hidden': true },
        h('path', { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', d: 'M4 4l8 8M12 4l-8 8' }));
    }

    // ---------------------------------------------------------- diff helpers
    function tokenize(text) {
      return text.match(/\s+|[\u4e00-\u9fff]|[A-Za-z0-9_]+|[^\sA-Za-z0-9_\u4e00-\u9fff]/g) || [];
    }
    /**
     * Word / CJK-character diff between the original draft and a rewrite.
     * Added-or-changed text is marked `add`, unchanged `same`, and removed text
     * `del`. Bounded for long inputs so one click never freezes the page.
     */
    function diffTokens(before, after) {
      const a = tokenize(before);
      const b = tokenize(after);
      if (a.length * b.length > 4_000_000) {
        return [{ type: 'del', text: before }, { type: 'add', text: after }];
      }
      const m = a.length, n = b.length;
      const width = n + 1;
      const table = new Uint16Array((m + 1) * width);
      for (let i = m - 1; i >= 0; i -= 1) {
        for (let j = n - 1; j >= 0; j -= 1) {
          table[i * width + j] = a[i] === b[j]
            ? table[(i + 1) * width + j + 1] + 1
            : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
        }
      }
      const ops = [];
      let i = 0, j = 0;
      while (i < m && j < n) {
        if (a[i] === b[j]) {
          ops.push({ type: 'same', text: b[j] }); i += 1; j += 1;
        } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
          ops.push({ type: 'del', text: a[i] }); i += 1;
        } else {
          ops.push({ type: 'add', text: b[j] }); j += 1;
        }
      }
      while (i < m) { ops.push({ type: 'del', text: a[i] }); i += 1; }
      while (j < n) { ops.push({ type: 'add', text: b[j] }); j += 1; }
      const merged = [];
      for (const op of ops) {
        const last = merged[merged.length - 1];
        if (last !== undefined && last.type === op.type) last.text += op.text;
        else merged.push({ type: op.type, text: op.text });
      }
      return merged;
    }

    // ------------------------------------------------------------- state
    /**
     * The button and the panel are separate slot entries and share one
     * picture. The composer shows one session at a time, so one module-level
     * store suffices; it resets only when the visible session really changes.
     */
    const INITIAL = {
      phase: 'idle',        // idle | running | done
      baseDraft: '',
      baseRev: 0,
      adopted: null,        // { before: DraftSnapshot, adoptedText }
      selected: null,       // strategy id
      strategies: [],       // [{ id, label, description }]
      candidates: {},       // id -> candidate | { pending: true }
      model: '',
      route: null,          // { provider, model, reasoningEffort? } used for this run
      note: null,           // { tone: 'ok' | 'warn' | 'info', text }
      busy: false,
      requestId: 0,
      controller: null,
      toast: null,
    };
    const store = { snapshot: INITIAL, listeners: new Set(), toastTimer: undefined };
    let lastSession = null;

    function emit(patch) {
      store.snapshot = { ...store.snapshot, ...patch };
      for (const listener of [...store.listeners]) listener();
    }
    function clearToast() {
      if (store.toastTimer !== undefined) { window.clearTimeout(store.toastTimer); store.toastTimer = undefined; }
      if (store.snapshot.toast !== null) emit({ toast: null });
    }
    function showToast(text) {
      emit({ toast: text });
      if (store.toastTimer !== undefined) window.clearTimeout(store.toastTimer);
      store.toastTimer = window.setTimeout(() => { store.toastTimer = undefined; emit({ toast: null }); }, 2200);
    }
    function useStore() {
      return React.useSyncExternalStore(
        React.useCallback((listener) => {
          store.listeners.add(listener);
          return () => { store.listeners.delete(listener); };
        }, []),
        React.useCallback(() => store.snapshot, []),
        React.useCallback(() => store.snapshot, []),
      );
    }
    function resetForSession() {
      if (store.snapshot.controller !== null) {
        try { store.snapshot.controller.abort(); } catch { /* ignore */ }
      }
      emit({ ...INITIAL });
    }
    function syncSession(sessionId) {
      const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
      if (id === null) return;
      if (lastSession !== null && lastSession !== id) resetForSession();
      lastSession = id;
    }

    // ------------------------------------------------------------ translation
    function isEnglish(localeId) {
      return typeof localeId === 'string' && /^en(?:[-_]|$)/i.test(localeId);
    }
    function translate(localeId, key, params) {
      const lang = isEnglish(localeId) ? 'en' : 'zh';
      let template = DICT[lang][key];
      if (template === undefined) template = DICT.zh[key] ?? key;
      if (params === undefined) return template;
      return template.replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])));
    }
    function useLocaleId(ctx) {
      const subscribe = React.useCallback((listener) => {
        try { return ctx.locale.subscribe(listener); } catch { return () => {}; }
      }, [ctx]);
      const getSnapshot = React.useCallback(() => {
        try { return ctx.locale.getSnapshot(); } catch { return undefined; }
      }, [ctx]);
      const snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
      return snapshot !== undefined && typeof snapshot.active === 'string' ? snapshot.active : 'zh';
    }

    function strategyLabel(t, id) {
      return t(`strategy.${id}.label`);
    }

    // ------------------------------------------------------- draft helpers
    /** Editor-independent copy of the current draft, for undo. */
    function snapshotOf(input) {
      return {
        text: input.draft,
        references: (input.occurrences || []).map((occ) => ({
          source: occ.source,
          ref: occ.ref,
          offset: occ.offset,
          length: occ.length,
          label: occ.label,
          ...(occ.appearance === undefined ? {} : { appearance: occ.appearance }),
          clipboardText: occ.clipboardText,
          ...(occ.invalid === true ? { invalid: true } : {}),
        })),
        ...(input.claim !== undefined && typeof input.claim.token === 'string' ? { command: { token: input.claim.token } } : {}),
      };
    }
    /**
     * Write text back through DSH's public inputActions, keeping reference
     * chips whose clipboard text survived in order. Returns how many were
     * kept and dropped.
     */
    function writeDraft(inputActions, text, snapshot) {
      const refs = snapshot?.references ?? [];
      const kept = [];
      let cursor = 0;
      for (const ref of refs) {
        const at = typeof ref.clipboardText === 'string' && ref.clipboardText !== ''
          ? text.indexOf(ref.clipboardText, cursor)
          : -1;
        if (at === -1) continue;
        kept.push({ ...ref, offset: at, length: ref.clipboardText.length });
        cursor = at + ref.clipboardText.length;
      }
      const dropped = refs.length - kept.length;
      if (kept.length === 0 && snapshot?.command === undefined) {
        inputActions.setDraft(text);
        return { kept: 0, dropped };
      }
      try {
        const next = { text, references: kept, ...(snapshot?.command ? { command: snapshot.command } : {}) };
        inputActions.setDraft(next);
        return { kept: kept.length, dropped };
      } catch {
        // A restored command/reference no longer validates: fall back to plain
        // text so the user still gets the chosen version in the composer.
        inputActions.setDraft(text);
        return { kept: 0, dropped: refs.length };
      }
    }

    // --------------------------------------------------------------- requests
    async function requestVersions(payload, signal) {
      let response;
      try {
        response = await fetch(ENDPOINT, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal,
        });
      } catch (error) {
        if (error?.name === 'AbortError') throw Object.assign(new Error('aborted'), { code: 'aborted' });
        throw Object.assign(new Error('network'), { code: 'network' });
      }
      if (response.status === 401 || response.status === 403) {
        throw Object.assign(new Error('rejected'), { code: 'untrusted' });
      }
      let body;
      try { body = await response.json(); } catch { body = undefined; }
      if (body === undefined) {
        throw Object.assign(new Error(`http ${response.status}`), { code: response.status === 504 ? 'timeout' : 'model-failed' });
      }
      if (body.ok !== true) {
        const err = body.error || {};
        throw Object.assign(new Error(err.message || 'failed'), { code: err.code || 'model-failed', status: response.status });
      }
      return body;
    }
    function issueKeyFor(code) {
      const known = ['model-failed', 'rate-limited', 'model-not-authorized', 'quota-exhausted', 'context-too-long',
        'model-unavailable', 'no-adapter', 'timeout', 'network', 'untrusted', 'draft-too-long'];
      return known.includes(code) ? `issue.${code}` : 'issue.model-failed';
    }
    function failureMessage(t, code, detail) {
      const base = t(issueKeyFor(code));
      return code === 'model-failed' && typeof detail === 'string' && detail !== '' && detail !== 'failed' && detail !== 'model-failed'
        ? `${base}（${detail}）`
        : base;
    }

    /**
     * One optimization run for the captured draft. `requestId` makes every
     * late response (after cancel, close or a newer run) a no-op.
     */
    async function startRun({ draft, rev, model, locale, strategies, sessionId }) {
      const controller = new AbortController();
      const requestId = store.snapshot.requestId + 1;
      const t = (key, params) => translate(locale, key, params);
      emit({
        requestId, phase: 'running', busy: true, controller,
        baseDraft: draft, baseRev: rev, adopted: null, selected: null, note: null,
        strategies, candidates: Object.fromEntries(strategies.map((item) => [item.id, { pending: true }])),
        model: model ? `${model.provider}/${model.model}` : '',
        route: model || null,
      });
      try {
        const body = await requestVersions({
          action: 'optimize',
          draft,
          locale: isEnglish(locale) ? 'en' : 'zh',
          strategies: strategies.map((item) => item.id),
          ...(model ? { model } : {}),
          ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId, withContext: true } : {}),
        }, controller.signal);
        if (store.snapshot.requestId !== requestId) return;
        const nextCandidates = {};
        let okCount = 0;
        for (const candidate of Array.isArray(body.candidates) ? body.candidates : []) {
          nextCandidates[candidate.id] = candidate;
          if (candidate.ok === true) okCount += 1;
        }
        const bad = strategies.length - okCount;
        const firstOk = strategies.find((item) => nextCandidates[item.id]?.ok === true)?.id
          ?? strategies.find((item) => nextCandidates[item.id] !== undefined)?.id ?? null;
        emit({
          requestId, phase: 'done', busy: false, controller: null,
          candidates: nextCandidates, selected: firstOk,
          model: typeof body.model === 'string' ? body.model : store.snapshot.model,
          note: okCount === 0 ? { tone: 'warn', text: t('panel.all-failed') }
            : bad > 0 ? { tone: 'warn', text: t('panel.partial', { ok: okCount, bad }) } : null,
        });
      } catch (error) {
        if (store.snapshot.requestId !== requestId) return;
        const code = error?.code || 'model-failed';
        if (code === 'aborted') {
          emit({ requestId, phase: 'done', busy: false, controller: null, candidates: {}, note: { tone: 'info', text: t('panel.cancelled') } });
          return;
        }
        emit({
          requestId, phase: 'done', busy: false, controller: null, candidates: {},
          note: { tone: 'warn', text: failureMessage(t, code, error?.message) },
        });
      }
    }

    function closeRun() {
      const snap = store.snapshot;
      if (snap.controller !== null) {
        try { snap.controller.abort(); } catch { /* ignore */ }
      }
      emit({ phase: 'idle', busy: false, controller: null, requestId: snap.requestId + 1, selected: null, candidates: {}, note: null, strategies: [] });
    }

    // ----------------------------------------------------------------- button
    function makeButton(ctx) {
      return function OptimizeButton(props) {
        const { sessionId, useInput, useProjection } = props;
        const locale = useLocaleId(ctx);
        const t = (key, params) => translate(locale, key, params);
        const draft = useInput((state) => state.draft);
        const rev = useInput((state) => state.draftRev);
        const phase = useInput((state) => state.phase);
        const snap = useStore();

        React.useEffect(() => { syncSession(sessionId); }, [sessionId]);
        React.useEffect(() => {
          // The "type something first" hint is stale as soon as there is text.
          if (draft.trim() !== '' && store.snapshot.toast !== null) clearToast();
        }, [draft]);
        React.useEffect(() => () => {
          if (store.toastTimer !== undefined) window.clearTimeout(store.toastTimer);
        }, []);

        const running = snap.busy;
        const hasDraft = typeof draft === 'string' && draft.trim() !== '';
        // While a run is active the button stays togglable: clicking again closes/cancels.
        // With an empty draft it stays clickable and answers with a short hint.
        const clickable = running || phase === 'plain';

        const onClick = () => {
          clearToast();
          if (running) { closeRun(); return; }
          if (!hasDraft) { showToast(t('button.empty')); return; }
          if (phase !== 'plain') return;
          if (Array.from(draft).length > MAX_DRAFT_CHARS) {
            showToast(t('issue.draft-too-long', { limit: MAX_DRAFT_CHARS }));
            return;
          }
          // The session's displayed model route comes from DSH's own durable
          // projection. The host falls back to the live agent or the default.
          let model;
          try {
            const selection = typeof useProjection === 'function' ? useProjection('modelSelection') : undefined;
            const pick = selection && typeof selection === 'object' ? selection.next ?? selection.lastUsed : undefined;
            if (pick && typeof pick.provider === 'string' && typeof pick.model === 'string') {
              model = { provider: pick.provider, model: pick.model, ...(typeof pick.reasoningEffort === 'string' ? { reasoningEffort: pick.reasoningEffort } : {}) };
            }
          } catch { model = undefined; }
          const strategies = [
            { id: 'concise', label: strategyLabel(t, 'concise'), description: t('strategy.concise.desc') },
            { id: 'structured', label: strategyLabel(t, 'structured'), description: t('strategy.structured.desc') },
            { id: 'outcome', label: strategyLabel(t, 'outcome'), description: t('strategy.outcome.desc') },
          ];
          void startRun({ draft, rev, model, locale, strategies, sessionId });
        };

        const active = running || snap.phase === 'done';
        return h(React.Fragment, null,
          h('style', null, CSS),
          h('button', {
            type: 'button',
            className: 'dpc-btn',
            'data-active': active ? 'true' : 'false',
            'data-empty': !hasDraft && !running ? 'true' : 'false',
            'aria-label': t('button.aria'),
            'aria-expanded': active,
            title: running ? t('button.busy') : hasDraft ? t('button.title') : t('button.empty'),
            disabled: !clickable,
            onMouseDown: (event) => { event.preventDefault(); },
            onClick,
          },
            h(Sparkle, { spinning: running }),
            h('span', null, running ? t('button.busy') : t('button.label')),
          ),
          snap.toast !== null ? h('div', { className: 'dpc-toast', role: 'status' }, snap.toast) : null,
        );
      };
    }

    // ------------------------------------------------------------------ panel
    function makePanel(ctx) {
      return function OptimizePanel(props) {
        const { sessionId, useInput, inputActions } = props;
        const locale = useLocaleId(ctx);
        const t = (key, params) => translate(locale, key, params);
        const draft = useInput((state) => state.draft);
        const occurrences = useInput((state) => state.occurrences);
        const claim = useInput((state) => state.claim);
        const snap = useStore();
        const [view, setView] = React.useState('changes');
        const [copied, setCopied] = React.useState(false);
        const panelRef = React.useRef(null);
        const open = snap.phase === 'running' || snap.phase === 'done';

        React.useEffect(() => { syncSession(sessionId); }, [sessionId]);
        // Record what the composer actually holds right after an adoption:
        // DSH's editor may normalize whitespace on the way in (paragraphs vs
        // single newlines), so "still adopted" compares against the live
        // reading taken after the write, not against the raw string sent.
        React.useEffect(() => {
          const adopted = store.snapshot.adopted;
          if (adopted === null || adopted.draftAtAdopt !== undefined) return;
          // Only AFTER the composer text really changed does the live reading
          // count as the "what is in the box now" mark. While the write is
          // still in flight, draft === prevDraft is ignored here.
          if (draft !== adopted.prevDraft) emit({ adopted: { ...adopted, draftAtAdopt: draft } });
        }, [draft]);
        React.useEffect(() => {
          const adopted = snap.adopted;
          // Once closed, a lingering adoption is cleared as soon as the draft
          // no longer matches what the composer showed right after adoption.
          if (!open && adopted !== null && adopted.draftAtAdopt !== undefined && draft !== adopted.draftAtAdopt) emit({ adopted: null });
        }, [open, draft, snap.adopted]);
        React.useEffect(() => {
          if (!open) return undefined;
          const onKey = (event) => {
            if (event.key !== 'Escape') return;
            // The panel is an opt-in floating layer above the composer: Esc
            // closes it (cancelling a run in progress) before anything else.
            event.stopPropagation();
            event.preventDefault();
            closeRun();
          };
          window.addEventListener('keydown', onKey, true);
          return () => window.removeEventListener('keydown', onKey, true);
        }, [open]);
        React.useEffect(() => {
          if (!copied) return undefined;
          const timer = window.setTimeout(() => setCopied(false), 1600);
          return () => window.clearTimeout(timer);
        }, [copied]);

        if (!open) return null;

        const strategies = snap.strategies;
        const selectedId = snap.selected;
        const selected = selectedId ? snap.candidates[selectedId] : undefined;
        const text = typeof selected?.prompt === 'string' ? selected.prompt : '';
        const ready = snap.phase === 'done';
        const canApply = ready && selected?.ok === true && text.trim() !== '';
        const draftChanged = ready && draft !== snap.baseDraft;
        const adoptedNow = canApply && snap.adopted !== null && snap.adopted.strategy === selectedId
          && snap.adopted.draftAtAdopt !== undefined && draft === snap.adopted.draftAtAdopt;

        const choose = (id) => {
          if (snap.phase !== 'done') return;
          emit({ selected: id });
          setCopied(false);
        };
        const onKeyDownTabs = (event, index) => {
          if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
          if (snap.phase !== 'done') return;
          const next = (index + (event.key === 'ArrowRight' ? 1 : -1) + strategies.length) % strategies.length;
          choose(strategies[next].id);
          window.requestAnimationFrame(() => {
            const tab = panelRef.current?.querySelector?.(`[data-tab-index="${next}"]`);
            tab?.focus?.();
          });
          event.preventDefault();
        };

        const adopt = () => {
          if (!canApply) return;
          const before = snapshotOf({ draft, occurrences, claim });
          const composerText = forComposer(text);
          const result = writeDraft(inputActions, composerText, before);
          emit({
            adopted: { before, strategy: selectedId, prevDraft: draft, draftAtAdopt: undefined },
            note: {
              tone: result.dropped > 0 ? 'warn' : 'ok',
              text: result.dropped > 0 ? `${t('apply.adopted-note')} ${t('apply.chips-dropped', { count: result.dropped })}` : t('apply.adopted-note'),
            },
          });
        };
        const undo = () => {
          const adopted = snap.adopted;
          if (adopted === null) return;
          const result = writeDraft(inputActions, adopted.before.text, adopted.before);
          emit({
            adopted: null,
            note: {
              tone: result.dropped > 0 ? 'warn' : 'info',
              text: result.dropped > 0 ? `${t('apply.undone-note')} ${t('apply.chips-dropped', { count: result.dropped })}` : t('apply.undone-note'),
            },
          });
        };
        const regenerate = () => {
          if (snap.busy) return;
          void startRun({ draft: snap.baseDraft, rev: snap.baseRev, model: snap.route || undefined, locale, strategies, sessionId });
        };

        const renderNotice = () => {
          if (snap.note === null) return null;
          return h('div', { className: 'dpc-notice', 'data-tone': snap.note.tone, role: snap.note.tone === 'warn' ? 'alert' : 'status' }, snap.note.text);
        };

        const renderBody = () => {
          if (!selectedId) return null;
          if (selected === undefined || selected.pending === true) {
            return h('div', { className: 'dpc-body', 'aria-busy': 'true' },
              h('span', { className: 'dpc-status' }, t('panel.loading', { model: snap.model || 'DSH', count: strategies.filter((item) => snap.candidates[item.id]?.pending === true).length || 1 })));
          }
          const issues = Array.isArray(selected.issues) ? selected.issues : [];
          const fatal = issues.filter((issue) => issue.severity === 'error');
          const warnings = Array.isArray(selected.warnings) ? selected.warnings : [];
          const chunks = [];
          if (fatal.length > 0) {
            const first = fatal[0];
            chunks.push(h('div', { key: 'fatal', className: 'dpc-notice', role: 'alert' },
              h('strong', null, first.code === 'missing-facts' || first.code === 'truncated'
                ? t(first.code === 'missing-facts' ? 'issue.missing-facts' : 'issue.truncated')
                : `${failureMessage(t, first.code, first.message)} ${t('issue.generic-readonly')}`),
              Array.isArray(first.tokens) && first.tokens.length > 0
                ? h('span', null, first.tokens.map((fact) => h('code', { key: fact.value ?? fact, style: { marginRight: 6 } }, fact.value ?? fact)))
                : null,
            ));
          }
          warnings.forEach((warning, index) => {
            chunks.push(h('div', { key: `w${index}`, className: 'dpc-notice' },
              warning.code === 'length-inflated' ? t('warn.inflated', { limit: warning.limit }) : t('warn.new-tokens'),
              Array.isArray(warning.tokens)
                ? h('span', null, warning.tokens.slice(0, 8).map((fact) => h('code', { key: fact.value ?? fact, style: { marginRight: 6 } }, fact.value ?? fact)))
                : null,
            ));
          });
          let bodyNodes;
          if (text === '') {
            bodyNodes = h('span', { className: 'dpc-status' }, t('view.empty-failed'));
          } else if (view === 'changes' && fatal.every((issue) => issue.code === 'missing-facts') && selected.ok === true) {
            bodyNodes = diffTokens(snap.baseDraft, text).map((op, index) => {
              if (op.type === 'same') return op.text;
              if (op.type === 'del') return h('span', { key: `d${index}`, className: 'dpc-del', title: t('diff.removed') }, op.text);
              return h('span', { key: `a${index}`, className: 'dpc-add' }, op.text);
            });
          } else {
            bodyNodes = text;
          }
          chunks.push(h('div', { key: 'text', className: 'dpc-body', role: 'region', tabIndex: 0, 'aria-label': t('view.preview-aria') }, bodyNodes));
          chunks.push(h('div', { key: 'viewrow', className: 'dpc-foot' },
            h('div', { className: 'dpc-seg', role: 'group' },
              h('button', { type: 'button', 'aria-pressed': view === 'changes' ? 'true' : 'false', onClick: () => setView('changes') }, t('view.changes')),
              h('button', { type: 'button', 'aria-pressed': view === 'plain' ? 'true' : 'false', onClick: () => setView('plain') }, t('view.plain')),
            ),
            h('span', { className: 'dpc-grow' }),
            h('span', { className: 'dpc-meta' }, t('meta.chars', { before: Array.from(snap.baseDraft).length, after: Array.from(text).length })),
          ));
          if (fatal.length === 0 && selected.ok === true) {
            chunks.push(h('p', { key: 'okmsg', className: 'dpc-status' }, t('view.all-ok')));
          }
          return h(React.Fragment, null, chunks);
        };

        return h(React.Fragment, null,
          h('style', null, CSS),
          h('div', {
            className: 'dpc-panel',
            ref: panelRef,
            role: 'dialog',
            'aria-label': t('panel.title'),
            onMouseDown: (event) => event.stopPropagation(),
            onClick: (event) => event.stopPropagation(),
          },
            h('div', { className: 'dpc-head' },
              h('span', { className: 'dpc-title' }, t('panel.title')),
              h('span', { className: 'dpc-sub', title: snap.model }, snap.model || ''),
              snap.busy
                ? h('button', { type: 'button', className: 'dpc-iconbtn', onClick: closeRun }, t('panel.cancel'))
                : h('button', { type: 'button', className: 'dpc-iconbtn', onClick: closeRun, 'aria-label': t('panel.close'), title: t('panel.close') }, h(CloseIcon)),
            ),
            h('div', { className: 'dpc-tabs', role: 'tablist', 'aria-label': t('panel.tabs') },
              strategies.map((strategy, index) => {
                const candidate = snap.candidates[strategy.id];
                const isPending = candidate === undefined || candidate.pending === true;
                const state = isPending ? 'running' : candidate.ok === true ? 'ready' : 'bad';
                const label = strategy.label;
                return h('button', {
                  key: strategy.id,
                  type: 'button',
                  role: 'tab',
                  className: 'dpc-tab',
                  'data-tab-index': index,
                  'data-state': state,
                  'data-bad': state === 'bad' ? 'true' : 'false',
                  'aria-selected': selectedId === strategy.id ? 'true' : 'false',
                  'aria-controls': 'dpc-tabpanel',
                  id: `dpc-tab-${strategy.id}`,
                  tabIndex: selectedId === strategy.id ? 0 : -1,
                  'aria-label': t('tab.aria', { label }),
                  onClick: () => choose(strategy.id),
                  onKeyDown: (event) => onKeyDownTabs(event, index),
                },
                  h('span', { className: 'dpc-dot', 'aria-hidden': true }),
                  h('span', null, state === 'running' ? t('tab.busy', { label }) : state === 'ready' ? label : t('tab.failed', { label })),
                );
              }),
            ),
            renderNotice(),
            h('div', { id: 'dpc-tabpanel', role: 'tabpanel', className: 'dpc-panelbody', 'aria-labelledby': selectedId ? `dpc-tab-${selectedId}` : undefined },
              selected !== undefined && selected.pending !== true && typeof selected.description === 'string' && selected.description !== ''
                ? h('p', { className: 'dpc-desc' }, selected.description)
                : null,
              renderBody(),
            ),
            h('div', { className: 'dpc-foot' },
              canApply && adoptedNow
                ? h('button', { type: 'button', className: 'dpc-secondary', onClick: undo }, t('apply.undo'))
                : null,
              canApply && !adoptedNow
                ? h('button', { type: 'button', className: 'dpc-primary', onClick: adopt, title: draftChanged ? t('apply.stale') : undefined }, draftChanged ? t('apply.stale-action') : t('apply.use'))
                : null,
              canApply
                ? h('button', {
                  type: 'button', className: 'dpc-secondary',
                  onClick: () => {
                    try {
                      const result = navigator.clipboard?.writeText?.(text);
                      if (result && typeof result.then === 'function') result.then(() => setCopied(true), () => {});
                      else setCopied(true);
                    } catch { /* clipboard unavailable */ }
                  },
                }, copied ? t('apply.copied') : t('apply.copy'))
                : null,
              h('span', { className: 'dpc-grow' }),
              ready
                ? h('button', { type: 'button', className: 'dpc-link', onClick: regenerate, disabled: snap.busy }, t('panel.retry-all'))
                : null,
            ),
            draftChanged && canApply && !adoptedNow
              ? h('p', { className: 'dpc-status', role: 'status' }, t('apply.stale'))
              : null,
            h('p', { className: 'dpc-status' }, t('panel.tip')),
          ),
        );
      };
    }

    // ----------------------------------------------------------- wiring
    class EntryBoundary extends React.Component {
      constructor(props) { super(props); this.state = { failed: false }; }
      static getDerivedStateFromError() { return { failed: true }; }
      componentDidCatch(error) { console.error('[prompt-choices] entry failed:', error); }
      render() { return this.state.failed ? null : this.props.children; }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'prompt-choices: dictionaries');
        const Button = makeButton(ctx);
        const Panel = makePanel(ctx);
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'prompt-choices',
          order: 60,
          locale: NS,
        }, (props) => {
          if (typeof props.useInput !== 'function' || props.inputActions === undefined) return null;
          return h(EntryBoundary, { key: `dpc-btn-${String(props.sessionId)}` }, h(Button, props));
        }));
        ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
          name: 'conversation.input.overlay',
          id: 'prompt-choices-panel',
          order: 80,
          locale: NS,
        }, (props) => {
          if (typeof props.useInput !== 'function' || props.inputActions === undefined) return null;
          return h(EntryBoundary, { key: `dpc-panel-${String(props.sessionId)}` }, h(Panel, props));
        }));
      },
    };
  },
});
