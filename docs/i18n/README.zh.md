# 双语文档规范

[English](README.md) | 中文

本仓库纳入范围的每篇文档均同时维护英文版与简体中文版。本文定义配对约定、门禁检查、适用范围与排除项；[translation-rules.zh.md](translation-rules.zh.md) 定义翻译规则；[terminology.md](terminology.md) 为术语唯一权威来源。

## 配对约定

- **双语具有同等权威性。** 文档可以先用任一语言撰写和评审，再据此翻译对侧版本。两侧没有主从之分，核心约束是两侧必须表达完全一致的事实。
- **每个配对由同目录下的三个文件组成。** 英文 `foo.md`、中文 `foo.zh.md` 与一致性记录 `foo.i18n.yaml` 位于同一目录下。配对必须整体合入：任何改动都不得只提交单一语言或漏掉记录文件。
- **一致性记录。** `foo.i18n.yaml` 为每个包含语言特定内容的标题章节保存一条记录。键名是该章节的英文标题 slug 路径（首个标题前的内容为 `/`，重复路径追加 `~2`、`~3` 等），值为该章节在排除围栏代码块与自动生成区域后的英文块与中文块哈希：

  ```yaml
  /loom:
    en: 41d772192075e133
    zh: dda91c6c670cfd9d
  /loom/usage:
    en: 86940bea4a3c7ed6
    zh: de78429597783c7f
  ```

  一侧的第 `i` 个章节对应另一侧的第 `i` 个章节。两侧哈希覆盖章节内除围栏代码块与自动生成区域之外的所有顶层块（代码块与生成区域由门禁直接要求两侧字节一致）。修改不同章节只会改动各自的记录行，因此 Git 默认文本合并即可自动合成。同步更新两侧文本后，运行 `npm run verify-translation-pairing -- --write <pair>` 重新记录哈希。
- **语言切换链接。** 中文文档在 H1 标题正下方固定放置 `[English](foo.md) | 中文`，英文文档在相同位置对应放置 `English | [中文](foo.zh.md)`。
- **结构与对侧严格镜像。** 标题层级与顺序、列表类型、有序列表起始编号、列表项数、表格行列数、带完整查询与锚点后缀的语义链接目标，以及原样代码块必须在配对两侧一一对应。当相对文档链接指向有效双语语料库内的文档时，英文侧使用 `.md` 路径，中文侧使用 `.zh.md` 路径。完整保留规则见 [translation-rules.zh.md](translation-rules.zh.md)。

## 门禁检查：verify-translation-pairing

`npm run verify-translation-pairing` 通过静态脚本强制执行上述约定：

1. 范围内的每篇文档都具备完整配对（`foo.md`、`foo.zh.md` 与 `foo.i18n.yaml`）。
2. 每个已存在的配对都完整且一致：三个文件齐全、记录文件格式规范且哈希与当前文本计算结果一致、两侧均包含语言切换器、所有相对文档链接均指向对应语种路径、结构签名按顺序完全匹配。
3. [scripts/translation-pairing.manifest.json](../../scripts/translation-pairing.manifest.json) 中列为 `excluded` 的文件不得存在 `.zh.md` 或 `.i18n.yaml`。

常用命令：

```sh
npm run verify-translation-pairing                      # check all in-scope pairs
npm run verify-translation-pairing -- --list            # list status of all in-scope pairs
npm run verify-translation-pairing -- README.md         # check specific pair(s)
npm run verify-translation-pairing -- --write README.md # re-record specific pair(s)
npm run verify-translation-pairing -- --write --all     # re-record all complete pairs
```

## 适用范围与排除项

**适用范围**：根目录的 `README.md`、`CONTRIBUTING.md`、`BRAND_GUIDELINES.md`、`SAFETY.md`，所有非第三方依赖目录下的 `README.md`，以及 `docs/**` 下的全部文档。

**排除项**（登记在 [scripts/translation-pairing.manifest.json](../../scripts/translation-pairing.manifest.json) 中，不进行双语配对）：

- `AGENTS.md`、`CLAUDE.md` 与 `docs/AGENTS.md` —— 面向 agent（智能体）的指令文件，以单文件维护。
- `docs/i18n/terminology.md` —— 本身即按中英双语对照表构建。
