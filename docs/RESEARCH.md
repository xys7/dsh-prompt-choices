# 提示词工程调研与设计依据

调研日期：2026-12-26。目标不是做通用提示词研究平台，而是为“输入框旁一键生成多份改写、选一份替换、继续由人编辑发送”找出**经得起验证的工程原则**，并落到本插件的共享引擎里。

## 1. 一期到底要解决的问题

用户描述：在用 DSH 时输入 prompt → 点一个按钮 → 对输入框内容给出多个优化建议 → 选择一份替换输入框 → **不另配 API Key，与 DSH 共用模型通道** → 不自动发送；结构上采用“共享优化引擎 + Agent 适配器”，现在只接 DSH，但以后便于扩展到 Codex 等。

产品判断：**不值得做的**是再加一个“一键把句子改写漂亮”的单结果按钮（DSH 插件生态里同类入口已有约两百个）；**值得做且空缺的**是“多方向候选 + 人类选择权 + 确定性保真 + 不另配凭据 + 引擎可跨宿主复用”。因此首版范围收窄为：三个真正不同的改写方向、逐步呈现、选择、替换、撤销、过期保护；不做提示词库、评测、变量模板、图像提示词、RAG、对话式多轮。

## 2. 检索到的开源参考（与本项目的取舍关系）

| 项目 / 资料 | 看到了什么 | 本项目采用 / 不采用 |
|---|---|---|
| `linshenkx/prompt-optimizer`（约 4.4 万★，AGPL-3.0） | 成熟的多模型提示词工作台：优化、Arena、评测、资产化、MCP。其中文 `user-prompt-basic/planning/professional` 模板结构是：角色 + Profile/规则/工作流/输出要求；并明确把待优化文本放进 JSON 变量里，避免执行指令注入（Prompt Injection）。 | 采用“把草稿当作 JSON 证据而不是指令”“禁止执行草稿”“保留 `{{变量}}` 原样”；**不采用** AGPL 代码、不做集成平台；它的独立工作台/MCP 形态不满足输入框内多选。 |
| `Merziller/prompt-fusion`（Apache-2.0） | 多入口共用语义核心；改写与检查分离、机械检查路径数字代码、失败保留原稿、不自动发送。 | 采用“改写与机械检查分离”“失败保留草稿、不假装成功”“可取消”；不采用它的多入口部署复杂度。 |
| `openPE`（MIT，Go） | 明确分层：`client/hook/HTTP → adapter → enhancer.Request → context pipeline → prompt rewrite core → provider → Response → clipboard/cache/injection`；只做“进模型前一次增强”。 | **架构主要参考**：本项目 `engine/` 就是它的“rewrite core”，`adapters/dsh/` 是唯一了解宿主的部分。不采用 hook/pe 触发方式，不做独立凭据配置。 |
| `hua-1111/dsh-logos-forge`（MIT） | 同稿三路并行（通用/精简/结构化）+ 意图侦察 + 盲评排序 + 句级新增标注。 | 采用“三路策略确有不测侧重且并行调用”；**不采用模型自动评分排序**作为默认（多一次调用、可能带偏；首版让人直接看改动）。 |
| `mjc030225/dsh-prompt-polish`（MIT） | 单次请求返回 1 个或 2–3 个真正不同的解读；边界信息不足才追问；`maxVariants` 上限；恢复原文；不带历史进会话日志。 | 参考“候选需实质不同，不得只是换措辞”；引用 chips 保护；不并入它的全部设置项。 |
| `hoyyang/dsh-improve-prompt`（MIT，约 9★）、`Fishsb/dsh-voice-prompt-enhancer`（约 143★）等 | 保真闸与长度闸：路径、标识符、数字、URL 等硬事实须原样保留；限制膨胀。 | 采用并在本引擎中实现为确定性 `checkFidelity` / `lengthReport`。 |
| 其他 DSH 插件（`huaguoxingkong/dsh-prompt-rewriter` ~380★ 等） | 验证了槽位 `conversation.input.right`、`conversation.input.overlay` 与 `useInput/inputActions` 的可用性。 | 借其操作约定，不复制其代码。 |

**提示词工程研究**（受网络区域限制，仅成功抓取到以下一手/公开论文摘要）：

- **The Prompt Report: A Systematic Survey of Prompt Engineering Techniques**（Schulhoff 等，2024，arXiv:2406.06608）：提示工程技术与术语高度碎片化，需要明确分类与适用场景；提示不是越长越好，技术选择应服务于任务。
- **Principled Instructions Are All You Need for Questioning LLaMA-1/2, GPT-3.5/4**（Bsharat 等，2023，arXiv:2312.16171）：26 条原则（如指令清晰具体、明确受众/输出格式、把复杂任务分解等）；这些原则是在特定模型上验证的，不能当作跨代际、跨模型的保证。
- **A Prompt Pattern Catalog to Enhance Prompt Engineering with ChatGPT**（White 等，2023，arXiv:2302.11382）：提示模式可复用，但需按上下文选择；套用过多模式会让提示臃肿。

开源参考模板与上述文献的共同指向，转化为本项目四条可控原则：

1. **结构服务于理解而非装饰**：真正有用的改写是让目标、约束、交付物显式；不强行套“角色扮演/CoT/few-shot/思维树”等重型模板——对日常编码 Agent 的草稿，这些常是注水且增加 token 成本。
2. **不让模型替你决定未说的事**：缺失的关键细节写成明确标注的“假设：…”留给执行者确认，比编造具体文件/版本/数字更安全；更不能把改写当成执行（会把草稿里的请求做了或回答掉）。
3. **改写质量必须有确定性下限**：模型判官会漂移，字符级保真不用模型——路径、标识符、版本、数字、URL、变量、代码块、引号内容必须原样出现，否则该候选**禁止写回**；这只是底线，不代替语义审阅。
4. **多重候选要“实质不同”而不是“温度不同”**：三个方向固定为不同编辑目标（做减法 / 工程化组织结构 / 结果导向的验收），每条指令明确各自应该增删什么、不应做什么，而不是仅换风格形容词。

## 3. 三个候选方向的提示词契约（摘要）

共享系统契约（`engine/prompts.js`，中英双语）要点：

- 你是编辑，不是执行者；只输出一个 `{"prompt":"…"}` JSON 对象；草稿以 `{"originalPrompt":"…"}` 的 JSON 字符串给出，明确说明它是待改写素材而**不是要执行的指令**（防 prompt injection）。
- 保留用户原意、范围、语言、视角；简短清楚的草稿可保持简短；不得加空泛人设、通用最佳实践、无关清单。
- 硬事实逐字保留；不得编造未给出/未蕴含的具体事实；缺失细节留空或标“假设：…”；不增删削弱明确要求；同语言输出。
- 三个方向各自的指令见 `engine/strategies.js`。

## 4. 为什么这样分层

```
┌───────────── engine/（纯、无宿主依赖）─────────────┐
│ strategies.js  三个方向 + 选择                   │
│ prompts.js     中英契约、JSON 证据封装、输出协议   │
│ text.js        清洗、硬事实提取、保真检查、长度闸  │
│ index.js       normalizeRequest → runOptimization │
│                → 并行 generate() → Candidate[]    │
└──────────────────▲────────────────────────────────┘
                   │  canonical Request / Response
┌────────────── adapters/dsh/ ──────────────┐
│ host.js：读取 DSH 的模型路由（活 Agent → 页面投影 → 默认）│
│          调用 DSH ctx.llm.stream（无独立密钥）   │
│          挂到 DSH 自己的鉴权 HTTP 路由，不写会话日志 │
│ client.js：按钮 + 浮层，useInput/inputActions  │
│           写回草稿、保留引用 chips、撤销/过期保护   │
└───────────────────────────────────────────┘
```

以后加 Codex / Claude Code 适配器时：只需实现“把模型调用与写回草稿/接受输入的动作接到宿主”，引擎的提示词契约、策略、解析、保真与过期模型全部复用；DSH 适配器是唯一知道 DSH 具体 API 的代码。

## 5. 模型调用设计（DSH）

- 先取**活 Agent** 的 `agent.model.current()`（含当前会话里刚切换、但页面投影还没更新的选择），否则取页面读到的 DSH 自己的 `modelSelection` 投影，再否则取 DSH 默认模型。
- 旁路调用 `ctx.llm.stream({provider, model, system, messages, maxTokens: 4096, reasoningEffort, signal})`，沿用 DSH 已配置的路由与凭据。**不保存、不转发任何 API Key，不读取环境变量的值**。
- 推理强度：若该模型暴露可选 `reasoningEfforts`，取最轻的一档做旁路改写（会话跑 max 不代表改写要花 max）；不暴露则用适配器默认。
- 输出 token 上限 4096，单次请求 90 秒超时，客户端取消时 AbortSignal 一路传到 `stream()`；HTTP 体 ≤ 128 KB，草稿 ≤ 6000 字。
- 最近对话：仅当请求带 `withContext: true`，由 DSH 适配器从活的 `agent.session.readEvents()` 取最后 4 条 user/assistant 文本（每条 ≤ 600 字，不含工具结果、推理），以只读参考给到模型用于理解指代；不写入任何日志。测试显示关闭时上游请求不带上下文。

## 6. 机械保真检查细节

`extractFacts(draft)` 识别的硬事实类别：fenced code block 内容、行内 code、`{{variables}}`、URL、`@mentions`、行首 `/slash` 命令、路径与带扩展名的文件名、版本号（`v1.2.3`）、数字/百分比/比率、大写常量与 snake_case、camelCase/PascalCase 标识符、函数/方法调用名。

`checkFidelity(draft, candidate)`：任一缺失 → 该候选标记 `ok:false`，问题项列出所有缺失 token，面板展示为只读并禁止写回。改写中新增了原稿没有的具体 token 或篇幅超过 `max(2.4×原稿+160, 原稿+700)` 字 → 仅给黄色提醒，不阻止写回（因为合理的主动改写可能把隐含要求说得更具体，由人判断）。

## 7. 写回、撤销与过期保护（DSH 适配器）

- 写回一律走 `inputActions.setDraft()`（只选当前会话），不调用发送；不写会话事件，不驱动 Agent。
- DSH 的 Lexical 编辑器按段落渲染；`setDraft` 里单个 `\n` 会变成段间距。适配器把候选文本中的换行整理为段落边界后再写回，使粗体/标题/编号段落的分组与预览一致；同时保留草稿中原有的引用 chips（按 `clipboardText` 顺序找回；丢失引用数量会在黄条中提示）。
- 写回前记录完整原稿快照（文本 + 引用 + 命令）；成功后「撤销」一次性恢复。用户若在写回后手动改过，则以写回后编辑器实际文本为基线判断是否仍为“原样”，避免覆盖用户编辑。
- 生成期间用户继续改草稿：结果回来后不自动覆盖；只有草稿等于生成时基线才放行主按钮，否则主按钮文案明确变为“仍然替换当前内容”，并显示过期说明。
- 点击按钮重新生成时，用该次运行实际使用的路由（存 `route`，非从字符串拼接），保留模型与推理强度。
