<div align="center">

# Penpot Bridge

**Move designs between Penpot and Figma. Keep them editable.**

[![Latest release](https://img.shields.io/github/v/release/mohammadraufzahed/penpot-to-figma?label=Download&color=0969da)](https://github.com/mohammadraufzahed/penpot-to-figma/releases/latest)
[![CI](https://github.com/mohammadraufzahed/penpot-to-figma/actions/workflows/ci.yml/badge.svg)](https://github.com/mohammadraufzahed/penpot-to-figma/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-16845b)](LICENSE)

[Install](#install) · [What transfers](#what-transfers) · [Large files](#large-files-and-recovery) · [Build from source](#build-from-source) · [Report a problem](https://github.com/mohammadraufzahed/penpot-to-figma/issues/new)

<img src="docs/import-preview.png" alt="Light theme: choose pages, layers and import options. Dark theme: track the latest layer, speed, ETA and object counts, with pause and cancel controls." width="882">

*v0.3.1 · Light and dark plugin views with sample data*

</div>

The plugin reads your export locally and creates objects in the open Figma document. It needs no Penpot credentials, API key or conversion service. Your destination document still follows Figma’s normal sharing and sync settings.

## Bridge development preview

The GitHub release badge points to the published version. Build this branch for the preview; keep your previous plugin folder for rollback. Existing quick imports do not generate thumbnails, inspect every font, or store synchronization metadata unless you request those features.

| Workspace | When to use it |
|---|---|
| **Import** | Import whole pages as editable sections, or migrate only components, styles or tokens. |
| **Browse** | Choose layers visually before creating anything in Figma. Apply the selection, then choose which dependencies to include. Required ancestor containers retain hierarchy without pulling in unselected siblings. |
| **Inspect** | Review potential incompatibilities, choose replacement fonts, and resolve naming conflicts before import. |
| **Export** | Use **Choose layers** to check individual layers on the current page. **Open** a frame or group to pick children. Checked parents include their entire subtree. **Refresh from Figma selection** replaces your picks. For a live canvas selection, use **Current Figma selection**. |
| **Updates** | Enable tracking on the initial import, reopen a revised Penpot export, then review proposed changes. Tracking is opt-in. Keep a copy of the destination before applying changes. |
| **Compare** | Compare a Figma render with a user-supplied source image. Use a Penpot-rendered reference, not the selection preview, to judge fidelity. |

Use the window-size selector for a larger workspace. Diagnostics and warning navigation remain in the import result. For the optional Penpot-side interface see [`companion/`](companion/). Test exchange in a copy of the destination document: a parser round-trip is not a guarantee of matching native rendering. A Figma Community submission still requires an assigned plugin ID, creator account and native testing; this preview is not a marketplace release.

## Install

1. Open [Releases](https://github.com/mohammadraufzahed/penpot-to-figma/releases) and choose the Penpot Bridge prerelease. Under **Assets**, download `penpot-to-figma-<version>.zip`, **not** GitHub’s *Source code* archive.
2. Extract the ZIP to a folder you’ll keep. Leave `manifest.json` next to `dist/`.
3. In **Figma Desktop**, open a design file. Choose **Plugins → Development → Import plugin from manifest…** and select `manifest.json`.
4. Run **Penpot Bridge**. Choose **Import** for a `.penpot` archive or **Export → Choose layers** to export selected Figma layers.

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

## Performance and diagnostics

In v0.5.0, Performance mode skips known defaults on fresh primitives and combines compatible text ranges. It can clone repeated independent frames and groups within the same destination when the complete tree fits in a transfer batch. Names and positions may differ; styling and relative geometry must match. Layout, component and text subtrees use the regular importer. Recovery does not reuse clone templates.

The Svelte dashboard’s **Import report** counts direct API accesses in the packaged sandbox. Reads and writes cover instrumented property accesses, not destructuring or optional chains. **Avoided** counts explicitly skipped assignments, not an estimate of everything saved by cloning. **Sync API time** excludes asynchronous waiting and rendering; it overlaps stage timings. Compare fresh runs on the same file rather than treating these counters as total Figma execution time.

**Stable** is the default. **Performance mode** is experimental: it adjusts the amount of work between UI yields, throttles progress updates and saves intermediate checkpoints less often. Each completed batch still saves before acknowledgement. A forced shutdown can leave more uncheckpointed changes. Switch modes without changing the file, destination or selection to reuse saved work. Both modes import the same content.

During layer creation, speed uses a rolling ten-second window. Layer ETA uses the remaining mix of text, SVG, component and other layers; it excludes finalization. The final dashboard speed averages the layer stage. **Import report** includes overall active time and speed, counts and selected timings. Download the JSON to compare runs; it excludes names, warning text and design content. Timings are approximate, not a breakdown of every second. Compare fresh imports in separate blank documents, not a fresh run against a resumed run.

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
npm ci --prefix companion
npm run build
npm run verify:dist
```

Import the top-level `manifest.json` in Figma Desktop. For Penpot, serve the **contents of `companion/dist/`** together over HTTPS with cross-origin access and install its `manifest.json` URL in Penpot’s plugin manager. For local development, `npm --prefix companion run serve` serves `http://127.0.0.1:4173/manifest.json`. Rebuild after changing the code.

<details>
<summary><strong>Architecture, tests and release workflow</strong></summary>

- [UI](src/ui/) prepares the next layer batch while Figma applies the current one. Only one batch is outstanding at a time. Large checkpoints and update records are split across entries to stay within Figma’s 100 kB limit.
- [Shared code](src/shared/) indexes hierarchy and dependencies, converts Penpot values and streams up to 128 layers or about 1 MiB of source JSON per batch, except for larger individual entries.
- [Figma sandbox](src/sandbox/) builds definitions before copies, applies overrides, checkpoints created IDs, finishes layouts and links prototype targets.

```bash
npm run typecheck
npm test
PENPOT_STRESS=1 npm test -- tests/scale.test.ts
```

The optional scale test imports 500,000 rectangles on one page and across 20 pages using ZIP64 archives and a simulated host. It tests the pipeline, **not native Figma capacity or rendering speed**. Archive indexes and editable nodes still use memory proportional to the document.

[CI](.github/workflows/ci.yml) checks types, tests, builds and verifies both plugins. The [release workflow](.github/workflows/release.yml) includes both plugin directories for matching version tags.

</details>

## License

[MIT](LICENSE). Independent project, not affiliated with Penpot or Figma.
