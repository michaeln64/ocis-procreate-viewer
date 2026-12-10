/**
 * .procreate decoder.
 *
 * Port of the approach in Jarom Vogel's ProcreateViewer (MIT,
 * https://github.com/jaromvogel/ProcreateViewer): a .procreate file is a zip
 * holding `Document.archive` (an NSKeyedArchiver bplist describing the canvas)
 * and one folder per layer full of `col~row.chunk` tiles. We rebuild the
 * flattened image from the "composite" layer's tiles.
 */
import { MemoryZip, ZipSource } from './zip'
import { KeyedArchive, PlistValue } from './bplist'
import { lzo1xDecompress } from './lzo'
import { lz4Decompress } from './lz4'

export interface ProcreateImage {
  name: string | null
  width: number
  height: number
  /** Straight (non-premultiplied) RGBA, row-major, top-left origin, already oriented. */
  pixels: Uint8ClampedArray
  layerCount: number
  /** Canvas background colour, or null if hidden / not set. */
  background: [number, number, number, number] | null
  /** True when the composite could not be decoded and we fell back to the embedded thumbnail. */
  isThumbnail: false
}

export interface ProcreateThumbnail {
  name: string | null
  isThumbnail: true
  /** PNG bytes from QuickLook/Thumbnail.png */
  png: Uint8Array
  error: unknown
}

export type DecodeResult = ProcreateImage | ProcreateThumbnail

export function isThumbnail(r: DecodeResult): r is ProcreateThumbnail {
  return r.isThumbnail === true
}

export interface DecodeOptions {
  /** Download progress, in bytes. */
  onProgress?: (loaded: number, total: number) => void
  signal?: AbortSignal
}

/** Facts about the document, available before any tile has been decoded. */
export interface ProcreateInfo {
  name: string | null
  /** Canvas size as stored (before rotation). */
  width: number
  height: number
  tileSize: number
  columns: number
  rows: number
  tileCount: number
  /** 1 = upright, 2 = 180°, 3 = rotated 90° counter-clockwise, 4 = 90° clockwise. */
  orientation: number
  flipH: boolean
  flipV: boolean
  layerCount: number
  /** Canvas background colour, or null if hidden / not set. */
  background: [number, number, number, number] | null
}

/** One decoded tile in stored (unrotated) canvas coordinates, top-left origin, straight alpha. */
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
const CHUNK_RE = /(\d+)~(\d+)\.(chunk|lz4)$/

function parseSize(s: string): [number, number] {
  const m = /\{\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\}/.exec(s || '')
  if (!m) throw new Error(`Unrecognised canvas size: ${s}`)
  return [Math.round(Number(m[1])), Math.round(Number(m[2]))]
}

function asBool(v: PlistValue): boolean {
  return v === true || v === 1
}

function decompressTile(data: Uint8Array, size: number, isLz4: boolean): Uint8Array {
  if (data.length === size) return data // stored uncompressed
  const attempts = isLz4 ? [lz4Decompress, lzo1xDecompress] : [lzo1xDecompress, lz4Decompress]
  let lastErr: unknown
  for (const fn of attempts) {
    try {
      return fn(data, size)
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr
}

/** Rotate / flip a straight RGBA buffer according to Procreate's orientation flags. */
export function orient(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  orientation: number,
  flipH: boolean,
  flipV: boolean
): { pixels: Uint8ClampedArray; width: number; height: number } {
  // Same rules as ProcreateViewer: 3 = rotate 90° CCW, 4 = 90° CW, 2 = 180°.
  // Horizontal/vertical flips swap meaning when the canvas is rotated by 90°.
  const rotated = orientation === 3 || orientation === 4
  const outW = rotated ? h : w
  const outH = rotated ? w : h
  const fx = rotated ? flipV : flipH
  const fy = rotated ? flipH : flipV
  if (orientation !== 2 && orientation !== 3 && orientation !== 4 && !fx && !fy) {
    return { pixels: src, width: w, height: h }
  }
  const out = new Uint8ClampedArray(outW * outH * 4)
  const s32 = new Uint32Array(src.buffer, src.byteOffset, w * h)
  const o32 = new Uint32Array(out.buffer)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let nx: number, ny: number
      switch (orientation) {
        case 3: // 90° counter-clockwise
          nx = y
          ny = w - 1 - x
          break
        case 4: // 90° clockwise
          nx = h - 1 - y
          ny = x
          break
        case 2:
          nx = w - 1 - x
          ny = h - 1 - y
          break
        default:
          nx = x
          ny = y
      }
      if (fx) nx = outW - 1 - nx
      if (fy) ny = outH - 1 - ny
      o32[ny * outW + nx] = s32[y * w + x]
    }
  }
  return { pixels: out, width: outW, height: outH }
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

const toSource = (file: ArrayBuffer | Uint8Array | ZipSource): ZipSource =>
  file instanceof Uint8Array
    ? new MemoryZip(file)
    : file instanceof ArrayBuffer
      ? new MemoryZip(new Uint8Array(file))
      : file

/** Fetches only the small preview PNG Procreate embeds in every file. */
export async function readProcreateThumbnail(
  file: ArrayBuffer | Uint8Array | ZipSource
): Promise<Uint8Array | null> {
  const res = await toSource(file).read([THUMBNAIL_PATH])
  return res[THUMBNAIL_PATH] ?? null
}

function parseInfo(archive: KeyedArchive): ProcreateInfo {
  const root = archive.root
  const [width, height] = parseSize(archive.get<string>(root, 'size'))
  const tileSize = Number(archive.get(root, 'tileSize')) || 256
  const layers = archive.get<PlistValue>(root, 'unwrappedLayers')
  const layerList = Array.isArray(layers)
    ? layers
    : archive.get<PlistValue[]>(layers as Record<string, PlistValue>, 'NS.objects')
  const columns = Math.ceil(width / tileSize)
  const rows = Math.ceil(height / tileSize)
  return {
    name: archive.get<string>(root, 'name'),
    width,
    height,
    tileSize,
    columns,
    rows,
    tileCount: columns * rows,
    orientation: Number(archive.get(root, 'orientation')) || 1,
    flipH: asBool(archive.get(root, 'flippedHorizontally')),
    flipV: asBool(archive.get(root, 'flippedVertically')),
    layerCount: Array.isArray(layerList) ? layerList.length : 0,
    background: parseBackground(archive)
  }
}

/**
 * Turns a raw tile (bottom-up, premultiplied RGBA as Procreate stores it) into
 * top-down straight-alpha RGBA ready for a canvas, optionally flattened onto
 * a background colour.
 */
function convertTile(raw: Uint8Array, tw: number, th: number, bg: number[] | null): Uint8ClampedArray {
  const out = new Uint8ClampedArray(tw * th * 4)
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
        if (a === 0) continue
        if (a === 255) {
          out[dst] = raw[src]
          out[dst + 1] = raw[src + 1]
          out[dst + 2] = raw[src + 2]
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
  return out
}

/**
 * Decodes a .procreate file progressively: the embedded thumbnail first, then
 * the document facts, then every composite tile as soon as its bytes arrive.
 * Throws if the composite cannot be decoded (callers can keep showing the
 * thumbnail they were given).
 */
export async function streamProcreate(
  file: ArrayBuffer | Uint8Array | ZipSource,
  options: StreamOptions = {}
): Promise<ProcreateInfo> {
  const zip = toSource(file)
  const { onThumbnail, onInfo, onTile, onProgress, flatten = false, signal, yieldAfterMs = 8 } = options
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  }

  const meta = await zip.read(['Document.archive', THUMBNAIL_PATH])
  checkAbort()
  if (meta[THUMBNAIL_PATH]) onThumbnail?.(meta[THUMBNAIL_PATH])
  if (!meta['Document.archive']) {
    throw new Error('This does not look like a .procreate file (no Document.archive)')
  }

  const archive = new KeyedArchive(meta['Document.archive'])
  const info = parseInfo(archive)
  const composite = archive.get<Record<string, PlistValue>>(archive.root, 'composite')
  const uuid = archive.get<string>(composite, 'UUID')
  if (!uuid) throw new Error('Document has no composite layer')

  const tileNames = (await zip.names()).filter((n) => n.startsWith(uuid + '/') && CHUNK_RE.test(n))
  checkAbort()
  if (!tileNames.length) throw new Error('Composite layer has no tiles')
  onInfo?.(info)

  const { width, height, tileSize, columns, rows } = info
  const diffX = columns * tileSize - width
  const diffY = rows * tileSize - height
  const bg = flatten && info.background ? info.background : null
  let lastYield = performance.now()

  await zip.stream(
    tileNames,
    async (name, data) => {
      checkAbort()
      const [, c, r, ext] = CHUNK_RE.exec(name)
      const col = Number(c)
      const row = Number(r)
      if (col >= columns || row >= rows) return
      const tw = col === columns - 1 ? tileSize - diffX : tileSize
      const th = row === rows - 1 ? tileSize - diffY : tileSize
      const raw = decompressTile(data, tw * th * 4, ext === 'lz4')
      onTile?.({
        x: col * tileSize,
        // tile rows count up from the bottom edge of the canvas
        y: height - (row * tileSize + th),
        width: tw,
        height: th,
        pixels: convertTile(raw, tw, th, bg)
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

/**
 * Decodes the whole image into one oriented RGBA buffer. Falls back to the
 * embedded thumbnail when the composite can't be decoded.
 */
export async function decodeProcreate(
  file: ArrayBuffer | Uint8Array | ZipSource,
  options: DecodeOptions = {}
): Promise<DecodeResult> {
  let png: Uint8Array | null = null
  let name: string | null = null
  let pixels: Uint8ClampedArray
  let info_w = 0
  let info: ProcreateInfo
  try {
    info = await streamProcreate(file, {
      onThumbnail: (p) => (png = p),
      onInfo: (i) => {
        name = i.name
        info_w = i.width
        pixels = new Uint8ClampedArray(i.width * i.height * 4)
      },
      onTile: (t) => {
        const rowBytes = t.width * 4
        for (let j = 0; j < t.height; j++) {
          pixels.set(t.pixels.subarray(j * rowBytes, (j + 1) * rowBytes), ((t.y + j) * info_w + t.x) * 4)
        }
      },
      onProgress: options.onProgress,
      signal: options.signal,
      yieldAfterMs: 0
    })
  } catch (error) {
    if (!png || (error as Error)?.name === 'AbortError') throw error
    console.warn('[procreate-viewer] composite decode failed, using thumbnail', error)
    return { isThumbnail: true, name, png, error }
  }
  const oriented = orient(pixels, info.width, info.height, info.orientation, info.flipH, info.flipV)
  return {
    isThumbnail: false,
    name: info.name,
    width: oriented.width,
    height: oriented.height,
    pixels: oriented.pixels,
    layerCount: info.layerCount,
    background: info.background
  }
}
