import type { Resource, SpaceResource } from '@ownclouders/web-client'
import type { ClientService } from '@ownclouders/web-pkg'
import { RangeReader, RangeZip } from './decoder/zip'

/**
 * Builds a RangeZip that reads a file on the oCIS server in pieces via HTTP
 * Range requests, using the web UI's own WebDAV client (so login and public
 * link tokens are handled for us).
 *
 * If the server ignores Range and sends the whole file, we keep that copy and
 * serve every later read from memory.
 */
export function remoteZip(
  clientService: ClientService,
  space: SpaceResource,
  path: string,
  size: number,
  signal?: AbortSignal
): RangeZip {
  let whole: Uint8Array | null = null

  const read: RangeReader = async (start, end) => {
    if (whole) return whole.subarray(start, end)
    const res = await clientService.webdav.getFileContents(
      space,
      { path },
      {
        responseType: 'arraybuffer',
        noCache: false,
        headers: { Range: `bytes=${start}-${end - 1}` },
        signal
      }
    )
    const body = new Uint8Array(res.body as ArrayBuffer)
    if (res.response?.status === 206) return body
    // 200: Range was ignored and we got everything
    whole = body
    return whole.subarray(start, end)
  }

  return new RangeZip(read, size)
}

/** A space stand-in that lets us address a resource by its full WebDAV path. */
export const rootSpace = { webDavPath: '' } as SpaceResource

export function resourceSize(resource: Resource): number {
  return Number(resource.size) || 0
}
