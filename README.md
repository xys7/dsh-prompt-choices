# dsh-prompt-choices · 提示词多选

给 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的输入框加一个小按钮：**用你当前会话已经在用的 DSH 模型**，把草稿同时改写成三份不同方向的提示词；你点选一份写回输入框，看高亮改动，继续编辑或自行发送。

轻量、无独立服务、无独立密钥、不自动发送。采用“共享优化引擎 + Agent 适配器”：现在只有 DSH 适配器，后续接 Codex、Claude Code 等不改引擎。

## 功能

- **输入框旁「✦ 优化」按钮**（在工具行右侧、模型选择器左边），点击后一次并行生成三份候选：
  - **精准直给**：删去废话和歧义，让目标一眼可见；
  - **结构清晰**：紧凑的任务说明（目标 / 要求 / 交付物），缺的关键细节显式标为「假设」；
  - **目标导向**：先讲清最终要达成的结果，再补可验证的完成标准与隐含边界情况。
- **候选标签**逐项出现（生成中 → 就绪 / 未通过），选中的一份显示完整内容与改动高亮（新增绿底、删改删除线；可切「纯文本」）。
- **点「用这一版替换输入框」**才改动草稿，**不会发送**。
- **撤销**一键恢复原稿。写回后若你手动改过，不再提供撤销，避免覆盖你的编辑。
- **过期保护**：生成期间改了草稿，结果不会自动覆盖；必须由你点「仍然替换当前内容」。
- **机械保真检查**：改写丢失原稿中的路径、文件名、代码、命令、URL、`@引用`、`{{变量}}`、标识符、数字、版本号等具体事实时，该候选禁止写回并列出缺失 token；新增了原稿没有的具体内容或篇幅膨胀给黄色提醒供核对。
- **结合最近对话**：默认带上当前会话最近最多 4 条 user / assistant 纯文本消息（每条截 600 字，不含工具结果、推理、附件或工作区文件），仅用于理解“刚才那个”“继续上面”之类指代，不改写历史内容。
- **不另配 API Key**：通过 DSH 自己的 `ctx.llm` 服务走当前会话/默认模型路由及凭据；插件不保存、不读取、不转发密钥。若模型支持推理强度档位，旁路改写自动取最轻一档，避免用会话的 `max` 档做小改写拖慢或耗尽输出。
- 支持主题令牌（明/暗随 DSH），中英界面。

## 环境要求

- DeepSeek Harness `0.3.0-rc.5`（在桌面版 Web 输入框验证；`package.json` 的 `engines.dsh` 为 `^0.3.0-rc.5`）。
- 无需构建、无第三方运行时依赖；需要 pnpm 的安装方式要求 pnpm 在 PATH 中。

## 安装

1. 把本目录放到任意位置（目录名 `dsh-prompt-choices`）。
2. 打开 DSH **插件 → 添加插件 → 本地目录**，选择本目录；或在终端执行：

```sh
dsh plugin --profile <profile> add /absolute/path/to/dsh-prompt-choices
```

把 `<profile>` 换成你的 profile（如 `desktop` 或 `web`）。从 GitHub 克隆后安装同样可行：

```sh
git clone https://github.com/xys7/dsh-prompt-choices.git
dsh plugin --profile desktop add ./dsh-prompt-choices
```

3. 如果插件没有自动启用：到 **插件** 页启用 **Prompt choices / 提示词多选**。
4. 刷新页面或重启 DSH；新开对话，在输入框写草稿，点「优化」。

> 安装提示：如果本地 profile 里还有**以文件夹直放、未发布到 registry 的其他插件**，直接用 `pnpm add` / 插件管理器安装新包时，pnpm 可能把这些本地目录移到 `node_modules/.ignored` 并因 registry 找不到而失败。遇到时把目录移回 `node_modules/<name>`，并改为手动 `link:` 注册本插件（在 profile 的 `package.json` 的 `dependencies` 加 `"dsh-prompt-choices": "link:/absolute/path/to/dsh-prompt-choices"`、`dsh.profile.bundles` 末尾追加 `"dsh-prompt-choices"`，在 `node_modules/` 建同名软链到本目录），然后刷新或重启。
>
> 装好后如需更新：以 `link:` 方式安装的，改源码后刷新页面（客户端代码）或重启 DSH（宿主代码）即可。

## 使用

1. 在输入框输入草稿（最多 6000 字）。
2. 点工具栏里的「✦ 优化」（空输入会提示“先输入一些内容”；等待时按钮显示“优化中…”）。
3. 看三份候选；点标签或键盘 ←/→ 切换；「改动高亮 / 纯文本」切换视图。
4. 点「用这一版替换输入框」→ 草稿被替换，面板底部出现「撤销，恢复我的原稿」。
5. 继续编辑或点 DSH 原生发送按钮。要重新生成，点「重新生成」。点「取消」或 `Esc` 结束当前轮（已取消的迟到响应不会再改动草稿）。

## 界面预览（隔离实验环境，模型为本地 mock）

| 三份候选 + 改动高亮（暗色） | 替换输入框后（可撤销） |
|---|---|
| ![options](docs/screenshots/01-options-dark.png) | ![applied](docs/screenshots/02-applied-dark.png) |

| 生成中 | 草稿被改后的过期保护 | 亮色主题 |
|---|---|---|
| ![running](docs/screenshots/05-running.png) | ![stale](docs/screenshots/04-stale-warning.png) | ![light](docs/screenshots/03-options-light.png) |

## 项目结构

```text
dsh-prompt-choices/
├── engine/                # 与宿主无关的共享优化引擎
│   ├── strategies.js      # 三个改写方向（精准直给 / 结构清晰 / 目标导向）
│   ├── prompts.js         # 中英系统契约、JSON 证据封装、输出协议
│   ├── text.js            # 回复清洗、硬事实提取、保真检查、长度闸
│   └── index.js           # normalizeRequest → runOptimization → Candidate[]
├── adapters/dsh/host.js   # DSH 适配器：解析会话模型路由、调 ctx.llm.stream、鉴权路由
├── client.js              # DSH 输入框按钮与浮层（生成/选择/高亮/替换/撤销/过期保护）
├── index.js / cordis.patch.yml / locale / icon.svg / package.json
├── test/                  # node:test 自动化测试
└── docs/                  # 设计依据、插件详情页、E2E 断言与截图
```

- 引擎不依赖任何 DSH API：`engine/` 只处理 canonical Request / Candidate 数据与字符串，新增 Codex / Claude Code 适配器时实现“取模型调用、写回/交付输入”的两端即可复用全部策略与保真检查。
- DSH 适配器通过 `ctx.llm.stream` 使用 DSH 已配置的模型路由与凭据；推理强度取所声明档位中最轻的一档；不写会话日志、不发送消息。
- 详细调研与设计依据见 [docs/RESEARCH.md](docs/RESEARCH.md)。

## 验证

- **引擎与适配器测试**（23 项，全部通过）：

  ```sh
  node --test test/*.test.mjs
  ```

  覆盖：三策略并行与方向不同、部分失败仍返回可用候选、取消、保真拦截与提醒、代码块/URL/路径/标识符/版本提取、JSON 围栏与纯文本容错、推理强度取最轻、模型路由优先级、真实 HTTP 收发、超时 504、401/403 拒绝、近期上下文读取与上限等。

- **真实 DSH 实例 E2E**（22 项断言全部通过，0 控制台错误）：在隔离的 web profile 中用真实 headless Chrome 走完整流程——空草稿提示、输入、优化、三候选切换、箭头键切换、纯文本视图、写回、撤销恢复精确原文、手改后不能再撤销、关闭面板、生成中改草稿的过期保护、取消后迟到响应不生效、Esc 关闭。**模型上游使用了一个仅限测试的本地 OpenAI 兼容 mock 网关**并经 DSH 真实 `llm-pi-ai` 适配器调用（真实流式，三次调用分别带三个系统契约）；截图见 `docs/screenshots/`，断言结果见 `docs/E2E-RESULT.json`。
- **真实 DSH 桌面实例**：已确认插件加载，客户端槽位 `conversation.input.right#prompt-choices` 与 `conversation.input.overlay#prompt-choices-panel` 均为 active；路由 `/plugin/prompt-choices/optimize` 未认证返回 401（DSH 默认“required”校验生效）。
- **尚未用真实模型在线验证**：真实模型提供商的在线端到端需要在 DSH 页面里点一次「优化」确认；所有代码链路由 DSH 真实适配器 + 本地 mock 网关证明。

## 限制

- 目前仅提供 DSH 的 Web / 桌面 Web 输入框适配器。
- 只处理输入框文本与其中的引用标记；不读取工具结果、附件、图片或工作区文件。
- 模型对“是否补全隐含要求”的判断可能偏离偏好；不满意可切换方向、修改草稿后重新生成。
- 项目处于早期版本（0.1.0），接口与槽位依赖 DSH `0.3.0-rc.5`，升级 DSH 时可能需要适配。

## 许可

[MIT](LICENSE)。提示词契约与实现为本项目原创；调研参考见 [docs/RESEARCH.md](docs/RESEARCH.md)，未复制 AGPL 项目代码。
