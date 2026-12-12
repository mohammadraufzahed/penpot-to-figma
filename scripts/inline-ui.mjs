#!/usr/bin/env node
/**
 * Figma plugin UIs are loaded from an inlined HTML string in a null-origin
 * iframe. External asset URLs such as /assets/index.js cannot resolve there,
 * so the UI bundle must be inlined into dist/index.html.
 */
import { readFileSync, writeFileSync, rmSync } from 'node:fs';

const htmlPath = 'dist/index.html';
let html = readFileSync(htmlPath, 'utf8');
const scriptTag = html.match(/<script\b[^>]*\bsrc="\/?assets\/([^"?#]+\.js)"[^>]*><\/script>/);

if (!scriptTag) {
  if (/<script\b[^>]*\bsrc=/.test(html)) {
    console.error('dist/index.html contains an external script that cannot be inlined automatically');
    process.exit(1);
  }
  console.log('UI HTML already has no external script');
} else {
  const assetPath = `dist/assets/${scriptTag[1]}`;
  const js = readFileSync(assetPath, 'utf8');
  if (js.toLowerCase().includes('</script')) {
    console.error(`${assetPath} contains </script and cannot be safely inlined`);
    process.exit(1);
  }

  html = html.replace(scriptTag[0], () => `<script type="module">\n${js}\n</script>`);
  writeFileSync(htmlPath, html);
  rmSync('dist/assets', { recursive: true, force: true });
  console.log(`Inlined ${assetPath} into ${htmlPath}`);
}
