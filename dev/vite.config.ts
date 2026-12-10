import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
export default defineConfig({ root: __dirname, publicDir: 'public', plugins: [vue()], server: { port: 9731 } })
