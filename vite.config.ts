import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  root: 'src/ui',
  // Keep styles in the JS bundle that inline-ui embeds in Figma's iframe.
  plugins: [svelte({ emitCss: false })],
  build: {
    outDir: '../../dist',
    emptyOutDir: false
  }
});
