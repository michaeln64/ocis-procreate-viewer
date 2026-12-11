<template>
  <div class="pcv">
    <div class="pcv-toolbar">
      <span class="pcv-title" :title="title">{{ title }}</span>
      <span v-if="infoText" class="pcv-meta">{{ infoText }}</span>
      <span class="pcv-spacer" />
      <template v-if="ready">
        <button type="button" class="pcv-btn" :title="$gettext('Zoom out')" @click="zoomBy(1 / 1.25)">−</button>
        <button type="button" class="pcv-btn pcv-zoom" :title="$gettext('Fit to screen')" @click="fit">
          {{ Math.round(scale * 100) }}%
        </button>
        <button type="button" class="pcv-btn" :title="$gettext('Zoom in')" @click="zoomBy(1.25)">+</button>
        <button type="button" class="pcv-btn" :title="$gettext('Actual size')" @click="actualSize">1:1</button>
        <button type="button" class="pcv-btn" :disabled="loading" @click="downloadPng">
          {{ $gettext('Download as PNG') }}
        </button>
      </template>
      <button v-if="canDownloadOriginal" type="button" class="pcv-btn" @click="downloadOriginal">
        {{ $gettext('Download as Procreate') }}
      </button>
    </div>

    <div v-if="notice" class="pcv-notice">{{ notice }}</div>

    <div
      ref="viewportRef"
      class="pcv-viewport"
      :class="{ 'pcv-grabbing': dragging }"
      @wheel.prevent="onWheel"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @dblclick="onDoubleClick"
    >
      <div v-if="!ready && !error" class="pcv-status">
        <div>{{ $gettext('Opening Procreate file…') }}</div>
      </div>
      <div v-if="error" class="pcv-status pcv-error">{{ error }}</div>

      <div
        v-show="ready"
        class="pcv-stage"
        :style="{
          width: outW + 'px',
          height: outH + 'px',
          transform: `translate(${tx}px, ${ty}px) scale(${scale})`
        }"
      >
        <!-- Embedded preview, shown until the full-resolution tiles have covered it -->
        <img v-if="thumbUrl" class="pcv-thumb" :src="thumbUrl" alt="" draggable="false" />
        <canvas
          ref="canvasRef"
          class="pcv-canvas"
          :class="{ 'pcv-pixelated': scale >= 2 }"
          :style="{ transform: canvasTransform }"
        />
      </div>

      <div v-if="ready && loading" class="pcv-loadbar" :title="loadedText">
        <div :style="{ width: progress + '%' }" />
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import { computed, defineComponent, inject, nextTick, onBeforeUnmount, PropType, ref, shallowRef, unref, watch } from 'vue'
import { Resource, SpaceResource } from '@ownclouders/web-client'
import type { ClientService } from '@ownclouders/web-pkg'
import { useGettext } from 'vue3-gettext'
import { ProcreateInfo, ProcreateTile, streamProcreate } from './decoder/procreate'
import type { ZipSource } from './decoder/zip'
import { remoteZip, resourceSize } from './remote'
import { placement } from './orient'
import { DOWNLOAD_ORIGINAL, DownloadOriginal } from './download'

/**
 * Largest canvas drawn at full resolution; bigger documents are shown at half
 * (or quarter...) size. A canvas costs 4 bytes a pixel, so this goes by the
 * device's memory where the browser reports it (Chrome and Edge do, rounded
 * down and capped at 8 GB). iOS/iPadOS Safari refuses canvases above ~16.7 MP.
 */
function canvasPixelLimit(): number {
  if (typeof navigator === 'undefined') return 67_108_864
  const isIOS =
    /iPad|iPhone|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  if (isIOS) return 16_777_216 // 64 MB
  const gb = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  if (gb === undefined) return 67_108_864 // 256 MB
  if (gb <= 1) return 8_388_608 // 32 MB
  if (gb <= 2) return 16_777_216 // 64 MB
  if (gb <= 4) return 33_554_432 // 128 MB
  return 150_000_000
}
const MAX_CANVAS_PIXELS = canvasPixelLimit()

/** Frees a canvas's pixels now rather than whenever the garbage collector runs (matters on iOS). */
const freeCanvas = (canvas: HTMLCanvasElement | undefined) => {
  if (!canvas) return
  canvas.width = 0
  canvas.height = 0
}

/** Box-filter downscale of a straight RGBA tile by a power-of-two factor. */
function downscaleTile(px: Uint8ClampedArray, w: number, h: number, f: number) {
  const nw = Math.floor(w / f)
  const nh = Math.floor(h / f)
  const out = new Uint8ClampedArray(nw * nh * 4)
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      let r = 0, g = 0, b = 0, a = 0
      for (let dy = 0; dy < f; dy++) {
        let i = ((y * f + dy) * w + x * f) * 4
        for (let dx = 0; dx < f; dx++, i += 4) {
          const al = px[i + 3]
          r += px[i] * al
          g += px[i + 1] * al
          b += px[i + 2] * al
          a += al
        }
      }
      const o = (y * nw + x) * 4
      if (a > 0) {
        out[o] = r / a
        out[o + 1] = g / a
        out[o + 2] = b / a
        out[o + 3] = a / (f * f)
      }
    }
  }
  return { pixels: out, width: nw, height: nh }
}

export default defineComponent({
  name: 'ProcreateViewer',
  inheritAttrs: false,
  props: {
    space: { type: Object as PropType<SpaceResource>, required: false, default: null },
    resource: { type: Object as PropType<Resource>, required: true },
    /** Only used by the local dev harness: a file already in memory. */
    localSource: { type: Object as PropType<ZipSource>, required: false, default: null }
  },
  setup(props) {
    const { $gettext } = useGettext()
    // same as web-pkg's useClientService(), without pulling web-pkg into the dev harness
    const clientService = inject<ClientService>('$clientService', null)
    // provided by index.ts inside oCIS; absent in the local dev harness
    const downloadFile = inject<DownloadOriginal | null>(DOWNLOAD_ORIGINAL, null)
    const canvasRef = ref<HTMLCanvasElement>()
    const viewportRef = ref<HTMLDivElement>()

    const ready = ref(false)
    const loading = ref(false)
    const error = ref<string>(null)
    const notice = ref<string>(null)
    const progress = ref(0)
    const loadedText = ref('')
    const info = shallowRef<ProcreateInfo>(null)
    const thumbUrl = ref<string>(null)
    const thumbOnly = ref(false)
    const canvasTransform = ref('none')
    /** Oriented size on screen, in CSS px at 100 % zoom */
    const outW = ref(0)
    const outH = ref(0)
    const scale = ref(1)
    const tx = ref(0)
    const ty = ref(0)
    const dragging = ref(false)

    const mb = (n: number) => (n / 1048576).toFixed(1)

    const title = computed(() => unref(info)?.name || props.resource?.name || 'Procreate')
    const infoText = computed(() => {
      const i = unref(info)
      if (!i) return unref(thumbOnly) ? $gettext('Thumbnail preview') : ''
      const rotated = i.orientation === 3 || i.orientation === 4
      const parts = [`${rotated ? i.height : i.width} × ${rotated ? i.width : i.height} px`]
      if (i.layerCount) parts.push(`${i.layerCount} ${i.layerCount === 1 ? $gettext('layer') : $gettext('layers')}`)
      return parts.join(' · ')
    })

    let generation = 0
    let abort: AbortController | null = null
    /** Scale factor applied to the canvas when the document is too big for this device */
    let shrink = 1

    const releaseThumb = () => {
      if (unref(thumbUrl)) URL.revokeObjectURL(unref(thumbUrl))
      thumbUrl.value = null
    }

    async function render() {
      const gen = ++generation
      abort?.abort()
      abort = new AbortController()
      ready.value = false
      loading.value = true
      error.value = null
      notice.value = null
      progress.value = 0
      loadedText.value = ''
      info.value = null
      thumbOnly.value = false
      releaseThumb()
      freeCanvas(unref(canvasRef))
      shrink = 1

      let source: ZipSource
      if (props.localSource) {
        source = props.localSource
      } else if (props.space && props.resource?.path && resourceSize(props.resource)) {
        source = remoteZip(clientService, props.space, props.resource.path, resourceSize(props.resource), abort.signal)
      } else {
        loading.value = false
        return
      }

      let ctx: CanvasRenderingContext2D | null = null
      let thumbPng: Uint8Array | null = null

      try {
        await streamProcreate(source, {
          signal: abort.signal,
          flatten: true,
          onThumbnail: (png) => {
            if (gen !== generation) return
            thumbPng = png
            thumbUrl.value = URL.createObjectURL(new Blob([png as BlobPart], { type: 'image/png' }))
          },
          onInfo: (i) => {
            if (gen !== generation) return
            info.value = i
            let w = i.width
            let h = i.height
            while ((w * h) / (shrink * shrink) > MAX_CANVAS_PIXELS) shrink *= 2
            if (shrink > 1) {
              w = Math.floor(w / shrink)
              h = Math.floor(h / shrink)
              notice.value = $gettext('Large canvas: shown at reduced resolution on this device.')
            }
            const o = placement(w, h, i.orientation, i.flipH, i.flipV)
            outW.value = o.outW
            outH.value = o.outH
            canvasTransform.value = o.css
            const canvas = unref(canvasRef)
            canvas.width = w
            canvas.height = h
            ctx = canvas.getContext('2d')
            ready.value = true
            nextTick().then(fit)
          },
          onTile: (t: ProcreateTile) => {
            if (gen !== generation || !ctx) return
            let { pixels, width, height } = t
            if (shrink > 1) ({ pixels, width, height } = downscaleTile(pixels, width, height, shrink))
            if (!width || !height) return
            ctx.putImageData(
              new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, width, height),
              t.x / shrink,
              t.y / shrink
            )
          },
          onProgress: (d, t) => {
            if (gen !== generation) return
            progress.value = Math.round((d / t) * 100)
            loadedText.value = `${mb(d)} / ${mb(t)} MB`
          }
        })
        if (gen !== generation) return
        // every tile has been painted; the preview underneath is no longer needed
        releaseThumb()
        loading.value = false
      } catch (e) {
        if (gen !== generation || (e as Error)?.name === 'AbortError') return
        console.error('[procreate-viewer]', e)
        loading.value = false
        if (thumbPng && !unref(info)) {
          // Can't decode the image, but we have Procreate's own preview
          thumbOnly.value = true
          notice.value = $gettext(
            'This file uses a format the viewer could not fully decode, so its embedded thumbnail is shown instead.'
          )
          try {
            const bmp = await createImageBitmap(new Blob([thumbPng as BlobPart], { type: 'image/png' }))
            if (gen !== generation) return
            const canvas = unref(canvasRef)
            canvas.width = bmp.width
            canvas.height = bmp.height
            canvas.getContext('2d').drawImage(bmp, 0, 0)
            bmp.close()
            outW.value = canvas.width
            outH.value = canvas.height
            canvasTransform.value = 'none'
            releaseThumb()
            ready.value = true
            await nextTick()
            fit()
            return
          } catch {
            /* fall through to the error below */
          }
        }
        if (unref(info)) {
          // Some tiles are missing; keep what we have
          notice.value = $gettext('Some of the image could not be decoded.') + ` (${(e as Error)?.message ?? e})`
        } else {
          error.value = $gettext('Could not open this Procreate file.') + ` (${(e as Error)?.message ?? e})`
        }
      }
    }

    watch(
      () => [props.localSource, props.space, props.resource?.id, props.resource?.etag],
      () => render(),
      { immediate: true }
    )

    // ---- zoom & pan ----------------------------------------------------
    const clampScale = (s: number) => Math.min(32, Math.max(0.02, s))

    function fit() {
      const vp = unref(viewportRef)
      if (!vp || !unref(outW)) return
      const pad = 24
      const s = Math.min((vp.clientWidth - pad) / unref(outW), (vp.clientHeight - pad) / unref(outH), 1)
      scale.value = clampScale(s)
      tx.value = (vp.clientWidth - unref(outW) * unref(scale)) / 2
      ty.value = (vp.clientHeight - unref(outH) * unref(scale)) / 2
    }

    function zoomAt(factor: number, cx: number, cy: number) {
      const old = unref(scale)
      const s = clampScale(old * factor)
      tx.value = cx - ((cx - unref(tx)) * s) / old
      ty.value = cy - ((cy - unref(ty)) * s) / old
      scale.value = s
    }

    function zoomBy(factor: number) {
      const vp = unref(viewportRef)
      zoomAt(factor, vp.clientWidth / 2, vp.clientHeight / 2)
    }

    function actualSize() {
      zoomBy(1 / unref(scale))
    }

    function onWheel(e: WheelEvent) {
      if (!unref(ready)) return
      const rect = unref(viewportRef).getBoundingClientRect()
      const cx = e.clientX - rect.left
      const cy = e.clientY - rect.top
      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        // trackpad pinch arrives as ctrl+wheel; mouse wheel zooms too
        zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), cx, cy)
      } else {
        tx.value -= e.deltaX
        ty.value -= e.deltaY
      }
    }

    const pointers = new Map<number, { x: number; y: number }>()
    let lastPinchDist = 0

    function onPointerDown(e: PointerEvent) {
      if (!unref(ready)) return
      ;(e.target as Element).setPointerCapture?.(e.pointerId)
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      dragging.value = true
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()]
        lastPinchDist = Math.hypot(a.x - b.x, a.y - b.y)
      }
    }

    function onPointerMove(e: PointerEvent) {
      const prev = pointers.get(e.pointerId)
      if (!prev) return
      const cur = { x: e.clientX, y: e.clientY }
      pointers.set(e.pointerId, cur)
      if (pointers.size === 1) {
        tx.value += cur.x - prev.x
        ty.value += cur.y - prev.y
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()]
        const dist = Math.hypot(a.x - b.x, a.y - b.y)
        const rect = unref(viewportRef).getBoundingClientRect()
        if (lastPinchDist > 0) {
          zoomAt(dist / lastPinchDist, (a.x + b.x) / 2 - rect.left, (a.y + b.y) / 2 - rect.top)
        }
        tx.value += (cur.x - prev.x) / 2
        ty.value += (cur.y - prev.y) / 2
        lastPinchDist = dist
      }
    }

    function onPointerUp(e: PointerEvent) {
      pointers.delete(e.pointerId)
      if (pointers.size < 2) lastPinchDist = 0
      if (!pointers.size) dragging.value = false
    }

    function onDoubleClick(e: MouseEvent) {
      if (!unref(ready)) return
      const vp = unref(viewportRef)
      const fitScale = Math.min((vp.clientWidth - 24) / unref(outW), (vp.clientHeight - 24) / unref(outH), 1)
      if (Math.abs(unref(scale) - fitScale) < 0.01) {
        const rect = vp.getBoundingClientRect()
        zoomAt(1 / unref(scale), e.clientX - rect.left, e.clientY - rect.top)
      } else {
        fit()
      }
    }

    const onResize = () => unref(ready) && fit()
    window.addEventListener('resize', onResize)
    onBeforeUnmount(() => {
      generation++
      abort?.abort()
      releaseThumb()
      freeCanvas(unref(canvasRef))
      window.removeEventListener('resize', onResize)
    })

    /** Draws the stored canvas onto a new one in screen orientation. */
    function orientedCanvas(): HTMLCanvasElement {
      const src = unref(canvasRef)
      const i = unref(info)
      const out = document.createElement('canvas')
      out.width = unref(outW)
      out.height = unref(outH)
      const ctx = out.getContext('2d')
      if (i) ctx.setTransform(...placement(src.width, src.height, i.orientation, i.flipH, i.flipV).matrix)
      ctx.drawImage(src, 0, 0)
      return out
    }

    const canDownloadOriginal = computed(() => !!(downloadFile && props.space && props.resource?.path))

    /** Downloads the .procreate file itself; oCIS hands the browser a link, so nothing is loaded into memory. */
    function downloadOriginal() {
      if (canDownloadOriginal.value) void downloadFile(props.space, props.resource)
    }

    function downloadPng() {
      const base = (props.resource?.name || unref(title) || 'procreate').replace(/\.procreate$/i, '')
      const canvas = orientedCanvas()
      canvas.toBlob((blob) => {
        freeCanvas(canvas)
        if (!blob) return
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `${base}.png`
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(url), 10_000)
      }, 'image/png')
    }

    return {
      canvasRef,
      viewportRef,
      ready,
      loading,
      error,
      notice,
      progress,
      loadedText,
      title,
      infoText,
      thumbUrl,
      canvasTransform,
      outW,
      outH,
      scale,
      tx,
      ty,
      dragging,
      fit,
      zoomBy,
      actualSize,
      onWheel,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onDoubleClick,
      downloadPng,
      canDownloadOriginal,
      downloadOriginal
    }
  }
})
</script>

<style lang="scss">
.pcv {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  color: var(--oc-color-text-default, inherit);

  &-toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--oc-color-border, rgba(127, 127, 127, 0.25));
    flex-wrap: wrap;
  }

  &-title {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 40%;
  }

  &-meta {
    opacity: 0.7;
    font-size: 0.875em;
    white-space: nowrap;
  }

  &-spacer {
    flex: 1;
  }

  &-btn {
    min-width: 32px;
    height: 32px;
    padding: 0 10px;
    border-radius: 6px;
    border: 1px solid var(--oc-color-border, rgba(127, 127, 127, 0.35));
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;

    &:hover:not(:disabled) {
      background: rgba(127, 127, 127, 0.15);
    }

    &:disabled {
      opacity: 0.5;
      cursor: default;
    }
  }

  &-zoom {
    min-width: 64px;
    font-variant-numeric: tabular-nums;
  }

  &-notice {
    padding: 6px 12px;
    font-size: 0.875em;
    background: rgba(255, 180, 0, 0.15);
  }

  &-viewport {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: hidden;
    cursor: grab;
    touch-action: none;
    user-select: none;
    background: rgba(127, 127, 127, 0.08);
  }

  &-grabbing {
    cursor: grabbing;
  }

  &-stage {
    position: absolute;
    top: 0;
    left: 0;
    transform-origin: 0 0;
    will-change: transform;
    overflow: hidden;
    // checkerboard so transparent areas are visible
    background-color: #fff;
    background-image: linear-gradient(45deg, #ddd 25%, transparent 25%),
      linear-gradient(-45deg, #ddd 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, #ddd 75%),
      linear-gradient(-45deg, transparent 75%, #ddd 75%);
    background-size: 32px 32px;
    background-position: 0 0, 0 16px, 16px -16px, -16px 0;
    box-shadow: 0 2px 16px rgba(0, 0, 0, 0.25);
  }

  &-thumb {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
    pointer-events: none;
  }

  &-canvas {
    position: absolute;
    top: 0;
    left: 0;
    display: block;
    transform-origin: 0 0;
  }

  &-pixelated {
    image-rendering: pixelated;
  }

  &-status {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 16px;
  }

  &-error {
    color: var(--oc-color-swatch-danger-default, #c00);
  }

  &-loadbar {
    position: absolute;
    left: 0;
    right: 0;
    top: 0;
    height: 3px;
    background: rgba(127, 127, 127, 0.25);
    pointer-events: none;

    div {
      height: 100%;
      background: var(--oc-color-swatch-primary-default, #4c5f79);
      transition: width 0.1s linear;
    }
  }
}
</style>
