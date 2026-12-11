/**
 * Small, saved copies of file-list thumbnails, so a folder that has been seen
 * before shows its thumbnails without downloading anything.
 *
 * Thumbnails are kept in the browser's Cache Storage for this site, one entry
 * per file id. Each entry remembers the file's etag, so an edited file gets a
 * fresh thumbnail and the old one is replaced rather than piling up.
 */

/** Longest side of a saved thumbnail, in pixels. Big enough for large tiles on a high-density screen. */
export const THUMB_MAX = 512

/** Bump when the stored format changes; older caches are deleted on start. */
const CACHE_PREFIX = 'procreate-viewer-thumbnails-'
const CACHE_NAME = `${CACHE_PREFIX}v1`

/** Entries kept before the oldest are removed. At roughly 30 KB each this is about 60 MB at most. */
const MAX_ENTRIES = 2000
const ETAG_HEADER = 'x-procreate-etag'

/** Scales (w, h) down to fit within `max` on its longest side. Never scales up. */
export function fitWithin(w: number, h: number, max: number): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(w, h, 1))
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) }
}

/** The parts of the Cache Storage API this module uses, so tests can pass a fake. */
export interface CacheLike {
  match(key: string): Promise<Response | undefined>
  put(key: string, response: Response): Promise<void>
  delete(key: string): Promise<boolean>
  keys(): Promise<readonly { url: string }[]>
}

export class ThumbnailStore {
  private writes = 0

  constructor(
    private cache: CacheLike,
    private maxEntries = MAX_ENTRIES
  ) {}

  /** Opens the store, or returns null when the browser has no Cache Storage (e.g. plain http). */
  static async open(): Promise<ThumbnailStore | null> {
    try {
      if (typeof caches === 'undefined') return null
      for (const name of await caches.keys()) {
        if (name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME) await caches.delete(name)
      }
      return new ThumbnailStore(await caches.open(CACHE_NAME))
    } catch {
      return null
    }
  }

  private keyFor(fileId: string) {
    return new URL(`/procreate-viewer/thumbnails/${encodeURIComponent(fileId)}`, base()).href
  }

  /** The saved thumbnail for this version of the file, or null. */
  async get(fileId: string, etag: string): Promise<Blob | null> {
    try {
      const hit = await this.cache.match(this.keyFor(fileId))
      if (!hit || hit.headers.get(ETAG_HEADER) !== etag) return null
      return await hit.blob()
    } catch {
      return null
    }
  }

  async put(fileId: string, etag: string, thumb: Blob): Promise<void> {
    try {
      const key = this.keyFor(fileId)
      // delete first so a re-saved file moves to the end of the insertion order
      await this.cache.delete(key)
      await this.cache.put(
        key,
        new Response(thumb, { headers: { 'content-type': thumb.type || 'image/png', [ETAG_HEADER]: etag } })
      )
      if (++this.writes % 50 === 1) await this.trim()
    } catch {
      // storage full or unavailable: the thumbnail still shows, it just isn't saved
    }
  }

  /** Removes the oldest entries beyond the limit. */
  async trim(): Promise<void> {
    const keys = await this.cache.keys()
    for (const req of keys.slice(0, Math.max(0, keys.length - this.maxEntries))) {
      await this.cache.delete(req.url)
    }
  }
}

const base = () => (typeof location !== 'undefined' ? location.origin : 'https://localhost')

/**
 * Decodes an image and re-encodes it at most THUMB_MAX pixels on its longest
 * side. Falls back to the original when the browser can't do this.
 */
export async function shrinkImage(source: Blob, max = THUMB_MAX): Promise<Blob> {
  try {
    if (typeof createImageBitmap === 'undefined') return source
    const bitmap = await createImageBitmap(source)
    const { width, height } = fitWithin(bitmap.width, bitmap.height, max)
    if (width === bitmap.width && height === bitmap.height) {
      bitmap.close()
      return source
    }
    const canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(width, height)
        : Object.assign(document.createElement('canvas'), { width, height })
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(bitmap, 0, 0, width, height)
    bitmap.close()
    // WebP keeps transparency and is far smaller; browsers that can't encode it return PNG
    const out =
      canvas instanceof HTMLCanvasElement
        ? await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.85))
        : await canvas.convertToBlob({ type: 'image/webp', quality: 0.85 })
    return out && out.size < source.size ? out : source
  } catch {
    return source
  }
}
