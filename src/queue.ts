/**
 * Removes and returns the first queued item that `preferred` accepts, or the
 * oldest item when none is preferred. Returns undefined for an empty queue.
 */
export function takeNext<T>(queue: T[], preferred: (item: T) => boolean): T | undefined {
  if (!queue.length) return undefined
  const i = queue.findIndex(preferred)
  return queue.splice(i < 0 ? 0 : i, 1)[0]
}
