/**
 * Removes and returns the first queued item that `preferred` accepts. When
 * none is preferred it returns the oldest item, or, with `fallback` off,
 * leaves the queue alone and returns undefined.
 */
export function takeNext<T>(queue: T[], preferred: (item: T) => boolean, fallback = true): T | undefined {
  if (!queue.length) return undefined
  const i = queue.findIndex(preferred)
  if (i < 0 && !fallback) return undefined
  return queue.splice(i < 0 ? 0 : i, 1)[0]
}
