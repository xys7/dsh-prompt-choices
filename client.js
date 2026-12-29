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
    let ReactDOM = null;
    try { ReactDOM = require('react-dom'); } catch { ReactDOM = null; }
    const createPortal = typeof ReactDOM?.createPortal === 'function' ? ReactDOM.createPortal : null;
    const h = React.createElement;
    const NS = 'prompt-choices';
    const ENDPOINT = '/plugin/prompt-choices/optimize';
    const MAX_DRAFT_CHARS = 6000;

    // ------------------------------------------------- panel placement (pure)
    // The DSH composer lives inside its scroll container and, in a new
    // session ("hero" phase), sits vertically centered rather than docked at
    // the bottom. An absolutely positioned panel anchored to the composer
    // card would be clipped by that scroll container's top edge whenever the
    // card is low on the screen. So the panel is portalled to <body> and
    // fixed-positioned: these pure helpers compute where it fits and how
    // tall it may be. Inputs are plain geometry; nothing here touches the DOM.
    const PANEL_PREFERRED_MAX = 520;
    const PANEL_GAP = 6;
    const PANEL_MIN_HEIGHT = 220;
    const PANEL_EDGE = 8;

    /**
     * Pick the opening direction and size for the fixed panel from geometry.
     * @param {object} input
     * @param {{top:number,bottom:number,left:number,right:number,width:number}} input.anchor
     * @param {number} input.viewportWidth
     * @param {number} input.viewportHeight
     * @param {number} [input.preferredMax]
     * @returns {{ placement: 'above'|'below'|'inside', top: number, left: number,
     *   width: number, maxHeight: number, arrow: boolean }}
     */
    function computePanelPlacement(input) {
      const a = input && typeof input === 'object' ? input.anchor : null;
      const vw = Math.max(1, Number(input?.viewportWidth) || 0);
      const vh = Math.max(1, Number(input?.viewportHeight) || 0);
      const pref = Number(input?.preferredMax) > 0 ? Number(input.preferredMax) : PANEL_PREFERRED_MAX;
      if (a === null || a === undefined) {
        return { placement: 'inside', top: PANEL_EDGE, bottom: null, left: PANEL_EDGE, width: Math.max(200, vw - PANEL_EDGE * 2), maxHeight: pref, arrow: false };
      }
      const left = Math.max(PANEL_EDGE, Number(a.left) || 0);
      const right = Math.min(vw - PANEL_EDGE, Number(a.right) || (left + (Number(a.width) || 0)));
      const width = Math.max(240, Math.min(Math.max(240, right - left), Math.max(240, vw - PANEL_EDGE * 2)));
      const anchorTop = Number.isFinite(a.top) ? a.top : 0;
      const anchorBottom = Number.isFinite(a.bottom) ? a.bottom : anchorTop;
      const above = Math.floor(anchorTop - PANEL_GAP - PANEL_EDGE);
      const below = Math.floor(vh - anchorBottom - PANEL_GAP - PANEL_EDGE);
      // Neither side can hold a usable panel (tiny viewport): pin it inside
      // the viewport margins instead of producing a sliver off-screen.
      if (above < PANEL_MIN_HEIGHT && below < PANEL_MIN_HEIGHT) {
        return {
          placement: 'inside', top: PANEL_EDGE, bottom: null, left: PANEL_EDGE,
          width: Math.max(200, vw - PANEL_EDGE * 2), maxHeight: Math.max(120, vh - PANEL_EDGE * 2), arrow: false,
        };
      }
      // Prefer opening upward (as the plugin always has). It is acceptable
      // whenever there is at least PANEL_MIN_HEIGHT worth of room above, or
      // when the room above is at least as good as the room below.
      const preferAbove = above >= PANEL_MIN_HEIGHT || above >= below;
      if (preferAbove && above > 0) {
        return {
          placement: 'above', top: null, bottom: Math.max(0, Math.round(vh - anchorTop + PANEL_GAP)),
          left, width, maxHeight: Math.min(pref, above), arrow: false,
        };
      }
      if (below > 0) {
        return {
          placement: 'below', top: Math.ceil(anchorBottom + PANEL_GAP), bottom: null,
          left, width, maxHeight: Math.min(pref, below), arrow: false,
        };
      }
      // Neither side fits (tiny viewport): pin inside the viewport margins.
      return {
        placement: 'inside', top: PANEL_EDGE, bottom: null, left: PANEL_EDGE,
        width: Math.max(200, vw - PANEL_EDGE * 2), maxHeight: Math.max(120, vh - PANEL_EDGE * 2), arrow: false,
      };
    }

    /** Compute placement from the current live viewport and composer geometry. */
    function currentPanelPlacement() {
      try {
        if (typeof window === 'undefined' || typeof document === 'undefined') return null;
        const anchor = readPanelAnchor(null);
        if (anchor === null && typeof document.querySelector !== 'function') return null;
        return computePanelPlacement({
          anchor,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
        });
      } catch {
        return null;
      }
    }

    /** Read the composer/overlay anchor geometry for the panel placement. */
    function readPanelAnchor(panelEl) {
      try {
        if (typeof document === 'undefined') return null;
        const overlay = document.querySelector('[data-composer-overlay]');
        const anchorEl = overlay && typeof overlay.getBoundingClientRect === 'function' ? overlay : null;
        let rect = anchorEl !== null ? anchorEl.getBoundingClientRect() : null;
        if (rect === null || (rect.width === 0 && rect.height === 0)) {
          const seat = document.querySelector('[data-composer-seat]');
          if (seat && typeof seat.getBoundingClientRect === 'function') rect = seat.getBoundingClientRect();
        }
        if (rect === null) {
          const btn = panelEl && typeof panelEl.closest === 'function' ? panelEl : null;
          const host = btn !== null ? btn : null;
          if (host !== null) rect = host.getBoundingClientRect();
        }
        if (rect === null) return null;
        const left = rect.left;
        const top = rect.top;
        const right = rect.width > 0 ? rect.right : (rect.right ?? left);
        const bottom = rect.height > 0 ? rect.bottom : top;
        return { top, bottom, left, right, width: Math.max(0, right - left) };
      } catch {
        return null;
      }
    }

    // ------------------------------------------------------------------ i18n
    const DICT = {
      zh: {
        'button.label': '优化',
        'button.busy': '优化中…',
        'button.progress': '优化中 {ready}/{total}',
        'button.aria': '把输入框中的草稿优化成多个可选版本',
        'button.title': '提示词多选：一次生成多个版本，挑一份替换输入框',
        'button.empty': '先输入一些内容',
        'panel.title': '选择一份改写稿',
        'panel.close': '关闭',
        'panel.loading': '正在用 {model} 并行生成 {count} 个版本…',
        'panel.partial': '{ok} 个版本已就绪，{bad} 个未通过检查或生成失败。',
        'panel.partial-stream': '已保留 {ok} 个可用版本；其余 {bad} 个未能完成。',
        'panel.retry-one-failed': '这一版重试失败。',
        'panel.all-failed': '这次没有生成可用的版本。',
        'panel.retry-all': '重新生成',
        'panel.cancel': '取消',
        'panel.tabs': '改写版本',
        'panel.tip': '生成时可以继续编辑草稿；若草稿已变，旧结果不会自动覆盖你的新内容。',
        'panel.sent-closed': '已发送，优化面板已收起；结果仍保留，可点「重新打开优化结果」查看。',
        'panel.reopen': '重新打开优化结果',
        'panel.closed-running': '已收起优化面板，生成会在后台继续；点工具栏「优化中…」可重新打开。',
        'panel.closed-results': '已收起优化面板；结果仍保留，可点工具栏「重新打开优化结果」查看。',
        'button.hidden-running': '生成在后台继续，点击重新打开优化面板',
        'panel.cancelled': '已取消本次生成，未保留结果；输入框未改动。',
        'warn.unknown': '这一版有需要核对的内容。',
        'warn.title.missing-numbers': '数字可能被改了',
        'warn.title.new-tokens': '多出了原稿没有的内容',
        'warn.title.inflated': '篇幅比原稿长了很多',
        'warn.detail.missing-numbers': '改写稿没有原样保留原稿里的这些数字。如果数量、时间或比例被改了，意思可能和你原来想的不一样：',
        'warn.detail.new-tokens': '改写稿里出现了原稿没有提到的具体内容（路径、链接、代码、名称等），可能是模型自己补的：',
        'warn.detail.inflated': '改写稿超过 {limit} 字，请确认没有注水或偏离原意。',
        'warn.from-draft': '原稿里是「{text}」',
        'warn.advice': '这只是提醒，不会阻止你使用这一版。如果这些变化正是你想要的，可以直接替换；如果不是，换一个版本或点「重新生成」。',
        'kind.path': '路径',
        'kind.filename': '文件名',
        'kind.code': '代码',
        'kind.code-block': '代码块',
        'kind.url': '链接',
        'kind.version': '版本号',
        'kind.variable': '变量',
        'kind.mention': '引用',
        'kind.command': '命令',
        'kind.identifier': '标识符',
        'semantic.added': '新增：{parts}',
        'semantic.removed': '去掉：{parts}',
        'compare.row-draft': '原稿',
        'panel.handoff': '草稿已发送给模型。下面的改写可继续查看、复制或重新生成；要写回新版本，可点「用这一版替换输入框」填入草稿框（不会自动发送）。',
        'kind.label.url': '链接',
        'panel.stale-tip': '草稿已变，之前的结果可能不再对应现在的文字；点「重新生成」按当前草稿重新生成。',
        'tab.busy': '{label} · 生成中…',
        'tab.failed': '{label} · 未通过',
        'tab.aria': '版本：{label}',
        'strategy.concise.label': '精准直给',
        'strategy.concise.desc': '删去废话和歧义，保留原稿结构，让目标一眼可见',
        'strategy.structured.label': '结构清晰',
        'strategy.structured.desc': '整理成目标、要求、交付物的紧凑任务说明，显式标出假设',
        'strategy.outcome.label': '目标导向',
        'strategy.outcome.desc': '先讲清最终要达成的结果，再补上可验证的完成标准与边界情况',
        'view.compare': '并排对比',
        'view.changes': '改动高亮',
        'view.plain': '纯文本',
        'compare.hint': '并排查看各版本相对原稿的差异；点列头可选中该版本。',
        'compare.summary': '+{added} / −{removed} 字',
        'compare.pending': '还在生成…',
        'compare.failed': '这一版不可用。',
        'compare.select': '点列头选中这一版',
        'compare.column-aria': '版本对比：{label}',
        'tab.diff-badge-aria': '相对原稿新增 {added} 字，删除 {removed} 字',
        'panel.retry-one': '只重试这一版',
        'toast.undo-close': '撤销收起',
        'diff.add-sr': '新增：',
        'diff.del-sr': '删除或替换：',
        'panel.shortcuts': '快捷键（面板打开时）：{mod}+↑/↓ 切换版本（随时可用，输入框内也生效）· Esc 收起 · C 轮换视图、Enter 采用当前版本（需焦点不在输入框，点一下面板即可）',
        'diff.added': '新增的文字',
        'tab.aria-with-diff': '版本：{label}，相对原稿新增 {added} 字、删除 {removed} 字',
        'tab.badge-add-title': '相对原稿新增 {count} 字',
        'tab.badge-del-title': '相对原稿删除或替换 {count} 字',
        'tab.badge-warn-title': '这一版有 {count} 项提醒，点开核对',
        'tab.warn-badge': '需核对 {count}',
        'live.working': '正在生成改写版本…',
        'live.ready': '{ready}/{total} 个版本已就绪，其余仍在生成…',
        'live.done': '{total} 个版本已生成。',
        'compare.aria': '版本并排对比',
        'compare.current': '当前版本',
        'compare.keep': '点列头选中这一版',
        'shortcuts.aria': '键盘快捷键说明',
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
        'issue.optimizer-model-unavailable': '配置的优化模型不可用；请在优化模型菜单中另选一个，或改回跟随当前会话。',
        'issue.no-adapter': '当前 DSH 没有提供这个模型通道。',
        'issue.aborted': '请求已取消。',
        'issue.timeout': '模型响应超时，请稍后重试。',
        'issue.network': '连接不到 DSH 服务。',
        'issue.untrusted': '请求被 DSH 拒绝，请刷新页面后重试。',
        'issue.draft-too-long': '草稿太长了（最多 {limit} 字），先分块处理。',
        'warn.new-tokens': '注意：改写稿新增了原稿中没有的具体内容，请核对：',
        'warn.missing-numbers': '注意：改写稿没有逐字保留原稿里的这些数字，请核对是否改变了原意：',
        'warn.merged': '改写有 {count} 项提醒：{titles}（点开核对）',
        'warn.evidence.original': '原稿里的：',
        'warn.evidence.added': '新增的：',
        'warn.more': '还有 {count} 处未显示',
        'warn.check': '核对：',
        'num.count': '数量',
        'num.quantity': '带单位数值',
        'num.duration': '时长',
        'num.percent': '百分比',
        'num.time': '时间',
        'diff.removed': '删除或替换的文字',
        'draft.lost': '输入框里的草稿现在是空的。这一版是按你原来的草稿生成的；如果草稿不是你自己删掉的，可以一键恢复。',
        'draft.restore': '把原草稿放回输入框',
        'warn.inflated': '篇幅比原稿长了很多（超过 {limit} 字），请确认没有注水。',
        'model.label': '优化模型',
        'model.follow': '跟随当前会话',
        'model.follow-aria': '优化模型：跟随当前会话模型',
        'model.follow-aria-resolved': '优化模型：跟随当前会话（{model}）',
        'model.fixed-aria': '优化模型：{model}',
        'model.menu-aria': '选择优化所用的模型',
        'model.menu-title': '优化模型（对本机 DSH 的所有会话生效）',
        'model.follow-hint': '点优化时按该会话当前使用的模型解析',
        'model.current-resolved': '{model}',
        'model.current-unknown': '由 DSH 当前会话决定',
        'model.save-failed': '保存优化模型失败，仍使用原来的设置。',
        'model.unavailable': '所选的优化模型在当前可用模型中不可用，请重新选择或改回跟随当前会话。',
        'model.unavailable-badge': '不可用',
        'model.no-editor': '当前 DSH 配置不支持在界面中保存优化模型，请手动编辑 profile 配置。',
        'model.loading': '正在读取可用模型…',
        'model.load-error': '未能读取可用模型列表，可稍后刷新重试；当前设置保持不变。',
        'model.catalog-missing': '当前 DSH 没有提供模型目录，只能保持当前设置。',
        'model.none': '当前没有可选的模型',
        'model.partial': '部分模型目录未能载入：{names}',
        'model.configured': '优化模型已改为 {model}，之后新开的优化会使用它（不影响 DSH 会话自己的模型）。',
        'model.followed': '优化模型已改回跟随当前会话。',
        'model.scope-note': '此设置对本机 DSH 的所有会话生效。',
        'meta.chars': '{before} → {after} 字',
      },
      en: {
        'button.label': 'Optimize',
        'button.busy': 'Optimizing…',
        'button.progress': 'Optimizing {ready}/{total}',
        'button.aria': 'Turn the composer draft into several rewrites to choose from',
        'button.title': 'Prompt choices: one click gives several versions; pick one to replace the draft',
        'button.empty': 'Type something first',
        'panel.title': 'Pick a rewritten prompt',
        'panel.close': 'Close',
        'panel.loading': 'Generating {count} versions in parallel with {model}…',
        'panel.partial': '{ok} versions ready; {bad} failed or needs attention.',
        'panel.partial-stream': 'Kept the {ok} usable version(s); the other {bad} could not finish.',
        'panel.retry-one-failed': 'Retrying this version failed.',
        'panel.all-failed': 'No usable version was produced this time.',
        'panel.retry-all': 'Generate again',
        'panel.cancel': 'Cancel',
        'panel.tabs': 'Rewrite versions',
        'panel.tip': 'You can keep editing while versions generate; if the draft has changed, an old result never overwrites it by itself.',
        'panel.sent-closed': 'Sent — the optimization panel was tucked away; the results are still kept under "Reopen optimization results".',
        'panel.reopen': 'Reopen optimization results',
        'panel.closed-running': 'Panel tucked away; generation continues in the background. Click "Optimizing…" on the toolbar to reopen it.',
        'panel.closed-results': 'Panel tucked away; results are still under "Reopen optimization results" on the toolbar.',
        'button.hidden-running': 'Generation continues in the background; click to reopen the optimization panel',
        'panel.cancelled': 'Generation cancelled; its results were discarded and the draft is untouched.',
        'warn.unknown': 'This version has something to review.',
        'warn.title.missing-numbers': 'A number may have changed',
        'warn.title.new-tokens': 'Content that was not in your draft',
        'warn.title.inflated': 'Much longer than your draft',
        'warn.detail.missing-numbers': 'The rewrite does not keep these numbers from your draft as they were. If an amount, time or ratio changed, the meaning may differ from what you intended:',
        'warn.detail.new-tokens': 'The rewrite mentions concrete things your draft never did (paths, links, code, names…). The model may have made them up:',
        'warn.detail.inflated': 'The rewrite is over {limit} characters. Check that it has not been padded or drifted from your intent.',
        'warn.from-draft': 'in your draft: “{text}”',
        'warn.advice': 'This is only a heads-up and will not stop you from using this version. If the change is what you wanted, replace the draft; if not, pick another version or click "Generate again".',
        'kind.path': 'path',
        'kind.filename': 'file name',
        'kind.code': 'code',
        'kind.code-block': 'code block',
        'kind.url': 'link',
        'kind.version': 'version',
        'kind.variable': 'variable',
        'kind.mention': 'reference',
        'kind.command': 'command',
        'kind.identifier': 'identifier',
        'semantic.added': 'Added: {parts}',
        'semantic.removed': 'Removed: {parts}',
        'compare.row-draft': 'Draft',
        'panel.handoff': 'The draft has been sent to the model. You can still read, copy or regenerate these versions; click "Use this version" to put one in the composer (it will not send automatically).',
        'kind.label.url': 'link',
        'panel.stale-tip': 'The draft has changed, so earlier results may no longer match it. Click "Generate again" to rerun on the current draft.',
        'tab.busy': '{label} · working…',
        'tab.failed': '{label} · check failed',
        'tab.aria': 'Version: {label}',
        'strategy.concise.label': 'Direct & tight',
        'strategy.concise.desc': 'Cuts filler and ambiguity; keeps the original shape, makes the goal obvious',
        'strategy.structured.label': 'Structured brief',
        'strategy.structured.desc': 'Turns the draft into a compact brief: goal, requirements, deliverable, explicit assumptions',
        'strategy.outcome.label': 'Outcome-first',
        'strategy.outcome.desc': 'Leads with the end state, then adds checkable done-criteria and implied edge cases',
        'view.compare': 'Compare side by side',
        'view.changes': 'Highlight changes',
        'view.plain': 'Plain text',
        'compare.hint': 'Compare each version against your draft side by side; click a column header to select it.',
        'compare.summary': '+{added} / −{removed} chars',
        'compare.pending': 'Still generating…',
        'compare.failed': 'This version is unavailable.',
        'compare.select': 'Click the column header to select this version',
        'compare.column-aria': 'Version comparison: {label}',
        'tab.diff-badge-aria': '{added} characters added and {removed} removed versus the draft',
        'panel.retry-one': 'Retry this version only',
        'toast.undo-close': 'Undo close',
        'diff.add-sr': 'Added: ',
        'diff.del-sr': 'Removed or replaced: ',
        'panel.shortcuts': 'Shortcuts (panel open): {mod}+↑/↓ switch version (always available, even in the composer) · Esc tuck away · C cycle views, Enter use current version (focus must be outside the composer — click the panel once)',
        'diff.added': 'Added text',
        'tab.aria-with-diff': 'Version: {label}, {added} characters added and {removed} removed versus the draft',
        'tab.badge-add-title': '{count} characters added versus the draft',
        'tab.badge-del-title': '{count} characters removed or replaced versus the draft',
        'tab.badge-warn-title': 'This version has {count} heads-up(s) — click to review',
        'tab.warn-badge': 'Review {count}',
        'live.working': 'Generating rewrite versions…',
        'live.ready': '{ready}/{total} versions ready; the rest are still generating…',
        'live.done': '{total} versions generated.',
        'compare.aria': 'Side-by-side version comparison',
        'compare.current': 'Current version',
        'compare.keep': 'Click a column header to select that version',
        'shortcuts.aria': 'Keyboard shortcuts',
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
        'issue.optimizer-model-unavailable': 'The configured optimizer model is unavailable. Pick another one in the optimizer model menu, or go back to following the session.',
        'issue.no-adapter': 'This DSH profile does not expose that model route.',
        'issue.aborted': 'The request was cancelled.',
        'issue.timeout': 'The model did not answer in time.',
        'issue.network': 'Could not reach the DSH service.',
        'issue.untrusted': 'The request was rejected by DSH. Refresh the page and try again.',
        'issue.draft-too-long': 'The draft is too long (limit {limit} characters). Split it first.',
        'warn.new-tokens': 'Heads-up: the rewrite introduced concrete tokens that were not in the draft. Check whether that was intended:',
        'warn.missing-numbers': 'Heads-up: the rewrite did not keep these numbers from the draft verbatim. Check that the meaning did not change:',
        'warn.merged': '{count} heads-up(s): {titles} (click to review)',
        'warn.evidence.original': 'In your draft: ',
        'warn.evidence.added': 'Added: ',
        'warn.more': '{count} more not shown',
        'warn.check': 'Check: ',
        'num.count': 'count',
        'num.quantity': 'quantity',
        'num.duration': 'duration',
        'num.percent': 'percentage',
        'num.time': 'time',
        'warn.inflated': 'This version is much longer than the draft (over {limit} characters). Check for padding.',
        'diff.removed': 'Removed or replaced text',
        'draft.lost': 'The composer is empty now. This version was generated from your original draft; if you did not clear it yourself, you can put it back.',
        'draft.restore': 'Put my original draft back',
        'model.label': 'Optimizer model',
        'model.follow': 'Follow current session',
        'model.follow-aria': 'Optimizer model: follow the current session model',
        'model.follow-aria-resolved': 'Optimizer model: follow current session ({model})',
        'model.fixed-aria': 'Optimizer model: {model}',
        'model.menu-aria': 'Choose the model used for optimization',
        'model.menu-title': 'Optimizer model (applies to all sessions in this DSH profile)',
        'model.follow-hint': 'Resolved from the session\'s current model each time you optimize',
        'model.current-resolved': '{model}',
        'model.current-unknown': 'Determined by the current DSH session',
        'model.save-failed': 'Could not save the optimizer model; the previous setting is still in use.',
        'model.unavailable': 'The selected optimizer model is not available in the current catalog. Pick another one or go back to following the session.',
        'model.unavailable-badge': 'unavailable',
        'model.no-editor': 'This DSH configuration cannot save the optimizer model from the UI; edit the profile configuration manually.',
        'model.loading': 'Loading available models…',
        'model.load-error': 'Could not load the available model list. Refresh to try again; the current setting is unchanged.',
        'model.catalog-missing': 'This DSH installation provides no model catalog, so only the current setting is kept.',
        'model.none': 'No models are available right now',
        'model.partial': 'Some model catalogs could not be loaded: {names}',
        'model.configured': 'Optimizer model set to {model}. New optimizations will use it; your DSH session model is untouched.',
        'model.followed': 'Optimizer model is following the current session again.',
        'model.scope-note': 'This setting applies to all sessions in this DSH profile.',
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
      '.dpc-panel[data-dpc-placement="fixed"]{position:fixed;right:auto;bottom:auto;z-index:2147483000;max-height:none;overflow:hidden}',
      // Fixed (portalled) mode: header, tabs, notices and the action row keep
      // their natural size; the middle body region is the only scroller and
      // absorbs whatever height is left inside the computed max-height.
      '.dpc-panel[data-dpc-placement="fixed"] > .dpc-head,',
      '.dpc-panel[data-dpc-placement="fixed"] > .dpc-tabs,',
      '.dpc-panel[data-dpc-placement="fixed"] > .dpc-notice,',
      '.dpc-panel[data-dpc-placement="fixed"] > .dpc-actions,',
      '.dpc-panel[data-dpc-placement="fixed"] > .dpc-status{flex:none}',
      '.dpc-panel[data-dpc-placement="fixed"] > .dpc-panelscroll > .dpc-panelbody{flex:1 0 auto}',
      '.dpc-panelscroll{display:contents}',
      '.dpc-panel[data-dpc-placement="fixed"] > .dpc-panelscroll{display:flex;flex-direction:column;gap:8px;flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}',
      '.dpc-panel[data-dpc-placement="fixed"] > .dpc-panelscroll > *{flex-shrink:0}',
      // In fixed mode the middle region is the one scroller: the preview and
      // the compare table grow to their natural height instead of nesting a
      // second scroll container whose overscroll-behavior would swallow wheel
      // events before they reach the outer scroller.
      '.dpc-panel[data-dpc-placement="fixed"] .dpc-body,',
      '.dpc-panel[data-dpc-placement="fixed"] .dpc-compare{overflow-y:visible;max-height:none;overscroll-behavior:auto}',
      '.dpc-head{display:flex;align-items:center;gap:8px;flex:none}',
      '.dpc-title{flex:1;min-width:0;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#111827)}',
      '.dpc-sub{flex:none;max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.dpc-iconbtn{display:inline-flex;align-items:center;justify-content:center;flex:none;height:24px;min-width:24px;padding:0 6px;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap}',
      '@media (hover:hover){.dpc-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,#111827)}}',
      '.dpc-status{margin:0;flex:none;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}',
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
      '.dpc-add{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#15803d) 16%,transparent);border-radius:3px;padding:0 1px;text-decoration:none;color:inherit}',
      '.dpc-add .dpc-sym{color:var(--dsw-alias-state-success-primary,#15803d);font-weight:700;margin-right:1px}',
      '.dpc-del{text-decoration:line-through;color:var(--dsw-alias-label-secondary,#6b7280);opacity:.85}',
      '.dpc-del .dpc-sym{text-decoration:none;display:inline-block;font-weight:700;margin-right:1px}',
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
      '.dpc-toast{position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:2147483001;padding:6px 12px;border-radius:999px;font-size:12px;background:var(--dsw-alias-toast-bg,var(--dsw-alias-bg-layer-3,#333));color:var(--dsw-alias-hovercard-label-primary,var(--dsw-alias-label-primary,#111827));border:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));box-shadow:0 6px 20px rgba(0,0,0,.2);pointer-events:none}',
      '.dpc-warning{padding:0;overflow:hidden}',
      '.dpc-warn-toggle{display:flex;align-items:center;gap:8px;width:100%;padding:7px 9px;border:none;background:transparent;color:inherit;font:inherit;font-size:12px;text-align:left;cursor:pointer;line-height:1.5}',
      '.dpc-warn-toggle:hover{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 8%,transparent)}',
      '.dpc-warn-toggle:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:-2px;border-radius:8px}',
      '.dpc-warn-summary{flex:1;min-width:0}',
      '.dpc-warn-chevron{flex:none;font-size:11px;opacity:.7}',
      '.dpc-warn-body{display:flex;flex-direction:column;gap:6px;padding:2px 9px 8px;border-top:0.5px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 22%,transparent)}',
      '.dpc-warn-item{display:flex;flex-direction:column;gap:2px;padding-top:6px}',
      '.dpc-warn-head{font-size:12px}',
      '.dpc-warn-detail{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);line-height:1.55}',
      '.dpc-warn-evidence{font-size:12px;line-height:1.75;overflow-wrap:anywhere}',
      '.dpc-warn-prefix{color:var(--dsw-alias-label-secondary,#6b7280);margin-right:2px}',
      '.dpc-warn-kind{color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;margin-right:3px}',
      '.dpc-warn-more{display:inline-block;margin-left:4px;color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px}',
      '.dpc-warn-advice{margin:0;padding-top:6px;border-top:0.5px dashed color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 26%,transparent);font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);line-height:1.55}',
      '.dpc-toast{gap:6px;display:inline-flex;align-items:center;max-width:min(560px,calc(100vw - 32px));border-radius:18px;padding:7px 8px 7px 14px;pointer-events:auto;line-height:1.45}',
      '.dpc-toast-action{flex:none;height:22px;padding:0 9px;border:none;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 18%,transparent);color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap}',
      '.dpc-toast-action:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 30%,transparent)}',
      '.dpc-toast-action:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}',
      '.dpc-badge{display:inline-flex;align-items:center;gap:2px;padding:0 6px;height:16px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-secondary,#6b7280) 12%,transparent);font-size:10px;font-weight:500;line-height:1;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.dpc-badge-add{color:var(--dsw-alias-state-success-primary,#15803d);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#15803d) 14%,transparent)}',
      '.dpc-badge-del{color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.dpc-badge-warn{color:var(--dsw-alias-state-warn-primary,#b45309);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 14%,transparent)}',
      '.dpc-compare{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;border:0.5px solid var(--dsw-alias-border-l1,rgba(127,127,127,.25));border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.05));font-size:12px;line-height:1.6}',
      '.dpc-crow{display:grid;grid-template-columns:minmax(96px,1fr) repeat(var(--dpc-cols,3),minmax(150px,1.25fr));gap:0;border-bottom:0.5px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16))}',
      '.dpc-crow:last-child{border-bottom:none}',
      '.dpc-chead{position:sticky;top:0;z-index:1;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-card-fill,#fff));border-bottom:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3))}',
      '.dpc-ccell{min-width:0;padding:6px 8px;border-right:0.5px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));overflow-wrap:anywhere}',
      '.dpc-ccell:last-child{border-right:none}',
      '.dpc-cdrafthead,.dpc-cdraft{position:sticky;left:0;z-index:1;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-card-fill,#fff));color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;border-right:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25))}',
      '.dpc-cdraft{white-space:pre-wrap}',
      '.dpc-chead .dpc-cdrafthead{z-index:2}',
      '.dpc-ccol[data-empty="true"]{background:repeating-linear-gradient(135deg,transparent,transparent 6px,rgba(127,127,127,.04) 6px,rgba(127,127,127,.04) 12px)}',
      '.dpc-ccol[data-selected="true"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 7%,transparent)}',
      '.dpc-ccolhead{display:flex;flex-direction:column;gap:3px;padding:0}',
      '.dpc-colhead{display:flex;align-items:center;gap:6px;padding:4px 6px;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:12px;font-weight:600;text-align:left;cursor:pointer;width:100%}',
      '.dpc-colhead:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}',
      '.dpc-colhead:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:0}',
      '.dpc-colhead[aria-pressed="true"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 14%,transparent)}',
      '.dpc-coltitle{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dpc-colsemantic{display:flex;flex-wrap:wrap;gap:3px;padding:0 4px 4px}',
      '.dpc-badge-current{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 16%,transparent);color:var(--dsw-alias-state-business-primary,#4176e6);font-weight:600}',
      '.dpc-colbody{padding:2px 4px;font-size:12px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}',
      '.dpc-colbody[data-state="pending"]{color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.dpc-colbody[data-state="bad"]{color:var(--dsw-alias-state-warn-primary,#b45309)}',
      '.dpc-paraphrase{white-space:pre-wrap}',
      '.dpc-badge-semantic{font-weight:500;letter-spacing:0}',
      '.dpc-handoff{display:flex;flex-direction:column;gap:4px}',
      '.dpc-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}',
      '.dpc-panel:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:2px}',
      '.dpc-warn-strip{display:flex;flex-direction:column;gap:4px}',
      '.dpc-retry{flex:none;margin-top:4px;align-self:flex-start}',
      '.dpc-error-body{display:flex;flex-direction:column;gap:6px;align-items:flex-start}',
      '.dpc-tab .dpc-badge{height:15px;padding:0 4px;font-size:9px}',
      '.dpc-tab[data-diff="same"] .dpc-dot{background:var(--dsw-alias-label-secondary,#888);opacity:.6}',
      '.dpc-btnrow{display:inline-flex;align-items:center;position:relative;flex:none}',
      '.dpc-btn-arrow{display:inline-flex;align-items:center;justify-content:center;width:18px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:10px;line-height:1;cursor:pointer;flex:none}',
      '@media (hover:hover){.dpc-btn-arrow:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,#111827)}}',
      '.dpc-btn-arrow:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}',
      '.dpc-btn-arrow:disabled{cursor:default;opacity:.45}',
      '.dpc-modelmenu[data-anchor="panel"]{top:36px;right:6px;bottom:auto;z-index:5}@media (max-width:520px){.dpc-modelmenu[data-anchor="panel"]{left:6px;right:6px;width:auto}}',
      '.dpc-modelmenu{position:absolute;right:0;bottom:calc(100% + 8px);z-index:97;box-sizing:border-box;width:min(320px,86vw);max-height:min(52vh,380px);overflow-y:auto;padding:6px;border:0.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));border-radius:12px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-card-fill,#fff));box-shadow:0 12px 32px rgba(0,0,0,.22);color:var(--dsw-alias-label-primary,#111827);font-size:12px;line-height:1.45;text-align:left}',
      '.dpc-modelmenu-head{padding:5px 8px 6px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);border-bottom:0.5px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));margin-bottom:4px}',
      '.dpc-modelgroup{display:flex;flex-direction:column}',
      '.dpc-modelgroup-sep{height:0;margin:4px 6px;border-top:0.5px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22))}',
      '.dpc-modelgroup-title{padding:6px 8px 2px;font-size:10px;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-secondary,#6b7280);text-transform:none}',
      '.dpc-modelopt{display:flex;align-items:center;gap:8px;width:100%;min-height:26px;padding:4px 8px;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:12px;text-align:left;cursor:pointer}',
      '.dpc-modelopt:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}',
      '.dpc-modelopt:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:-2px}',
      '.dpc-modelopt[aria-checked="true"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 16%,transparent);font-weight:600}',
      '.dpc-modelopt:disabled{cursor:default;opacity:.55}',
      '.dpc-modelopt-check{flex:none;width:14px;display:inline-flex;justify-content:center;color:var(--dsw-alias-state-business-primary,#4176e6);font-weight:700}',
      '.dpc-modelopt-name{flex:1;min-width:0;white-space:normal;overflow-wrap:anywhere}',
      '.dpc-modelopt-id{flex:none;max-width:46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);font-weight:400}',
      '.dpc-modelbadge{flex:none;padding:0 5px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 14%,transparent);color:var(--dsw-alias-state-business-primary,#4176e6);font-size:9px;font-weight:600;line-height:15px}',
      '.dpc-modelnote{padding:5px 8px 3px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.dpc-modelnote[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary,#b45309)}',
      '.dpc-modelstatus{display:flex;align-items:center;gap:6px;min-width:0;max-width:100%;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}',
      '.dpc-modelstatus[data-unavailable="true"]{color:var(--dsw-alias-state-warn-primary,#b45309)}',
      '.dpc-modelbtn{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%;height:24px;padding:0 8px;border:0.5px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:999px;background:transparent;color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:11px;line-height:1;cursor:pointer;white-space:nowrap}',
      '.dpc-modelbtn[aria-expanded="true"]{border-color:var(--dsw-alias-state-business-primary,#4176e6)}',
      '.dpc-modelbtn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}',
      '.dpc-modelbtn:disabled{opacity:.55;cursor:default}',
      '.dpc-modelbtn-text{overflow:hidden;text-overflow:ellipsis}',
      '.dpc-headmodel{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:6px}',
      '.dpc-headmodel .dpc-title{flex:none}',
      '.dpc-btn-progress{font-variant-numeric:tabular-nums}',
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

    /** Character counts of added / removed text relative to the draft. */
    function diffSummary(before, after) {
      let added = 0, removed = 0;
      for (const op of diffTokens(before, after)) {
        const chars = Array.from(op.text).length;
        if (op.type === 'add') added += chars;
        else if (op.type === 'del') removed += chars;
      }
      return { added, removed };
    }

    // ------------------------------------------------------------- state
    /**
     * The button and the panel are separate slot entries. DSH remounts both
     * whenever the visible session changes, but the work is per session: one
     * optimizer run belongs to the session whose draft it was started from.
     * The store therefore keeps a record per session id and never walks away
     * from a request just because the user looked at another session.
     *
     * Lifecycle of one session's record:
     *   running -> done (results offered)
     *   done -> hidden (sent / panel closed) -> reopened -> done
     *   running -> cancelled (only an explicit «取消», the single abort path)
     *   removed when its session leaves DSH's list, or by the resting LRU cap.
     * A confirmed send or a plain close only HIDES the panel; an in-flight
     * request keeps running and finished candidates stay available behind
     * the toolbar's "优化结果" reopen link.
     */
    // NOTE: this IDLE is also what `recordFor(undefined)` returns for a
    // presentational slot without a current session. It is a frozen constant:
    // no run can ever start without a real sessionId (see startRun).
    const IDLE = Object.freeze({
      phase: 'idle',        // idle | running | done
      hidden: false,        // panel tucked away by send / close; results still kept
      sent: false,          // this run's draft was sent as a message
      closedBy: null,       // null | 'manual' | 'send' — how the panel was tucked away (for undo-close)
      handoff: false,       // panel reopened while its owner had already sent or was submitting
      startedAt: 0,         // wall-clock stamp of the run (ties a response to its run)
      finishedAt: 0,
      baseDraft: '',
      baseRev: 0,
      origin: null,         // { text, references, command? } snapshot the run was started from
      adopted: null,        // { before: DraftSnapshot, strategy, prevDraft, draftAtAdopt }
      selected: null,       // strategy id
      focused: null,        // strategy id the user explicitly looked at; auto-pick only until set
      strategies: [],       // [{ id, label, description }]
      candidates: {},       // id -> candidate | { pending: true }
      model: '',
      route: null,          // { provider, model, reasoningEffort?, fixed? } used for this run
      note: null,           // { tone: 'ok' | 'warn' | 'info', text }
      lang: 'zh',           // locale used for this run's notes (also for single retries)
      busy: false,
      streaming: false,     // host is sending candidates one by one (NDJSON)
      retrying: {},         // strategy id -> true while a single-version retry is in flight
      retried: {},          // strategy id -> true when a single-version retry produced its usable result
      retryControllers: {}, // strategy id -> AbortController of an in-flight single retry
      requestId: 0,
      controller: null,
    });

    /** What each candidate contributes to a run's settled state, derived purely from the record. */
    function settleOf(strategies, candidates) {
      const settled = strategies.map((item) => candidates[item.id]).filter((c) => c !== undefined && c.pending !== true);
      const oks = settled.filter((c) => c.ok === true);
      const firstOk = strategies.find((item) => candidates[item.id]?.ok === true)?.id
        ?? strategies.find((item) => candidates[item.id] !== undefined && candidates[item.id].pending !== true)?.id
        ?? strategies.find((item) => candidates[item.id] !== undefined)?.id
        ?? null;
      return { settled: settled.length, okCount: oks.length, firstOk };
    }
    /** How many resting (non-running) session records are kept; oldest go first. */
    const MAX_RESTING_RUNS = 8;
    // Runs are deliberately NOT torn down on unmount: DSH remounts the
    // composer slots on every session switch, and dropping the record there
    // would abort the request and lose the finished candidates. Records are
    // capped instead: running sessions are never evicted; resting ones are
    // dropped oldest-first once more than MAX_RESTING_RUNS exist, and a
    // session that leaves DSH's session list is dropped immediately.
    const store = { runs: new Map(), listeners: new Set(), toasts: new Map(), toastTimers: new Map() };

    // ------------------------------------------------- optimizer model config
    /**
     * Profile-level optimizer-model setting, mirrored from the Host (the single
     * source of truth, persisted in the profile's cordis.patch.yml):
     *   model: null            -> follow the DSH session's current model
     *   model: { provider, model } -> always optimize with this model
     * `catalog` mirrors DSH's own available-model catalog (ctx.remote.models.catalog),
     * the same provider-grouped list its composer model menu uses.
     */
    const modelConfig = { model: null, catalog: null, catalogStatus: 'idle', catalogError: null };
    /** Read-only snapshot handed to React; replaced only when something changed. */
    let modelSnapshot = Object.freeze({ model: null, catalog: null, catalogStatus: 'idle', catalogError: null });
    const modelListeners = new Set();
    function publishModel() {
      modelSnapshot = Object.freeze({
        model: modelConfig.model,
        catalog: modelConfig.catalog,
        catalogStatus: modelConfig.catalogStatus,
        catalogError: modelConfig.catalogError,
      });
      for (const listener of [...modelListeners]) {
        try { listener(); } catch { /* one broken subscriber must not stop the rest */ }
      }
    }
    /** Normalize a fixed optimizer model ({provider, model}) or null (follow session). */
    function normalizeFixedModel(value) {
      if (value === null || typeof value !== 'object') return null;
      if (typeof value.provider !== 'string' || value.provider === '') return null;
      if (typeof value.model !== 'string' || value.model === '') return null;
      return { provider: value.provider, model: value.model };
    }
    function useModelConfig() {
      const subscribe = React.useCallback((listener) => {
        modelListeners.add(listener);
        return () => { modelListeners.delete(listener); };
      }, []);
      const getSnapshot = React.useCallback(() => modelSnapshot, []);
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    }
    /** Walk the catalog groups; returns { group, entry } or null when the route is not listed. */
    function findCatalogModel(catalog, route) {
      if (route === null || catalog === null || !Array.isArray(catalog.groups)) return null;
      for (const group of catalog.groups) {
        if (group === null || typeof group !== 'object' || !Array.isArray(group.models)) continue;
        if (group.id !== route.provider) continue;
        for (const entry of group.models) {
          if (entry !== null && typeof entry === 'object' && entry.id === route.model) return { group, entry };
        }
      }
      return null;
    }
    /** Read the fixed-model catalog label, or the provider/model pair as-is when unavailable. */
    function fixedModelLabel(route, catalog) {
      const found = findCatalogModel(catalog, route);
      return found === null ? `${route.provider}/${route.model}` : found.entry.name;
    }
    /** Host route for the optimizer-model setting. */
    const MODEL_CONFIG_PATH = '/plugin/prompt-choices/model-config';
    async function requestModelConfig(method, body) {
      const init = { method, credentials: 'same-origin' };
      if (body !== undefined) {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(body);
      }
      let response;
      try { response = await fetch(MODEL_CONFIG_PATH, init); } catch {
        throw Object.assign(new Error('network'), { code: 'model-config-network' });
      }
      let data = null;
      try { data = await response.json(); } catch { data = null; }
      if (response.status === 401 || response.status === 403) throw Object.assign(new Error('rejected'), { code: 'model-config-untrusted' });
      if (data === null || typeof data !== 'object') throw Object.assign(new Error('invalid response'), { code: 'model-config-failed' });
      return data;
    }
    /**
     * Load the saved optimizer-model setting and DSH's available-model catalog
     * from the Host in one round trip. The catalog is the same provider-grouped
     * list the composer model menu uses; without a mounted catalog the picker
     * still offers "follow the current session".
     */
    async function loadModelConfig() {
      if (modelConfig.catalogStatus === 'loading') return;
      modelConfig.catalogStatus = 'loading';
      publishModel();
      try {
        const data = await requestModelConfig('GET');
        if (data.ok === true) {
          modelConfig.model = normalizeFixedModel(data.model);
          if (data.catalog !== undefined && data.catalog !== null && typeof data.catalog === 'object') {
            modelConfig.catalog = data.catalog;
            modelConfig.catalogStatus = 'ready';
            modelConfig.catalogError = null;
          } else {
            modelConfig.catalogStatus = 'unavailable';
            modelConfig.catalogError = null;
          }
        } else {
          modelConfig.catalogStatus = 'error';
          modelConfig.catalogError = data.error?.message ?? null;
        }
      } catch (error) {
        modelConfig.catalogStatus = 'error';
        modelConfig.catalogError = error?.message ?? null;
      }
      publishModel();
    }
    /** Save the optimizer-model choice in the Host's profile configuration. */
    async function saveModelConfig(route, locale, sessionId) {
      const t = (key, params) => translate(locale, key, params);
      try {
        const data = await requestModelConfig('PUT', { model: route });
        if (data.ok !== true) {
          const code = data.error?.code;
          showToast(sessionId, t(code === 'model-config-no-editor' ? 'model.no-editor' : 'model.save-failed'));
          return false;
        }
        modelConfig.model = normalizeFixedModel(data.model);
        publishModel();
        const label = modelConfig.model === null ? '' : fixedModelLabel(modelConfig.model, modelConfig.catalog);
        showToast(sessionId, modelConfig.model === null ? t('model.followed') : t('model.configured', { model: label }));
        return true;
      } catch {
        showToast(sessionId, t('model.save-failed'));
        return false;
      }
    }
    function isLiveRun(run) {
      return run.busy || run.controller !== null || run.streaming === true
        || Object.keys(run.retrying ?? {}).length > 0;
    }
    function notify() {
      for (const listener of [...store.listeners]) listener();
    }
    function pruneRestingRuns() {
      let resting = 0;
      for (const run of store.runs.values()) if (!isLiveRun(run)) resting += 1;
      if (resting <= MAX_RESTING_RUNS) return;
      for (const [id, run] of store.runs) {
        if (resting <= MAX_RESTING_RUNS) break;
        if (isLiveRun(run)) continue;
        store.runs.delete(id);
        resting -= 1;
      }
    }
    function recordFor(sessionId) {
      const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
      if (id === null) return IDLE;
      return store.runs.get(id) ?? IDLE;
    }
    function emit(sessionId, patch) {
      const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
      if (id === null) return;
      const next = { ...recordFor(id), ...patch };
      // Re-insert so Map order doubles as recency for the resting LRU cap.
      store.runs.delete(id);
      store.runs.set(id, next);
      pruneRestingRuns();
      notify();
    }
    /** Abort and forget one session's run/toast (session deleted, or LRU eviction). */
    function dropSession(sessionId) {
      const run = store.runs.get(sessionId);
      if (run !== undefined) {
        if (run.controller !== null) {
          try { run.controller.abort(); } catch { /* ignore */ }
        }
        for (const retry of Object.values(run.retryControllers ?? {})) {
          try { retry.abort(); } catch { /* ignore */ }
        }
        store.runs.delete(sessionId);
      }
      const toast = store.toasts.get(sessionId);
      if (toast !== undefined) {
        const timer = store.toastTimers.get(sessionId);
        if (timer !== undefined) window.clearTimeout(timer);
        store.toastTimers.delete(sessionId);
        store.toasts.delete(sessionId);
      }
      if (run !== undefined || toast !== undefined) notify();
    }
    /**
     * Reconcile stored runs with DSH's authoritative session list. Nothing is
     * dropped until the list reports `phase: 'ready'`; then a run whose
     * session id is no longer a member belongs to a deleted session and is
     * aborted and forgotten (toasts included).
     */
    function pruneSessions(list) {
      if (list === null || typeof list !== 'object' || list.phase !== 'ready' || !Array.isArray(list.ids)) return;
      // byId also lists retained subagent fallbacks outside the host list;
      // a deleted session disappears from both, so only those are dropped.
      const alive = new Set(list.ids);
      if (list.byId !== null && typeof list.byId === 'object') {
        for (const id of Object.keys(list.byId)) alive.add(id);
      }
      for (const id of [...store.runs.keys()]) {
        if (!alive.has(id)) dropSession(id);
      }
      for (const id of [...store.toasts.keys()]) {
        if (!alive.has(id)) dropSession(id);
      }
    }
    function toastOf(sessionId) {
      const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
      return id === null ? null : (store.toasts.get(id)?.text ?? null);
    }
    /**
     * Full toast entry: { text, action, onAction } where `action` is the label
     * of an undo/reopen button (null for a plain hint). Returns the STORE's own
     * frozen entry object — never a fresh copy — because `useToast` hands it to
     * React.useSyncExternalStore, which requires getSnapshot() to return the
     * same reference until the store actually changes. A new object per call
     * makes React re-render forever and finally throw ("Maximum update depth
     * exceeded"), which unmounts the whole toolbar entry (the Optimize button
     * vanishes until the session is re-opened).
     */
    function toastEntryOf(sessionId) {
      const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
      if (id === null) return null;
      const entry = store.toasts.get(id);
      return entry === undefined ? null : entry;
    }
    /** Run a toast's action button, then dismiss the toast. */
    function runToastAction(sessionId) {
      const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
      if (id === null) return;
      const entry = store.toasts.get(id);
      if (entry === undefined) return;
      const action = entry.onAction;
      clearToast(id);
      if (typeof action === 'function') {
        try { action(); } catch (error) { console.error('[prompt-choices] toast action failed:', error); }
      }
    }
    function clearToast(sessionId) {
      const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
      if (id === null) return;
      const toast = store.toasts.get(id);
      if (toast === undefined) return;
      const timer = store.toastTimers.get(id);
      if (timer !== undefined) window.clearTimeout(timer);
      store.toastTimers.delete(id);
      store.toasts.delete(id);
      notify();
    }
    function showToast(sessionId, text, options = {}) {
      const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
      if (id === null) return;
      const previousTimer = store.toastTimers.get(id);
      if (previousTimer !== undefined) window.clearTimeout(previousTimer);
      store.toastTimers.delete(id);
      // An actionable toast ("Reopen" / "Undo") stays a little longer so the
      // button can actually be reached; plain hints keep the short lifetime.
      const lifetime = typeof options.action === 'string' && options.action !== '' ? 6000 : 3200;
      // One immutable snapshot object per toast: its identity is what tells
      // React whether anything changed. Mutable bookkeeping (timer) lives beside it.
      const entry = Object.freeze({
        text,
        action: typeof options.action === 'string' && options.action !== '' ? options.action : null,
        onAction: typeof options.onAction === 'function' ? options.onAction : null,
      });
      const timer = window.setTimeout(() => {
        if (store.toasts.get(id) === entry) {
          store.toasts.delete(id);
          notify();
        }
      }, lifetime);
      store.toasts.set(id, entry);
      store.toastTimers.set(id, timer);
      notify();
    }
    function useRun(sessionId) {
      const subscribe = React.useCallback((listener) => {
        store.listeners.add(listener);
        return () => { store.listeners.delete(listener); };
      }, []);
      const getSnapshot = React.useCallback(() => recordFor(sessionId), [sessionId]);
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    }
    function useToast(sessionId) {
      const subscribe = React.useCallback((listener) => {
        store.listeners.add(listener);
        return () => { store.listeners.delete(listener); };
      }, []);
      const getSnapshot = React.useCallback(() => toastEntryOf(sessionId), [sessionId]);
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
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
    /**
     * Name of the Alt modifier as printed on this platform's keyboard:
     * "Option" on macOS, "Alt" on Windows/Linux. Only the hint text differs —
     * the handler checks `event.altKey`, which is the same flag for both keys.
     * Pure and defensive: an absent/odd navigator simply falls back to "Alt".
     * @param {string} [userAgent] injectable for tests
     */
    function modifierLabel(userAgent) {
      let platform = '';
      try {
        const nav = typeof navigator !== 'undefined' ? navigator : undefined;
        const ua = typeof userAgent === 'string' ? userAgent
          : (typeof nav?.userAgent === 'string' ? nav.userAgent
            : (typeof nav?.platform === 'string' ? nav.platform : ''));
        platform = `${ua} ${typeof nav?.platform === 'string' ? nav.platform : ''}`;
      } catch { platform = ''; }
      return /Mac|iPhone|iPad|iPod/i.test(platform) ? 'Option' : 'Alt';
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
    function writeDraft(inputActions, text, snapshot, commandToken) {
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
      // `snapshot.command` may be a full claim object (input state) or a bare
      // { token } (undo copy). setDraft only accepts { token }, so normalize.
      const raw = snapshot?.command ?? (typeof commandToken === 'string' && commandToken !== '' ? { token: commandToken } : undefined);
      const command = raw === undefined ? undefined : { token: typeof raw === 'string' ? raw : raw.token };
      if (kept.length === 0 && command === undefined) {
        inputActions.setDraft(text);
        return { kept: 0, dropped };
      }
      try {
        const next = { text, references: kept, ...(command ? { command } : {}) };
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
    /**
     * POST the optimize request. When the host answers progressively (NDJSON
     * over a streamed body), each `candidate` event is reported to
     * `onCandidate` as soon as its strategy settles, and the final `done`
     * event resolves the call with the complete result. A plain JSON response
     * (older host, tests) still works unchanged.
     */
    async function requestVersions(payload, signal, onCandidate) {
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
      const contentType = typeof response.headers?.get === 'function' ? (response.headers.get('content-type') ?? '') : '';
      const reader = response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null;
      const done = (body) => {
        if (body === undefined || body === null || typeof body !== 'object') {
          throw Object.assign(new Error(`http ${response.status}`), { code: response.status === 504 ? 'timeout' : 'model-failed' });
        }
        if (body.ok !== true) {
          const err = body.error || {};
          throw Object.assign(new Error(err.message || 'failed'), { code: err.code || 'model-failed', status: response.status });
        }
        return body;
      };
      // Progressive mode only when the host says it is sending NDJSON. Plain
      // JSON responses also expose a ReadableStream in a real browser, so the
      // content type — not the presence of a body reader — decides.
      if (reader !== null && /application\/x-ndjson/i.test(contentType)) {
        const decoder = new TextDecoder();
        let buffer = '';
        let final = null;
        let raw = '';
        let broken = null;
        const handleEvent = (event) => {
          if (event === null || typeof event !== 'object') return;
          if (event.type === 'candidate' && event.candidate !== null && typeof event.candidate === 'object') {
            if (typeof onCandidate === 'function') {
              try { onCandidate(event.candidate, event.model); } catch { /* observer must not break the stream */ }
            }
          } else if (event.type === 'done') {
            final = event;
          } else if (event.type === 'error') {
            throw Object.assign(new Error(event.message || 'failed'), { code: event.code || 'model-failed' });
          }
        };
        const handleLine = (line) => {
          const trimmed = line.trim();
          if (trimmed === '') return;
          let event;
          try { event = JSON.parse(trimmed); } catch { return; }
          try { handleEvent(event); } catch (error) { if (broken === null) broken = error; }
        };
        try {
          for (;;) {
            const { value, done: finished } = await reader.read();
            if (finished) break;
            const text = typeof value === 'string' ? value : decoder.decode(value, { stream: true });
            buffer += text;
            let at;
            while ((at = buffer.indexOf('\n')) >= 0) {
              raw += buffer.slice(0, at) + '\n';
              handleLine(buffer.slice(0, at));
              buffer = buffer.slice(at + 1);
              if (broken !== null) break;
            }
            // A server-sent `error` event ends this response now: do not wait for more bytes.
            if (broken !== null) break;
          }
          if (broken === null && buffer.trim() !== '') { raw += buffer; handleLine(buffer); }
          if (broken !== null) throw broken;
        } catch (error) {
          if (error?.name === 'AbortError' || signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
          if (typeof error?.code === 'string') throw error;
          throw Object.assign(new Error('network'), { code: 'network' });
        }
        if (broken !== null && final === null) throw broken;
        if (final !== null) return done(final);
        // No NDJSON `done` event was seen. Some proxies strip the streaming
        // content type; if the whole body is one plain JSON result, accept it.
        let whole;
        try { whole = JSON.parse(raw.trim()); } catch { whole = undefined; }
        if (whole !== undefined && whole !== null && typeof whole === 'object' && !whole.type && (whole.ok !== undefined || Array.isArray(whole.candidates))) {
          return done(whole);
        }
        throw Object.assign(new Error('failed'), { code: 'model-failed' });
      }
      // Plain JSON response (host without progressive mode, or a pre-stream host).
      // If a proxy stripped the content type from an NDJSON response, the
      // whole-body JSON parse fails; fall back to line-by-line events then.
      let rawText = null;
      if (reader !== null) {
        try {
          rawText = await readAllText(reader, signal);
        } catch (error) {
          if (error?.name === 'AbortError' || signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
          throw Object.assign(new Error('network'), { code: 'network' });
        }
      } else if (typeof response.text === 'function') {
        try { rawText = await response.text(); } catch { rawText = null; }
      }
      let body;
      if (rawText !== null) {
        try { body = JSON.parse(rawText); } catch { body = undefined; }
      } else {
        // Minimal Response stand-ins without a body reader/text (older fakes):
        // use the parsed JSON directly.
        try { body = await response.json(); } catch { body = undefined; }
        if (body === undefined || body === null || typeof body !== 'object') return done(undefined);
        return done(body);
      }
      if (body === undefined || body === null || typeof body !== 'object') {
        // Not a single JSON document: maybe newline-delimited events without the header.
        let final = null;
        let sawEvent = false;
        for (const line of String(rawText).split('\n')) {
          const trimmed = line.trim();
          if (trimmed === '') continue;
          let event;
          try { event = JSON.parse(trimmed); } catch { continue; }
          if (event === null || typeof event !== 'object' || typeof event.type !== 'string') continue;
          sawEvent = true;
          if (event.type === 'candidate' && event.candidate !== null && typeof event.candidate === 'object') {
            if (typeof onCandidate === 'function') {
              try { onCandidate(event.candidate, event.model); } catch { /* observer must not break the response */ }
            }
          } else if (event.type === 'done') final = event;
          else if (event.type === 'error') throw Object.assign(new Error(event.message || 'failed'), { code: event.code || 'model-failed' });
        }
        if (final !== null) return done(final);
        if (sawEvent) throw Object.assign(new Error('failed'), { code: 'model-failed' });
        return done(undefined);
      }
      return done(body);
    }
    /** Read a plain-text/JSON response body to completion (browser streams, or test fakes). */
    async function readAllText(reader, signal) {
      const decoder = new TextDecoder();
      let text = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError', code: 'aborted' });
        text += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
      }
      return text;
    }
    function issueKeyFor(code) {
      // The host uses a few wire codes that differ from the UI keys.
      const alias = code === 'model-timeout' ? 'timeout' : code;
      const known = ['model-failed', 'rate-limited', 'model-not-authorized', 'quota-exhausted', 'context-too-long',
        'model-unavailable', 'no-adapter', 'timeout', 'network', 'untrusted', 'draft-too-long', 'payload-too-large',
        'optimizer-model-unavailable'];
      if (alias === 'payload-too-large') return 'issue.draft-too-long';
      return known.includes(alias) ? `issue.${alias}` : 'issue.model-failed';
    }
    function failureMessage(t, code, detail) {
      const base = t(issueKeyFor(code));
      return code === 'model-failed' && typeof detail === 'string' && detail !== '' && detail !== 'failed' && detail !== 'model-failed'
        ? `${base}（${detail}）`
        : base;
    }

    /**
     * One optimization run for the captured draft, owned by the session it
     * was started from. `requestId` is checked against that session's own
     * record, so a late response after an explicit cancel or a newer run in
     * the SAME session is a no-op, while a response arriving after the user
     * merely visited another session still lands in its record and is there
     * when they come back.
     */
    async function startRun({ draft, rev, model, locale, strategies, sessionId, origin }) {
      // Hard rule: a run is owned by one real session. Without a session id
      // there is nowhere to keep its result, so refuse instead of sharing IDLE.
      if (typeof sessionId !== 'string' || sessionId === '') return;
      const controller = new AbortController();
      const requestId = recordFor(sessionId).requestId + 1;
      const startedAt = Date.now();
      const lang = isEnglish(locale) ? 'en' : 'zh';
      const t = (key, params) => translate(locale, key, params);
      // The profile's fixed optimizer model wins over the session's model when
      // one is configured; otherwise `model` (the DSH session selection resolved
      // by the caller, and finally by the Host) is used unchanged.
      const fixed = modelConfig.model;
      const effective = fixed !== null ? { ...fixed } : model;
      const fixedLabel = fixed === null ? '' : fixedModelLabel(fixed, modelConfig.catalog);
      const runRoute = effective ? { ...effective, ...(fixed !== null ? { fixed: fixedLabel || `${fixed.provider}/${fixed.model}` } : {}) } : null;
      emit(sessionId, {
        requestId, phase: 'running', busy: true, controller,
        hidden: false, sent: false, closedBy: null, handoff: false, startedAt, finishedAt: 0,
        baseDraft: draft, baseRev: rev, origin: origin ?? null, adopted: null,
        selected: strategies[0]?.id ?? null, focused: null, note: null,
        strategies, candidates: Object.fromEntries(strategies.map((item) => [item.id, { pending: true }])),
        model: fixed !== null ? fixedLabel || `${fixed.provider}/${fixed.model}` : model ? `${model.provider}/${model.model}` : '',
        route: runRoute,
        lang, streaming: false, retrying: {}, retried: {}, retryControllers: {},
      });
      try {
        const body = await requestVersions({
          action: 'optimize',
          draft,
          locale: lang,
          strategies: strategies.map((item) => item.id),
          stream: true,
          ...(effective ? { model: effective } : {}),
          ...(fixed !== null ? { optimizerModel: fixed } : {}),
          ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId, withContext: true } : {}),
        }, controller.signal, (candidate, eventModel) => {
          // Progressive mode: one strategy just settled. Show it immediately
          // while the remaining strategies are still generating.
          const now = recordFor(sessionId);
          if (now.requestId !== requestId || now.startedAt !== startedAt) return;
          if (typeof candidate.id !== 'string' || now.candidates[candidate.id] === undefined) return;
          // Ignore duplicates / late events for a strategy that already settled.
          const existing = now.candidates[candidate.id];
          if (existing !== undefined && existing.pending !== true && existing !== candidate) return;
          const nextCandidates = { ...now.candidates, [candidate.id]: candidate };
          const settle = settleOf(now.strategies, nextCandidates);
          const patch = {
            candidates: nextCandidates,
            streaming: true,
            model: typeof eventModel === 'string' && eventModel !== '' ? eventModel : now.model,
          };
          // Progressive display: when the user has not explicitly chosen a
          // version yet, show the first usable result as soon as it arrives;
          // never override an explicit choice. A failed arrival replaces an
          // unchanged placeholder only while there is no usable version yet.
          if (now.focused === null && candidate.ok === true && now.candidates[now.selected]?.ok !== true) {
            patch.selected = candidate.id;
          } else if (now.selected === null) {
            patch.selected = candidate.id;
          }
          emit(sessionId, patch);
        });
        {
          const now = recordFor(sessionId);
          // Belt-and-braces besides requestId: a reply belongs to this run
          // only if the record still carries the same startedAt stamp.
          if (now.requestId !== requestId || now.startedAt !== startedAt) return;
        }
        const current = recordFor(sessionId);
        const nextCandidates = {};
        for (const candidate of Array.isArray(body.candidates) ? body.candidates : []) {
          nextCandidates[candidate.id] = candidate;
        }
        // Keep candidates a progressive event already delivered if the final
        // batch omitted one, and keep a single-version retry's usable result
        // if the original batch still carries that strategy's old failure.
        for (const strategy of strategies) {
          const delivered = current.candidates[strategy.id];
          if (delivered === undefined) continue;
          if (nextCandidates[strategy.id] === undefined) nextCandidates[strategy.id] = delivered;
          else if (current.retried[strategy.id] === true && delivered.ok === true && nextCandidates[strategy.id]?.ok !== true) {
            nextCandidates[strategy.id] = delivered;
          }
        }
        // The run is still wanted even if the user sent something or closed the
        // panel while it was in flight: keep its results and leave the panel's
        // visibility exactly as the user left it (hidden stays hidden).
        const settle = settleOf(strategies, nextCandidates);
        // Preserve an explicit pick if it is still valid, then a currently
        // usable automatic pick, otherwise fall back to the first usable one.
        const keepSelected = current.focused !== null && nextCandidates[current.focused] !== undefined
          ? current.focused
          : current.selected !== null && nextCandidates[current.selected]?.ok === true
            ? current.selected : settle.firstOk;
        // A single-version retry may still be in flight when the original
        // batch settles: keep it tracked so the run stays live until it ends.
        const leftRetrying = current.retrying ?? {};
        const leftControllers = current.retryControllers ?? {};
        const stillRetrying = Object.keys(leftControllers).length > 0;
        emit(sessionId, {
          requestId, phase: stillRetrying ? 'running' : 'done', busy: stillRetrying, controller: null,
          finishedAt: stillRetrying ? 0 : Date.now(), streaming: false,
          retrying: stillRetrying ? leftRetrying : {}, retryControllers: stillRetrying ? leftControllers : {},
          candidates: nextCandidates, selected: keepSelected,
          model: fixed !== null ? (fixedLabel || `${fixed.provider}/${fixed.model}`) : typeof body.model === 'string' ? body.model : current.model,
          // A partial or total failure is reported in `note`; each failed
          // version additionally offers its own single-version retry.
          note: settle.okCount === strategies.length ? null
            : settle.okCount === 0 ? { tone: 'warn', text: t('panel.all-failed') }
              : { tone: 'warn', text: t('panel.partial', { ok: settle.okCount, bad: strategies.length - settle.okCount }) },
        });
      } catch (error) {
        const now = recordFor(sessionId);
        if (now.requestId !== requestId || now.startedAt !== startedAt) return;
        if (controller.signal.aborted) return; // user cancelled or the session was dropped; cancelRun settled it
        const code = error?.code || 'model-failed';
        // If progressive events already produced usable candidates, keep them
        // and report the failure as a partial problem instead of wiping them.
        const partial = now.candidates;
        const usable = Object.values(partial).filter((c) => c !== undefined && c.pending !== true && c.ok === true);
        // Strategies that had not settled when the stream broke become
        // retryable failures instead of staying "generating" forever.
        const brokenCandidates = { ...partial };
        let failedStrategies = 0;
        for (const item of strategies) {
          const current = partial[item.id];
          if (current === undefined || current.pending === true) {
            failedStrategies += 1;
            brokenCandidates[item.id] = {
              id: item.id, label: item.label, description: item.description, prompt: '', ok: false,
              issues: [{ code, severity: 'error', message: error?.message }],
            };
          }
        }
        if (usable.length > 0) {
          const leftControllers = now.retryControllers ?? {};
          const stillRetrying = Object.keys(leftControllers).length > 0;
          emit(sessionId, {
            requestId, phase: stillRetrying ? 'running' : 'done', busy: stillRetrying, controller: null,
            finishedAt: stillRetrying ? 0 : Date.now(), streaming: false,
            retrying: stillRetrying ? (now.retrying ?? {}) : {}, retryControllers: stillRetrying ? leftControllers : {},
            candidates: brokenCandidates, selected: now.selected ?? settleOf(strategies, brokenCandidates).firstOk,
            note: { tone: 'warn', text: `${failureMessage(t, code, error?.message)} ${t('panel.partial-stream', { ok: usable.length, bad: failedStrategies })}` },
          });
          return;
        }
        emit(sessionId, {
          requestId, phase: 'done', busy: false, controller: null, finishedAt: Date.now(), streaming: false, retrying: {}, retryControllers: {}, candidates: {}, selected: null,
          note: { tone: 'warn', text: failureMessage(t, code, error?.message) },
        });
      }
    }

    /**
     * Retry ONE failed strategy without touching the other candidates or the
     * rest of the record. Used by the "retry this version" action shown on a
     * failed tab/candidate; the request carries the same draft, strategy and
     * route the run used, and only that strategy id.
     */
    async function retryCandidate(sessionId, strategyId) {
      const snap = recordFor(sessionId);
      if (typeof sessionId !== 'string' || sessionId === '') return;
      if (snap.phase !== 'done' && snap.phase !== 'running') return;
      if (snap.retrying[strategyId] === true) return;
      const strategy = snap.strategies.find((item) => item.id === strategyId);
      if (strategy === undefined) return;
      const existing = snap.candidates[strategyId];
      if (existing !== undefined && existing.pending !== true && existing.ok === true) return; // already usable
      const controller = new AbortController();
      const requestId = snap.requestId;
      const startedAt = snap.startedAt;
      const lang = snap.lang === 'en' ? 'en' : 'zh';
      const t = (key, params) => translate(lang, key, params);
      emit(sessionId, {
        phase: 'running', busy: true,
        retrying: { ...snap.retrying, [strategyId]: true },
        retryControllers: { ...(snap.retryControllers ?? {}), [strategyId]: controller },
        candidates: { ...snap.candidates, [strategyId]: { pending: true } },
      });
      try {
        const body = await requestVersions({
          action: 'optimize',
          draft: snap.baseDraft,
          locale: lang,
          strategies: [strategyId],
          ...(snap.route ? { model: { provider: snap.route.provider, model: snap.route.model }, optimizerModel: { provider: snap.route.provider, model: snap.route.model } } : {}),
          ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId, withContext: true } : {}),
        }, controller.signal);
        const now = recordFor(sessionId);
        if (now.requestId !== requestId || now.startedAt !== startedAt) return;
        const fresh = Array.isArray(body.candidates)
          ? body.candidates.find((c) => c !== null && typeof c === 'object' && c.id === strategyId)
          : undefined;
        if (fresh === undefined) throw Object.assign(new Error('failed'), { code: 'model-failed' });
        const nextCandidates = { ...now.candidates, [strategyId]: fresh };
        const nextRetrying = { ...now.retrying };
        delete nextRetrying[strategyId];
        const nextControllers = { ...(now.retryControllers ?? {}) };
        delete nextControllers[strategyId];
        // `busy` was set by this retry itself: the original run is still live
        // only while its own controller exists or it is streaming.
        const live = now.controller !== null || now.streaming === true || Object.keys(nextRetrying).length > 0;
        const settle = settleOf(now.strategies, nextCandidates);
        // A newly usable version becomes the preview if the user has not made
        // an explicit choice yet, or their chosen version is still unusable.
        const chosen = now.selected;
        const chosenUsable = chosen !== null && nextCandidates[chosen]?.ok === true;
        // Preview switches to the retried version only when the user has not
        // explicitly picked one and nothing usable is selected yet.
        const selected = fresh.ok === true && now.focused === null && !chosenUsable ? strategyId : chosen;
        emit(sessionId, {
          requestId, candidates: nextCandidates, selected, retrying: nextRetrying, retryControllers: nextControllers,
          retried: fresh.ok === true ? { ...(now.retried ?? {}), [strategyId]: true } : (now.retried ?? {}),
          phase: live ? 'running' : 'done',
          busy: live, controller: live ? now.controller : null,
          ...(live ? {} : { finishedAt: Date.now() }),
          note: settle.okCount === now.strategies.length ? null
            : settle.okCount === 0 ? { tone: 'warn', text: t('panel.all-failed') }
              : { tone: 'warn', text: t('panel.partial', { ok: settle.okCount, bad: now.strategies.length - settle.okCount }) },
        });
      } catch (error) {
        const now = recordFor(sessionId);
        if (now.requestId !== requestId || now.startedAt !== startedAt) return;
        if (controller.signal.aborted) return; // explicit cancel already reset the record
        const nextRetrying = { ...now.retrying };
        delete nextRetrying[strategyId];
        const nextControllers = { ...(now.retryControllers ?? {}) };
        delete nextControllers[strategyId];
        const code = error?.code || 'model-failed';
        const failed = {
          id: strategyId,
          label: strategy.label,
          description: strategy.description,
          prompt: '',
          ok: false,
          issues: [{ code, severity: 'error', message: error?.message }],
        };
        const nextCandidates = { ...now.candidates, [strategyId]: failed };
        const live = now.controller !== null || now.streaming === true || Object.keys(nextRetrying).length > 0;
        emit(sessionId, {
          requestId, candidates: nextCandidates, retrying: nextRetrying, retryControllers: nextControllers,
          phase: live ? 'running' : 'done',
          note: { tone: 'warn', text: `${t('panel.retry-one-failed')} ${failureMessage(t, code, error?.message)}` },
        });
      }
    }

    /** Explicit «取消» for ONE session: the only path that aborts a generation. */
    function cancelRun(sessionId, locale) {
      const snap = recordFor(sessionId);
      if (snap.phase !== 'running' || snap.busy !== true) return;
      if (snap.controller !== null) {
        try { snap.controller.abort(); } catch { /* ignore */ }
      }
      for (const retry of Object.values(snap.retryControllers ?? {})) {
        try { retry.abort(); } catch { /* ignore */ }
      }
      // An explicit cancel abandons this run: back to idle (nothing to
      // reopen, nothing kept). The bumped requestId makes the aborted fetch's
      // late settlement a no-op.
      emit(sessionId, { ...IDLE, requestId: snap.requestId + 1 });
      if (typeof locale === 'string') showToast(sessionId, translate(locale, 'panel.cancelled', undefined));
    }

    /**
     * Close/tuck away the panel for ONE session WITHOUT aborting anything and
     * WITHOUT discarding results. A finished run stays reopenable from the
     * toolbar; a running one keeps generating in the background and will be
     * waiting when the panel is reopened. `sent` marks the confirmed-send
     * path so closing does not look like a manual cancel.
     */
    function closeRun(sessionId, options = {}) {
      const snap = recordFor(sessionId);
      if (snap.phase !== 'running' && snap.phase !== 'done') return;
      if (snap.hidden === true) return;
      // Remember HOW the panel was closed so the toast can act as a genuine
      // undo: manual tuck-away (X / Esc / toolbar toggle) vs. auto-close after
      // a confirmed send. `sent` keeps its original meaning for the composer.
      emit(sessionId, { hidden: true, sent: options.sent === true, closedBy: options.sent === true ? 'send' : 'manual' });
      if (typeof options.locale === 'string') {
        const t = (key) => translate(options.locale, key, undefined);
        showToast(sessionId, t(snap.phase === 'running' ? 'panel.closed-running' : 'panel.closed-results'), {
          action: t('toast.undo-close'),
          onAction: () => undoClose(sessionId),
        });
      }
    }

    /** Bring a tucked-away run's panel back into view (toolbar reopen link). */
    function reopenRun(sessionId) {
      const snap = recordFor(sessionId);
      if ((snap.phase !== 'done' && snap.phase !== 'running') || snap.hidden !== true) return;
      // `sent` is deliberately kept: a reopened panel still knows the empty
      // composer is the result of a successful send, not a lost draft.
      emit(sessionId, { hidden: false, closedBy: null });
    }

    /**
     * UNDO of a tuck-away: reopen the same panel exactly as it was closed
     * (manual close or auto-close after send), without aborting, re-requesting
     * or touching the composer. If the run was explicitly cancelled there is
     * nothing to undo (the record is idle), so this is a no-op.
     */
    function undoClose(sessionId) {
      const snap = recordFor(sessionId);
      if ((snap.phase !== 'done' && snap.phase !== 'running') || snap.hidden !== true) return;
      reopenRun(sessionId);
    }

    /** DSH's submit phases: the editor is frozen while a message/command is being sent. */
    function isSubmitPhase(phase) {
      return phase === 'adjudicating' || phase === 'submitting' || phase === 'sending';
    }

    /**
     * Follow DSH's submit phases for the displayed session and report only a
     * CONFIRMED successful send. DSH freezes the composer through `sending`
     * (or adjudicating -> submitting for slash commands), and on success it
     * commits the draft: the editor clears what was sent, and a tail typed
     * during flight is kept (the draft still differs from the sent snapshot);
     * slash commands clear the command line (an argument tail survives).
     * A refused or failed submit also returns to `plain`, but the draft is
     * retained unchanged. Merely clearing the composer by hand never passes
     * through a frozen phase, so it is not mistaken for a send. An empty sent
     * draft (attachment-only send) is covered by accepted-submission echoes
     * on the optional session snapshot (see below).
     */
    function createSubmitWatch() {
      let lastPhase = 'plain';
      let frozenDraft = null;
      /** The draft captured when the panel was mounted while a send/command was already in flight. */
      let mountedDraft = null;
      let mountedDuringSubmit = false;
      /** Request ids of accepted echoes already accounted for (baseline or reported). */
      let seenEchoes = new Set();
      let echoBaseline = false;
      /**
       * @param {string} phase DSH submit phase
       * @param {string} draft composer text
       * @param {{pendingSubmissions?: Array<{requestId?: string, text?: string, attachments?: unknown[]}>}|undefined} [session]
       *   optional DSH SessionSnapshot; its accepted-submission echoes catch
       *   sends the local phase edges miss (attachment-only sends, a commit
       *   that races the phase observation).
       */
      const observe = function observe(phase, draft, session) {
        const text = typeof draft === 'string' ? draft : '';
        let accepted = false;
        // (a) local submit-phase watch: frozen -> plain with committed draft.
        if (isSubmitPhase(phase)) {
          // Entering a frozen phase: remember the draft being sent. A watch
          // that mounted while already frozen has its baseline from begin().
          if (!isSubmitPhase(lastPhase)) frozenDraft = text;
        } else {
          const wasFrozen = isSubmitPhase(lastPhase);
          if (wasFrozen && frozenDraft !== null) {
            const sent = frozenDraft;
            frozenDraft = null;
            if (sent !== '' && text !== sent) accepted = true;
          }
        }
        lastPhase = phase;
        // (b) authoritative echoes: a NEW accepted submission is proof the host
        // took a prompt from this session. It counts once the composer no
        // longer holds that exact text (commit applied or already empty).
        const pending = session !== null && typeof session === 'object' && Array.isArray(session.pendingSubmissions)
          ? session.pendingSubmissions : undefined;
        if (pending !== undefined) {
          if (!echoBaseline) {
            for (const echo of pending) {
              if (echo && typeof echo === 'object' && typeof echo.requestId === 'string') seenEchoes.add(echo.requestId);
            }
            echoBaseline = true;
          } else {
            for (const echo of pending) {
              if (echo === null || typeof echo !== 'object') continue;
              const id = typeof echo.requestId === 'string' ? echo.requestId : undefined;
              if (id !== undefined && seenEchoes.has(id)) continue;
              const echoText = typeof echo.text === 'string' ? echo.text : '';
              // While a message is still waiting in the composer (draft === sent text)
              // the commit has not happened yet; leave the echo unseen so the next
              // observation (after the commit clears the draft) reports it.
              if (echoText !== '' && text === echoText) continue;
              if (id !== undefined) seenEchoes.add(id);
              accepted = true;
            }
          }
        }
        if (!accepted) return false;
        // Report once per transition: reset frozen state so a second poll of
        // the same acceptance is not reported again.
        frozenDraft = null;
        return true;
      };
      return {
        sessionId: null,
        observe,
        /** Start from a baseline for one session's panel; existing echoes are not sends. */
        begin(sessionId, phase, session, draft) {
          this.sessionId = sessionId;
          lastPhase = typeof phase === 'string' ? phase : 'plain';
          mountedDuringSubmit = false;
          mountedDraft = typeof draft === 'string' ? draft : null;
          // Mounting while the composer is ALREADY frozen (the user hit send
          // first, then the panel mounted) captures that frozen draft now: the
          // first later observation is the commit returning to plain.
          frozenDraft = isSubmitPhase(lastPhase) ? mountedDraft : null;
          echoBaseline = false;
          seenEchoes = new Set();
          if (session !== null && typeof session === 'object' && Array.isArray(session.pendingSubmissions)) {
            for (const echo of session.pendingSubmissions) {
              if (echo && typeof echo === 'object' && typeof echo.requestId === 'string') seenEchoes.add(echo.requestId);
            }
            echoBaseline = true;
          }
        },
      };
    }

    /**
     * A confirmed send ends this session's optimization UI: tuck the panel
     * away (reopenable). An in-flight generation is NOT aborted — it finishes
     * in the background and its result is kept; when it completes while the
     * panel is hidden the result simply never auto-opens, the toolbar's
     * reopen link is the way back in.
     */
    function finishOnSend(sessionId, locale) {
      const snap = recordFor(sessionId);
      if (snap.phase !== 'running' && snap.phase !== 'done') return;
      if (snap.hidden === true) return; // nothing was on screen
      emit(sessionId, { hidden: true, sent: true, closedBy: 'send' });
      if (typeof locale === 'string') {
        const t = (key) => translate(locale, key, undefined);
        // The toast's action is a real undo of that auto-close: it reopens the
        // same results without aborting, re-sending or re-requesting anything.
        showToast(sessionId, t('panel.sent-closed'), {
          action: t('toast.undo-close'),
          onAction: () => undoClose(sessionId),
        });
      }
    }

    // ----------------------------------------------------------------- button
    // Stable fallback so the session-list hook can be called unconditionally
    // (DSH supplies it as a standard prop; bare test harnesses may omit it).
    function useNoSessions() { return undefined; }

    /**
     * THE optimizer-model picker: a menuitemradio list grouped by provider,
     * shared by the toolbar menu (next to the Optimize button) and the panel
     * header. The first entry always follows the DSH session's current model.
     * It never touches the DSH session's own model: only this plugin's config.
     */
    function OptimizerModelMenu(props) {
      const { t, menuId, labelId, model, catalog, status, currentModel, onPick, onClose } = props;
      const menuRef = React.useRef(null);
      // Expose the DOM node to the owning widget (never read another
      // component's ref): containment checks must look at a real node.
      const setMenuNode = (node) => {
        menuRef.current = node;
        if (typeof props.menuRef === 'function') props.menuRef(node);
      };
      const firstRef = React.useRef(null);
      React.useEffect(() => { firstRef.current?.focus?.(); }, []);
      const groups = catalog !== null && Array.isArray(catalog.groups) ? catalog.groups : [];
      const failures = catalog !== null && Array.isArray(catalog.failures) ? catalog.failures : [];
      const providerName = (id) => {
        for (const group of groups) if (group && group.id === id) return typeof group.name === 'string' && group.name !== '' ? group.name : id;
        return id;
      };
      // Menu sections: the follow entry first, then one group per provider
      // from DSH's own catalog; a configured model that left the catalog
      // stays visible (checked, disabled) so the user can see what is set.
      const sections = [];
      const sectionByProvider = new Map();
      const listed = new Set();
      for (const group of groups) {
        if (group === null || typeof group !== 'object' || typeof group.id !== 'string' || !Array.isArray(group.models)) continue;
        const section = { id: group.id, name: typeof group.name === 'string' && group.name !== '' ? group.name : group.id, rows: [] };
        sections.push(section);
        sectionByProvider.set(group.id, section);
        for (const entry of group.models) {
          if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || entry.id === '') continue;
          listed.add(`${group.id}\u0000${entry.id}`);
          const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.id;
          section.rows.push({
            key: `${group.id}\u0000${entry.id}`,
            checked: model !== null && model.provider === group.id && model.model === entry.id,
            label: name,
            secondary: name === entry.id ? '' : entry.id,
            disabled: false,
            badge: '',
            onClick: () => onPick({ provider: group.id, model: entry.id }),
          });
        }
      }
      const missing = model !== null && !listed.has(`${model.provider}\u0000${model.model}`)
        ? { key: `missing\u0000${model.provider}\u0000${model.model}`, checked: true, label: `${model.provider}/${model.model}`, secondary: '', disabled: true, badge: t('model.unavailable-badge'), onClick: () => {} }
        : null;
      const onKeyDown = (event) => {
        const items = Array.from(menuRef.current?.querySelectorAll?.('[role="menuitemradio"]:not([disabled])') ?? []);
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
        if (event.key === 'Tab') { onClose(); return; }
        const at = items.indexOf(event.target);
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          if (items.length === 0) return;
          const step = event.key === 'ArrowDown' ? 1 : -1;
          items[(at + step + items.length) % items.length]?.focus?.();
          return;
        }
        if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault();
          items[event.key === 'Home' ? 0 : items.length - 1]?.focus?.();
          return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (at >= 0) items[at].click?.();
        }
      };
      const optionButton = (row, ref) => h('button', {
        key: row.key, type: 'button', role: 'menuitemradio', 'aria-checked': row.checked ? 'true' : 'false',
        className: 'dpc-modelopt', ref, disabled: row.disabled, onClick: row.onClick,
      },
        h('span', { className: 'dpc-modelopt-check', 'aria-hidden': true }, row.checked ? '✓' : ''),
        h('span', { className: 'dpc-modelopt-name' }, row.label),
        row.badge !== '' ? h('span', { className: 'dpc-modelbadge' }, row.badge) : null,
        row.secondary !== '' ? h('span', { className: 'dpc-modelopt-id' }, row.secondary) : null,
      );
      const followChecked = model === null;
      const anchor = props.anchor === 'panel' ? 'panel' : 'right';
      return h('div', {
        className: 'dpc-modelmenu', 'data-anchor': anchor, id: menuId, role: 'menu', 'aria-label': labelId ? undefined : t('model.menu-aria'), 'aria-labelledby': labelId, ref: setMenuNode,
        tabIndex: -1, onKeyDown, onMouseDown: (event) => event.stopPropagation(), onClick: (event) => event.stopPropagation(),
      },
        h('div', { className: 'dpc-modelmenu-head' }, t('model.menu-title')),
        optionButton({ key: 'follow', checked: followChecked, label: t('model.follow'), secondary: currentModel || t('model.current-unknown'), disabled: false, badge: '', onClick: () => onPick(null) }, firstRef),
        status === 'loading' ? h('div', { className: 'dpc-modelnote', role: 'status' }, t('model.loading')) : null,
        status === 'error' ? h('div', { className: 'dpc-modelnote', 'data-tone': 'warn', role: 'status' }, t('model.load-error'), catalog?.error ? ` (${catalog.error})` : '') : null,
        status === 'unavailable' ? h('div', { className: 'dpc-modelnote', 'data-tone': 'warn', role: 'status' }, t('model.catalog-missing')) : null,
        sections.length > 0 ? h('div', { className: 'dpc-modelgroup-sep', 'aria-hidden': true }) : null,
        ...sections.filter((section) => section.rows.length > 0).map((section) => h('div', {
          key: `group-${section.id}`, className: 'dpc-modelgroup', role: 'group', 'aria-label': section.name,
        },
          h('div', { className: 'dpc-modelgroup-title' }, section.name),
          ...section.rows.map((row) => optionButton(row, undefined)),
          section.id === model?.provider && missing !== null ? optionButton(missing, undefined) : null,
        )),
        missing !== null && !sections.some((section) => section.id === model.provider)
          ? h('div', { className: 'dpc-modelgroup', role: 'group', 'aria-label': providerName(model.provider) },
            h('div', { className: 'dpc-modelgroup-title' }, providerName(model.provider)),
            optionButton(missing, undefined),
          )
          : null,
        sections.length === 0 && missing === null && status === 'ready'
          ? h('div', { className: 'dpc-modelnote', 'data-tone': 'warn', role: 'status' }, t('model.none'))
          : null,
        failures.length > 0 ? h('div', { className: 'dpc-modelnote', 'data-tone': 'warn' }, t('model.partial', { names: failures.map((failure) => (failure && typeof failure.name === 'string' ? failure.name : failure?.id ?? '')).filter((name) => name !== '').join('、') })) : null,
        h('div', { className: 'dpc-modelnote' }, t('model.scope-note')),
      );
    }

    /**
     * Resolve the model the optimize button would currently use, for display:
     * the fixed model if configured, otherwise the DSH session's current model
     * as read from its `modelSelection` projection (page reading; the Host
     * still resolves the authoritative live-agent model at request time).
     */
    function solveSessionModel(useProjection) {
      try {
        const selection = typeof useProjection === 'function' ? useProjection('modelSelection') : undefined;
        const pick = selection && typeof selection === 'object' ? selection.next ?? selection.lastUsed : undefined;
        if (pick && typeof pick.provider === 'string' && typeof pick.model === 'string') {
          return { provider: pick.provider, model: pick.model, ...(typeof pick.reasoningEffort === 'string' ? { reasoningEffort: pick.reasoningEffort } : {}) };
        }
      } catch { /* projection unavailable */ }
      return undefined;
    }

    function makeButton(ctx) {
      return function OptimizeButton(props) {
        const { sessionId, useInput, useProjection, useSessions } = props;
        const locale = useLocaleId(ctx);
        const t = (key, params) => translate(locale, key, params);
        const sessions = (typeof useSessions === 'function' ? useSessions : useNoSessions)((list) => list);
        React.useEffect(() => { pruneSessions(sessions); }, [sessions]);
        const draft = useInput((state) => state.draft);
        const rev = useInput((state) => state.draftRev);
        const phase = useInput((state) => state.phase);
        const occurrences = useInput((state) => state.occurrences);
        const claim = useInput((state) => state.claim);
        const snap = useRun(sessionId);
        const toast = useToast(sessionId);
        const modelState = useModelConfig();
        const [menuOpen, setMenuOpen] = React.useState(false);
        // DOM nodes of the open menu and of the arrow button, for outside-press detection.
        const menuRef = React.useRef(null);
        const arrowRef = React.useRef(null);

        React.useEffect(() => {
          // Load the saved optimizer model + DSH's available-model catalog once
          // per page; failures keep the "follow session" default untouched.
          if (modelConfig.catalogStatus === 'idle') void loadModelConfig();
        }, []);

        React.useEffect(() => {
          if (!menuOpen || typeof document === 'undefined') return undefined;
          const onPress = (event) => {
            const menu = menuRef.current;
            const arrow = arrowRef.current;
            const target = event.target;
            // menuRef/arrowRef hold DOM nodes (callback refs). Comparing the
            // ref OBJECTS with .contains(target) always answers false, which
            // is why picking from the toolbar menu used to close it on
            // mousedown before the click could select anything.
            if (menu !== null && typeof menu.contains === 'function' && menu.contains(target)) return;
            if (arrow !== null && typeof arrow.contains === 'function' && arrow.contains(target)) return;
            setMenuOpen(false);
          };
          document.addEventListener('mousedown', onPress, true);
          return () => document.removeEventListener('mousedown', onPress, true);
        }, [menuOpen]);

        React.useEffect(() => {
          // The "type something first" hint is stale as soon as there is text.
          // An actionable toast (Reopen / Undo) is never dismissed by typing:
          // the draft is normally non-empty right after an auto-close.
          if (draft.trim() !== '' && toastEntryOf(sessionId)?.action === null && toastOf(sessionId) !== null) clearToast(sessionId);
        }, [draft, sessionId]);

        const running = snap.busy;
        const hasDraft = typeof draft === 'string' && draft.trim() !== '';
        const hasSession = typeof sessionId === 'string' && sessionId !== '';
        const reopenable = snap.phase === 'done' && snap.hidden === true;
        const clickable = hasSession && (running || phase === 'plain' || reopenable);
        const fixed = modelState.model;
        const sessionModel = solveSessionModel(useProjection);
        const catalog = modelState.catalog;
        const sessionModelName = sessionModel === undefined ? ''
          : (findCatalogModel(catalog, sessionModel)?.entry?.name ?? sessionModel.model);
        const currentLabel = sessionModel === undefined
          ? t('model.current-unknown')
          : t('model.current-resolved', { model: sessionModelName });
        const fixedLabel = fixed === null ? '' : fixedModelLabel(fixed, catalog);
        const arrowTitle = fixed !== null ? t('model.fixed-aria', { model: fixedLabel }) : (sessionModelName !== '' ? t('model.follow-aria-resolved', { model: sessionModelName }) : t('model.follow-aria'));

        const onArrow = () => {
          const willOpen = !menuOpen;
          setMenuOpen(willOpen);
          // A failed catalog load is retried the next time the picker opens.
          if (willOpen && (modelConfig.catalogStatus === 'error' || modelConfig.catalogStatus === 'idle')) void loadModelConfig();
        };
        const closeMenu = () => { setMenuOpen(false); arrowRef.current?.focus?.(); };
        const switchModel = (next) => {
          setMenuOpen(false);
          arrowRef.current?.focus?.();
          if ((next === null && modelState.model === null) || (next !== null && modelState.model !== null && next.provider === modelState.model.provider && next.model === modelState.model.model)) return;
          void saveModelConfig(next, locale, sessionId);
        };

        const onClick = () => {
          clearToast(sessionId);
          if (reopenable) { reopenRun(sessionId); return; }
          if (running) {
            if (snap.hidden) reopenRun(sessionId);
            else closeRun(sessionId, { locale });
            return;
          }
          if (!hasDraft) { showToast(sessionId, t('button.empty')); return; }
          if (phase !== 'plain') return;
          if (Array.from(draft).length > MAX_DRAFT_CHARS) {
            showToast(sessionId, t('issue.draft-too-long', { limit: MAX_DRAFT_CHARS }));
            return;
          }
          const model = solveSessionModel(useProjection);
          const strategies = [
            { id: 'concise', label: strategyLabel(t, 'concise'), description: t('strategy.concise.desc') },
            { id: 'structured', label: strategyLabel(t, 'structured'), description: t('strategy.structured.desc') },
            { id: 'outcome', label: strategyLabel(t, 'outcome'), description: t('strategy.outcome.desc') },
          ];
          void startRun({
            draft, rev, model, locale, strategies, sessionId,
            origin: snapshotOf({ draft, occurrences, claim }),
          });
        };

        const visible = (snap.phase === 'running' || snap.phase === 'done') && snap.hidden !== true;
        const active = visible;
        // While some versions are already usable, the toolbar shows progress
        // instead of a bare spinner label: "2/3 ready".
        const readyCount = snap.strategies.filter((item) => snap.candidates[item.id]?.ok === true).length;
        const totalCount = snap.strategies.length;
        const label = reopenable ? t('panel.reopen')
          : running ? (readyCount > 0 && totalCount > 0
            ? t('button.progress', { ready: readyCount, total: totalCount })
            : t('button.busy')) : t('button.label');
        const title = reopenable ? t('panel.reopen')
          : running ? (snap.hidden ? t('button.hidden-running') : t('button.busy'))
            : hasDraft ? t('button.title') : t('button.empty');
        const menuId = `dpc-modelmenu-btn-${String(sessionId)}`;
        const arrowDisabled = !hasSession;
        return h(React.Fragment, null,
          h('style', null, CSS),
          h('span', { className: 'dpc-btnrow' },
            h('button', {
              type: 'button',
              className: 'dpc-btn',
              'data-active': active ? 'true' : 'false',
              'data-parked': reopenable ? 'true' : 'false',
              'data-empty': !hasDraft && !running && !reopenable ? 'true' : 'false',
              'aria-label': reopenable ? t('panel.reopen') : t('button.aria'),
              'aria-expanded': active,
              title,
              disabled: !clickable,
              onMouseDown: (event) => { event.preventDefault(); },
              onClick,
            },
              h(Sparkle, { spinning: running && !reopenable }),
              h('span', null, label),
            ),
            h('button', {
              type: 'button', className: 'dpc-btn-arrow', ref: (node) => { arrowRef.current = node; },
              'aria-haspopup': 'menu', 'aria-expanded': menuOpen ? 'true' : 'false',
              'aria-controls': menuOpen ? menuId : undefined,
              'aria-label': t('model.menu-aria'), title: `${arrowTitle} — ${t('model.menu-aria')}`,
              disabled: arrowDisabled,
              onMouseDown: (event) => { event.preventDefault(); },
              onClick: onArrow,
            }, '▾'),
            menuOpen
              ? h(OptimizerModelMenu, {
                t, menuId, labelId: undefined, model: modelState.model, catalog, status: modelState.catalogStatus,
                currentModel: currentLabel, onPick: switchModel, onClose: closeMenu, anchor: 'right',
                menuRef: (node) => { menuRef.current = node; },
              })
              : null,
          ),
          toast !== null
            ? h('div', { className: 'dpc-toast', role: 'status' },
              h('span', null, toast.text),
              toast.action !== null
                ? h('button', {
                  type: 'button', className: 'dpc-toast-action',
                  onClick: () => runToastAction(sessionId),
                }, toast.action)
                : null,
            )
            : null,
        );
      };
    }

    // ------------------------------------------------------------------ panel
    function makePanel(ctx) {
      return function OptimizePanel(props) {
        const { sessionId, useInput, inputActions, useSessions, useSession } = props;
        const locale = useLocaleId(ctx);
        const t = (key, params) => translate(locale, key, params);
        const sessions = (typeof useSessions === 'function' ? useSessions : useNoSessions)((list) => list);
        React.useEffect(() => { pruneSessions(sessions); }, [sessions]);
        // Optional authoritative session snapshot: catches sends the local
        // composer phase edges miss (attachment-only sends, racing commits).
        const sessionSnap = (typeof useSession === 'function' ? useSession : useNoSessions)((state) => state);
        const draft = useInput((state) => state.draft);
        const draftRev = useInput((state) => state.draftRev);
        const inputPhase = useInput((state) => state.phase);
        const occurrences = useInput((state) => state.occurrences);
        const claim = useInput((state) => state.claim);
        const snap = useRun(sessionId);
        const modelState = useModelConfig();
        const [view, setView] = React.useState('changes');
        const [copied, setCopied] = React.useState(false);
        const [warnOpen, setWarnOpen] = React.useState(false);
        const [modelMenuOpen, setModelMenuOpen] = React.useState(false);
        const [placement, setPlacement] = React.useState(() => currentPanelPlacement());
        const panelRef = React.useRef(null);
        const modelBtnRef = React.useRef(null);
        const modelMenuRef = React.useRef(null);
        const diffCache = React.useRef(new Map());
        const keyRef = React.useRef({});
        const previousFocus = React.useRef(null);
        // Hidden = sent/closed; the record (and an in-flight request) survives.
        const hasSession = typeof sessionId === 'string' && sessionId !== '';
        const open = hasSession && (snap.phase === 'running' || snap.phase === 'done') && snap.hidden !== true;
        // Portal the panel to <body> and position it fixed whenever the host
        // provides react-dom: the DSH composer's ancestors clip (and cannot
        // scroll) an absolutely positioned panel above a tall or centered
        // composer. Without createPortal (older hosts/tests) fall back to the
        // original absolute placement above the composer.
        const portalEnabled = typeof createPortal === 'function' && typeof document !== 'undefined' && document.body !== null && document.body !== undefined;
        // Keep the fixed panel inside the viewport: measure the composer's
        // overlay anchor and recompute on resize, transcript scroll, composer
        // growth and panel content changes.
        React.useEffect(() => {
          if (!open || !portalEnabled) return undefined;
          const recompute = () => {
            if (typeof window === 'undefined' || typeof document === 'undefined') return;
            const anchor = readPanelAnchor(panelRef.current) ?? readPanelAnchor(null);
            const next = computePanelPlacement({
              anchor,
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
            });
            setPlacement((prev) => {
              if (prev !== null && prev.placement === next.placement && prev.left === next.left && prev.width === next.width
                && prev.top === next.top && prev.bottom === next.bottom && prev.maxHeight === next.maxHeight) return prev;
              return next;
            });
          };
          recompute();
          const onAny = () => recompute();
          window.addEventListener('resize', onAny);
          // Transcript scrolls happen inside scroll containers, not on window.
          document.addEventListener('scroll', onAny, true);
          let ro = null;
          if (typeof ResizeObserver === 'function') {
            ro = new ResizeObserver(onAny);
            const overlay = document.querySelector('[data-composer-overlay]');
            if (overlay) ro.observe(overlay);
            const seat = document.querySelector('[data-composer-seat]');
            if (seat) ro.observe(seat);
            if (panelRef.current) ro.observe(panelRef.current);
          }
          return () => {
            window.removeEventListener('resize', onAny);
            document.removeEventListener('scroll', onAny, true);
            if (ro !== null) ro.disconnect();
          };
        }, [open, portalEnabled]);

        const fixed = modelState.model;
        const catalog = modelState.catalog;
        const fixedLabel = fixed === null ? '' : fixedModelLabel(fixed, catalog);
        const fixedMissing = fixed !== null && modelState.catalogStatus === 'ready' && findCatalogModel(catalog, fixed) === null;
        const sessionModel = solveSessionModel(props.useProjection);
        const sessionModelName = sessionModel === undefined ? '' : (findCatalogModel(catalog, sessionModel)?.entry?.name ?? sessionModel.model);
        const modelMenuId = `dpc-modelmenu-panel-${String(sessionId)}`;
        const modelStatusText = fixed !== null
          ? fixedLabel
          : `${t('model.follow')}${sessionModelName !== '' ? `（${sessionModelName}）` : ''}`;
        const modelBtnTitle = fixed !== null ? t('model.fixed-aria', { model: fixedLabel }) : t('model.follow-aria');

        React.useEffect(() => { if (modelConfig.catalogStatus === 'idle') void loadModelConfig(); }, []);
        React.useEffect(() => {
          if (!modelMenuOpen || typeof document === 'undefined') return undefined;
          const onPress = (event) => {
            const menu = modelMenuRef.current;
            const btn = modelBtnRef.current;
            const target = event.target;
            if (menu !== null && typeof menu.contains === 'function' && menu.contains(target)) return;
            if (btn !== null && typeof btn.contains === 'function' && btn.contains(target)) return;
            setModelMenuOpen(false);
          };
          document.addEventListener('mousedown', onPress, true);
          return () => document.removeEventListener('mousedown', onPress, true);
        }, [modelMenuOpen]);
        // Close the open model menu when the panel itself is tucked away.
        React.useEffect(() => { if (!open && modelMenuOpen) setModelMenuOpen(false); }, [open, modelMenuOpen]);

        // Record what the composer actually holds right after an adoption:
        // DSH's editor may normalize whitespace on the way in (paragraphs vs
        // single newlines), so "still adopted" compares against the live
        // reading taken after the write, not against the raw string sent.
        React.useEffect(() => {
          const adopted = recordFor(sessionId).adopted;
          if (adopted === null || adopted.draftAtAdopt !== undefined) return;
          // Only AFTER the composer text really changed does the live reading
          // count as the "what is in the box now" mark. While the write is
          // still in flight, draft === prevDraft is ignored here.
          if (draft !== adopted.prevDraft) emit(sessionId, { adopted: { ...adopted, draftAtAdopt: draft } });
        }, [draft, sessionId]);
        React.useEffect(() => {
          const adopted = snap.adopted;
          // Once closed, a lingering adoption is cleared as soon as the draft
          // no longer matches what the composer showed right after adoption.
          if (!open && adopted !== null && adopted.draftAtAdopt !== undefined && draft !== adopted.draftAtAdopt) emit(sessionId, { adopted: null });
        }, [open, draft, snap.adopted, sessionId]);
        // Auto-close on a confirmed successful send: DSH's local submit phases
        // (frozen -> plain with the committed draft) AND authoritative accepted
        // submission echoes on the session snapshot. A failed send, manual
        // clearing, or merely running while a draft is typed never matches.
        // Watches belong to one session: existing echoes are only a baseline.
        const submitWatch = React.useRef(null);
        if (submitWatch.current === null || submitWatch.current.sessionId !== sessionId) {
          const watch = createSubmitWatch();
          watch.begin(sessionId, inputPhase, sessionSnap, draft);
          submitWatch.current = watch;
        }
        React.useEffect(() => {
          const watch = submitWatch.current;
          if (watch === null || typeof watch.observe !== 'function' || watch.sessionId !== sessionId) return;
          if (!watch.observe(inputPhase, draft, sessionSnap)) return;
          const run = recordFor(sessionId);
          if (run.phase !== 'running' && run.phase !== 'done') return;
          finishOnSend(sessionId, locale);
        }, [inputPhase, draft, sessionSnap, sessionId, locale]);
        React.useEffect(() => {
          if (!copied) return undefined;
          const timer = window.setTimeout(() => setCopied(false), 1600);
          return () => window.clearTimeout(timer);
        }, [copied]);

        const strategies = snap.strategies;
        const selectedId = snap.selected;
        const selected = selectedId ? snap.candidates[selectedId] : undefined;
        const text = typeof selected?.prompt === 'string' ? selected.prompt : '';
        // `settled` = the whole run reached its final state (controls like
        // "generate again" wait for it); a single finished version is already
        // usable while others are still streaming, so apply does not wait.
        const settled = snap.phase === 'done';
        const usable = selected !== undefined && selected.pending !== true && selected.ok === true && text.trim() !== '';
        const canApply = usable;
        // After a confirmed send the composer is legitimately empty; that is
        // not a user edit of the draft, so it must not read as "changed during
        // generation". Once the user types something new, normal stale rules apply.
        const sentEmpty = snap.sent === true && draft.trim() === '';
        const draftChanged = usable && draft !== snap.baseDraft && !sentEmpty;
        const adoptedNow = canApply && snap.adopted !== null && snap.adopted.strategy === selectedId
          && snap.adopted.draftAtAdopt !== undefined && draft === snap.adopted.draftAtAdopt;
        // Safety net for composer loss: the composer is empty while this run
        // was built from a non-empty draft and it was NOT a confirmed send.
        // Handoff: after a confirmed send (or while a send is in flight) the
        // reopened panel belongs to a draft that is no longer in the composer.
        // It stays usable for reading/copying/regenerating, but "replace"
        // waits until there is no unfinished send in flight.
        const sendingNow = isSubmitPhase(inputPhase);
        const handoff = snap.sent === true || sendingNow;
        const draftLost = usable && snap.sent !== true && snap.baseDraft.trim() !== '' && draft.trim() === '';
        // Hard guard: an empty composer must never be overwritten by "replace".
        const applyBlocked = draftLost || (handoff && sendingNow);
        const canReplace = canApply && !applyBlocked;
        const canRetrySelected = selectedId !== null && selected !== undefined && selected.pending !== true
          && selected.ok !== true && snap.retrying?.[selectedId] !== true;

        const restoreDraft = () => {
          if (!draftLost) return;
          const origin = snap.origin ?? { text: snap.baseDraft, references: [] };
          writeDraft(inputActions, origin.text, origin, origin.command?.token);
          emit(sessionId, { note: { tone: 'info', text: t('apply.undone-note') } });
        };

        const choose = (id) => {
          // Read the live record, not this render's snapshot: a shortcut may
          // arrive before React re-rendered with the previous change.
          if (recordFor(sessionId).candidates[id] === undefined) return;
          // Remember an explicit pick (`focused`): progressive arrivals must
          // never move the preview away from what the user chose.
          emit(sessionId, { selected: id, focused: id });
          setCopied(false);
        };

        const focusTab = (index) => {
          window.requestAnimationFrame(() => {
            const tab = panelRef.current?.querySelector?.(`[data-tab-index="${index}"]`);
            tab?.focus?.();
          });
        };
        const stepVersion = (delta) => {
          const live = recordFor(sessionId);
          const list = live.strategies;
          if (list.length === 0) return;
          const at = list.findIndex((item) => item.id === live.selected);
          const next = ((at < 0 ? 0 : at) + delta + list.length) % list.length;
          choose(list[next].id);
          focusTab(next);
        };

        const onKeyDownTabs = (event, index) => {
          if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
          if (strategies.length === 0) return;
          const next = (index + (event.key === 'ArrowRight' ? 1 : -1) + strategies.length) % strategies.length;
          choose(strategies[next].id);
          focusTab(next);
          event.preventDefault();
        };

        const adopt = () => {
          if (!canApply) return;
          if (applyBlocked) return;
          const before = snapshotOf({ draft, occurrences, claim });
          const composerText = forComposer(text);
          const result = writeDraft(inputActions, composerText, before, claim?.token);
          emit(sessionId, {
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
          const result = writeDraft(inputActions, adopted.before.text, adopted.before, adopted.before.command?.token);
          emit(sessionId, {
            adopted: null,
            note: {
              tone: result.dropped > 0 ? 'warn' : 'info',
              text: result.dropped > 0 ? `${t('apply.undone-note')} ${t('apply.chips-dropped', { count: result.dropped })}` : t('apply.undone-note'),
            },
          });
        };
        const regenerate = () => {
          if (snap.busy) return;
          // Regenerate from what the composer holds now (falling back to the
          // run's captured draft if the composer is empty), with the route the
          // previous run actually used. If the draft was edited while the user
          // was in another session, the old base draft would be stale.
          const nextDraft = draft.trim() !== '' ? draft : snap.baseDraft;
          // New run, new model resolution: a fixed optimizer model is applied
          // inside startRun; in follow mode the session's current model is read
          // again instead of reusing the route of an earlier run.
          const nextModel = modelConfig.model !== null ? undefined
            : (solveSessionModel(props.useProjection) ?? (snap.route && snap.route.fixed === undefined ? snap.route : undefined));
          void startRun({
            draft: nextDraft, rev: draftRev, model: nextModel, locale, strategies, sessionId,
            origin: snapshotOf({ draft: nextDraft, occurrences, claim }),
          });
        };
        const retrySelected = () => {
          if (!canRetrySelected) return;
          void retryCandidate(sessionId, selectedId);
        };
        const cycleView = () => {
          const order = ['changes', 'plain', 'compare'];
          const at = order.indexOf(view);
          setView(order[(at + 1) % order.length]);
        };
        // Enter adopts only a stable, faithful version: when the draft was
        // edited meanwhile the explicit "replace anyway" click is required.
        const adoptCurrent = () => {
          if (!canReplace || adoptedNow || draftChanged) return false;
          if (snap.busy && !usable) return false;
          adopt();
          return true;
        };
        keyRef.current = { adoptCurrent, stepVersion, cycleView };

        // Keyboard shortcuts + focus containment for the floating panel.
        // Shortcuts never steal keys from the composer/editor: when focus is
        // in an editable element outside the panel, only Escape is handled.
        React.useEffect(() => {
          if (!open) return undefined;
          const onKey = (event) => {
            const state = keyRef.current || {};
            // An IME composing a candidate owns every key (Esc cancels the
            // candidate list, arrows move through it): never hijack it.
            if (event.isComposing === true) return;
            // The optimizer-model menu is a nested menu: Escape closes only it
            // and leaves the panel open.
            if (modelMenuOpen) {
              if (event.key === 'Escape') {
                event.stopPropagation();
                event.preventDefault();
                setModelMenuOpen(false);
                modelBtnRef.current?.focus?.();
              }
              return;
            }
            if (event.key === 'Escape') {
              // Esc tucks the panel away (the run keeps going; «取消» aborts).
              event.stopPropagation();
              event.preventDefault();
              closeRun(sessionId, { locale });
              return;
            }
            const target = event.target;
            const panel = panelRef.current;
            const inside = !!(panel && target && typeof panel.contains === 'function' && panel.contains(target));
            const tag = target && typeof target.tagName === 'string' ? target.tagName : '';
            const editable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable === true
              || (typeof target?.closest === 'function' && target.closest('[contenteditable="true"]') !== null);
            // Alt/Option+↑/↓ (an explicit modified chord) switches version even
            // while the caret is in the composer: it conflicts with neither
            // typing nor sending, so the user does not have to click the panel
            // first. C and Enter stay native to the editor (they would type a
            // literal "c" / send the message), so those still need focus
            // outside an editable field.
            const altStep = event.isComposing !== true && event.altKey && !event.ctrlKey && !event.metaKey
              && (event.key === 'ArrowDown' || event.key === 'ArrowUp');
            if (editable && !inside) {
              if (altStep) {
                event.preventDefault();
                event.stopPropagation();
                if (typeof state.stepVersion === 'function') state.stepVersion(event.key === 'ArrowDown' ? 1 : -1);
              }
              return;
            }
            const doc = typeof document !== 'undefined' ? document : undefined;
            const active = doc?.activeElement;
            const focusInPanel = !!(panel && active && typeof panel.contains === 'function' && panel.contains(active));
            if (event.key === 'Tab') {
              // aria-modal dialog: keyboard focus stays inside the panel.
              // (Pointer clicks can still reach the composer to keep editing.)
              if (!panel || typeof panel.querySelectorAll !== 'function') return;
              const focusables = Array.from(panel.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'))
                .filter((node) => node !== panel);
              if (focusables.length === 0) { event.preventDefault(); panel.focus?.(); return; }
              const index = focusables.indexOf(active);
              if (event.shiftKey) {
                if (index <= 0 || !focusInPanel) {
                  event.preventDefault();
                  focusables[focusables.length - 1].focus?.();
                }
              } else if (index === focusables.length - 1 || index === -1 || !focusInPanel) {
                event.preventDefault();
                focusables[0].focus?.();
              }
              return;
            }
            if (altStep) {
              event.preventDefault();
              if (typeof state.stepVersion === 'function') state.stepVersion(event.key === 'ArrowDown' ? 1 : -1);
              return;
            }
            if (!event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'c' || event.key === 'C')) {
              event.preventDefault();
              if (typeof state.cycleView === 'function') state.cycleView();
              return;
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
              // A focused button/link keeps its native activation; Enter on
              // the panel itself or its non-interactive content adopts.
              const interactive = tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA'
                || target?.getAttribute?.('role') === 'button' || target?.getAttribute?.('role') === 'tab' || target?.getAttribute?.('role') === 'link';
              if (interactive) return;
              if (typeof state.adoptCurrent === 'function' && state.adoptCurrent()) {
                event.preventDefault();
                event.stopPropagation();
              }
            }
          };
          window.addEventListener('keydown', onKey, true);
          return () => window.removeEventListener('keydown', onKey, true);
        }, [open, sessionId, locale, modelMenuOpen]);

        // Focus management for the non-stealing dialog: when opened while
        // focus is not in an editable composer, move focus into the panel so
        // keyboard users land inside; remember the opener and restore it on
        // close when it is still connected.
        React.useEffect(() => {
          if (!open || typeof document === 'undefined') return undefined;
          const panel = panelRef.current;
          if (!panel) return undefined;
          const current = document.activeElement;
          const tag = current && typeof current.tagName === 'string' ? current.tagName : '';
          const editing = tag === 'INPUT' || tag === 'TEXTAREA' || current?.isContentEditable === true;
          if (!editing) {
            previousFocus.current = current && current !== document.body ? current : null;
            const target = typeof panel.querySelector === 'function' ? panel.querySelector('[tabindex="0"], button') : null;
            (target || panel).focus?.();
          }
          return () => {
            const previous = previousFocus.current;
            previousFocus.current = null;
            if (previous && previous.isConnected !== false && typeof previous.focus === 'function') {
              try { previous.focus(); } catch { /* opener is gone */ }
            }
          };
        }, [open]);

        // Difference summary per candidate, cached by draft + rewrite so tab
        // badges and the compare grid cost one diff per candidate per run.
        const diffFor = (candidate) => {
          if (candidate === undefined || candidate.pending === true || typeof candidate.prompt !== 'string' || candidate.prompt === '') return null;
          const key = `${snap.baseDraft}\u0000${candidate.prompt}`;
          const cache = diffCache.current;
          let entry = cache.get(key);
          if (entry === undefined) {
            const ops = diffTokens(snap.baseDraft, candidate.prompt);
            let added = 0, removed = 0;
            for (const op of ops) {
              const chars = Array.from(op.text).length;
              if (op.type === 'add') added += chars;
              else if (op.type === 'del') removed += chars;
            }
            // Semantic diff summary: which concrete things did the rewrite add
            // or drop compared with the draft (links, file names, code, …).
            // Fallback semantic summary for candidates from an older host (no
            // `semantic` field): a compact token scan of the concrete kinds a
            // user recognises. The engine's own `semantic` is preferred when
            // present, so this never needs the full fidelity extractor.
            const scanFacts = (text) => {
              const facts = [];
              const seen = new Set();
              const push = (value, kind) => {
                const v = String(value).trim();
                if (v === '' || seen.has(`${kind}:${v}`)) return;
                seen.add(`${kind}:${v}`);
                facts.push({ value: v, kind });
              };
              for (const m of text.matchAll(/```[\s\S]*?```/g)) push(m[0].replace(/^```[^\n]*\n?|```$/g, '').trim(), 'code-block');
              for (const m of text.matchAll(/`([^`\n]+)`/g)) push(m[1], 'code');
              for (const m of text.matchAll(/\{\{[^{}\n]*\}\}/g)) push(m[0], 'variable');
              for (const m of text.matchAll(/https?:\/\/[^\s<>"'`，。；、]+/g)) push(m[0].replace(/[.,;:!?)\]]+$/, ''), 'url');
              for (const m of text.matchAll(/(?:^|(?<=[\s(（]))@[\w./-]+/g)) push(m[0], 'mention');
              for (const m of text.matchAll(/\bv\d+(?:\.\d+){0,3}\b/gi)) push(m[0], 'version');
              for (const m of text.matchAll(/[\w./-]*(?:[\/\\][A-Za-z0-9_.-]+)+\.[A-Za-z0-9]+|[A-Za-z0-9_-]+\.[A-Za-z0-9]+/g)) {
                const token = m[0].replace(/^[^A-Za-z0-9_./\\-]+/, '');
                if (!/[A-Za-z]/.test(token) || token.includes('/') === false && !/[A-Za-z0-9_]\.[A-Za-z0-9]+$/.test(token)) continue;
                push(token, token.includes('/') || token.includes('\\') ? 'path' : 'filename');
              }
              for (const m of text.matchAll(/\b[A-Za-z_$][\w$]*\s*\(/g)) push(m[0].replace(/\s*\($/, ''), 'identifier');
              return facts;
            };
            const draftFacts = scanFacts(snap.baseDraft);
            const rewriteFacts = scanFacts(candidate.prompt);
            const draftValues = new Set(draftFacts.map((f) => f.value));
            const rewriteValues = new Set(rewriteFacts.map((f) => f.value));
            const tally = (list) => {
              const map = new Map();
              for (const f of list) map.set(f.kind, (map.get(f.kind) || 0) + 1);
              return [...map.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([kind, count]) => ({ kind, count }));
            };
            const addedFacts = tally(rewriteFacts.filter((f) => !draftValues.has(f.value) && !snap.baseDraft.includes(f.value)));
            const removedFacts = tally(draftFacts.filter((f) => !rewriteValues.has(f.value) && !candidate.prompt.includes(f.value)));
            entry = { ops, added, removed, addedFacts, removedFacts };
            cache.set(key, entry);
            if (cache.size > 24) cache.delete(cache.keys().next().value);
          }
          cache.delete(key); cache.set(key, entry);
          return entry;
        };
        const diffNodes = (diff, keyPrefix) => diff.ops.map((op, index) => {
          if (op.type === 'same') return op.text;
          // Dual encoding: the semantic element (<del>/<ins>) carries the
          // meaning for assistive tech and the visible +/− prefix carries it
          // without relying on color alone.
          if (op.type === 'del') {
            return h('del', { key: `${keyPrefix}d${index}`, className: 'dpc-del', title: t('diff.removed'), 'aria-label': t('diff.removed') },
              h('span', { className: 'dpc-sym', 'aria-hidden': true }, '−'), op.text);
          }
          return h('ins', { key: `${keyPrefix}a${index}`, className: 'dpc-add', title: t('diff.added'), 'aria-label': t('diff.added') },
            h('span', { className: 'dpc-sym', 'aria-hidden': true }, '+'), op.text);
        });

        if (!open) return null;

        const renderNotice = () => {
          const nodes = [];
          if (snap.sent === true) {
            nodes.push(h('div', { key: 'handoff', className: 'dpc-notice dpc-handoff', 'data-tone': 'info', role: 'status' }, t('panel.handoff')));
          }
          if (snap.note !== null) {
            nodes.push(h('div', { key: 'note', className: 'dpc-notice', 'data-tone': snap.note.tone, role: snap.note.tone === 'warn' ? 'alert' : 'status' }, snap.note.text));
          }
          return nodes.length === 0 ? null : h(React.Fragment, null, nodes);
        };

        const renderViewRow = (right) => h('div', { key: 'viewrow', className: 'dpc-foot' },
          h('div', { className: 'dpc-seg', role: 'group', 'aria-label': t('view.preview-aria') },
            [['changes', 'view.changes'], ['plain', 'view.plain'], ['compare', 'view.compare']].map(([id, key]) => h('button', {
              key: id, type: 'button', 'aria-pressed': view === id ? 'true' : 'false', onClick: () => setView(id),
            }, t(key))),
          ),
          h('span', { className: 'dpc-grow' }),
          right,
        );

        const mod = modifierLabel();
        const total = strategies.length;
        const readyCount = strategies.filter((item) => snap.candidates[item.id]?.ok === true).length;
        const liveText = snap.phase === 'running'
          ? (readyCount > 0 ? t('live.ready', { ready: readyCount, total }) : t('live.working'))
          : t('live.done', { total });
        const warnCountOf = (candidate) => (Array.isArray(candidate?.warnings) ? candidate.warnings.length : 0);
        const kindName = (kind) => {
          const known = ['code-block', 'code', 'url', 'path', 'filename', 'version', 'variable', 'mention', 'command', 'identifier'];
          return t(known.includes(kind) ? `kind.${kind}` : 'kind.identifier');
        };
        /** "链接×2、文件名×1、…" with at most two named kinds; the rest as "+N". */
        const semanticParts = (facts) => {
          if (facts.length === 0) return '';
          const named = facts.slice(0, 2).map((f) => (f.count > 1 ? `${kindName(f.kind)}×${f.count}` : kindName(f.kind)));
          let text = named.join('、');
          if (facts.length > 2) {
            const restCount = facts.slice(2).reduce((sum, f) => sum + f.count, 0);
            text += `、+${restCount}`;
          }
          return text;
        };
        /**
         * Semantic change summary for a ready candidate. Uses the engine's
         * deterministic `semantic` field when present; otherwise derives the
         * same counts locally from the diff facts (older hosts).
         */
        const semanticOf = (candidate) => {
          if (candidate === null || typeof candidate !== 'object' || candidate.pending === true || typeof candidate.prompt !== 'string') return [];
          let addedFacts = [];
          let removedFacts = [];
          if (candidate.semantic !== null && typeof candidate.semantic === 'object') {
            if (Array.isArray(candidate.semantic.added)) addedFacts = candidate.semantic.added;
            if (Array.isArray(candidate.semantic.removed)) removedFacts = candidate.semantic.removed;
          } else {
            const diff = diffFor(candidate);
            if (diff === null) return [];
            addedFacts = diff.addedFacts;
            removedFacts = diff.removedFacts;
          }
          const items = [];
          if (addedFacts.length > 0) items.push({ key: 'add', tone: 'add', label: `+${t('semantic.added', { parts: semanticParts(addedFacts) })}`, text: t('semantic.added', { parts: semanticParts(addedFacts) }) });
          if (removedFacts.length > 0) items.push({ key: 'del', tone: 'del', label: `−${t('semantic.removed', { parts: semanticParts(removedFacts) })}`, text: t('semantic.removed', { parts: semanticParts(removedFacts) }) });
          return items;
        };
        const badgeList = (candidate, state, includeSemantic = true) => {
          const nodes = [];
          if (state === 'ready') {
            const diff = diffFor(candidate);
            if (diff !== null && (diff.added > 0 || diff.removed > 0)) {
              nodes.push(h('span', { key: 'add', className: 'dpc-badge dpc-badge-add', 'aria-hidden': true, title: t('tab.badge-add-title', { count: diff.added }) }, `+${diff.added}`));
              nodes.push(h('span', { key: 'del', className: 'dpc-badge dpc-badge-del', 'aria-hidden': true, title: t('tab.badge-del-title', { count: diff.removed }) }, `−${diff.removed}`));
            }
            // Semantic diff chips: a short, human-readable list of what the
            // rewrite added or removed (links, file names, code, …), not just
            // counts. They sit next to the numeric +n/−n badges.
            if (includeSemantic) {
              for (const item of semanticOf(candidate)) {
                nodes.push(h('span', {
                  key: `sem-${item.key}`, className: `dpc-badge dpc-badge-${item.tone} dpc-badge-semantic`, 'aria-hidden': true, title: item.text,
                }, item.label));
              }
            }
            const warnings = warnCountOf(candidate);
            if (warnings > 0) nodes.push(h('span', { key: 'warn', className: 'dpc-badge dpc-badge-warn', 'aria-hidden': true, title: t('tab.badge-warn-title', { count: warnings }) }, `!${warnings}`));
          } else if (state === 'bad') {
            const count = Array.isArray(candidate?.issues) && candidate.issues.length > 0 ? candidate.issues.length : 1;
            nodes.push(h('span', { key: 'bad', className: 'dpc-badge dpc-badge-warn', 'aria-hidden': true, title: t('tab.badge-warn-title', { count }) }, `!${count}`));
          }
          return nodes;
        };

        const semanticBadgeNodes = (candidate, state) => {
          if (state !== 'ready') return [];
          return semanticOf(candidate).map((item) => h('span', {
            key: `sem-${item.key}`, className: `dpc-badge dpc-badge-${item.tone} dpc-badge-semantic`, 'aria-hidden': true, title: item.text,
          }, item.label));
        };

        const renderBody = () => {
          if (view === 'compare') {
            // Row-aligned comparison: every column is cut into paragraphs
            // (blank-line separated) and row R shows paragraph R of every
            // column side by side, with the draft's paragraph as reference.
            // Equal row counts (or a single paragraph) line up exactly; when
            // the rewrites restructure the text the rows are still shown in
            // order and each column keeps its full content.
            const splitParagraphs = (value) => String(value).replace(/\r\n?/g, '\n').split(/\n\s*\n+/).map((p) => p.trim()).filter((p) => p !== '');
            const draftParagraphs = splitParagraphs(snap.baseDraft);
            const columnsMeta = strategies.map((strategy) => {
              const candidate = snap.candidates[strategy.id];
              const pending = candidate === undefined || candidate.pending === true;
              const usableCol = !pending && candidate.ok === true && typeof candidate.prompt === 'string' && candidate.prompt.trim() !== '';
              const diff = usableCol ? diffFor(candidate) : null;
              const state = pending ? 'pending' : usableCol ? 'ready' : 'bad';
              const semantic = semanticOf(candidate);
              return { strategy, candidate, pending, usableCol, diff, state, semantic, paragraphs: usableCol ? splitParagraphs(candidate.prompt) : [] };
            });
            const rowCount = Math.max(draftParagraphs.length, ...columnsMeta.map((m) => m.paragraphs.length), 1);
            const rows = [];
            // Header row: one clickable header per version column (+ a label
            // cell above the draft reference). Sticky so it stays visible.
            rows.push(h('div', { key: 'head', className: 'dpc-crow dpc-chead', role: 'row' },
              h('div', { className: 'dpc-ccell dpc-cdrafthead', role: 'rowheader' }, t('compare.row-draft')),
              columnsMeta.map((m) => {
                const selectedCol = selectedId === m.strategy.id;
                return h('div', { key: m.strategy.id, className: 'dpc-ccell dpc-ccolhead', role: 'columnheader', 'aria-colindex': strategies.indexOf(m.strategy) + 2 },
                  h('button', {
                    type: 'button', className: 'dpc-colhead', onClick: () => choose(m.strategy.id),
                    'aria-pressed': selectedCol ? 'true' : 'false', title: t('compare.select'),
                    'aria-label': `${m.strategy.label}${selectedCol ? `（${t('compare.current')}）` : ''}`,
                  },
                    h('span', { className: 'dpc-coltitle' }, m.strategy.label),
                    selectedCol ? h('span', { className: 'dpc-badge dpc-badge-current' }, t('compare.current')) : null,
                    ...badgeList(m.candidate, m.state, false),
                  ),
                  m.semantic.length > 0
                    ? h('div', { className: 'dpc-colsemantic' }, ...semanticBadgeNodes(m.candidate, m.state))
                    : null,
                );
              }),
            ));
            for (let r = 0; r < rowCount; r += 1) {
              const draftText = draftParagraphs[r] ?? '';
              rows.push(h('div', { key: `row-${r}`, className: 'dpc-crow', role: 'row', 'data-row': r },
                h('div', { className: 'dpc-ccell dpc-cdraft', role: 'rowheader' }, draftText),
                columnsMeta.map((m) => {
                  if (!m.usableCol) {
                    const selectedCol = selectedId === m.strategy.id;
                    return h('div', {
                      key: m.strategy.id, className: 'dpc-ccell dpc-ccol', role: 'cell', 'data-state': m.state,
                      'data-selected': selectedCol ? 'true' : 'false',
                    }, r === 0
                      ? h('div', { className: 'dpc-colbody', 'data-state': m.state, 'aria-busy': m.pending ? 'true' : undefined },
                        m.pending ? t('compare.pending') : t('compare.failed'))
                      : null);
                  }
                  // Only the paragraph this rewrite has at row r (if any) is shown.
                  // Inside the pair (draft paragraph, rewrite paragraph) the
                  // differing part is highlighted with the same diff renderer
                  // as the single-version view, so the row reads as a true
                  // before → after comparison.
                  const paragraph = m.paragraphs[r];
                  const selectedCol = selectedId === m.strategy.id;
                  const pairDiff = paragraph === undefined ? null
                    : (draftText === '' ? null : diffTokens(draftText, paragraph));
                  return h('div', {
                    key: m.strategy.id, className: 'dpc-ccell dpc-ccol', role: 'cell',
                    'data-selected': selectedCol ? 'true' : 'false', 'data-empty': paragraph === undefined ? 'true' : 'false',
                  }, paragraph === undefined ? null
                    : h('div', { className: 'dpc-paraphrase', 'data-para': r },
                      pairDiff === null ? paragraph : diffNodes({ ops: pairDiff }, `cmp-${m.strategy.id}-${r}-`)));
                }),
              ));
            }
            return h(React.Fragment, null,
              h('div', {
                key: 'compare', className: 'dpc-compare', role: 'table', 'aria-label': t('compare.aria'),
                'aria-rowcount': rowCount + 1, 'aria-colcount': strategies.length + 1,
                style: { '--dpc-cols': String(strategies.length) },
              }, rows),
              renderViewRow(h('span', { className: 'dpc-meta' }, t('compare.hint'))),
            );
          }
          if (!selectedId) return null;
          if (selected === undefined || selected.pending === true) {
            return h(React.Fragment, null,
              h('div', { key: 'loading', className: 'dpc-body', 'aria-busy': 'true' },
                h('span', { className: 'dpc-status' }, t('panel.loading', { model: snap.model || 'DSH', count: strategies.filter((item) => snap.candidates[item.id]?.pending === true).length || 1 }))),
              renderViewRow(null),
            );
          }
          const issues = Array.isArray(selected.issues) ? selected.issues : [];
          const fatal = issues.filter((issue) => issue.severity === 'error');
          const warnings = Array.isArray(selected.warnings) ? selected.warnings : [];
          const chunks = [];
          // Lead with truncation when present: an output cut at the token
          // limit is incomplete, not proof that the rewrite dropped facts.
          const first = fatal.find((issue) => issue.code === 'truncated') ?? fatal[0];
          if (first !== undefined) {
            chunks.push(h('div', { key: 'fatal', className: 'dpc-notice', role: 'alert' },
              h('strong', null, first.code === 'missing-facts' || first.code === 'truncated'
                ? t(first.code === 'missing-facts' ? 'issue.missing-facts' : 'issue.truncated')
                : `${failureMessage(t, first.code, first.message)} ${t('issue.generic-readonly')}`),
              first.code === 'missing-facts' && Array.isArray(first.tokens) && first.tokens.length > 0
                ? h('span', null, first.tokens.map((fact) => h('code', { key: fact.value ?? fact, style: { marginRight: 6 } }, fact.value ?? fact)))
                : null,
            ));
          }
          // Fold every warning of this candidate into ONE expandable strip.
          // Each item answers three questions a user can act on:
          //   1. what changed (plain-language title),
          //   2. the exact evidence from their draft (the original snippet /
          //      the added concrete token),
          //   3. does it block me? (it does not — warnings never block apply).
          // The strip is visible even when collapsed: its summary names what
          // kind of change it is, not just a count.
          const warningItems = warnings.map((warning) => {
            const code = warning.code === 'missing-numbers' || warning.code === 'new-concrete-tokens' || warning.code === 'length-inflated'
              ? warning.code : 'unknown';
            const tokens = Array.isArray(warning.tokens) ? warning.tokens : [];
            const shown = tokens.slice(0, 8);
            // Warning codes from the engine (`new-concrete-tokens`, …) are not
            // always the same string as their i18n key suffix.
            const titleKey = code === 'new-concrete-tokens' ? 'new-tokens' : code;
            const title = code === 'unknown' ? t('warn.unknown') : t(`warn.title.${titleKey === 'length-inflated' ? 'inflated' : titleKey}`);
            const detail = code === 'missing-numbers' ? t('warn.detail.missing-numbers')
              : code === 'new-concrete-tokens' ? t('warn.detail.new-tokens')
                : code === 'length-inflated' ? t('warn.detail.inflated', { limit: warning.limit })
                  : '';
            const tokenKind = (fact) => {
              if (fact.kind === 'number' && typeof fact.category === 'string') return t(`num.${fact.category}`);
              return typeof fact.kind === 'string' && ['path', 'filename', 'code', 'code-block', 'url', 'version', 'variable', 'mention', 'command', 'identifier'].includes(fact.kind)
                ? t(`kind.${fact.kind}`) : null;
            };
            const evidence = shown.map((fact, index) => {
              const value = fact.value ?? fact;
              const kindLabel = typeof fact === 'object' && fact !== null ? tokenKind(fact) : null;
              return h(React.Fragment, { key: `${value}-${index}` },
                index > 0 ? h('span', { 'aria-hidden': true }, '、') : null,
                h('code', null, value),
                kindLabel !== null ? h('span', { className: 'dpc-warn-kind' }, `（${kindLabel}）`) : null,
              );
            });
            const more = tokens.length > shown.length
              ? h('span', { className: 'dpc-warn-more' }, t('warn.more', { count: tokens.length - shown.length })) : null;
            return { code, title, detail, evidence, more };
          });

          if (warnings.length > 0) {
            const summaryTitles = warningItems.map((item) => item.title);
            const titleText = summaryTitles.length <= 2
              ? summaryTitles.join(isEnglish(locale) ? ', ' : '、')
              : `${summaryTitles.slice(0, 2).join(isEnglish(locale) ? ', ' : '、')}${isEnglish(locale) ? '…' : ' 等'}`;
            chunks.push(h('div', { key: 'warnings', className: 'dpc-notice dpc-warning', role: 'status' },
              h('button', {
                type: 'button', className: 'dpc-warn-toggle',
                'aria-expanded': warnOpen,
                onClick: () => setWarnOpen((open) => !open),
              },
                h('span', { className: 'dpc-warn-summary' }, t('warn.merged', { count: warnings.length, titles: titleText })),
                h('span', { className: 'dpc-warn-chevron', 'aria-hidden': true }, warnOpen ? '▾' : '▸'),
              ),
              warnOpen ? h('div', { className: 'dpc-warn-body' },
                warningItems.map((item) => h('div', { key: item.code, className: 'dpc-warn-item' },
                  h('div', { className: 'dpc-warn-head' }, h('strong', null, item.title)),
                  item.detail !== '' ? h('p', { className: 'dpc-warn-detail' }, item.detail) : null,
                  item.evidence.length > 0
                    ? h('div', { className: 'dpc-warn-evidence' },
                      h('span', { className: 'dpc-warn-prefix' }, t(item.code === 'missing-numbers' ? 'warn.evidence.original' : 'warn.evidence.added')),
                      ...item.evidence, item.more)
                    : null,
                )),
                h('p', { className: 'dpc-warn-advice' }, t('warn.advice')),
              ) : null,
            ));
          }
          // A failed/limited version offers its own retry, leaving the other
          // candidates untouched.
          if (canRetrySelected && selectedId !== null) {
            chunks.push(h('button', {
              key: 'retry', type: 'button', className: 'dpc-secondary dpc-retry', onClick: retrySelected,
            }, t('panel.retry-one')));
          }
          let bodyNodes;
          if (text === '') {
            bodyNodes = h('span', { className: 'dpc-status' }, t('view.empty-failed'));
          } else if (view === 'changes' && fatal.every((issue) => issue.code === 'missing-facts') && selected.ok === true) {
            const diff = diffFor(selected);
            bodyNodes = diff !== null ? diffNodes(diff, 'main-') : text;
          } else {
            bodyNodes = text;
          }
          chunks.push(h('div', { key: 'text', className: 'dpc-body', role: 'region', tabIndex: 0, 'aria-label': t('view.preview-aria') }, bodyNodes));
          chunks.push(renderViewRow(h('span', { className: 'dpc-meta' }, t('meta.chars', { before: Array.from(snap.baseDraft).length, after: Array.from(text).length }))));
          if (fatal.length === 0 && selected.ok === true && warnings.length === 0) {
            chunks.push(h('p', { key: 'okmsg', className: 'dpc-status' }, t('view.all-ok')));
          }
          return h(React.Fragment, null, chunks);
        };

        const useFixed = portalEnabled && placement !== null;
        const panelStyle = useFixed
          ? {
            left: `${placement.left}px`,
            top: placement.top !== null && placement.top !== undefined ? `${placement.top}px` : 'auto',
            bottom: placement.bottom !== null && placement.bottom !== undefined ? `${placement.bottom}px` : 'auto',
            width: `${placement.width}px`,
            maxHeight: `${placement.maxHeight}px`,
          }
          : undefined;
        const panel = h('div', {
            className: 'dpc-panel',
            ref: panelRef,
            'data-dpc-placement': useFixed ? 'fixed' : 'anchored',
            'data-dpc-side': useFixed ? placement.placement : 'above',
            style: panelStyle,
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': t('panel.title'),
            tabIndex: -1,
            onMouseDown: (event) => event.stopPropagation(),
            onClick: (event) => event.stopPropagation(),
          },
            h('div', { className: 'dpc-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' },
              [liveText, snap.note?.text ?? '', copied ? t('apply.copied') : ''].filter((s) => s !== '').join(' ')),
            h('div', { className: 'dpc-head' },
              h('div', { className: 'dpc-headmodel' },
                h('span', { className: 'dpc-title' }, t('panel.title')),
                h('span', { className: 'dpc-modelstatus', 'data-unavailable': fixedMissing ? 'true' : 'false' },
                  h('button', {
                    type: 'button', className: 'dpc-modelbtn', ref: modelBtnRef,
                    'aria-haspopup': 'menu', 'aria-expanded': modelMenuOpen ? 'true' : 'false',
                    'aria-controls': modelMenuOpen ? modelMenuId : undefined,
                    'aria-label': `${modelBtnTitle} — ${t('model.menu-aria')}`, title: modelBtnTitle,
                    disabled: !hasSession,
                    onClick: () => {
                      const willOpen = !modelMenuOpen;
                      setModelMenuOpen(willOpen);
                      if (willOpen && (modelConfig.catalogStatus === 'error' || modelConfig.catalogStatus === 'idle')) void loadModelConfig();
                    },
                  },
                    h('span', { className: 'dpc-modelbtn-text' }, `${t('model.label')}：${modelStatusText}`),
                    h('span', { 'aria-hidden': true }, '▾'),
                  ),
                ),
              ),
              h('span', { className: 'dpc-sub', title: snap.model }, snap.model || ''),
              snap.busy
                ? h(React.Fragment, null,
                  h('button', { type: 'button', className: 'dpc-iconbtn', onClick: () => cancelRun(sessionId, locale), title: t('panel.cancel') }, t('panel.cancel')),
                  h('button', { type: 'button', className: 'dpc-iconbtn', onClick: () => closeRun(sessionId, { locale }), 'aria-label': t('panel.close'), title: t('panel.close') }, h(CloseIcon)),
                )
                : h('button', { type: 'button', className: 'dpc-iconbtn', onClick: () => closeRun(sessionId, { locale }), 'aria-label': t('panel.close'), title: t('panel.close') }, h(CloseIcon)),
            ),
            modelMenuOpen
              ? h('div', { ref: modelMenuRef }, h(OptimizerModelMenu, {
                t, menuId: modelMenuId, labelId: undefined, model: modelState.model, catalog, status: modelState.catalogStatus,
                currentModel: sessionModelName || (sessionModel === undefined ? '' : sessionModel.model),
                anchor: 'panel',
                onPick: (next) => {
                  setModelMenuOpen(false);
                  modelBtnRef.current?.focus?.();
                  if ((next === null && modelState.model === null) || (next !== null && modelState.model !== null && next.provider === modelState.model.provider && next.model === modelState.model.model)) return;
                  void saveModelConfig(next, locale, sessionId);
                },
                onClose: () => { setModelMenuOpen(false); modelBtnRef.current?.focus?.(); },
              }))
              : null,
            fixedMissing
              ? h('div', { key: 'model-missing', className: 'dpc-notice', 'data-tone': 'warn', role: 'status' }, t('model.unavailable'))
              : null,
            h('div', { className: 'dpc-tabs', role: 'tablist', 'aria-label': t('panel.tabs') },
              strategies.map((strategy, index) => {
                const candidate = snap.candidates[strategy.id];
                const isPending = candidate === undefined || candidate.pending === true;
                const state = isPending ? 'running' : candidate.ok === true ? 'ready' : 'bad';
                const label = strategy.label;
                const diff = state === 'ready' ? diffFor(candidate) : null;
                const warnings = state === 'ready' ? warnCountOf(candidate) : 0;
                const aria = diff !== null
                  ? t('tab.aria-with-diff', { label, added: diff.added, removed: diff.removed })
                  : t('tab.aria', { label });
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
                  'aria-label': aria,
                  title: warnings > 0 ? t('tab.badge-warn-title', { count: warnings }) : undefined,
                  onClick: () => choose(strategy.id),
                  onKeyDown: (event) => onKeyDownTabs(event, index),
                },
                  h('span', { className: 'dpc-dot', 'aria-hidden': true }),
                  h('span', null, state === 'running' ? t('tab.busy', { label }) : state === 'ready' ? label : t('tab.failed', { label })),
                  ...badgeList(candidate, state),
                );
              }),
            ),
            h('div', { className: 'dpc-panelscroll' },
              renderNotice(),
              h('div', { id: 'dpc-tabpanel', role: 'tabpanel', className: 'dpc-panelbody', 'aria-labelledby': selectedId ? `dpc-tab-${selectedId}` : undefined, 'aria-busy': snap.busy === true || snap.phase === 'running' ? 'true' : undefined },
                selected !== undefined && selected.pending !== true && typeof selected.description === 'string' && selected.description !== ''
                  ? h('p', { className: 'dpc-desc' }, selected.description)
                  : null,
                renderBody(),
              ),
            ),
            h('div', { className: 'dpc-foot dpc-actions' },
              canReplace && adoptedNow
                ? h('button', { type: 'button', className: 'dpc-secondary', onClick: undo }, t('apply.undo'))
                : null,
              canReplace && !adoptedNow
                ? h('button', { type: 'button', className: 'dpc-primary', onClick: adopt, title: draftChanged ? t('apply.stale') : undefined }, draftChanged ? t('apply.stale-action') : t('apply.use'))
                : null,
              canReplace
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
              settled
                ? h('button', { type: 'button', className: 'dpc-link', onClick: regenerate, disabled: snap.busy }, t('panel.retry-all'))
                : null,
            ),
            draftLost
              ? h('div', { className: 'dpc-notice', role: 'status' },
                h('strong', null, t('draft.lost')),
                h('button', { type: 'button', className: 'dpc-link', onClick: restoreDraft }, t('draft.restore')),
              )
              : null,
            draftChanged && canReplace && !adoptedNow
              ? h('p', { className: 'dpc-status', role: 'status' }, t('apply.stale'))
              : null,
            h('p', { className: 'dpc-status' }, draftChanged ? t('panel.stale-tip') : t('panel.tip')),
            h('p', { className: 'dpc-status', 'aria-label': t('shortcuts.aria') }, t('panel.shortcuts', { mod })),
          );
        const content = useFixed
          ? createPortal(h(React.Fragment, null, h('style', null, CSS), panel), document.body)
          : h(React.Fragment, null, h('style', null, CSS), panel);
        return content;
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
      // Test-only surface (enabled by test/client.test.mjs before the factory
      // runs); the module loader ignores extra keys on the registration.
      ...(typeof window !== 'undefined' && window.__DPC_TEST__ === true
        ? { __test__: { store, recordFor, startRun, retryCandidate, closeRun, cancelRun, reopenRun, finishOnSend, createSubmitWatch, pruneSessions, pruneRestingRuns, toastOf, toastEntryOf, runToastAction, undoClose, showToast, clearToast, writeDraft, diffSummary, modifierLabel, DICT, MAX_RESTING_RUNS, computePanelPlacement, createPortal } }
        : {}),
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
