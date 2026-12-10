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

export function parseBplist(buf: Uint8Array): PlistValue {
  const header = String.fromCharCode(...buf.subarray(0, 8))
  if (!header.startsWith('bplist0')) throw new Error('Not a binary plist')

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const trailer = buf.length - 32
  const offsetSize = buf[trailer + 6]
  const refSize = buf[trailer + 7]
  const numObjects = Number(view.getBigUint64(trailer + 8))
  const topObject = Number(view.getBigUint64(trailer + 16))
  const offsetTableOffset = Number(view.getBigUint64(trailer + 24))

  const readUInt = (pos: number, size: number): number => {
    let v = 0
    for (let i = 0; i < size; i++) v = v * 256 + buf[pos + i]
    return v
  }

  const offsets: number[] = new Array(numObjects)
  for (let i = 0; i < numObjects; i++) {
    offsets[i] = readUInt(offsetTableOffset + i * offsetSize, offsetSize)
  }

  const cache = new Map<number, PlistValue>()

  const readLength = (pos: number, info: number): [number, number] => {
    if (info !== 0x0f) return [info, pos + 1]
    const intMarker = buf[pos + 1]
    const size = 1 << (intMarker & 0x0f)
    return [readUInt(pos + 2, size), pos + 2 + size]
  }

  const parseObject = (ref: number): PlistValue => {
    if (cache.has(ref)) return cache.get(ref)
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
        const size = 1 << info
        if (size === 8) result = view.getBigInt64(pos + 1)
        else if (size === 16) result = view.getBigInt64(pos + 9)
        else result = readUInt(pos + 1, size)
        if (typeof result === 'bigint' && result >= BigInt(Number.MIN_SAFE_INTEGER) && result <= BigInt(Number.MAX_SAFE_INTEGER)) {
          result = Number(result)
        }
        break
      }
      case 0x2:
        result = info === 2 ? view.getFloat32(pos + 1) : view.getFloat64(pos + 1)
        break
      case 0x3:
        result = new Date((978307200 + view.getFloat64(pos + 1)) * 1000)
        break
      case 0x4: {
        const [len, start] = readLength(pos, info)
        result = buf.slice(start, start + len)
        break
      }
      case 0x5: {
        const [len, start] = readLength(pos, info)
        let s = ''
        for (let i = 0; i < len; i++) s += String.fromCharCode(buf[start + i])
        result = s
        break
      }
      case 0x6: {
        const [len, start] = readLength(pos, info)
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
        const [len, start] = readLength(pos, info)
        const arr: PlistValue[] = []
        cache.set(ref, arr)
        for (let i = 0; i < len; i++) arr.push(parseObject(readUInt(start + i * refSize, refSize)))
        result = arr
        break
      }
      case 0xd: {
        const [len, start] = readLength(pos, info)
        const dict: { [key: string]: PlistValue } = {}
        cache.set(ref, dict)
        for (let i = 0; i < len; i++) {
          const key = parseObject(readUInt(start + i * refSize, refSize))
          const val = parseObject(readUInt(start + (len + i) * refSize, refSize))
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

  return parseObject(topObject)
}

/** Helper for walking an NSKeyedArchiver object graph. */
export class KeyedArchive {
  readonly objects: PlistValue[]
  readonly root: Record<string, PlistValue>

  constructor(data: Uint8Array) {
    const plist = parseBplist(data) as Record<string, PlistValue>
    this.objects = plist.$objects as PlistValue[]
    const top = plist.$top as Record<string, PlistValue>
    const rootRef = top?.root instanceof UID ? top.root.value : 1
    this.root = this.objects[rootRef] as Record<string, PlistValue>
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
