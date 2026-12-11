/**
 * Small, saved copies of file-list thumbnails, so a folder that has been seen
 * before shows its thumbnails without downloading anything.
 *
 * Thumbnails are kept in the browser's Cache Storage for this site, in one
 * cache per signed-in user, one entry per file id. Each entry remembers the
 * file's etag, so an edited file gets a fresh thumbnail and the old one is
 * replaced rather than piling up.
 */

/**
 * Longest side of a saved thumbnail, in pixels. File-list tiles are about
 * 220 CSS px wide, so this stays sharp on most high-density screens while
 * using about half the memory of a 512 px image.
 */
export const THUMB_MAX = 384
const WEBP_QUALITY = 0.8

/** Bump the version when the stored format changes; older caches are deleted on start. */
const CACHE_PREFIX = 'procreate-viewer-thumbnails-'
const CACHE_VERSION = 'v2'

/** Entries kept before the oldest are removed. At about 15 KB each this is under 10 MB. */
const MAX_ENTRIES = 600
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

const hasCacheStorage = () => typeof caches !== 'undefined'

export class ThumbnailStore {
  private writes = 0

  constructor(
    private cache: CacheLike,
    private maxEntries = MAX_ENTRIES
  ) {}

  /**
   * Opens the store for one user, deleting every other user's (and every
   * older version's) saved thumbnails. Returns null when the browser has no
   * Cache Storage (e.g. plain http).
   */
  static async open(userId: string): Promise<ThumbnailStore | null> {
    try {
      if (!hasCacheStorage()) return null
      const name = `${CACHE_PREFIX}${CACHE_VERSION}-${encodeURIComponent(userId)}`
      for (const other of await caches.keys()) {
        if (other.startsWith(CACHE_PREFIX) && other !== name) await caches.delete(other)
      }
      return new ThumbnailStore(await caches.open(name))
    } catch {
      return null
    }
  }

  /** Deletes every saved thumbnail, for every user. */
  static async clearAll(): Promise<void> {
    try {
      if (!hasCacheStorage()) return
      for (const name of await caches.keys()) {
        if (name.startsWith(CACHE_PREFIX)) await caches.delete(name)
      }
    } catch {
      // nothing saved, or storage unavailable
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

/** Without a way to shrink it, keep the original only if it is this small. */
const MAX_UNSHRUNK_BYTES = 256 * 1024

/**
 * Decodes an image and re-encodes it as WebP at most THUMB_MAX pixels on its
 * longest side. Returns null if it isn't an image the browser can decode, so
 * nothing unreadable is kept or saved.
 */
export async function shrinkImage(source: Blob): Promise<Blob | null> {
  if (typeof createImageBitmap === 'undefined') return source.size <= MAX_UNSHRUNK_BYTES ? source : null
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(source)
  } catch {
    return null
  }
  try {
    const { width, height } = fitWithin(bitmap.width, bitmap.height, THUMB_MAX)
    const canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(width, height)
        : Object.assign(document.createElement('canvas'), { width, height })
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(bitmap, 0, 0, width, height)
    // WebP keeps transparency and is far smaller; browsers that can't encode it return PNG
    const out =
      canvas instanceof HTMLCanvasElement
        ? await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', WEBP_QUALITY))
        : await canvas.convertToBlob({ type: 'image/webp', quality: WEBP_QUALITY })
    if (out && out.size < source.size) return out
    // it decoded, so the original is a real image; it is just already smaller
    return source.size <= MAX_UNSHRUNK_BYTES ? source : out
  } catch {
    return source.size <= MAX_UNSHRUNK_BYTES ? source : null
  } finally {
    bitmap.close()
  }
}
