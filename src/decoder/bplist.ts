/** Minimal binary property list (bplist00) parser, enough for NSKeyedArchiver files. */

export class UID {
  constructor(public readonly value: number) {}
}

export type PlistValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | Date
  | Uint8Array
  | UID
  | PlistValue[]
  | { [key: string]: PlistValue }

/** Deepest nesting of arrays and dictionaries we follow. NSKeyedArchiver graphs are shallow. */
const MAX_DEPTH = 256

const corrupt = () => new Error('Corrupt binary plist')

/**
 * Parses a bplist00 file. Every size, count and offset in it is checked
 * against the buffer, so a damaged or hostile file fails with an error
 * rather than hanging the page or allocating huge amounts of memory.
 */
export function parseBplist(buf: Uint8Array): PlistValue {
  if (buf.length < 40) throw corrupt()
  const header = String.fromCharCode(...buf.subarray(0, 8))
  if (!header.startsWith('bplist0')) throw new Error('Not a binary plist')

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const trailer = buf.length - 32
  const offsetSize = buf[trailer + 6]
  const refSize = buf[trailer + 7]
  const numObjects = Number(view.getBigUint64(trailer + 8))
  const topObject = Number(view.getBigUint64(trailer + 16))
  const offsetTableOffset = Number(view.getBigUint64(trailer + 24))
  if (
    offsetSize < 1 ||
    offsetSize > 8 ||
    refSize < 1 ||
    refSize > 8 ||
    numObjects < 1 ||
    topObject >= numObjects ||
    offsetTableOffset + numObjects * offsetSize > trailer
  ) {
    throw corrupt()
  }

  /** Reads a big-endian unsigned integer of 1-8 bytes that must lie inside the buffer. */
  const readUInt = (pos: number, size: number): number => {
    if (pos < 0 || pos + size > buf.length) throw corrupt()
    let v = 0
    for (let i = 0; i < size; i++) v = v * 256 + buf[pos + i]
    return v
  }

  const offsets: number[] = new Array(numObjects)
  for (let i = 0; i < numObjects; i++) {
    const offset = readUInt(offsetTableOffset + i * offsetSize, offsetSize)
    if (offset >= trailer) throw corrupt()
    offsets[i] = offset
  }

  /** Length of a string/data/array/dict and where its contents start; `unit` is bytes per item. */
  const readLength = (pos: number, info: number, unit: number): [number, number] => {
    let len = info
    let start = pos + 1
    if (info === 0x0f) {
      const intMarker = buf[pos + 1]
      if (intMarker >> 4 !== 0x1 || (intMarker & 0x0f) > 3) throw corrupt()
      const size = 1 << (intMarker & 0x0f)
      len = readUInt(pos + 2, size)
      start = pos + 2 + size
    }
    if (start + len * unit > buf.length) throw corrupt()
    return [len, start]
  }

  const readRef = (pos: number): number => {
    const ref = readUInt(pos, refSize)
    if (ref >= numObjects) throw corrupt()
    return ref
  }

  const cache = new Map<number, PlistValue>()

  const parseObject = (ref: number, depth: number): PlistValue => {
    if (cache.has(ref)) return cache.get(ref)
    if (depth > MAX_DEPTH) throw corrupt()
    const pos = offsets[ref]
    const marker = buf[pos]
    const type = marker >> 4
    const info = marker & 0x0f
    let result: PlistValue

    switch (type) {
      case 0x0:
        result = info === 0x08 ? false : info === 0x09 ? true : null
        break
      case 0x1: {
        if (info > 4) throw corrupt()
        const size = 1 << info
        if (pos + 1 + size > buf.length) throw corrupt()
        if (size === 8) result = view.getBigInt64(pos + 1)
        else if (size === 16) result = view.getBigInt64(pos + 9)
        else result = readUInt(pos + 1, size)
        if (typeof result === 'bigint' && result >= BigInt(Number.MIN_SAFE_INTEGER) && result <= BigInt(Number.MAX_SAFE_INTEGER)) {
          result = Number(result)
        }
        break
      }
      case 0x2:
        if (info === 2) result = view.getFloat32(pos + 1)
        else if (info === 3) result = view.getFloat64(pos + 1)
        else throw corrupt()
        break
      case 0x3:
        result = new Date((978307200 + view.getFloat64(pos + 1)) * 1000)
        break
      case 0x4: {
        const [len, start] = readLength(pos, info, 1)
        result = buf.slice(start, start + len)
        break
      }
      case 0x5: {
        const [len, start] = readLength(pos, info, 1)
        let s = ''
        for (let i = 0; i < len; i++) s += String.fromCharCode(buf[start + i])
        result = s
        break
      }
      case 0x6: {
        const [len, start] = readLength(pos, info, 2)
        let s = ''
        for (let i = 0; i < len; i++) s += String.fromCharCode(view.getUint16(start + i * 2))
        result = s
        break
      }
      case 0x8:
        result = new UID(readUInt(pos + 1, info + 1))
        break
      case 0xa:
      case 0xc: {
        const [len, start] = readLength(pos, info, refSize)
        const arr: PlistValue[] = []
        cache.set(ref, arr)
        for (let i = 0; i < len; i++) arr.push(parseObject(readRef(start + i * refSize), depth + 1))
        result = arr
        break
      }
      case 0xd: {
        const [len, start] = readLength(pos, info, 2 * refSize)
        // no prototype, so keys such as "__proto__" are stored as plain keys
        const dict: { [key: string]: PlistValue } = Object.create(null)
        cache.set(ref, dict)
        for (let i = 0; i < len; i++) {
          const key = parseObject(readRef(start + i * refSize), depth + 1)
          const val = parseObject(readRef(start + (len + i) * refSize), depth + 1)
          dict[String(key)] = val
        }
        result = dict
        break
      }
      default:
        throw new Error(`Unsupported bplist type 0x${type.toString(16)}`)
    }
    cache.set(ref, result)
    return result
  }

  return parseObject(topObject, 0)
}

/** Helper for walking an NSKeyedArchiver object graph. */
export class KeyedArchive {
  readonly objects: PlistValue[]
  readonly root: Record<string, PlistValue>

  constructor(data: Uint8Array) {
    const plist = parseBplist(data)
    const isDict = (v: PlistValue): v is Record<string, PlistValue> =>
      !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array) && !(v instanceof UID) && !(v instanceof Date)
    if (!isDict(plist) || !Array.isArray(plist.$objects)) throw new Error('Not an NSKeyedArchiver file')
    this.objects = plist.$objects
    const top = plist.$top
    const rootRef = isDict(top) && top.root instanceof UID ? top.root.value : 1
    const root = this.objects[rootRef]
    if (!isDict(root)) throw new Error('Not an NSKeyedArchiver file')
    this.root = root
  }

  /** Follows a UID reference (or returns the value as-is). `$null` becomes null. */
  resolve<T = PlistValue>(v: PlistValue): T {
    if (v instanceof UID) v = this.objects[v.value]
    if (v === '$null') return null
    return v as T
  }

  get<T = PlistValue>(obj: Record<string, PlistValue>, key: string): T {
    return obj ? this.resolve<T>(obj[key]) : null
  }
}
