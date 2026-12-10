// Local harness: mounts the viewer component outside oCIS with a sample file.
import { createApp, h, ref } from 'vue'
import { createGettext } from 'vue3-gettext'
import App from '../src/App.vue'

const file = new URLSearchParams(location.search).get('file') || 'reference.procreate'
const content = ref<ArrayBuffer>(null)
fetch(`/samples/${file}`).then((r) => r.arrayBuffer()).then((b) => (content.value = b))

createApp({ render: () => h(App, { currentContent: content.value, resource: { name: file } as any }) })
  .use(createGettext({ translations: {}, silent: true }))
  .mount('#app')
