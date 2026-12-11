import { takeNext } from '../src/queue'

describe('takeNext', () => {
  it('returns undefined for an empty queue', () => {
    expect(takeNext([], () => true)).toBeUndefined()
  })

  it('takes the first preferred item, keeping the order of the rest', () => {
    const queue = ['a', 'b', 'c', 'd']
    expect(takeNext(queue, (x) => x === 'c' || x === 'd')).toBe('c')
    expect(queue).toEqual(['a', 'b', 'd'])
  })

  it('falls back to the oldest item when nothing is preferred', () => {
    const queue = ['a', 'b']
    expect(takeNext(queue, () => false)).toBe('a')
    expect(queue).toEqual(['b'])
  })

  it('leaves the queue alone when nothing is preferred and fallback is off', () => {
    const queue = ['a', 'b']
    expect(takeNext(queue, () => false, false)).toBeUndefined()
    expect(queue).toEqual(['a', 'b'])
  })
})
