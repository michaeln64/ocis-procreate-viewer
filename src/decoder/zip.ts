/**
 * Zip access that only fetches the bytes it needs.
 *
 * A .procreate file can be hundreds of MB (every layer plus the timelapse
 * video), but the flattened image and thumbnail are a small fraction of that.
 * `RangeZip` reads the zip's central directory from the end of the file and
 * then downloads only the requested entries, merging nearby entries into one
 * request.
 */
import { inflateSync, unzipSync } from 'fflate'

export type OnEntry = (name: string, data: Uint8Array) => void | Promise<void>
export type OnProgress = (loaded: number, total: number) => void

export interface ZipSource {
  /** All entry names in the archive. */
  names(): Promise<string[]>
  /**
   * Fetches the given entries. Missing names are omitted from the result.
   * Throws if one is bigger than `maxBytes` (compressed or not).
   */
  read(names: string[], maxBytes?: number): Promise<Record<string, Uint8Array>>
  /**
   * Like read(), but hands each entry over as soon as its bytes are available,
   * so callers can decode while the rest is still downloading. Entries arrive
   * in no particular order. Resolves once every entry has been delivered.
   * Entries bigger than MAX_ENTRY_BYTES are refused.
   */
  stream(names: string[], onEntry: OnEntry, onProgress?: OnProgress): Promise<void>
}

/** Largest single entry we will read; Procreate's own entries are far smaller. */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024

const tooBig = (name: string) => new Error(`${name} is too large to read`)

/** Zip held fully in memory (the local dev harness and tests). */
export class MemoryZip implements ZipSource {
  private entryNames: string[]
  constructor(private readonly bytes: Uint8Array) {}

  async names() {
    if (!this.entryNames) {
      const names: string[] = []
      unzipSync(this.bytes, {
        filter: (f) => {
          names.push(f.name)
          return false
        }
      })
      this.entryNames = names
    }
    return this.entryNames
  }

  async read(names: string[], maxBytes = MAX_ENTRY_BYTES) {
    const wanted = new Set(names)
    return unzipSync(this.bytes, {
      filter: (f) => {
        if (!wanted.has(f.name)) return false
        if (f.size > maxBytes || f.originalSize > maxBytes) throw tooBig(f.name)
        return true
      }
    })
  }

  async stream(names: string[], onEntry: OnEntry, onProgress?: OnProgress) {
    const all = await this.read(names)
    const keys = Object.keys(all)
    for (let i = 0; i < keys.length; i++) {
      await onEntry(keys[i], all[keys[i]])
      onProgress?.(i + 1, keys.length)
    }
  }
}

/** Reads bytes [start, end) of the remote file. */
export type RangeReader = (start: number, end: number) => Promise<Uint8Array>

interface Entry {
  name: string
  method: number
  compSize: number
  size: number
  offset: number
}

const LOCAL_HEADER = 30
/** Local headers can carry a different "extra" field than the central directory; allow for it. */
const LOCAL_SLACK = 512
/** Entries closer than this are fetched in one request rather than two. */
const MERGE_GAP = 256 * 1024
/** Upper bound for one merged request; with CONCURRENCY this caps the bytes in flight at 32 MB. */
const MAX_REQUEST = 4 * 1024 * 1024
/** Parallel requests. Browsers multiplex these over one HTTP/2 connection. */
const CONCURRENCY = 8
/** The central directory lists every entry; even huge Procreate files keep it to a few MB. */
const MAX_DIRECTORY_BYTES = 32 * 1024 * 1024

interface Group {
  start: number
  end: number
  entries: Entry[]
}

export class RangeZip implements ZipSource {
  private entries: Map<string, Entry>

  constructor(
    private readonly readRange: RangeReader,
    private readonly fileSize: number
  ) {}

  private async loadDirectory() {
    if (this.entries) return
    const size = this.fileSize
    const tailLen = Math.min(size, 65536 + 22)
    const tail = await this.readRange(size - tailLen, size)
    const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)

    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tv.getUint32(i, true) === 0x06054b50) {
        eocd = i
        break
      }
    }
    if (eocd < 0) throw new Error('Not a zip file (no end of central directory)')

    let count = tv.getUint16(eocd + 10, true)
    let cdSize = tv.getUint32(eocd + 12, true)
    let cdOffset = tv.getUint32(eocd + 16, true)

    // ZIP64: locator sits right before the EOCD record
    const loc = eocd - 20
    if (loc >= 0 && tv.getUint32(loc, true) === 0x07064b50) {
      const z64Offset = Number(tv.getBigUint64(loc + 8, true))
      if (z64Offset + 56 > size) throw new Error('Corrupt zip64 locator')
      const z64 = await this.readRange(z64Offset, z64Offset + 56)
      const zv = new DataView(z64.buffer, z64.byteOffset, z64.byteLength)
      if (zv.getUint32(0, true) === 0x06064b50) {
        count = Number(zv.getBigUint64(32, true))
        cdSize = Number(zv.getBigUint64(40, true))
        cdOffset = Number(zv.getBigUint64(48, true))
      }
    }

    if (cdSize > MAX_DIRECTORY_BYTES || cdOffset + cdSize > size) throw new Error('Corrupt zip central directory')
    const tailStart = size - tailLen
    const cd =
      cdOffset >= tailStart
        ? tail.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize)
        : await this.readRange(cdOffset, cdOffset + cdSize)
    const cv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength)
    const decoder = new TextDecoder()

    const entries = new Map<string, Entry>()
    let p = 0
    for (let n = 0; n < count && p + 46 <= cd.length; n++) {
      if (cv.getUint32(p, true) !== 0x02014b50) throw new Error('Corrupt zip central directory')
      const method = cv.getUint16(p + 10, true)
      let compSize = cv.getUint32(p + 20, true)
      let uncompSize = cv.getUint32(p + 24, true)
      const nameLen = cv.getUint16(p + 28, true)
      const extraLen = cv.getUint16(p + 30, true)
      const commentLen = cv.getUint16(p + 32, true)
      let offset = cv.getUint32(p + 42, true)
      const name = decoder.decode(cd.subarray(p + 46, p + 46 + nameLen))

      // ZIP64 extended info replaces any field set to 0xFFFFFFFF, in this order
      let e = p + 46 + nameLen
      const extraEnd = e + extraLen
      while (e + 4 <= extraEnd) {
        const id = cv.getUint16(e, true)
        const len = cv.getUint16(e + 2, true)
        if (id === 0x0001) {
          let q = e + 4
          if (uncompSize === 0xffffffff) (uncompSize = Number(cv.getBigUint64(q, true))), (q += 8)
          if (compSize === 0xffffffff) (compSize = Number(cv.getBigUint64(q, true))), (q += 8)
          if (offset === 0xffffffff) offset = Number(cv.getBigUint64(q, true))
        }
        e += 4 + len
      }

      entries.set(name, { name, method, compSize, size: uncompSize, offset })
      p += 46 + nameLen + extraLen + commentLen
    }
    this.entries = entries
  }

  async names() {
    await this.loadDirectory()
    return [...this.entries.keys()]
  }

  async read(names: string[], maxBytes = MAX_ENTRY_BYTES) {
    const out: Record<string, Uint8Array> = {}
    await this.fetch(names, maxBytes, (name, data) => void (out[name] = data))
    return out
  }

  stream(names: string[], onEntry: OnEntry, onProgress?: OnProgress) {
    return this.fetch(names, MAX_ENTRY_BYTES, onEntry, onProgress)
  }

  private async fetch(names: string[], maxBytes: number, onEntry: OnEntry, onProgress?: OnProgress) {
    await this.loadDirectory()
    const wanted = names
      .map((n) => this.entries.get(n))
      .filter(Boolean)
      .sort((a, b) => a.offset - b.offset)
    if (!wanted.length) return
    for (const ent of wanted) {
      if (ent.compSize > maxBytes || ent.size > maxBytes) throw tooBig(ent.name)
      if (ent.offset + ent.compSize > this.fileSize) throw new Error(`Corrupt zip entry ${ent.name}`)
    }

    // Group entries into as few byte ranges as is sensible
    const groups: Group[] = []
    for (const ent of wanted) {
      const start = ent.offset
      const end = Math.min(this.fileSize, ent.offset + LOCAL_HEADER + ent.name.length + LOCAL_SLACK + ent.compSize)
      const last = groups[groups.length - 1]
      if (last && start - last.end <= MERGE_GAP && end - last.start <= MAX_REQUEST) {
        last.end = Math.max(last.end, end)
        last.entries.push(ent)
      } else {
        groups.push({ start, end, entries: [ent] })
      }
    }

    const total = groups.reduce((s, g) => s + (g.end - g.start), 0)
    let loaded = 0
    let next = 0

    const worker = async () => {
      try {
        while (next < groups.length) {
          const g = groups[next++]
          const buf = await this.readRange(g.start, g.end)
          loaded += g.end - g.start
          onProgress?.(loaded, total)
          for (const ent of g.entries) {
            const data = this.extract(buf, ent.offset - g.start, ent) ?? (await this.readExact(ent))
            await onEntry(ent.name, data)
          }
        }
      } catch (e) {
        next = groups.length // one failure stops the other workers too
        throw e
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, groups.length) }, worker))
  }

  /** Fallback when a local header was bigger than LOCAL_SLACK allowed for. */
  private async readExact(ent: Entry): Promise<Uint8Array> {
    const head = await this.readRange(ent.offset, ent.offset + LOCAL_HEADER)
    const hv = new DataView(head.buffer, head.byteOffset, head.byteLength)
    const len = LOCAL_HEADER + hv.getUint16(26, true) + hv.getUint16(28, true) + ent.compSize
    const buf = await this.readRange(ent.offset, ent.offset + len)
    const data = this.extract(buf, 0, ent)
    if (!data) throw new Error(`Short read for ${ent.name}`)
    return data
  }

  private extract(buf: Uint8Array, at: number, ent: Entry): Uint8Array | null {
    const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    if (v.getUint32(at, true) !== 0x04034b50) throw new Error(`Corrupt local header for ${ent.name}`)
    const nameLen = v.getUint16(at + 26, true)
    const extraLen = v.getUint16(at + 28, true)
    const start = at + LOCAL_HEADER + nameLen + extraLen
    let data = buf.subarray(start, start + ent.compSize)
    if (data.length < ent.compSize) return null
    if (ent.method === 8) data = inflateSync(data, { out: new Uint8Array(ent.size) })
    else if (ent.method !== 0) throw new Error(`Unsupported zip compression ${ent.method} for ${ent.name}`)
    return data
  }
}
