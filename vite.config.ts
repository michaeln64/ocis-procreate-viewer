import { defineConfig } from '@ownclouders/extension-sdk'
import type { Plugin } from 'vite'

/**
 * oCIS serves app assets with a 7-day cache, so a fixed filename means
 * browsers keep running the old version after an update. We put a content
 * hash in the bundle name and write manifest.json to point at it.
 */
const writeManifest = (): Plugin => ({
  name: 'procreate-viewer-manifest',
  generateBundle(_, bundle) {
    const entry = Object.values(bundle).find((c) => c.type === 'chunk' && c.isEntry)
    if (!entry) throw new Error('No entry chunk to put in manifest.json')
    this.emitFile({
      type: 'asset',
      fileName: 'manifest.json',
      source: JSON.stringify({ entrypoint: entry.fileName }, null, 2) + '\n'
    })
  }
})

export default defineConfig({
  name: 'web-app-procreate-viewer',
  server: {
    port: 9730
  },
  plugins: [writeManifest()],
  build: {
    rollupOptions: {
      output: {
        entryFileNames: 'procreate-viewer-[hash].js'
      }
    }
  },
  test: {
    // the SDK's own list is merged in (arrays are joined); keep local scratch files out
    exclude: ['.bench/**'],
    globals: true,
    environment: 'node',
    testTimeout: 120000
  }
})
