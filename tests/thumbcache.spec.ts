import { ThumbnailStore, fitWithin, CacheLike } from '../src/thumbcache'

class FakeCache implements CacheLike {
  entries = new Map<string, Response>()
  async match(key: string) {
    return this.entries.get(key)?.clone()
  }
  async put(key: string, response: Response) {
    this.entries.set(key, response)
  }
  async delete(key: string) {
    return this.entries.delete(key)
  }
  async keys() {
    return [...this.entries.keys()].map((url) => ({ url }))
  }
}

const blob = (text: string) => new Blob([text], { type: 'image/webp' })

describe('fitWithin', () => {
  it('scales the longest side down to the limit, keeping the aspect ratio', () => {
    expect(fitWithin(2048, 1024, 512)).toEqual({ width: 512, height: 256 })
    expect(fitWithin(1000, 3000, 512)).toEqual({ width: 171, height: 512 })
  })

  it('never scales up', () => {
    expect(fitWithin(300, 200, 512)).toEqual({ width: 300, height: 200 })
  })
})

describe('ThumbnailStore', () => {
  it('returns a saved thumbnail only for the same file version', async () => {
    const store = new ThumbnailStore(new FakeCache())
    await store.put('file-1', 'etag-a', blob('first'))
    expect(await (await store.get('file-1', 'etag-a'))?.text()).toBe('first')
    expect(await store.get('file-1', 'etag-b')).toBeNull()
    expect(await store.get('file-2', 'etag-a')).toBeNull()
  })

  it('replaces the entry when a file changes instead of keeping both', async () => {
    const cache = new FakeCache()
    const store = new ThumbnailStore(cache)
    await store.put('file-1', 'etag-a', blob('old'))
    await store.put('file-1', 'etag-b', blob('new'))
    expect(cache.entries.size).toBe(1)
    expect(await (await store.get('file-1', 'etag-b'))?.text()).toBe('new')
  })

  it('removes the oldest entries beyond the limit', async () => {
    const cache = new FakeCache()
    const store = new ThumbnailStore(cache, 3)
    for (let i = 1; i <= 5; i++) await store.put(`file-${i}`, 'e', blob(String(i)))
    await store.trim()
    expect(cache.entries.size).toBe(3)
    expect(await store.get('file-1', 'e')).toBeNull()
    expect(await (await store.get('file-5', 'e'))?.text()).toBe('5')
  })
})
