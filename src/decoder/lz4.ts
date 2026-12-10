/**
 * LZ4 decompression. Newer Procreate versions store tiles as `*.lz4` using
 * Apple's Compression framework container ("bv41" blocks); we also accept
 * standard LZ4 frames and raw LZ4 blocks.
 */

/**
 * Decodes one LZ4 block from src[start, end) into `out` at `outStart`.
 * Matches may reach back before `outStart` (chained blocks share history).
 * Returns the new output position.
 */
function lz4BlockInto(
  src: Uint8Array,
  start: number,
  end: number,
  out: Uint8Array,
  outStart: number,
  outLimit: number
): number {
  let ip = start
  let op = outStart
  while (ip < end) {
    const token = src[ip++]
    let lit = token >> 4
    if (lit === 15) {
      let b: number
      do {
        b = src[ip++]
        lit += b
      } while (b === 255)
    }
    if (op + lit > outLimit || ip + lit > end) throw new Error('LZ4: overrun')
    out.set(src.subarray(ip, ip + lit), op)
    ip += lit
    op += lit
    if (ip >= end) break // last sequence has literals only
    const offset = src[ip] | (src[ip + 1] << 8)
    ip += 2
    let len = token & 15
    if (len === 15) {
      let b: number
      do {
        b = src[ip++]
        len += b
      } while (b === 255)
    }
    len += 4
    let m = op - offset
    if (offset === 0 || m < 0 || op + len > outLimit) throw new Error('LZ4: bad match')
    for (let i = 0; i < len; i++) out[op++] = out[m++]
  }
  return op
}

const u32le = (b: Uint8Array, p: number) =>
  (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0

function checkLen(op: number, outLen: number) {
  if (op !== outLen) throw new Error(`LZ4: expected ${outLen} bytes, got ${op}`)
}

/**
 * Apple Compression framework COMPRESSION_LZ4 stream:
 *   "bv41" <u32 decoded> <u32 encoded> <lz4 block>   compressed block
 *   "bv4-" <u32 size> <raw bytes>                      stored block
 *   "bv4$"                                             end of stream
 */
function appleLz4Decompress(src: Uint8Array, outLen: number): Uint8Array {
  const out = new Uint8Array(outLen)
  let ip = 0
  let op = 0
  while (ip + 4 <= src.length) {
    const tag = String.fromCharCode(src[ip], src[ip + 1], src[ip + 2], src[ip + 3])
    if (tag === 'bv4$') break
    if (tag === 'bv41') {
      const decoded = u32le(src, ip + 4)
      const encoded = u32le(src, ip + 8)
      ip += 12
      const end = lz4BlockInto(src, ip, ip + encoded, out, op, op + decoded)
      if (end !== op + decoded) throw new Error('LZ4: block size mismatch')
      ip += encoded
      op = end
    } else if (tag === 'bv4-') {
      const size = u32le(src, ip + 4)
      ip += 8
      if (op + size > outLen) throw new Error('LZ4: overrun')
      out.set(src.subarray(ip, ip + size), op)
      ip += size
      op += size
    } else {
      throw new Error(`LZ4: unknown block tag ${JSON.stringify(tag)}`)
    }
  }
  checkLen(op, outLen)
  return out
}

/** Standard LZ4 frame format (magic 0x184D2204). */
function lz4FrameDecompress(src: Uint8Array, outLen: number): Uint8Array {
  const flg = src[4]
  let ip = 6 // magic + FLG + BD
  if (flg & 0x08) ip += 8 // content size
  if (flg & 0x01) ip += 4 // dict id
  ip += 1 // header checksum
  const blockChecksum = (flg & 0x10) !== 0
  const out = new Uint8Array(outLen)
  let op = 0
  while (ip + 4 <= src.length) {
    const size = u32le(src, ip)
    ip += 4
    if (size === 0) break
    const len = size & 0x7fffffff
    if (size & 0x80000000) {
      if (op + len > outLen) throw new Error('LZ4: overrun')
      out.set(src.subarray(ip, ip + len), op)
      op += len
    } else {
      op = lz4BlockInto(src, ip, ip + len, out, op, outLen)
    }
    ip += len + (blockChecksum ? 4 : 0)
  }
  checkLen(op, outLen)
  return out
}

export function lz4Decompress(src: Uint8Array, outLen: number): Uint8Array {
  if (src[0] === 0x62 && src[1] === 0x76 && src[2] === 0x34) return appleLz4Decompress(src, outLen) // "bv4"
  if (src[0] === 0x04 && src[1] === 0x22 && src[2] === 0x4d && src[3] === 0x18) return lz4FrameDecompress(src, outLen)
  const out = new Uint8Array(outLen)
  checkLen(lz4BlockInto(src, 0, src.length, out, 0, outLen), outLen)
  return out
}
