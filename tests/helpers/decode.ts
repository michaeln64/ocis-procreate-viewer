/**
 * Test-only helpers: decode a whole .procreate file into one oriented RGBA
 * buffer, so results can be compared pixel for pixel. The app itself paints
 * tiles straight onto a canvas and never needs this.
 */
import { streamProcreate } from '../../src/decoder/procreate'
import { MemoryZip, ZipSource } from '../../src/decoder/zip'

export interface DecodedImage {
  name: string | null
  width: number
  height: number
  /** Straight (non-premultiplied) RGBA, row-major, top-left origin, oriented for display. */
  pixels: Uint8ClampedArray
  layerCount: number
  background: [number, number, number, number] | null
}

export async function decodeImage(file: Uint8Array | ZipSource): Promise<DecodedImage> {
  const zip = file instanceof Uint8Array ? new MemoryZip(file) : file
  let pixels: Uint8ClampedArray
  let width = 0
  const info = await streamProcreate(zip, {
    onInfo: (i) => {
      width = i.width
      pixels = new Uint8ClampedArray(i.width * i.height * 4)
    },
    onTile: (t) => {
      const rowBytes = t.width * 4
      for (let j = 0; j < t.height; j++) {
        pixels.set(t.pixels.subarray(j * rowBytes, (j + 1) * rowBytes), ((t.y + j) * width + t.x) * 4)
      }
    },
    yieldAfterMs: 0
  })
  const oriented = orient(pixels, info.width, info.height, info.orientation, info.flipH, info.flipV)
  return {
    name: info.name,
    width: oriented.width,
    height: oriented.height,
    pixels: oriented.pixels,
    layerCount: info.layerCount,
    background: info.background
  }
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
