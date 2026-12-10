<template>
  <div class="pcv">
    <div class="pcv-toolbar">
      <span class="pcv-title" :title="title">{{ title }}</span>
      <span v-if="info" class="pcv-meta">{{ info }}</span>
      <span class="pcv-spacer" />
      <template v-if="ready">
        <button type="button" class="pcv-btn" :title="$gettext('Zoom out')" @click="zoomBy(1 / 1.25)">−</button>
        <button type="button" class="pcv-btn pcv-zoom" :title="$gettext('Fit to screen')" @click="fit">
          {{ Math.round(scale * 100) }}%
        </button>
        <button type="button" class="pcv-btn" :title="$gettext('Zoom in')" @click="zoomBy(1.25)">+</button>
        <button type="button" class="pcv-btn" :title="$gettext('Actual size')" @click="actualSize">1:1</button>
        <button type="button" class="pcv-btn" :title="$gettext('Download as PNG')" @click="downloadPng">
          {{ $gettext('PNG') }}
        </button>
      </template>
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
        <div>{{ statusText }}</div>
        <div v-if="progress" class="pcv-progress"><div :style="{ width: progress + '%' }" /></div>
      </div>
      <div v-if="error" class="pcv-status pcv-error">{{ error }}</div>
      <div
        v-show="ready"
        class="pcv-stage"
        :style="{ transform: `translate(${tx}px, ${ty}px) scale(${scale})` }"
      >
        <canvas ref="canvasRef" class="pcv-canvas" :class="{ 'pcv-pixelated': scale >= 2 }" />
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import { computed, defineComponent, inject, nextTick, onBeforeUnmount, PropType, ref, shallowRef, unref, watch } from 'vue'
import { Resource, SpaceResource } from '@ownclouders/web-client'
import type { ClientService } from '@ownclouders/web-pkg'
import { useGettext } from 'vue3-gettext'
import { decodeProcreate, DecodePhase, DecodeResult, isThumbnail } from './decoder/procreate'
import { remoteZip, resourceSize } from './remote'

// iOS/iPadOS Safari refuses canvases above ~16.7 MP; desktop browsers allow far more.
const isIOS =
  typeof navigator !== 'undefined' &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
const MAX_CANVAS_PIXELS = isIOS ? 16_777_216 : 150_000_000

/** Box-filter downscale of a straight RGBA buffer by an integer factor. */
function downscale(px: Uint8ClampedArray, w: number, h: number, f: number) {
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
    /** Only used by the local dev harness: the whole file, already in memory. */
    localFile: { type: Object as PropType<ArrayBuffer>, required: false, default: null }
  },
  setup(props) {
    const { $gettext } = useGettext()
    // same as web-pkg's useClientService(), without pulling web-pkg into the dev harness
    const clientService = inject<ClientService>('$clientService', null)
    const canvasRef = ref<HTMLCanvasElement>()
    const viewportRef = ref<HTMLDivElement>()

    const ready = ref(false)
    const error = ref<string>(null)
    const notice = ref<string>(null)
    const progress = ref(0)
    const phase = ref<DecodePhase>('download')
    const mb = (n: number) => (n / 1048576).toFixed(1)
    const loadedText = ref('')
    const statusText = computed(() =>
      unref(phase) === 'download'
        ? $gettext('Downloading image data…') + (unref(loadedText) ? ` ${unref(loadedText)}` : '')
        : $gettext('Decoding Procreate file…')
    )
    const result = shallowRef<DecodeResult>(null)
    const imgW = ref(0)
    const imgH = ref(0)
    const scale = ref(1)
    const tx = ref(0)
    const ty = ref(0)
    const dragging = ref(false)

    const title = computed(() => {
      const r = unref(result)
      return r?.name || props.resource?.name || 'Procreate'
    })
    const info = computed(() => {
      const r = unref(result)
      if (!r) return ''
      if (isThumbnail(r)) return $gettext('Thumbnail preview')
      const parts = [`${r.width} × ${r.height} px`]
      if (r.layerCount) parts.push(`${r.layerCount} ${r.layerCount === 1 ? $gettext('layer') : $gettext('layers')}`)
      return parts.join(' · ')
    })

    let generation = 0
    let abort: AbortController | null = null

    async function render() {
      const gen = ++generation
      abort?.abort()
      abort = new AbortController()
      ready.value = false
      error.value = null
      notice.value = null
      progress.value = 0
      phase.value = 'download'
      loadedText.value = ''

      let source: ArrayBuffer | ReturnType<typeof remoteZip>
      if (props.localFile) {
        source = props.localFile
      } else if (props.space && props.resource?.path && resourceSize(props.resource)) {
        source = remoteZip(clientService, props.space, props.resource.path, resourceSize(props.resource), abort.signal)
      } else {
        return
      }

      try {
        const res = await decodeProcreate(source, {
          onProgress: (p, d, t) => {
            if (gen !== generation) return
            phase.value = p
            progress.value = Math.round((d / t) * 100)
            if (p === 'download') loadedText.value = `${mb(d)} / ${mb(t)} MB`
          }
        })
        if (gen !== generation) return
        result.value = res
        await nextTick()
        const canvas = unref(canvasRef)

        if (isThumbnail(res)) {
          notice.value = $gettext(
            'This file uses a format the viewer could not fully decode, so its embedded thumbnail is shown instead.'
          )
          const bmp = await createImageBitmap(new Blob([res.png as BlobPart], { type: 'image/png' }))
          canvas.width = bmp.width
          canvas.height = bmp.height
          canvas.getContext('2d').drawImage(bmp, 0, 0)
          bmp.close()
        } else {
          let { pixels, width, height } = res
          if (width * height > MAX_CANVAS_PIXELS) {
            const f = Math.ceil(Math.sqrt((width * height) / MAX_CANVAS_PIXELS))
            ;({ pixels, width, height } = downscale(pixels, width, height, f))
            notice.value = $gettext('Large canvas: shown at reduced resolution on this device.')
          }
          // Flatten onto the canvas background colour, like a Procreate export does.
          const bg = res.background
          if (bg) {
            for (let i = 0; i < pixels.length; i += 4) {
              const a = pixels[i + 3]
              if (a === 255) continue
              const k = a / 255
              pixels[i] = pixels[i] * k + bg[0] * (1 - k)
              pixels[i + 1] = pixels[i + 1] * k + bg[1] * (1 - k)
              pixels[i + 2] = pixels[i + 2] * k + bg[2] * (1 - k)
              pixels[i + 3] = 255
            }
          }
          canvas.width = width
          canvas.height = height
          canvas.getContext('2d').putImageData(new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0)
          // Free the big buffers; the canvas owns the pixels now.
          result.value = { ...res, pixels: new Uint8ClampedArray(0) }
        }
        imgW.value = canvas.width
        imgH.value = canvas.height
        ready.value = true
        await nextTick()
        fit()
      } catch (e) {
        console.error('[procreate-viewer]', e)
        if (gen === generation) {
          error.value = $gettext('Could not open this Procreate file.') + ` (${(e as Error)?.message ?? e})`
        }
      }
    }

    watch(
      () => [props.localFile, props.space, props.resource?.id, props.resource?.etag],
      () => render(),
      { immediate: true }
    )

    // ---- zoom & pan ----------------------------------------------------
    const clampScale = (s: number) => Math.min(32, Math.max(0.02, s))

    function fit() {
      const vp = unref(viewportRef)
      if (!vp || !unref(imgW)) return
      const pad = 24
      const s = Math.min((vp.clientWidth - pad) / unref(imgW), (vp.clientHeight - pad) / unref(imgH), 1)
      scale.value = clampScale(s)
      tx.value = (vp.clientWidth - unref(imgW) * unref(scale)) / 2
      ty.value = (vp.clientHeight - unref(imgH) * unref(scale)) / 2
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
      const fitScale = Math.min((vp.clientWidth - 24) / unref(imgW), (vp.clientHeight - 24) / unref(imgH), 1)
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
      window.removeEventListener('resize', onResize)
    })

    function downloadPng() {
      const canvas = unref(canvasRef)
      const base = (props.resource?.name || unref(title) || 'procreate').replace(/\.procreate$/i, '')
      canvas.toBlob((blob) => {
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
      error,
      notice,
      progress,
      statusText,
      title,
      info,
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
      downloadPng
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

    &:hover {
      background: rgba(127, 127, 127, 0.15);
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

  &-canvas {
    display: block;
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

  &-progress {
    width: 240px;
    max-width: 80%;
    height: 6px;
    border-radius: 3px;
    background: rgba(127, 127, 127, 0.25);
    overflow: hidden;

    div {
      height: 100%;
      background: var(--oc-color-swatch-primary-default, #4c5f79);
      transition: width 0.1s linear;
    }
  }
}
</style>
