<div align="center">

# Penpot → Figma

**Bring a `.penpot` export into Figma as editable layers, not a screenshot.**

[![Latest release](https://img.shields.io/github/v/release/mohammadraufzahed/penpot-to-figma?label=Download&color=0969da)](https://github.com/mohammadraufzahed/penpot-to-figma/releases/latest)
[![CI](https://github.com/mohammadraufzahed/penpot-to-figma/actions/workflows/ci.yml/badge.svg)](https://github.com/mohammadraufzahed/penpot-to-figma/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-16845b)](LICENSE)

[Install](#install) · [What transfers](#what-transfers) · [Large files](#large-files-and-recovery) · [Build from source](#build-from-source) · [Report a problem](https://github.com/mohammadraufzahed/penpot-to-figma/issues/new)

<img src="docs/import-preview.png" alt="Light theme: choose pages, layers and import options. Dark theme: track the latest layer, speed, ETA and object counts, with pause and cancel controls." width="882">

*v0.3.1 · Light and dark plugin views with sample data*

</div>

The plugin reads your export locally and creates objects in the open Figma document. It needs no Penpot credentials, API key or conversion service. Your destination document still follows Figma’s normal sharing and sync settings.

## Install

1. Open the [latest release](https://github.com/mohammadraufzahed/penpot-to-figma/releases/latest). Under **Assets**, download `penpot-to-figma-<version>.zip`, **not** GitHub’s *Source code* archive.
2. Extract the ZIP to a folder you’ll keep. Leave `manifest.json` next to `dist/`.
3. In **Figma Desktop**, open a design file. Choose **Plugins → Development → Import plugin from manifest…** and select `manifest.json`.
4. Run **Penpot Import**, choose a current `.penpot` export, then click **Import**. Review the imported pages and warnings before editing.

> **Upgrading from v0.2.0?** [Download the v0.3.1 plugin ZIP](https://github.com/mohammadraufzahed/penpot-to-figma/releases/download/v0.3.1/penpot-to-figma-0.3.1.zip) for the live dashboard, import ranges and checkpoint recovery.

## What transfers

| Penpot content | In Figma | What to check |
| --- | --- | --- |
| Pages, frames and groups | Nested editable layers, stacking order, constraints, visibility and locks | Flex padding below zero becomes zero. Percentage grid tracks use fixed positions. |
| Components and copies | Main components and compatible linked instances with overrides | Missing, cyclic or incompatible references stay editable but unlinked. Variants may differ. |
| Rich text | Editable runs, font styles, spacing, alignment and decoration | Install matching fonts first. Missing fonts may fall back to Inter; mixed paragraph alignment uses the first paragraph. |
| Tokens and styles | Variables, aliases, color and text styles | Themes don’t map one-to-one. A retained color may lack its variable binding. |
| Shapes, SVG and images | Paths, booleans, fills, strokes, gradients, shadows and blur | Check radial gradients, stroke caps, image crops and SVG baselines. Missing operands can leave just a vector outline. SVG definitions use hidden metadata layers. |
| Prototypes | Navigation, back, URLs, overlays and supported transitions | Targets must resolve inside the import. Test interactions after splitting a document. |

**Supported input:** current ZIP/JSON `.penpot` exports, including ZIP64. Legacy v1 binary exports and individual archive entries over 256 MiB are unsupported. Figma’s image and document limits still apply.

## Large files and recovery

For multi-page exports, the plugin defaults to one named section per source page on the current Figma page. Sections are arranged side by side and require no new Figma pages. Choose separate pages if your plan has room, or merge without sections to retain shared canvas coordinates. If Figma refuses a new page, the plugin stops and offers section options; it never deletes partial work or switches modes automatically. Changing destination mode starts a separate checkpoint.

**Choose pages.** All pages are selected by default. Expand **Choose pages** to pick any combination, such as 1, 3 and 8, or enter a contiguous range. Changing the checklist clears the range. Top-level layer numbering spans the selected pages, starting at 1. Descendants travel with their parent.

**Read the stage, not just the percentage.** The dashboard shows the latest layer, page, recent throughput and elapsed time. ETA covers layer creation only. Layout, stacking order and interactions can still be running after the last layer. Wait for **Import complete**. The last imported page stays open.

**If progress stops:**

1. Check the last update time. Pause suspends the inactivity timer. After two minutes without progress the plugin requests cancellation; if Figma doesn’t confirm within 15 seconds, close and reopen the plugin.
2. Leave the created layers in place. Reopen the **same export** in the **same Figma document** with **the same options and ranges**. Keep **Resume from a saved checkpoint** checked.
3. Check **Restored**, **Failed** and the warnings. A forced shutdown can leave recent, uncheckpointed changes. Resume also recognizes completed imports; disable it only to make a separate copy.

When [reporting an issue](https://github.com/mohammadraufzahed/penpot-to-figma/issues/new), include plugin version, stage, counts, time since the last update and any warning text. Redact private page and layer names. A small sanitized example is preferable to a client file.

## Build from source

Use Node.js 22 and npm, as in [CI](.github/workflows/ci.yml).

```bash
git clone https://github.com/mohammadraufzahed/penpot-to-figma.git
cd penpot-to-figma
npm ci
npm run build
npm run verify:dist
```

Import the repository’s `manifest.json` in Figma Desktop. Rebuild after changing the code.

<details>
<summary><strong>Architecture, tests and release workflow</strong></summary>

- [UI](src/ui/) reads archive windows, converts media when necessary and shows progress. Only one batch is outstanding at a time.
- [Shared code](src/shared/) indexes hierarchy and dependencies, converts Penpot values and streams up to 128 layers or about 1 MiB of source JSON per batch, except for larger individual entries.
- [Figma sandbox](src/sandbox/) builds definitions before copies, applies overrides, checkpoints created IDs, finishes layouts and links prototype targets.

```bash
npm run typecheck
npm test
PENPOT_STRESS=1 npm test -- tests/scale.test.ts
```

The optional scale test imports 500,000 rectangles on one page and across 20 pages using ZIP64 archives and a simulated host. It tests the pipeline, **not native Figma capacity or rendering speed**. Archive indexes and editable nodes still use memory proportional to the document.

[CI](.github/workflows/ci.yml) checks types, runs the standard tests, builds and verifies the plugin. The [release workflow](.github/workflows/release.yml) packages `manifest.json` and `dist/` for version tags.

</details>

## License

[MIT](LICENSE). Independent project, not affiliated with Penpot or Figma.
