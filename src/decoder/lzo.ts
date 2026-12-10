/**
 * LZO1X-1 decompressor (pure TypeScript port of minilzo's lzo1x_decompress).
 * Procreate stores every 256x256 RGBA tile as an LZO1X compressed blob.
 */
export function lzo1xDecompress(src: Uint8Array, outLen: number): Uint8Array {
  const out = new Uint8Array(outLen)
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
    while (src[ip] === 0) {
      n += 255
      ip++
      if (ip >= src.length) throw new Error('LZO: input overrun')
    }
    return n + base + src[ip++]
  }

  if (src[0] > 17) {
    t = src[ip++] - 17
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
        t = src[ip++]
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
        t = src[ip++]
        if (t >= 16) {
          state = S_MATCH
          break
        }
        mPos = op - (1 + 0x0800) - (t >> 2) - (src[ip++] << 2)
        copyMatch(3)
        state = S_MATCH_DONE
        break
      }
      case S_MATCH: {
        if (t >= 64) {
          mPos = op - 1 - ((t >> 2) & 7) - (src[ip++] << 3)
          t = (t >> 5) - 1
          copyMatch(t + 2)
        } else if (t >= 32) {
          t &= 31
          if (t === 0) t = readLongLength(31)
          mPos = op - 1 - ((src[ip] >> 2) + (src[ip + 1] << 6))
          ip += 2
          copyMatch(t + 2)
        } else if (t >= 16) {
          mPos = op - ((t & 8) << 11)
          t &= 7
          if (t === 0) t = readLongLength(7)
          mPos -= (src[ip] >> 2) + (src[ip + 1] << 6)
          ip += 2
          if (mPos === op) {
            // end-of-stream marker
            if (op !== outLen) throw new Error(`LZO: expected ${outLen} bytes, got ${op}`)
            return out
          }
          mPos -= 0x4000
          copyMatch(t + 2)
        } else {
          mPos = op - 1 - (t >> 2) - (src[ip++] << 2)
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
        t = src[ip++]
        state = S_MATCH
        break
      }
    }
    if (ip > src.length) throw new Error('LZO: input overrun')
  }
}
