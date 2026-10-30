# Translation rules

English | [中文](translation-rules.zh.md)

How to translate between the two sides of a documentation pair in this repo. Both languages carry equal authority ([README.md](README.md)): a change is authored in either language, and that side is the source for that update.

## Faithfulness

- The counterpart MUST say what the authored side says — no added behavior, prerequisites, warnings, or examples, and no dropped ones.
- The counterpart SHOULD read as natural technical writing in its own language, not word-by-word gloss. Translate meaning, restructure sentences where the target grammar wants it, and keep the author's terse register.

## Structure preservation

The pairing gate checks heading depths, fenced code blocks, table row and column counts, list kinds, ordered-list starts, list item counts, link locale, and semantic targets. The paired files MUST match one to one in:

- heading hierarchy (same levels, same order — heading text is translated),
- list shape and numbering,
- tables (same columns, same row order; header cells translated per terminology),
- fenced code blocks — **byte-identical, including comments**,
- inline code spans (commands, flags, config keys, file paths, API names) — verbatim, never translated,
- links and anchors: every relative document link MUST keep the same semantic target and exact query/fragment suffix. When the target belongs to the active bilingual corpus, the English side uses its `.md` path and the Chinese side uses its `.zh.md` path.

## Terminology and typography

- [terminology.md](terminology.md) is the source of truth in both directions. Load it before translating and follow its preferred renderings and prohibitions.
- Put one half-width space between Chinese text and Latin words or numerals (`启动 1 个 tmux 会话`), and no space next to full-width punctuation.
- Use full-width punctuation in Chinese prose (`，。：；？！（）「」`) and half-width punctuation inside code spans and numbers.
- Keep proper nouns in their canonical casing (`macOS`, `Wails`, `Claude Code`, `Codex`, `GitHub`, `Obsidian`).
