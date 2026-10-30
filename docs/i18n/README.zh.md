# 双语文档

[English](README.md) | 中文

本仓库的文档供项目内外的开发者和 agent（智能体）阅读，因此范围内的每篇文档都同时维护英文和简体中文版本。本页说明配对约定、检查规则、覆盖范围与排除项；[translation-rules.md](translation-rules.zh.md) 说明具体的翻译规范；[terminology.md](terminology.md) 是统一的术语表。

## 配对约定

- **中英文具有同等效力。** 文档可以先用任意一种语言编写和评审，另一篇由它翻译而来。两个文件没有主次之分，唯一的要求是两边表达相同的意思。
- **每组文档包含同目录下的三个文件。** 英文 `foo.md`、中文 `foo.zh.md` 和一致性记录 `foo.i18n.yaml` 放在同一目录下。不按语言分目录，不建独立的翻译仓库，也不用中英混排的单个文件。整组文件必须一起合并，PR（Pull Request）不能只提交其中一种语言而遗漏另外两个文件。
- **一致性记录。** `foo.i18n.yaml` 按标题分节记录状态，每个包含双语正文的标题分节对应一条记录。键名是该分节英文标题 slug 拼成的路径（第一个标题之前的内容记为 `/`；重名路径依次加 `~2`、`~3`……），键值分别记录该分节中英文块与中文块的 hash：

  ```yaml
  /foo:
    en: 41d772192075e133
    zh: dda91c6c670cfd9d
  /foo/usage:
    en: 86940bea4a3c7ed6
    zh: de78429597783c7f
  ```

  一侧的第 `i` 个分节对应另一侧的第 `i` 个分节。每侧的 hash 覆盖该分节下的全部顶层块，只跳过围栏代码块和自动生成区域——门禁已经要求这两类内容在两侧完全一致；其余内容即使文字碰巧相同也会计入 hash。如果某个分节没有任何需要计入 hash 的块，就不会生成条目。重新生成自动区域或在两侧同时修改代码块不会改变记录；修改不同分节只会改动记录文件中对应的行，因此 Git 默认的文本合并（包括 GitHub 的自动合并）可以直接合并这些修改。只有两个分支同时修改了同一分节内计入 hash 的内容时，记录文件才会产生冲突，此时解决 Markdown 冲突后重新生成记录即可。当双语文档不同步时，只需根据修改侧的 diff 局部更新对侧文件，不要整篇重译；门禁会列出所有有变动的分节。两侧内容对齐后，运行 `npm run verify-translation-pairing -- --write <pair>` 更新记录；提交这段 YAML diff 即代表确认两侧内容一致，可供评审检查，因此 `--write` 要求显式指定已确认的文档配对（`--write --all` 用于显式更新全仓记录）。
- **语言切换行。** 中文文件统一在 H1 标题下方紧跟 `[English](foo.md) | 中文` 链回英文。手工编写的英文文件在同一位置写 `English | [中文](foo.zh.md)`。发布到 GitHub 以外平台的 README 可以使用指向对侧文件的完整地址 `https://github.com/MiMO33/loom/blob/main/<repository-path>`，保证切换链接在外部平台也能正常跳转。
- **文档结构一一对应。** 两侧文件的标题层级与顺序、列表类型、有序列表起始编号、列表项数量、表格行列数、带完整 query/fragment 后缀的链接目标，以及代码块内容必须一一对应。如果相对文档链接指向当前维护的双语文档，英文侧链接 `.md` 路径，中文侧链接 `.zh.md` 路径。范围内缺少对应的翻译文件属于配对缺失错误，不能回退成原路径；范围外的链接目标保留原路径。完整的结构规则见 [translation-rules.md](translation-rules.zh.md)。

## 门禁：verify-translation-pairing

`npm run verify-translation-pairing`（包含在 `make test` 和 `npm run check` 中）自动检查以下规则：

1. 范围内的每篇文档都有完整的配对文件。匹配 README 文件名时不区分大小写。
2. 所有已存在的配对文件都完整且同步：三个文件齐全；记录文件格式规范且记录值与当前内容算出的结果一致（修改了任一侧正文却没有更新记录会导致检查失败）；中文文件和手工编写的英文源文件带有语言切换行；普通相对文档链接指向对应语言的文件路径；除切换行外，两侧的结构签名按顺序完全匹配，包括标题层级、完全一致的代码块（信息字符串与代码内容）、表格行列数、列表类型、有序列表起始编号、列表项数量，以及带完整 query/fragment 后缀的链接目标。
3. 列为 `excluded` 的文件不能有 `.zh.md` 和 `.i18n.yaml`。

`npm run verify-translation-pairing -- --list` 会列出范围内每篇文档的配对状态（missing、out-of-sync 或 ok）。该命令不会报错退出，其中标为 `missing` 和 `out-of-sync` 的条目就是常规检查会拦截的问题。

`npm run verify-translation-pairing -- <pair...>` 只检查指定的文档配对（传入三个文件中的任意一个路径或不带后缀的名称即可），修改文档时只需几十毫秒就能验证当前配对，不必扫描全部文档。

对应的日常操作规则很直接：**只要 PR 修改了配对文档的任意一侧，就必须在同一个 PR 中参照术语表同步更新另一侧文件，并运行 `--write <pair>` 更新记录**。如果 PR 留下了未同步的配对文档，检查会直接失败。

门禁的作用边界也很清楚：**门禁通过只代表这组文档在当前内容上做过同步确认，不代表翻译内容本身准确。** 门禁只核对 hash 和 Markdown 结构，无法判断两边表达的意思是否一致，也无法判断用词是否准确、术语是否正确、语句是否通顺——这些需要评审人按 [translation-rules.md](translation-rules.zh.md) 把关。翻译粗糙的文档只要更新了记录就能通过门禁，但不能通过代码评审。

## 范围与排除

**纳入范围**：仓库根目录的 `README.md`、`CONTRIBUTING.md`、`BRAND_GUIDELINES.md` 与 `SAFETY.md`、除第三方依赖目录外的全部 README，以及 `docs/**` 下的全部文档。匹配 README 时只看文件名且不区分大小写，后续新增目录无需修改 manifest（元数据清单）。

**排除项**（不建配对，门禁禁止为这些文件添加 `.zh.md` 或 `.i18n.yaml`）：

- `AGENTS.md`、`CLAUDE.md` 与 `docs/AGENTS.md`：供 agent 阅读的指令文件，以单文件维护。
- `docs/i18n/terminology.md` 与 [style-samples.md](style-samples.md)：本身就是中英对照文档。
- [translation-prompt.md](translation-prompt.md)：自动翻译流水线使用的提示词模板，正文会原样发给模型，添加翻译配对会改变流水线行为。

**统一要求**：当前和今后凡是纳入范围的文档，合并时都必须带有完整的双语配对。[scripts/translation-pairing.manifest.json](../../scripts/translation-pairing.manifest.json) 只记录明确的排除项，不设分批推进名单、时间分界线或针对 README 的特殊豁免。
