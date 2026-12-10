import { defineConfig } from '@ownclouders/extension-sdk'

export default defineConfig({
  name: 'web-app-procreate-viewer',
  server: {
    port: 9730
  },
  build: {
    rollupOptions: {
      output: {
        entryFileNames: 'procreate-viewer.js'
      }
    }
  },
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 120000
  }
})
