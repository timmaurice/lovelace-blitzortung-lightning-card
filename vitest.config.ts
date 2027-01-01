import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [
    {
      // rollup-plugin-lit-css turns style imports into Lit CSSResults; Vitest would hand over
      // plain strings, which jsdom 31 rejects in `adoptedStyleSheets`. Tests need no real CSS.
      name: 'lit-css-stub',
      enforce: 'pre',
      resolveId: (source) => (/\.s?css$/.test(source) ? '\0lit-css-stub' : undefined),
      load: (id) => (id === '\0lit-css-stub' ? "import { css } from 'lit'; export default css``;" : undefined),
    },
  ],
  resolve: {
    alias: {
      // rollup injects the real, pre-bundled MapLibre worker source here (see
      // `maplibreWorkerInlinePlugin` in rollup.config.js); the tests only need a string.
      'virtual:maplibre-worker-source': fileURLToPath(
        new URL('./test/stubs/maplibre-worker-source.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './test/setup.ts',
    // The end-to-end specs are Playwright's, not Vitest's: they drive a browser
    // against a real Home Assistant, which jsdom cannot do.
    exclude: ['**/node_modules/**', '**/dist/**', 'test/e2e/**'],
  },
});
