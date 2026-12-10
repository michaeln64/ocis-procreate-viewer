/**
 * Decodes real .procreate files and checks the result against the thumbnail
 * Procreate embeds in every file (QuickLook/Thumbnail.png).
 *
 * Point PROCREATE_SAMPLES at a folder of .procreate files to run it;
 * set PROCREATE_OUT to also write the decoded images as PNGs.
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { unzipSync, zlibSync, unzlibSync } from 'fflate'
import { decodeProcreate, ProcreateImage, readProcreateThumbnail } from '../src/decoder/procreate'
import { RangeZip } from '../src/decoder/zip'

const dir = process.env.PROCREATE_SAMPLES
const outDir = process.env.PROCREATE_OUT
const files = dir && existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.procreate')) : []

// --- tiny PNG codec (8-bit RGBA only) -------------------------------------
const crcTable = new Int32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c
})
const crc32 = (b: Uint8Array) => {
  let c = -1
  for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}
function encodePng(w: number, h: number, rgba: Uint8ClampedArray) {
  const raw = new Uint8Array((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1)
  const chunk = (type: string, data: Uint8Array) => {
    const b = new Uint8Array(12 + data.length)
    const dv = new DataView(b.buffer)
    dv.setUint32(0, data.length)
    b.set([...type].map((c) => c.charCodeAt(0)), 4)
    b.set(data, 8)
    dv.setUint32(8 + data.length, crc32(b.subarray(4, 8 + data.length)))
    return b
  }
  const ihdr = new Uint8Array(13)
  const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, w)
  dv.setUint32(4, h)
  ihdr.set([8, 6, 0, 0, 0], 8)
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlibSync(raw, { level: 6 })),
    chunk('IEND', new Uint8Array())
  ]
  return Buffer.concat(parts)
}
function decodePng(buf: Uint8Array) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let p = 8
  let w = 0, h = 0, bitDepth = 0, colorType = 0
  const idat: Uint8Array[] = []
  while (p < buf.length) {
    const len = dv.getUint32(p)
    const type = String.fromCharCode(...buf.subarray(p + 4, p + 8))
    const data = buf.subarray(p + 8, p + 8 + len)
    if (type === 'IHDR') {
      w = dv.getUint32(p + 8); h = dv.getUint32(p + 12); bitDepth = data[8]; colorType = data[9]
    } else if (type === 'IDAT') idat.push(data)
    p += 12 + len
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) return null
  const bpp = colorType === 6 ? 4 : 3
  const raw = unzlibSync(Buffer.concat(idat))
  const stride = w * bpp
  const px = new Uint8Array(w * h * 4)
  const prev = new Uint8Array(stride)
  const cur = new Uint8Array(stride)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0
      let v = line[i]
      if (f === 1) v += a
      else if (f === 2) v += b
      else if (f === 3) v += (a + b) >> 1
      else if (f === 4) {
        const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c)
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      cur[i] = v & 0xff
    }
    for (let x = 0; x < w; x++) {
      px.set(cur.subarray(x * bpp, x * bpp + 3), (y * w + x) * 4)
      px[(y * w + x) * 4 + 3] = bpp === 4 ? cur[x * bpp + 3] : 255
    }
    prev.set(cur)
  }
  return { w, h, px }
}

/** Mean abs RGB difference between the thumbnail and a nearest-neighbour downscale of our render. */
function compareToThumb(img: { width: number; height: number; pixels: Uint8ClampedArray; background: number[] | null }, thumb: { w: number; h: number; px: Uint8Array }) {
  const bg = img.background ?? [255, 255, 255, 255]
  let sum = 0, n = 0
  for (let y = 0; y < thumb.h; y++) {
    for (let x = 0; x < thumb.w; x++) {
      const sx = Math.min(img.width - 1, Math.floor(((x + 0.5) * img.width) / thumb.w))
      const sy = Math.min(img.height - 1, Math.floor(((y + 0.5) * img.height) / thumb.h))
      const i = (sy * img.width + sx) * 4
      const a = img.pixels[i + 3] / 255
      const t = (y * thumb.w + x) * 4
      const ta = thumb.px[t + 3] / 255
      for (let c = 0; c < 3; c++) {
        const ours = img.pixels[i + c] * a + bg[c] * (1 - a)
        const theirs = thumb.px[t + c] * ta + bg[c] * (1 - ta)
        sum += Math.abs(ours - theirs)
        n++
      }
    }
  }
  return sum / n
}

describe.skipIf(!files.length)('decodeProcreate on real files', () => {
  it.each(files)('%s', async (f) => {
    const bytes = readFileSync(join(dir, f))
    const decoded = await decodeProcreate(bytes, { yieldEvery: 1e9 })
    if (decoded.isThumbnail) throw decoded.error
    const res = decoded as ProcreateImage
    expect(res.pixels.length).toBe(res.width * res.height * 4)
    const opaque = res.pixels.reduce((n, v, i) => (i % 4 === 3 && v > 0 ? n + 1 : n), 0)
    expect(opaque).toBeGreaterThan(0)

    const thumbBytes = unzipSync(new Uint8Array(bytes), { filter: (e) => e.name === 'QuickLook/Thumbnail.png' })['QuickLook/Thumbnail.png']
    const thumb = thumbBytes && decodePng(thumbBytes)
    let diff = NaN
    if (thumb) {
      // Thumbnail aspect ratio must match our oriented output
      expect(Math.abs(thumb.w / thumb.h - res.width / res.height)).toBeLessThan(0.05)
      diff = compareToThumb(res, thumb)
    }
    console.log(`${f}: ${res.width}x${res.height}, ${res.layerCount} layers, bg=${res.background}, mean diff vs thumbnail=${diff.toFixed(1)}`)
    if (outDir) writeFileSync(join(outDir, f.replace(/\.procreate$/, '.png')), encodePng(res.width, res.height, res.pixels))
    if (thumb) expect(diff).toBeLessThan(25)
  })
})

describe.skipIf(!files.length)('RangeZip partial loading', () => {
  it.each(files)('%s', async (f) => {
    const bytes = new Uint8Array(readFileSync(join(dir, f)))
    let fetched = 0
    let requests = 0
    const reader = async (start: number, end: number) => {
      expect(start).toBeGreaterThanOrEqual(0)
      expect(end).toBeLessThanOrEqual(bytes.length)
      fetched += end - start
      requests++
      return bytes.slice(start, end)
    }

    const thumbZip = new RangeZip(reader, bytes.length)
    const thumb = await readProcreateThumbnail(thumbZip)
    const thumbBytes = fetched
    const thumbRequests = requests
    expect(thumb?.subarray(1, 4)).toEqual(new Uint8Array([0x50, 0x4e, 0x47])) // "PNG"

    fetched = 0
    requests = 0
    const remote = await decodeProcreate(new RangeZip(reader, bytes.length), { yieldEvery: 1e9 })
    const local = await decodeProcreate(bytes, { yieldEvery: 1e9 })
    if (remote.isThumbnail || local.isThumbnail) throw new Error('fell back to thumbnail')
    const r = remote as ProcreateImage
    const l = local as ProcreateImage
    expect([r.width, r.height]).toEqual([l.width, l.height])
    expect(Buffer.compare(Buffer.from(r.pixels.buffer), Buffer.from(l.pixels.buffer))).toBe(0)

    const mb = (n: number) => (n / 1048576).toFixed(1) + ' MB'
    console.log(
      `${f}: file ${mb(bytes.length)} | thumbnail ${(thumbBytes / 1024).toFixed(0)} kB in ${thumbRequests} requests | full image ${mb(fetched)} in ${requests} requests`
    )
  })
})
