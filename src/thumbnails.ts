import { watch } from 'vue'
import { Resource } from '@ownclouders/web-client'
import { useClientService, useResourcesStore } from '@ownclouders/web-pkg'
import { readProcreateThumbnail } from './decoder/procreate'
import { remoteZip, resourceSize, rootSpace } from './remote'
import { takeNext } from './queue'
import { ThumbnailStore, shrinkImage } from './thumbcache'

/** Parallel thumbnail fetches. Each is 2-3 small range requests over one HTTP/2 connection. */
const CONCURRENCY = 6
/** Thumbnail images kept in memory for this page. Saved thumbnails are ~30 KB, so this is ~60 MB at most. */
const CACHE_LIMIT = 2000

const isProcreate = (r: Resource) =>
  !r.isFolder &&
  // "._name" files are macOS metadata left behind by copying from a Mac, not Procreate files
  !(r.name || '').startsWith('._') &&
  (r.extension?.toLowerCase() === 'procreate' || /\.procreate$/i.test(r.name || ''))

/**
 * oCIS's thumbnail service doesn't understand .procreate files, so the file
 * list just shows an icon. Every .procreate file carries its own preview
 * (QuickLook/Thumbnail.png), so we fetch only that part of the file and hand
 * it to the file list as the resource's thumbnail.
 */
export function setupProcreateThumbnails() {
  const resourcesStore = useResourcesStore()
  const clientService = useClientService()
  const store = ThumbnailStore.open()

  // key: file id + etag, so an edited file gets a fresh thumbnail
  const cache = new Map<string, string | null>()
  const pending = new Map<string, Resource[]>()
  const queue: string[] = []
  let running = 0

  const keyOf = (r: Resource) => `${r.fileId || r.id}:${r.etag || ''}`

  // Rows and tiles in the file list carry the resource id in data-item-id.
  // oCIS keeps the whole folder in the store even when it shows 100 items a
  // page, so only items on or near the screen get a thumbnail; the rest wait
  // until they are scrolled into view. Without IntersectionObserver, load all.
  const visible = new Set<string>()
  const isOnScreen = (key: string) => (pending.get(key) || []).some((r) => visible.has(String(r.id)))
  const tracking = watchVisibleItems(visible, () => pump())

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
    if (cache.size <= CACHE_LIMIT) return
    // Free the oldest image that nothing on the page still shows; revoking
    // one that a tile is displaying turns it into a broken image.
    const inUse = new Set(resourcesStore.resources.map((r) => r.thumbnail).filter(Boolean))
    for (const [oldKey, oldUrl] of cache) {
      if (oldUrl && inUse.has(oldUrl)) continue
      cache.delete(oldKey)
      if (oldUrl) URL.revokeObjectURL(oldUrl)
      break
    }
  }

  const pump = () => {
    while (running < CONCURRENCY && queue.length) {
      const key = takeNext(queue, isOnScreen, !tracking)
      if (key === undefined) break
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
    const fileId = String(r.fileId || r.id)
    const etag = r.etag || ''
    const saved = await (await store)?.get(fileId, etag)
    if (saved) return URL.createObjectURL(saved)

    const size = resourceSize(r)
    if (!size || !r.webDavPath) return null
    const png = await readProcreateThumbnail(remoteZip(clientService, rootSpace, r.webDavPath, size))
    if (!png) return null
    const thumb = await shrinkImage(new Blob([png as BlobPart], { type: 'image/png' }))
    void (await store)?.put(fileId, etag, thumb)
    return URL.createObjectURL(thumb)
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

/**
 * Keeps `visible` in sync with the file list items currently in the viewport,
 * and calls `onShown` when an item scrolls into view. Returns false when the
 * browser can't track visibility.
 */
function watchVisibleItems(visible: Set<string>, onShown: () => void): boolean {
  if (typeof IntersectionObserver === 'undefined' || typeof MutationObserver === 'undefined') return false

  const intersection = new IntersectionObserver(
    (entries) => {
      let shown = false
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.itemId
        if (!id) continue
        if (entry.isIntersecting) {
          visible.add(id)
          shown = true
        } else {
          visible.delete(id)
        }
      }
      if (shown) onShown()
    },
    { rootMargin: '200px 0px' } // count rows just below the fold as on screen
  )

  const observed = new WeakSet<Element>()
  const observeAll = () => {
    for (const el of document.querySelectorAll('[data-item-id]')) {
      if (observed.has(el)) continue
      observed.add(el)
      intersection.observe(el)
    }
  }

  // The file list renders rows as it goes; pick up new ones in batches
  let scheduled = false
  new MutationObserver(() => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      observeAll()
    })
  }).observe(document.body, { childList: true, subtree: true })

  observeAll()
  return true
}
