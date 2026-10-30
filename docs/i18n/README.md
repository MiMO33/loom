# Bilingual documentation

English | [中文](README.zh.md)

Every in-scope document in this repository is maintained in English and Simplified Chinese. This page defines the pairing contract, checks, scope, and exclusions; [translation-rules.md](translation-rules.md) defines how to translate; [terminology.md](terminology.md) is the terminology source of truth.

## The pairing contract

- **Both languages carry equal authority.** A document may be authored and reviewed in either language first, and the counterpart is translated from it. Neither file outranks the other; what binds them is that they must say the same thing.
- **A pair is three sibling files.** The English `foo.md`, the Chinese `foo.zh.md`, and a consistency record `foo.i18n.yaml`, all in the same directory. Pairs merge whole: a change never lands one language without the other two files.
- **The consistency record.** `foo.i18n.yaml` holds one entry per heading section that contains language-specific content. The key is the section's English heading-slug path (`/` for text before the first heading; a repeated path gets `~2`, `~3`, …), and the entry holds a hash of the English and of the Chinese blocks in that section outside fenced code blocks and generated regions:

  ```yaml
  /loom:
    en: 41d772192075e133
    zh: dda91c6c670cfd9d
  /loom/usage:
    en: 86940bea4a3c7ed6
    zh: de78429597783c7f
  ```

  Section `i` of one side corresponds to section `i` of the other. Each side's hash covers every top-level block of the section except fenced code blocks and generated regions, which the gate requires to be identical on both sides. Editing different sections changes separate record lines, so Git's default text merge composes them. After updating both sides, run `npm run verify-translation-pairing -- --write <pair>` to re-record the entries.
- **Language switcher.** The Chinese file links back immediately after its H1 heading with `[English](foo.md) | 中文`, and the English file reciprocates there with `English | [中文](foo.zh.md)`.
- **Structure mirrors the counterpart.** Heading depths and order, list kinds, ordered-list starts, list item counts, table row and column counts, semantic link targets with exact query/fragment suffixes, and verbatim code blocks match one to one across the pair. When a relative document link targets the active bilingual corpus, the English side uses its `.md` path and the Chinese side uses its `.zh.md` path. See [translation-rules.md](translation-rules.md) for the full preservation rules.

## The gate: verify-translation-pairing

`npm run verify-translation-pairing` enforces the contract mechanically:

1. Every document in scope has a complete pair (`foo.md`, `foo.zh.md`, and `foo.i18n.yaml`).
2. Every pair is complete and consistent: all three files present, the record is canonical and its entries equal the entries computed from the current contents, both sides carry their language switchers, every relative document link uses its source side's target locale, and the structural signatures match in order.
3. Files listed as `excluded` in [scripts/translation-pairing.manifest.json](../../scripts/translation-pairing.manifest.json) have no `.zh.md` and no `.i18n.yaml` at all.

Common commands:

```sh
npm run verify-translation-pairing                      # check all in-scope pairs
npm run verify-translation-pairing -- --list            # list status of all in-scope pairs
npm run verify-translation-pairing -- README.md         # check specific pair(s)
npm run verify-translation-pairing -- --write README.md # re-record specific pair(s)
npm run verify-translation-pairing -- --write --all     # re-record all complete pairs
```

## Scope and exclusions

**Scope**: the root `README.md`, `CONTRIBUTING.md`, `BRAND_GUIDELINES.md`, and `SAFETY.md` documents, every non-vendor `README.md`, and every document under `docs/**`.

**Excluded** (listed in [scripts/translation-pairing.manifest.json](../../scripts/translation-pairing.manifest.json), never paired):

- `AGENTS.md`, `CLAUDE.md`, and `docs/AGENTS.md` — agent instructions maintained as single-file instructions.
- `docs/i18n/terminology.md` — bilingual by construction.
