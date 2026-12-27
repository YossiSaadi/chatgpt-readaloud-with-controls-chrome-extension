import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import copy from 'rollup-plugin-copy';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig({
  // The interceptor runs in the page's world, where it cannot ask
  // chrome.runtime for the version; its failure line in the console names it
  define: { __EXTENSION_VERSION__: JSON.stringify(version) },
  // public/ holds the README image; icons are copied below on purpose
  publicDir: false,
  build: {
    rollupOptions: {
      input: {
        index: 'src/index.ts',
        interceptor: 'src/interceptor.ts',
        background: 'src/background.ts',
      },
      output: {
        entryFileNames: '[name].js',
        format: 'es',
        // Each script in its own scope: the interceptor runs in ChatGPT's own
        // world, where top-level (minified, one-letter) names would land on the
        // page's globals. Wrapping also makes a shared import fail the build.
        banner: '(()=>{',
        footer: '})();',
      },
    },
    outDir: 'dist',
  },
  plugins: [
    copy({
      targets: [
        { src: 'manifest.json', dest: 'dist' },
        { src: 'public/icons', dest: 'dist' },
        { src: '_locales', dest: 'dist' },
        { src: 'README.md', dest: 'dist' },
        { src: 'privacy.md', dest: 'dist' },
      ],
      hook: 'writeBundle',
    }),
  ],
});
