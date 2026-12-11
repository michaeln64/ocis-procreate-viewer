/**
 * Damaged or hostile files must fail quickly with an error: no endless loops,
 * no huge allocations. Each case here once hung the page or ate gigabytes.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { lzo1xDecompress } from '../src/decoder/lzo'
import { lz4Decompress } from '../src/decoder/lz4'
import { KeyedArchive, parseBplist } from '../src/decoder/bplist'
import { MemoryZip, RangeZip, ZipSource } from '../src/decoder/zip'
import { pngSize, streamProcreate } from '../src/decoder/procreate'

const TILE = 256 * 256 * 4

/** A bplist00 file with the given object table (raw bytes) and trailer values. */
function bplist(objects: number[], trailer: { numObjects: number; offsets?: number[]; offsetSize?: number; refSize?: number }) {
  const body = [...Buffer.from('bplist00'), ...objects]
  const offsets = trailer.offsets ?? [8]
  const tableAt = body.length
  const table = offsets.flatMap((o) => [o])
  const t = Buffer.alloc(32)
  t[6] = trailer.offsetSize ?? 1
  t[7] = trailer.refSize ?? 1
  t.writeBigUInt64BE(BigInt(trailer.numObjects), 8)
  t.writeBigUInt64BE(0n, 16)
  t.writeBigUInt64BE(BigInt(tableAt), 24)
  return new Uint8Array([...body, ...table, ...t])
}

describe('LZO', () => {
  it.each([
    ['a single zero byte', [0x00]],
    ['empty input', []],
    ['a literal run that stops early', [0x00, 0x00, 0x00]],
    ['a match with no distance bytes', [0x11 + 4, 1, 2, 3, 4, 0x20]]
  ])('rejects %s', (_, bytes) => {
    expect(() => lzo1xDecompress(new Uint8Array(bytes), TILE)).toThrow()
  })

  it('rejects random data quickly', () => {
    let seed = 1
    const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 24)
    const started = Date.now()
    for (let n = 0; n < 2000; n++) {
      const src = Uint8Array.from({ length: 1 + (n % 64) }, rand)
      try {
        lzo1xDecompress(src, TILE)
      } catch {
        /* expected */
      }
    }
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('LZ4', () => {
  it('rejects an Apple block claiming more output than the tile holds', () => {
    const src = new Uint8Array(12 + 4)
    src.set(Buffer.from('bv41'))
    new DataView(src.buffer).setUint32(4, 0xffffffff, true) // decoded size
    new DataView(src.buffer).setUint32(8, 4, true) // encoded size
    expect(() => lz4Decompress(src, TILE)).toThrow()
  })

  it('rejects an Apple block claiming more input than there is', () => {
    const src = new Uint8Array(12)
    src.set(Buffer.from('bv41'))
    new DataView(src.buffer).setUint32(4, 16, true)
    new DataView(src.buffer).setUint32(8, 1_000_000, true)
    expect(() => lz4Decompress(src, TILE)).toThrow()
  })

  it('rejects a raw block whose length bytes run off the end', () => {
    expect(() => lz4Decompress(new Uint8Array([0xf0, 0xff, 0xff]), TILE)).toThrow()
  })
})

describe('binary plist', () => {
  it('rejects an object count larger than the file', () => {
    const started = Date.now()
    expect(() => parseBplist(bplist([0x08], { numObjects: 0xffffffff }))).toThrow()
    expect(Date.now() - started).toBeLessThan(100)
  })

  it('rejects a string longer than the file', () => {
    // ASCII string, length in a following 4-byte int: 0x7fffffff characters
    expect(() => parseBplist(bplist([0x5f, 0x12, 0x7f, 0xff, 0xff, 0xff], { numObjects: 1 }))).toThrow()
  })

  it('rejects an array longer than the file', () => {
    expect(() => parseBplist(bplist([0xaf, 0x12, 0x01, 0xc9, 0xc3, 0x80], { numObjects: 1 }))).toThrow()
  })

  it('rejects references to objects that do not exist', () => {
    expect(() => parseBplist(bplist([0xa1, 0x05], { numObjects: 1 }))).toThrow()
  })

  it('keeps a "__proto__" key as an ordinary key', () => {
    // { "__proto__": true }: dict(1) -> key ref 1, value ref 2
    const key = [0x59, ...Buffer.from('__proto__')]
    const objects = [0xd1, 0x01, 0x02, ...key, 0x09]
    const dict = parseBplist(bplist(objects, { numObjects: 3, offsets: [8, 11, 11 + key.length] })) as Record<string, unknown>
    expect(Object.getPrototypeOf(dict)).toBe(null)
    expect(dict['__proto__']).toBe(true)
  })

  it('rejects a plist that is not a keyed archive', () => {
    expect(() => new KeyedArchive(bplist([0x09], { numObjects: 1 }))).toThrow()
  })
})

describe('zip entries', () => {
  const zip = zipSync({ 'big.bin': new Uint8Array(100_000), 'small.bin': new Uint8Array(10) }, { level: 0 })

  it('refuses entries over the size limit (range reader)', async () => {
    const reader = async (start: number, end: number) => zip.slice(start, end)
    await expect(new RangeZip(reader, zip.length).read(['big.bin'], 50_000)).rejects.toThrow(/too large/)
    const ok = await new RangeZip(reader, zip.length).read(['small.bin'], 50_000)
    expect(ok['small.bin'].length).toBe(10)
  })

  it('refuses entries over the size limit (in memory)', async () => {
    await expect(new MemoryZip(zip).read(['big.bin'], 50_000)).rejects.toThrow(/too large/)
  })

  it('stops the other downloads once one fails', async () => {
    const names = Array.from({ length: 64 }, (_, i) => `f${i}`)
    const many = zipSync(Object.fromEntries(names.map((n) => [n, new Uint8Array(400_000)])), { level: 0 })
    let requests = 0
    const reader = async (start: number, end: number) => {
      requests++
      if (requests === 3) throw new Error('network down')
      await new Promise((r) => setTimeout(r, 5))
      return many.slice(start, end)
    }
    await expect(new RangeZip(reader, many.length).stream(names, () => {})).rejects.toThrow('network down')
    await new Promise((r) => setTimeout(r, 50))
    expect(requests).toBeLessThan(20)
  })
})

describe('embedded preview', () => {
  const png = (w: number, h: number) => {
    const b = new Uint8Array(24)
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    new DataView(b.buffer).setUint32(16, w)
    new DataView(b.buffer).setUint32(20, h)
    return b
  }
  it('accepts a normal preview', () => expect(pngSize(png(1024, 888))).toEqual({ width: 1024, height: 888 }))
  it('rejects absurd sizes', () => expect(pngSize(png(40000, 40000))).toBeNull())
  it('rejects bytes that are not a PNG', () => expect(pngSize(new Uint8Array(24).fill(7))).toBeNull())
})

const dir = process.env.PROCREATE_SAMPLES
const sample = dir && existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith('.procreate')) : undefined

describe.skipIf(!sample)('tile names', () => {
  it('a huge run of digits in a name does not stall decoding', async () => {
    const real = new MemoryZip(new Uint8Array(readFileSync(join(dir, sample))))
    const archive = new KeyedArchive((await real.read(['Document.archive']))['Document.archive'])
    const uuid = archive.get<string>(archive.get(archive.root, 'composite'), 'UUID')
    const evil = Array.from({ length: 20 }, (_, i) => `${uuid}/${'1'.repeat(65_000)}${i}`)
    const source: ZipSource = {
      names: async () => [...(await real.names()), ...evil],
      read: (names, max) => real.read(names, max),
      stream: (names, onEntry, onProgress) => real.stream(names, onEntry, onProgress)
    }
    const started = Date.now()
    await streamProcreate(source, { yieldAfterMs: 0 })
    // the regex used to spend seconds on each such name
    expect(Date.now() - started).toBeLessThan(5000)
  })
})
