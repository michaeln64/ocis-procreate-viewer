import type { InjectionKey } from 'vue'
import type { Resource, SpaceResource } from '@ownclouders/web-client'

/** Downloads a file the way the oCIS file list does (and shows oCIS's error message if it fails). */
export type DownloadOriginal = (space: SpaceResource, file: Resource) => Promise<void>

export const DOWNLOAD_ORIGINAL: InjectionKey<DownloadOriginal> = Symbol('procreate-viewer-download-original')
