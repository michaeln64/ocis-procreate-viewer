import { watch } from 'vue'
import { Resource } from '@ownclouders/web-client'
import { useClientService, useResourcesStore } from '@ownclouders/web-pkg'
import { readProcreateThumbnail } from './decoder/procreate'
import { remoteZip, resourceSize, rootSpace } from './remote'

const CONCURRENCY = 2
const CACHE_LIMIT = 300

const isProcreate = (r: Resource) =>
  !r.isFolder && (r.extension?.toLowerCase() === 'procreate' || /\.procreate$/i.test(r.name || ''))

/**
 * oCIS's thumbnail service doesn't understand .procreate files, so the file
 * list just shows an icon. Every .procreate file carries its own preview
 * (QuickLook/Thumbnail.png), so we fetch only that part of the file and hand
 * it to the file list as the resource's thumbnail.
 */
export function setupProcreateThumbnails() {
  const resourcesStore = useResourcesStore()
  const clientService = useClientService()

  // key: file id + etag, so an edited file gets a fresh thumbnail
  const cache = new Map<string, string | null>()
  const pending = new Map<string, Resource[]>()
  const queue: string[] = []
  let running = 0

  const keyOf = (r: Resource) => `${r.fileId || r.id}:${r.etag || ''}`

  const apply = (key: string, url: string | null) => {
    for (const r of pending.get(key) || []) {
      if (url && !r.thumbnail) {
        resourcesStore.updateResourceField({ id: r.id, field: 'thumbnail', value: url })
      }
    }
    pending.delete(key)
  }

  const remember = (key: string, url: string | null) => {
    cache.set(key, url)
    if (cache.size > CACHE_LIMIT) {
      const [oldKey, oldUrl] = cache.entries().next().value
      cache.delete(oldKey)
      if (oldUrl) URL.revokeObjectURL(oldUrl)
    }
  }

  const pump = () => {
    while (running < CONCURRENCY && queue.length) {
      const key = queue.shift()
      const resource = pending.get(key)?.[0]
      if (!resource) continue
      running++
      load(resource)
        .catch((e) => {
          console.warn('[procreate-viewer] thumbnail failed for', resource.name, e)
          return null
        })
        .then((url) => {
          remember(key, url)
          apply(key, url)
        })
        .finally(() => {
          running--
          pump()
        })
    }
  }

  const load = async (r: Resource): Promise<string | null> => {
    const size = resourceSize(r)
    if (!size || !r.webDavPath) return null
    const png = await readProcreateThumbnail(remoteZip(clientService, rootSpace, r.webDavPath, size))
    if (!png) return null
    return URL.createObjectURL(new Blob([png as BlobPart], { type: 'image/png' }))
  }

  const consider = (r: Resource) => {
    if (!isProcreate(r) || r.thumbnail) return
    const key = keyOf(r)
    if (cache.has(key)) {
      const url = cache.get(key)
      if (url) resourcesStore.updateResourceField({ id: r.id, field: 'thumbnail', value: url })
      return
    }
    const waiting = pending.get(key)
    if (waiting) {
      if (!waiting.includes(r)) waiting.push(r)
      return
    }
    pending.set(key, [r])
    queue.push(key)
  }

  watch(
    () => resourcesStore.resources.map((r) => r),
    (list) => {
      list.forEach(consider)
      pump()
    },
    { immediate: true }
  )
}
