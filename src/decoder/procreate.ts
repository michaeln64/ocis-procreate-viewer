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

export type DecodePhase = 'download' | 'decode'

export interface DecodeOptions {
  /** Download progress is in bytes, decode progress in tiles. */
  onProgress?: (phase: DecodePhase, done: number, total: number) => void
  /** Yield to the event loop every N tiles so the UI stays responsive. */
  yieldEvery?: number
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
function orient(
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

const tick = () => new Promise<void>((r) => setTimeout(r, 0))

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

export async function decodeProcreate(
  file: ArrayBuffer | Uint8Array | ZipSource,
  options: DecodeOptions = {}
): Promise<DecodeResult> {
  const zip = toSource(file)
  const { onProgress, yieldEvery = 32 } = options

  const meta = await zip.read(['Document.archive', THUMBNAIL_PATH])
  if (!meta['Document.archive']) {
    throw new Error('This does not look like a .procreate file (no Document.archive)')
  }

  let name: string | null = null
  try {
    const archive = new KeyedArchive(meta['Document.archive'])
    const root = archive.root
    name = archive.get<string>(root, 'name')

    const [width, height] = parseSize(archive.get<string>(root, 'size'))
    const tileSize = Number(archive.get(root, 'tileSize')) || 256
    const orientation = Number(archive.get(root, 'orientation')) || 1
    const flipH = asBool(archive.get(root, 'flippedHorizontally'))
    const flipV = asBool(archive.get(root, 'flippedVertically'))
    const layers = archive.get<PlistValue>(root, 'unwrappedLayers')
    const layerList = Array.isArray(layers)
      ? layers
      : archive.get<PlistValue[]>(layers as Record<string, PlistValue>, 'NS.objects')
    const layerCount = Array.isArray(layerList) ? layerList.length : 0

    const composite = archive.get<Record<string, PlistValue>>(root, 'composite')
    const uuid = archive.get<string>(composite, 'UUID')
    if (!uuid) throw new Error('Document has no composite layer')

    const tileNames = (await zip.names()).filter((n) => n.startsWith(uuid + '/') && CHUNK_RE.test(n))
    if (!tileNames.length) throw new Error('Composite layer has no tiles')
    const tiles = await zip.read(tileNames, (d, t) => onProgress?.('download', d, t))
    const names = Object.keys(tiles)

    const columns = Math.ceil(width / tileSize)
    const rows = Math.ceil(height / tileSize)
    const diffX = columns * tileSize - width
    const diffY = rows * tileSize - height

    const pixels = new Uint8ClampedArray(width * height * 4)
    let done = 0
    for (const n of names) {
      const [, c, r, ext] = CHUNK_RE.exec(n)
      const col = Number(c)
      const row = Number(r)
      if (col >= columns || row >= rows) continue
      const tw = col === columns - 1 ? tileSize - diffX : tileSize
      const th = row === rows - 1 ? tileSize - diffY : tileSize

      const raw = decompressTile(tiles[n], tw * th * 4, ext === 'lz4')
      // Tiles are stored bottom-up: tile row `row` covers canvas rows counted from
      // the bottom edge, and each tile's first scanline is its bottom one.
      for (let j = 0; j < th; j++) {
        const y = height - 1 - (row * tileSize + j)
        let dst = (y * width + col * tileSize) * 4
        let srcI = j * tw * 4
        for (let i = 0; i < tw; i++, dst += 4, srcI += 4) {
          const a = raw[srcI + 3]
          if (a === 0) continue
          if (a === 255) {
            pixels[dst] = raw[srcI]
            pixels[dst + 1] = raw[srcI + 1]
            pixels[dst + 2] = raw[srcI + 2]
          } else {
            // Procreate stores premultiplied alpha; canvas ImageData wants straight alpha.
            const k = 255 / a
            pixels[dst] = raw[srcI] * k
            pixels[dst + 1] = raw[srcI + 1] * k
            pixels[dst + 2] = raw[srcI + 2] * k
          }
          pixels[dst + 3] = a
        }
      }
      done++
      onProgress?.('decode', done, names.length)
      if (done % yieldEvery === 0) await tick()
    }

    const oriented = orient(pixels, width, height, orientation, flipH, flipV)
    return {
      isThumbnail: false,
      name,
      width: oriented.width,
      height: oriented.height,
      pixels: oriented.pixels,
      layerCount,
      background: parseBackground(archive)
    }
  } catch (error) {
    const png = meta[THUMBNAIL_PATH]
    if (!png) throw error
    console.warn('[procreate-viewer] composite decode failed, using thumbnail', error)
    return { isThumbnail: true, name, png, error }
  }
}
