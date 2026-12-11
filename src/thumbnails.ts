import { watch } from 'vue'
import { Resource } from '@ownclouders/web-client'
import { useAuthStore, useClientService, useResourcesStore, useUserStore } from '@ownclouders/web-pkg'
import { readProcreateThumbnail } from './decoder/procreate'
import { remoteZip, resourceSize, rootSpace } from './remote'
import { ThumbnailStore, shrinkImage } from './thumbcache'

/** Parallel thumbnail fetches. Each is 2-3 small range requests over one HTTP/2 connection. */
const CONCURRENCY = 6
/**
 * Thumbnails held in memory at once. Beyond this, ones scrolled out of view
 * are dropped and reloaded from the saved copy when they come back, so a
 * folder with thousands of files doesn't keep thousands of images in memory.
 */
const MEMORY_LIMIT = 150

const isProcreate = (r: Resource) =>
  !r.isFolder &&
  // "._name" files are macOS metadata left behind by copying from a Mac, not Procreate files
  !(r.name || '').startsWith('._') &&
  (r.extension?.toLowerCase() === 'procreate' || /\.procreate$/i.test(r.name || ''))

/** One file version and the file-list items (resource ids) that show it. */
interface Job {
  resource: Resource
  ids: Set<string>
  /** Set while it is downloading, to cancel it if the user leaves the folder */
  abort?: AbortController
}
interface Shown extends Job {
  url: string
}

/**
 * oCIS's thumbnail service doesn't understand .procreate files, so the file
 * list just shows an icon. Every .procreate file carries its own preview
 * (QuickLook/Thumbnail.png), so we fetch only that part of the file and hand
 * it to the file list as the resource's thumbnail.
 */
export function setupProcreateThumbnails() {
  const resourcesStore = useResourcesStore()
  const userStore = useUserStore()
  const authStore = useAuthStore()
  const clientService = useClientService()

  // All keyed by file id + etag, so an edited file gets a fresh thumbnail
  const waiting = new Map<string, Job>() // oldest first
  const loading = new Map<string, Job>()
  const shown = new Map<string, Shown>() // oldest first
  const missing = new Set<string>() // files without a usable thumbnail
  let running = 0

  const keyOf = (r: Resource) => `${r.fileId || r.id}:${r.etag || ''}`
  const resourcesById = () => new Map(resourcesStore.resources.map((r) => [String(r.id), r]))

  // Saved copies are kept per signed-in user, and not at all for visitors on
  // a public link, so nothing of theirs is left behind on a shared computer.
  let storeUser: string | null = null
  let store: Promise<ThumbnailStore | null> = Promise.resolve(null)
  const savedThumbnails = () => {
    const userId = userStore.user?.id || null
    if (userId !== storeUser) {
      storeUser = userId
      store = userId ? ThumbnailStore.open(userId) : Promise.resolve(null)
    }
    return store
  }

  // Rows and tiles in the file list carry the resource id in data-item-id.
  // oCIS keeps the whole folder in the store even when it shows 100 items a
  // page, so only items on or near the screen get a thumbnail; the rest wait
  // until they are scrolled into view. Without IntersectionObserver, load all.
  const visible = new Set<string>()
  const isOnScreen = (job: Job) => [...job.ids].some((id) => visible.has(id))
  const tracking = watchVisibleItems(visible, () => pump())

  const nextKey = () => {
    for (const [key, job] of waiting) if (!tracking || isOnScreen(job)) return key
    return undefined
  }

  const setThumbnail = (r: Resource, url: string | undefined) =>
    resourcesStore.updateResourceField({ id: r.id, field: 'thumbnail', value: url })

  const show = (key: string, job: Job, url: string | null) => {
    if (loading.get(key) !== job) {
      // the user left the folder or signed out while this was loading
      if (url) URL.revokeObjectURL(url)
      return
    }
    loading.delete(key)
    if (!url) {
      missing.add(key)
      return
    }
    const byId = resourcesById()
    const ids = new Set<string>()
    for (const id of job.ids) {
      const r = byId.get(id)
      if (!r) continue // the folder changed while this was loading
      if (!r.thumbnail) setThumbnail(r, url)
      ids.add(id)
    }
    if (!ids.size) {
      URL.revokeObjectURL(url)
      return
    }
    shown.set(key, { resource: job.resource, ids, url })
    if (tracking) dropHidden(byId)
  }

  /** Frees the oldest thumbnails that are off screen, once there are more than MEMORY_LIMIT. */
  const dropHidden = (byId: Map<string, Resource>) => {
    for (const [key, s] of shown) {
      if (shown.size <= MEMORY_LIMIT) return
      if (isOnScreen(s)) continue
      shown.delete(key)
      const stillListed = new Set<string>()
      for (const id of s.ids) {
        const r = byId.get(id)
        if (r?.thumbnail !== s.url) continue
        setThumbnail(r, undefined)
        stillListed.add(id)
      }
      URL.revokeObjectURL(s.url)
      // load it again (from the saved copy) if it scrolls back into view
      if (stillListed.size) waiting.set(key, { resource: s.resource, ids: stillListed })
    }
  }

  const pump = () => {
    while (running < CONCURRENCY) {
      const key = nextKey()
      if (key === undefined) return
      const job = waiting.get(key)
      waiting.delete(key)
      job.abort = new AbortController()
      loading.set(key, job)
      running++
      load(job.resource, job.abort.signal)
        .then(
          (url) => show(key, job, url),
          (e) => {
            // a network error or similar: try again next time the folder is listed
            if (loading.get(key) === job) loading.delete(key)
            if ((e as Error)?.name !== 'AbortError') {
              console.warn('[procreate-viewer] thumbnail failed for', job.resource.name, e)
            }
          }
        )
        .catch((e) => console.error('[procreate-viewer]', e))
        .finally(() => {
          running--
          pump()
        })
    }
  }

  /** Resolves to an object URL, or null if the file has no usable thumbnail. */
  const load = async (r: Resource, signal: AbortSignal): Promise<string | null> => {
    const fileId = String(r.fileId || r.id)
    const etag = r.etag || ''
    // without an etag we can't tell when a saved copy is out of date
    const saved = etag ? await savedThumbnails() : null
    const hit = await saved?.get(fileId, etag)
    if (hit) return URL.createObjectURL(hit)

    const size = resourceSize(r)
    if (!size || !r.webDavPath) return null
    const png = await readProcreateThumbnail(remoteZip(clientService, rootSpace, r.webDavPath, size, signal))
    if (!png) return null
    const thumb = await shrinkImage(new Blob([png as BlobPart], { type: 'image/png' }))
    if (!thumb) return null
    void saved?.put(fileId, etag, thumb)
    return URL.createObjectURL(thumb)
  }

  const consider = (r: Resource) => {
    if (!isProcreate(r) || r.thumbnail) return
    const key = keyOf(r)
    if (missing.has(key)) return
    const id = String(r.id)
    const s = shown.get(key)
    if (s) {
      s.ids.add(id)
      setThumbnail(r, s.url)
      return
    }
    const job = loading.get(key) ?? waiting.get(key)
    if (job) job.ids.add(id)
    else waiting.set(key, { resource: r, ids: new Set([id]) })
  }

  watch(
    () => resourcesStore.resources.map((r) => r),
    (list) => {
      // forget (and stop downloading) items from folders we have left
      const listed = new Set(list.map((r) => String(r.id)))
      for (const jobs of [waiting, loading]) {
        for (const [key, job] of jobs) {
          for (const id of job.ids) if (!listed.has(id)) job.ids.delete(id)
          if (job.ids.size) continue
          jobs.delete(key)
          job.abort?.abort()
        }
      }
      list.forEach(consider)
      pump()
    },
    { immediate: true }
  )

  // Signing out: drop everything in memory and every saved thumbnail
  watch(
    () => authStore.userContextReady,
    (ready, wasReady) => {
      if (ready || !wasReady) return
      for (const s of shown.values()) URL.revokeObjectURL(s.url)
      for (const job of loading.values()) job.abort?.abort()
      shown.clear()
      waiting.clear()
      loading.clear()
      missing.clear()
      storeUser = null
      store = Promise.resolve(null)
      void ThumbnailStore.clearAll()
    }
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

  const observed = new Set<HTMLElement>()
  const sync = () => {
    // stop watching items that have left the page, so they can be freed
    for (const el of observed) {
      if (el.isConnected) continue
      intersection.unobserve(el)
      observed.delete(el)
      if (el.dataset.itemId) visible.delete(el.dataset.itemId)
    }
    for (const el of document.querySelectorAll<HTMLElement>('[data-item-id]')) {
      if (observed.has(el)) continue
      observed.add(el)
      intersection.observe(el)
    }
  }

  // The file list renders rows as it goes; pick up changes once per frame
  let scheduled = false
  new MutationObserver(() => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      sync()
    })
  }).observe(document.body, { childList: true, subtree: true })

  sync()
  return true
}
