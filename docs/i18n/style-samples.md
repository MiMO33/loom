# 翻译语体样例（style samples）

本文件提供翻译语体的参考样例：每组样例包含一段英文原文和一段人工定稿的中文译文，覆盖本仓库文档的主要文体。**译文的语气和行文风格以这些样例为准**——具体样例优先于抽象的文字描述，但术语表、内容准确性与结构规则仍然优先。翻译或评审时请参照最接近的文体样例。本文件本身是中英对照文档，不参与配对（见 [README.md](README.md) 排除清单）。

维护方式：人工评审确认新的示范段落后，追加到对应文体下；发现表意、结构或术语有问题时直接修正。新增或修改样例均需通过 PR 评审。

## ① 架构叙述

> This document describes the architecture of the DeepSeek Harness — the foundation of **DeepSeek Code**. The governing principle, from the microkernel design discussion: **everything is a plugin**. The core is deliberately tiny — a handful of abstract services plus one concrete loop plugin (`dsh-agent-loop`) — and every product feature is a plugin against the extension API described here, without modifying the loop.

本文介绍 DeepSeek Harness 的整体架构，它是 **DeepSeek Code** 的基础。微内核设计讨论确定了核心原则：**一切皆插件**。内核保持精简，只包含少量抽象服务和一个具体的循环插件 `dsh-agent-loop`；所有产品功能都基于本文定义的扩展接口实现为独立插件，不需要改动主循环。

> Dependency rule: extension plugins depend on interfaces, never on `dsh-agent-loop` (the loop is swappable); composition bundles such as `dsh-base` and `dsh-sdk-minimal` may assemble the concrete loop.

依赖规则：扩展插件只依赖抽象接口，不能直接依赖 `dsh-agent-loop`（主循环可以替换）；`dsh-base` 与 `dsh-sdk-minimal` 等组合包可以组装具体的循环插件。

## ② 防御模式规则

> Hard-won bug-class rules: each pattern below is a class of defect that actually shipped or nearly shipped here, stated as the rule that prevents its recurrence. Read this before writing lifecycle, concurrency, subprocess, or teardown code.

以下是从实际问题中总结出的防错规则：每条规则都对应一类曾经出现或险些合入的缺陷，用来避免同类问题再次发生。编写生命周期、并发、子进程或资源清理代码前，请先阅读本文。

> **Dispose must reach quiescence, not just request it** — Await child exit after killing or aborting. Optional notifications may stop early; resources and listeners needed for completion or final persistence must survive until consumers settle.

**dispose（资源释放）必须等待任务完全停稳，不能只发出终止请求就返回**：发送终止或中止信号后，要等待子进程退出。可选的通知可以提前停止，但完成收尾或最终持久化所需的资源和监听器必须保留到消费方处理完毕。

> **Async state is not synchronous state** — `agent.followup()` does not flip status before returning; a background job's completion races turn boundaries; `reader.close()` fires for both EOF and disposal. Never gate control flow on a status you only just requested — drive lifecycle off the events/promises that actually fire (`agent/status`, `task.done`), and observe the transition (saw `running` THEN `idle`) instead of treating status as a per-follow-up result: several queued follow-ups run as consecutive turns under one `running` interval, while cancellation or disposal can discard unstarted items.

**异步状态不等同于同步状态**：调用 `agent.followup()` 不会在返回前立即改变状态；后台任务的完成时间可能与轮次边界交错；`reader.close()` 在读到文件末尾和释放资源时都会触发。不要把刚刚请求的状态变更当成已经生效并据此控制流程；生命周期逻辑应当依据实际触发的事件或完成的 promise（`agent/status`、`task.done`），并观察完整的状态转换（先看到 `running`，再看到 `idle`），不要把状态当成单次 `followup()` 的执行结果：排队的多次 `followup()` 会在同一个 `running` 周期内作为连续轮次执行，而取消或释放资源可能丢弃尚未开始的排队项。

## ③ 测试政策清单

> **Prefer the real implementation over a mock** — Mock only genuinely expensive or non-deterministic dependencies (the LLM adapter, the network, the clock); keep everything downstream real. A hand-rolled stand-in proves the bridge moves bytes, not that the shipping tool behaves as asserted — the two drift while the test stays green.

**优先使用真实实现，少用 mock**——只对开销大或结果不确定的依赖使用 mock（如 LLM（大语言模型）适配器、网络、时钟），其余下游代码一律运行真实实现。手写的替身只能证明调用链路传了数据，不能证明实际交付的工具行为正确；就算真实代码和替身脱节，测试也依然会显示通过。

## ④ 机制描述

> Blob hashes, not commit hashes, so the record is computable for files edited in the same PR (`git hash-object foo.md`) and consistency is a pure content comparison. The recorded hash also recovers the exact last-confirmed text of either side (`git cat-file -p <hash>`), so an out-of-sync pair is updated by diffing the edited side against its last-confirmed state and patching the counterpart minimally — never by re-translating whole files.

记录文件保存的是文件内容的 blob hash，而非 commit hash。这样在同一个 PR 里修改文件后，可以直接通过 `git hash-object foo.md` 算出新的 hash，只对比文件内容就能判断是否同步。借助记录下的 blob hash，还可以用 `git cat-file -p <hash>` 取出上次确认时的原文。当双语文档不同步时，只需把修改侧与上次确认的版本做对比，按差异局部更新另一侧译文即可，不需要整篇重新翻译。

## ⑤ 政策声明

> The gate's limit, stated plainly: a green gate means the pair was confirmed consistent at these exact contents, not that the confirmation was sound. It checks hashes and Markdown structure; it cannot judge whether the two sides actually say the same thing — that is the reviewer's half of the contract. A re-recorded pair with a sloppy counterpart passes the gate; it must not pass review.

门禁的作用边界很清楚：门禁通过只代表这组文档在当前内容上做过同步确认，不代表翻译内容本身准确。它只检查 hash 和 Markdown 结构，无法判断两边表达的意思是否真正一致——这部分由评审人把关。翻译粗糙的文档只要重新生成了记录就能通过门禁，但不能通过人工评审。

## ⑥ 论证对照

> Comparing git timestamps of the pair (no record) — rejected: formatting-only edits would false-positive, and a counterpart committed after an unrelated edit would false-negative; content identity is the only signal that means what the gate claims.

对比双语文件的 git 时间戳（不保存记录文件）——未采用：只改格式会造成误报，而在无关修改之后提交译文又会导致漏检；只有直接比对文件内容，才能准确反映两边是否同步。

## ⑦ 统一要求（长段拆分示范）

> **Universal requirement**: every in-scope document merges as a complete bilingual pair. The manifest contains only explicit exclusions: it has no per-file rollout list, date cutoff, or README-specific policy class. […] Pairing is a continuing obligation: every later edit to either side updates the counterpart and consistency record in the same change.

**统一要求**：每篇纳入范围的文档合入时都必须带有完整的双语配对。manifest（元数据清单）只记录明确的排除项，不设分批推进名单、时间分界线或针对 README 的特殊规则。（……）双语配对需要持续维护：后续修改任意一侧时，都必须在同一次变更中更新对侧文件和一致性记录。

## 从样例提炼的要点

- 采用清晰、平实的技术文档写法：主谓完整、表意明确，不口语化，也不端架子。
- 补全句子的执行主体：英文里的被动句和抽象主语，在中文里尽量明确写成「系统、门禁、工具、评审人」。
- 用常见的中文工程说法代替生硬直译：比如 false positive/negative 译为「误报／漏检」，ratchet 译为「只向前收紧、不倒退放宽」，reviewable act 译为「可供评审检查的操作」。
- 比喻要改写成直白的表述：比如 bilingual from birth 译为「从创建起就保持双语同步」，grandfathered 译为「历史存量豁免」。
- 文档类别名称用中文并在首次出现时括注英文：如「实操手册（cookbook）」「事故复盘（postmortem）」；指目录名或文件路径时保留代码体英文。
- 长段按意思拆分，一段讲一件事；过长的名词修饰语拆成自然的动词短句。
- 语句通顺不能以漏译为代价：原文的每一层意思、条件和限制都要交代清楚。
- 样例若与 [terminology.md](terminology.md) 不一致，以术语表为准：收录样例前先按术语表统一用词（例如 agent、mock、LLM 保留英文，cancellation 译为「取消」）。
- 代码标识符在译文中保留行内代码原样，不要改写成中文；自检时需逐句核对。
