// Local harness: mounts the viewer component outside oCIS with a sample file.
import { createApp, h, shallowRef } from 'vue'
import { createGettext } from 'vue3-gettext'
import App from '../src/App.vue'
import { MemoryZip } from '../src/decoder/zip'

const file = new URLSearchParams(location.search).get('file') || 'reference.procreate'
const source = shallowRef<MemoryZip>(null)
fetch(`/samples/${encodeURIComponent(file)}`)
  .then((r) => r.arrayBuffer())
  .then((b) => (source.value = new MemoryZip(new Uint8Array(b))))

createApp({ render: () => h(App, { localSource: source.value, resource: { name: file } as any }) })
  .use(createGettext({ translations: {}, silent: true }))
  .mount('#app')
