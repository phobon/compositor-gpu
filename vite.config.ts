import { resolve } from 'node:path'
import typegpu from 'unplugin-typegpu/vite'
import { defineConfig } from 'vite'
import dts from 'vite-plugin-dts'
import { configWriter } from './src/vite'

// Two modes:
//   `vite`        → dev server for the playground (root = ./playground)
//   `vite build`  → library build of ./src into ./dist: four entries,
//                   `compositor-gpu` (dist/compositor-gpu.js),
//                   `compositor-gpu/fx` (dist/fx.js), `compositor-gpu/react`
//                   (dist/react.js), `compositor-gpu/dials`
//                   (dist/dials.js), `compositor-gpu/debug`
//                   (dist/debug.js), `compositor-gpu/devtools`
//                   (dist/devtools.js), `compositor-gpu/editor`
//                   (dist/editor.js), sharing chunks, and
//                   `compositor-gpu/vite` (dist/vite.js, Node: the
//                   editor's dev-server endpoint)
export default defineConfig(({ command }) => {
  if (command === 'serve') {
    return {
      root: 'playground',
      // JS-bodied ('use gpu') tgpu.fn in the fx playground.
      // configWriter: the editor saves fx.config.json without a picker.
      plugins: [typegpu({}), configWriter()],
      resolve: { alias: { '@': resolve(import.meta.dirname, 'src') } },
      server: { open: true }
    }
  }

  return {
    resolve: { alias: { '@': resolve(import.meta.dirname, 'src') } },
    plugins: [dts({ rollupTypes: true, include: ['src'] })],
    build: {
      lib: {
        entry: {
          index: resolve(import.meta.dirname, 'src/index.ts'),
          fx: resolve(import.meta.dirname, 'src/fx/index.ts'),
          react: resolve(import.meta.dirname, 'src/react/index.ts'),
          dials: resolve(import.meta.dirname, 'src/dials/index.ts'),
          debug: resolve(import.meta.dirname, 'src/debug/index.ts'),
          devtools: resolve(import.meta.dirname, 'src/devtools/index.ts'),
          editor: resolve(import.meta.dirname, 'src/editor/index.ts'),
          vite: resolve(import.meta.dirname, 'src/vite/index.ts')
        },
        formats: ['es'],
        fileName: (_format, name) =>
          name === 'index' ? 'compositor-gpu.js' : `${name}.js`
      },
      rollupOptions: {
        // keep heavy deps external so host apps dedupe them; react and
        // dialkit are optional peers
        external: [
          'typegpu',
          'opentype.js',
          'react',
          /^dialkit(\/|$)/,
          /^node:/,
          'vite'
        ]
      },
      sourcemap: true,
      target: 'esnext'
    }
  }
})
