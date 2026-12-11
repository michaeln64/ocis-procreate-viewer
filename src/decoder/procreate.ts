/**
 * .procreate decoder.
 *
 * Port of the approach in Jarom Vogel's ProcreateViewer (MIT,
 * https://github.com/jaromvogel/ProcreateViewer): a .procreate file is a zip
 * holding `Document.archive` (an NSKeyedArchiver bplist describing the canvas)
 * and one folder per layer full of `col~row.chunk` tiles. We rebuild the
 * flattened image from the "composite" layer's tiles.
 */
import { ZipSource } from './zip'
import { KeyedArchive, PlistValue } from './bplist'
import { lzo1xDecompress } from './lzo'
import { lz4Decompress } from './lz4'

/** Facts about the document, available before any tile has been decoded. */
export interface ProcreateInfo {
  name: string | null
  /** Canvas size as stored (before rotation). */
  width: number
  height: number
  tileSize: number
  columns: number
  rows: number
  /** 1 = upright, 2 = 180°, 3 = rotated 90° counter-clockwise, 4 = 90° clockwise. */
  orientation: number
  flipH: boolean
  flipV: boolean
  layerCount: number
  /** Canvas background colour, or null if hidden / not set. */
  background: [number, number, number, number] | null
}

/**
 * One decoded tile in stored (unrotated) canvas coordinates, top-left origin,
 * straight alpha. `pixels` is reused for the next tile: use or copy it before
 * onTile returns.
 */
export interface ProcreateTile {
  x: number
  y: number
  width: number
  height: number
  pixels: Uint8ClampedArray
}

export interface StreamOptions {
  /** Called with the embedded preview PNG as soon as it is available. */
  onThumbnail?: (png: Uint8Array) => void
  onInfo?: (info: ProcreateInfo) => void
  onTile?: (tile: ProcreateTile) => void
  /** Download progress, in bytes. */
  onProgress?: (loaded: number, total: number) => void
  /** Composite tiles onto the document's background colour when it has one. */
  flatten?: boolean
  signal?: AbortSignal
  /** Hand control back to the browser after this many ms of decoding (0 = never). */
  yieldAfterMs?: number
}
const THUMBNAIL_PATH = 'QuickLook/Thumbnail.png'
const ARCHIVE_PATH = 'Document.archive'
/** `<col>~<row>.chunk` (LZO) or `.lz4`, inside the layer's folder. Bounded, so long names can't slow it down. */
const CHUNK_RE = /^(\d{1,6})~(\d{1,6})\.(chunk|lz4)$/

// Limits for values read from the file, so a damaged or hostile file can't
// make the browser allocate absurd amounts of memory.
const MAX_SIDE = 65535
const MIN_TILE = 16
const MAX_TILE = 2048
/** Procreate's previews are about 1000 px; anything far bigger is not a real preview. */
const MAX_THUMBNAIL_SIDE = 4096
const MAX_THUMBNAIL_BYTES = 8 * 1024 * 1024
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024

function parseSize(s: PlistValue): [number, number] {
  const m = /^\{\s*(\d{1,6}(?:\.\d{1,6})?)\s*,\s*(\d{1,6}(?:\.\d{1,6})?)\s*\}$/.exec(String(s ?? ''))
  const w = m ? Math.round(Number(m[1])) : 0
  const h = m ? Math.round(Number(m[2])) : 0
  if (!(w >= 1 && w <= MAX_SIDE && h >= 1 && h <= MAX_SIDE)) throw new Error('Unsupported canvas size')
  return [w, h]
}

function asBool(v: PlistValue): boolean {
  return v === true || v === 1
}

/** Width and height from a PNG header, or null if this isn't a PNG of a sensible size. */
export function pngSize(png: Uint8Array): { width: number; height: number } | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (png.length < 24 || sig.some((b, i) => png[i] !== b)) return null
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength)
  const width = dv.getUint32(16)
  const height = dv.getUint32(20)
  if (!width || !height || width > MAX_THUMBNAIL_SIDE || height > MAX_THUMBNAIL_SIDE) return null
  return { width, height }
}

const usablePng = (png: Uint8Array | undefined) => (png && pngSize(png) ? png : null)

/** Decompresses into `out` (exactly the tile's size); returns the tile's raw bytes. */
function decompressTile(data: Uint8Array, out: Uint8Array, isLz4: boolean): Uint8Array {
  if (data.length === out.length) return data // stored uncompressed
  const attempts = isLz4 ? [lz4Decompress, lzo1xDecompress] : [lzo1xDecompress, lz4Decompress]
  let lastErr: unknown
  for (const fn of attempts) {
    try {
      return fn(data, out.length, out)
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr
}

function parseBackground(archive: KeyedArchive): [number, number, number, number] | null {
  const root = archive.root
  if (asBool(archive.get(root, 'backgroundHidden'))) return null
  const data = archive.get<Uint8Array>(root, 'backgroundColor')
  if (!(data instanceof Uint8Array) || data.length < 16) return null
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const c = [0, 1, 2, 3].map((i) => dv.getFloat32(i * 4, true))
  if (c.some((v) => !(v >= 0 && v <= 1))) return null
  return c.map((v) => Math.round(v * 255)) as [number, number, number, number]
}

const tick = () =>
  new Promise<void>((r) => {
    const sched = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
    if (sched?.yield) sched.yield().then(r)
    else setTimeout(r, 0)
  })

/** Fetches only the small preview PNG Procreate embeds in every file. */
export async function readProcreateThumbnail(zip: ZipSource): Promise<Uint8Array | null> {
  const res = await zip.read([THUMBNAIL_PATH], MAX_THUMBNAIL_BYTES)
  return usablePng(res[THUMBNAIL_PATH])
}

function parseInfo(archive: KeyedArchive): ProcreateInfo {
  const root = archive.root
  const [width, height] = parseSize(archive.get(root, 'size'))
  const tileSize = Number(archive.get(root, 'tileSize')) || 256
  if (!Number.isInteger(tileSize) || tileSize < MIN_TILE || tileSize > MAX_TILE) {
    throw new Error('Unsupported tile size')
  }
  const orientation = Number(archive.get(root, 'orientation'))
  const name = archive.get(root, 'name')
  const layers = archive.get<PlistValue>(root, 'unwrappedLayers')
  const layerList = Array.isArray(layers)
    ? layers
    : archive.get<PlistValue[]>(layers as Record<string, PlistValue>, 'NS.objects')
  return {
    name: typeof name === 'string' ? name : null,
    width,
    height,
    tileSize,
    columns: Math.ceil(width / tileSize),
    rows: Math.ceil(height / tileSize),
    orientation: [1, 2, 3, 4].includes(orientation) ? orientation : 1,
    flipH: asBool(archive.get(root, 'flippedHorizontally')),
    flipV: asBool(archive.get(root, 'flippedVertically')),
    layerCount: Array.isArray(layerList) ? layerList.length : 0,
    background: parseBackground(archive)
  }
}

/**
 * Turns a raw tile (bottom-up, premultiplied RGBA as Procreate stores it) into
 * top-down straight-alpha RGBA ready for a canvas, optionally flattened onto
 * a background colour. Writes every byte of `out`.
 */
function convertTile(raw: Uint8Array, tw: number, th: number, bg: number[] | null, out: Uint8ClampedArray) {
  const rowBytes = tw * 4
  for (let j = 0; j < th; j++) {
    let src = (th - 1 - j) * rowBytes
    let dst = j * rowBytes
    const end = dst + rowBytes
    if (bg) {
      for (; dst < end; dst += 4, src += 4) {
        const a = raw[src + 3]
        if (a === 255) {
          out[dst] = raw[src]
          out[dst + 1] = raw[src + 1]
          out[dst + 2] = raw[src + 2]
        } else {
          // premultiplied "over" background: c + bg * (1 - a)
          const k = 1 - a / 255
          out[dst] = raw[src] + bg[0] * k
          out[dst + 1] = raw[src + 1] + bg[1] * k
          out[dst + 2] = raw[src + 2] + bg[2] * k
        }
        out[dst + 3] = 255
      }
    } else {
      for (; dst < end; dst += 4, src += 4) {
        const a = raw[src + 3]
        if (a === 255) {
          out[dst] = raw[src]
          out[dst + 1] = raw[src + 1]
          out[dst + 2] = raw[src + 2]
        } else if (a === 0) {
          out[dst] = out[dst + 1] = out[dst + 2] = 0
        } else {
          const k = 255 / a
          out[dst] = raw[src] * k
          out[dst + 1] = raw[src + 1] * k
          out[dst + 2] = raw[src + 2] * k
        }
        out[dst + 3] = a
      }
    }
  }
}

/**
 * Decodes a .procreate file progressively: the embedded thumbnail first, then
 * the document facts, then every composite tile as soon as its bytes arrive.
 * Throws if the composite cannot be decoded (callers can keep showing the
 * thumbnail they were given).
 */
export async function streamProcreate(zip: ZipSource, options: StreamOptions = {}): Promise<ProcreateInfo> {
  const { onThumbnail, onInfo, onTile, onProgress, flatten = false, signal, yieldAfterMs = 8 } = options
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  }

  const meta = await zip.read([ARCHIVE_PATH, THUMBNAIL_PATH], MAX_ARCHIVE_BYTES)
  checkAbort()
  const thumbnail = usablePng(meta[THUMBNAIL_PATH])
  if (thumbnail) onThumbnail?.(thumbnail)
  if (!meta[ARCHIVE_PATH]) {
    throw new Error('This does not look like a .procreate file (no Document.archive)')
  }

  const archive = new KeyedArchive(meta[ARCHIVE_PATH])
  const info = parseInfo(archive)
  const composite = archive.get<Record<string, PlistValue>>(archive.root, 'composite')
  const uuid = archive.get(composite, 'UUID')
  if (typeof uuid !== 'string' || !uuid) throw new Error('Document has no composite layer')

  const prefix = uuid + '/'
  const tileNames = (await zip.names()).filter((n) => n.startsWith(prefix) && CHUNK_RE.test(n.slice(prefix.length)))
  checkAbort()
  if (!tileNames.length) throw new Error('Composite layer has no tiles')
  onInfo?.(info)

  const { width, height, tileSize, columns, rows } = info
  const diffX = columns * tileSize - width
  const diffY = rows * tileSize - height
  const bg = flatten && info.background ? info.background : null
  // Every tile is decoded into the same two buffers, which keeps memory flat
  // instead of leaving two discarded buffers per tile for the garbage collector
  const rawBuffer = new Uint8Array(tileSize * tileSize * 4)
  const pixelBuffer = new Uint8ClampedArray(tileSize * tileSize * 4)
  let lastYield = performance.now()

  await zip.stream(
    tileNames,
    async (name, data) => {
      checkAbort()
      const [, c, r, ext] = CHUNK_RE.exec(name.slice(prefix.length))
      const col = Number(c)
      const row = Number(r)
      if (col >= columns || row >= rows) return
      const tw = col === columns - 1 ? tileSize - diffX : tileSize
      const th = row === rows - 1 ? tileSize - diffY : tileSize
      const bytes = tw * th * 4
      const raw = decompressTile(data, rawBuffer.subarray(0, bytes), ext === 'lz4')
      const pixels = pixelBuffer.subarray(0, bytes)
      convertTile(raw, tw, th, bg, pixels)
      onTile?.({
        x: col * tileSize,
        // tile rows count up from the bottom edge of the canvas
        y: height - (row * tileSize + th),
        width: tw,
        height: th,
        pixels
      })
      if (yieldAfterMs > 0 && performance.now() - lastYield > yieldAfterMs) {
        await tick()
        lastYield = performance.now()
      }
    },
    onProgress
  )
  checkAbort()
  return info
}
