import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { RangeZip } from '../src/decoder/zip'
import { decodeProcreate, ProcreateImage } from '../src/decoder/procreate'

const dir = process.env.PROCREATE_SAMPLES
const files = dir && existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.procreate')) : []

describe.skipIf(!files.length)('grouping stays frugal whatever the link speed', () => {
  it.each(files)('%s', async (f) => {
    const bytes = new Uint8Array(readFileSync(join(dir, f)))
    const run = async (latencyMs: number, bytesPerMs: number) => {
      let requests = 0
      let fetched = 0
      const reader = async (start: number, end: number) => {
        requests++
        fetched += end - start
        const wait = latencyMs + (end - start) / bytesPerMs
        await new Promise((r) => setTimeout(r, wait))
        return bytes.slice(start, end)
      }
      const res = (await decodeProcreate(new RangeZip(reader, bytes.length, { concurrency: 8 }))) as ProcreateImage
      return { requests, fetched, res }
    }

    const lan = await run(40, 20_000)
    const slow = await run(40, 300)

    expect(lan.res.isThumbnail).toBe(false)
    expect(slow.res.isThumbnail).toBe(false)
    expect(Buffer.compare(Buffer.from(lan.res.pixels.buffer), Buffer.from(slow.res.pixels.buffer))).toBe(0)
    expect(lan.requests).toBe(slow.requests)
    expect(slow.fetched).toBe(lan.fetched)
    console.log(
      `${f}: fast link ${lan.requests} requests / ${(lan.fetched / 1048576).toFixed(1)} MB; slow link ${slow.requests} requests / ${(slow.fetched / 1048576).toFixed(1)} MB`
    )
  }, 120_000)
})
