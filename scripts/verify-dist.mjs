#!/usr/bin/env node
/**
 * Verifies that the built plugin artifacts exist and that manifest.json
 * points at files that were actually produced by the build.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';

const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));

const companion = JSON.parse(readFileSync('companion/dist/manifest.json', 'utf8'));
const required = [manifest.main, manifest.ui, ...[companion.code, companion.icon, 'index.html', 'ui.js'].map(name => `companion/dist/${name}`)];

let failed = false;
for (const entry of required) {
  const size = entry && existsSync(entry) && statSync(entry).size;
  if (!size) {
    console.error(`Missing build artifact referenced by manifest: ${entry}`);
    failed = true;
  } else {
    console.log(`OK: ${entry} (${size} bytes)`);
  }
}

// Figma loads the UI HTML in a null-origin iframe, so external scripts cannot resolve.
if (existsSync('dist/index.html')) {
  const html = readFileSync('dist/index.html', 'utf8');
  if (/<script\b[^>]*\bsrc=/.test(html)) {
    console.error('dist/index.html still references an external script; inline the UI bundle');
    failed = true;
  } else if (!/<script(?:\s+type="module")?>\s*\S/.test(html)) {
    console.error('dist/index.html does not contain an inline UI script');
    failed = true;
  } else {
    console.log('OK: dist/index.html contains inlined UI JavaScript');
  }
}

// The sandbox bundle must contain the inlined UI html (__html__ define).
if (existsSync('dist/code.js')) {
  const code = readFileSync('dist/code.js', 'utf8');
  if (!code.includes('<!doctype html>') && !code.includes('<html')) {
    console.error('dist/code.js does not appear to contain the inlined UI HTML');
    failed = true;
  } else {
    console.log('OK: dist/code.js contains inlined UI HTML');
  }
}

if (failed) {
  console.error('Dist verification failed');
  process.exit(1);
}
console.log('Dist verification passed');
