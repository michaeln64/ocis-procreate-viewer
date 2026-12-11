/**
 * LZO1X-1 decompressor (TypeScript port of minilzo's lzo1x_decompress_safe).
 * Procreate stores every 256x256 RGBA tile as an LZO1X compressed blob.
 *
 * Every read is checked against the input, so truncated or hostile data
 * throws instead of running past the end (which used to loop forever).
 */
export function lzo1xDecompress(src: Uint8Array, outLen: number, out: Uint8Array = new Uint8Array(outLen)): Uint8Array {
  if (out.length !== outLen) throw new Error('LZO: output buffer has the wrong size')
  let ip = 0
  let op = 0
  let t = 0
  let mPos = 0

  const S_LOOP = 0
  const S_FIRST_LITERAL_RUN = 1
  const S_MATCH = 2
  const S_MATCH_DONE = 3
  const S_MATCH_NEXT = 4
  let state = S_LOOP

  /** Next input byte; throws at the end of the input. */
  const byte = () => {
    if (ip >= src.length) throw new Error('LZO: input overrun')
    return src[ip++]
  }
  /** The two-byte little-endian distance that follows some match codes. */
  const pair = () => {
    if (ip + 2 > src.length) throw new Error('LZO: input overrun')
    const lo = src[ip]
    const hi = src[ip + 1]
    ip += 2
    return [lo, hi]
  }
  const copyLiterals = (n: number) => {
    if (ip + n > src.length || op + n > outLen) throw new Error('LZO: input/output overrun')
    out.set(src.subarray(ip, ip + n), op)
    ip += n
    op += n
  }
  const copyMatch = (n: number) => {
    if (mPos < 0 || mPos >= op) throw new Error('LZO: lookbehind overrun')
    if (op + n > outLen) throw new Error('LZO: output overrun')
    for (let i = 0; i < n; i++) out[op++] = out[mPos++]
  }
  const readLongLength = (base: number) => {
    let n = 0
    let b: number
    while ((b = byte()) === 0) n += 255
    return n + base + b
  }

  if (src.length && src[0] > 17) {
    t = byte() - 17
    if (t < 4) {
      state = S_MATCH_NEXT
    } else {
      copyLiterals(t)
      state = S_FIRST_LITERAL_RUN
    }
  }

  for (;;) {
    switch (state) {
      case S_LOOP: {
        t = byte()
        if (t >= 16) {
          state = S_MATCH
          break
        }
        if (t === 0) t = readLongLength(15)
        copyLiterals(t + 3)
        state = S_FIRST_LITERAL_RUN
        break
      }
      case S_FIRST_LITERAL_RUN: {
        t = byte()
        if (t >= 16) {
          state = S_MATCH
          break
        }
        mPos = op - (1 + 0x0800) - (t >> 2) - (byte() << 2)
        copyMatch(3)
        state = S_MATCH_DONE
        break
      }
      case S_MATCH: {
        if (t >= 64) {
          mPos = op - 1 - ((t >> 2) & 7) - (byte() << 3)
          t = (t >> 5) - 1
          copyMatch(t + 2)
        } else if (t >= 32) {
          t &= 31
          if (t === 0) t = readLongLength(31)
          const [lo, hi] = pair()
          mPos = op - 1 - ((lo >> 2) + (hi << 6))
          copyMatch(t + 2)
        } else if (t >= 16) {
          mPos = op - ((t & 8) << 11)
          t &= 7
          if (t === 0) t = readLongLength(7)
          const [lo, hi] = pair()
          mPos -= (lo >> 2) + (hi << 6)
          if (mPos === op) {
            // end-of-stream marker
            if (op !== outLen) throw new Error(`LZO: expected ${outLen} bytes, got ${op}`)
            return out
          }
          mPos -= 0x4000
          copyMatch(t + 2)
        } else {
          mPos = op - 1 - (t >> 2) - (byte() << 2)
          copyMatch(2)
        }
        state = S_MATCH_DONE
        break
      }
      case S_MATCH_DONE: {
        t = src[ip - 2] & 3
        state = t === 0 ? S_LOOP : S_MATCH_NEXT
        break
      }
      case S_MATCH_NEXT: {
        copyLiterals(t)
        t = byte()
        state = S_MATCH
        break
      }
    }
  }
}
