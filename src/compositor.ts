import { VectorStore } from './assets/vectors'
import { BoxPass } from './boxes/box_renderer'
import { CutoutPass } from './boxes/cutout_pass'
import { inert } from './compositor_inert'
import {
  Dirty,
  DomSync,
  describeEl,
  HIDDEN_ATTR,
  IGNORE_ATTR,
  isIgnored
} from './dom/observer'
import type { ElNode } from './dom/tree'
import { SceneReader, subtreeZ } from './dom/tree'
import { blendMaterials } from './gpu/blend'
import { initGpu } from './gpu/device'
import type {
  FrameHook,
  InspectKind,
  LayerPlace,
  MaterialEntry,
  RenderGraph
} from './gpu/graph'
import { materialPipelinesPending } from './gpu/material'
import { Renderer } from './gpu/renderer'
import { ImagePass } from './images/image_renderer'
import { PathPass } from './paths/path_pass'
import {
  type Profile,
  type ProfileHost,
  Profiler,
  type ReadKind
} from './profile/profiler'
import type { Anchor } from './scene/batches'
import type { GlyphRun } from './scene/records'
import { Scene } from './scene/scene'
import { loadParser } from './text/slug/font'
import { SlugText } from './text/slug/rasterizer'
import type {
  Compositor,
  CompositorOptions,
  FrameContext,
  Layer
} from './types'
import { guarded, log, setDebug } from './util/log'
import { FrameScheduler } from './util/raf'

/** Frames keep running on rAF this long after the last `scroll` event. */
export const SCROLL_SETTLE_MS = 150

/**
 * Create a compositor that mirrors `root` onto a GPU canvas overlay. Async
 * because WebGPU device init is async. Never throws in 'passthrough' fallback:
 * if WebGPU is unavailable you get an inert compositor and the untouched page.
 */
export async function createCompositor(
  options: CompositorOptions = {}
): Promise<Compositor & { text: SlugText | null; scene: Scene | null }> {
  const root = options.root ?? document.body
  const layers = new Set<Layer>(
    options.layers ?? ['boxes', 'images', 'text', 'paths']
  )
  // Holes for data-gpu-ignore elements go with any painted layer, unless
  // opted out.
  if (layers.size > 0 && options.cutouts !== false) {
    layers.add('cutouts')
  } else if (options.cutouts === false) {
    layers.delete('cutouts')
  }
  const fallback = options.fallback ?? 'passthrough'
  const mode = options.mode ?? 'overlay'
  const hideSource = options.hideSource ?? true
  setDebug(Boolean(options.debug))

  const canvas = document.createElement('canvas')
  // `position: absolute`, not fixed: the canvas is part of the root
  // scroller's content, so the browser's compositor thread scrolls it in
  // lockstep with the page (no frame of lag). It
  // covers the viewport plus `canvasMargin` above and below, and frame()
  // moves it (the anchor) when the viewport scrolls out of it.
  // `canvasPin: 'viewport'`: fixed to the viewport instead, at the viewport's
  // size, its origin moved to the scroll position every frame (see place()).
  const pinned = options.canvasPin === 'viewport'
  Object.assign(canvas.style, {
    position: pinned ? 'fixed' : 'absolute',
    left: '0',
    top: '0',
    pointerEvents: 'none',
    zIndex: String(options.zIndex ?? 2147483646),
    // Replace mode: transparent until the handoff (see handoffAt).
    opacity: mode === 'replace' && hideSource ? '0' : ''
  } satisfies Partial<CSSStyleDeclaration>)
  canvas.setAttribute('aria-hidden', 'true')
  // Mount on <html>, not <body>: replace mode hides the mirrored root's
  // paint via opacity, and the canvas must never be a descendant of it.
  document.documentElement.appendChild(canvas)

  // The font parser (a dynamic import) downloads while the device starts
  // (not with baked assets: loaded only if a face falls back).
  if (layers.has('text') && !options.assets) {
    loadParser().catch((err: unknown) => {
      log.error('could not load opentype.js', err)
    })
  }
  const gpu = await initGpu(canvas)
  if (!gpu) {
    canvas.remove()
    if (fallback === 'throw') {
      throw new Error('[compositor-gpu] WebGPU unavailable')
    }
    return inert()
  }

  const dpr = options.devicePixelRatio ?? window.devicePixelRatio ?? 1
  gpu.device.pushErrorScope('validation')
  const renderer = new Renderer(gpu)
  renderer.reuseScene = options.sceneReuse ?? true
  renderer.cullDraws = options.cullDraws ?? true
  renderer.groupAtlas = options.groupAtlas ?? true
  renderer.cacheGroups = options.groupCache ?? true
  renderer.textVolatile = Boolean(options.onGlyph)
  // A viewport-pinned canvas has no margins to keep.
  renderer.canvasFill = pinned ? 'full' : (options.canvasFill ?? 'band')
  renderer.reanchorStrips = options.reanchorStrips ?? true
  renderer.skipUnchanged = options.skipUnchanged ?? true
  // mix-blend-mode (scene/blend.ts): built-in materials the reader tags.
  for (const m of blendMaterials(gpu.device, () => scheduler.request())) {
    renderer.materials.set(m.id, m)
  }
  renderer.shared.dpr = dpr
  if (layers.has('boxes')) {
    renderer.addPass(new BoxPass(renderer.shared))
  }
  let imagePass: ImagePass | null = null
  if (layers.has('images')) {
    // `scene`/`scheduler` are declared further down this function; this
    // closes over those bindings lazily — `onReady` only fires once a
    // `createImageBitmap()` resolves, well after both exist (see the
    // `sync`/`reader` comment below for the same pattern).
    imagePass = new ImagePass(
      renderer.shared,
      () => {
        scene.markDirty('images')
        scheduler.request()
      },
      (img) => markOpaque(img)
    )
    renderer.addPass(imagePass)
  }
  let text: SlugText | null = null
  /** Font preparations (fetch + parse) still running for the text pass. */
  let fontsPending = 0
  if (layers.has('text')) {
    text = new SlugText(renderer.shared)
    renderer.addPass(text)
  }
  if (layers.has('paths')) {
    renderer.addPass(new PathPass(renderer.shared))
  }
  if (layers.has('cutouts')) {
    renderer.addPass(new CutoutPass(renderer.shared))
  }
  gpu.device.popErrorScope().then((e) => {
    if (e) {
      log.error('GPU validation error during setup:', e.message)
    }
  })

  const scene = new Scene()
  // `sync` is declared after `reader` (it needs `scheduler`, declared after
  // `reader` too), so this closes over the `sync` binding lazily — it's
  // only invoked once an asset load fires, well after `sync` exists.
  const reader = new SceneReader(root, scene, layers, (el) =>
    sync.invalidateScope(el)
  )
  if (options.assets && layers.has('paths')) {
    reader.vectors = new VectorStore(options.assets)
  }
  reader.canvasZ = options.zIndex ?? 2147483646
  reader.patchEdits = options.patchEdits ?? true
  reader.patchOpacity = options.patchOpacity ?? true
  scene.refitEnabled = options.refitBatches ?? true
  /** The pending timer that wakes the loop when an opacity hold ends. */
  let holdTimer: ReturnType<typeof setTimeout> | null = null
  let pendingReadFlags = Dirty.ALL
  /** Elements whose isolation changed (a region pass or layer transform
   * started or ended): re-read as partial-read scopes on the next frame. */
  const isolationScopes = new Set<Element>()
  const animating = Boolean(options.onGlyph || options.onFrame)
  /** Render times in the last second (stats().fps counts them). */
  const frameTimes: number[] = []
  let frameMs = 0
  let maxDtMs = 0
  let maxDtWindow = 0
  let maxDtAt = 0
  let readMs = 0
  /** The last frame asked for the next one (profiler: its interval is
   * pacing, not an idle gap). */
  let continued = false
  /** rAF time of the last rendered frame. */
  let lastFrameAt = 0
  const paintOnly = new Set<Element>()
  let lastScrollAt = -Infinity
  let lastScrollX = window.scrollX
  let lastScrollY = window.scrollY

  // The viewport minus any classic scrollbar (innerWidth/Height include
  // it, which would squeeze the mirror horizontally).
  const viewW = (): number => document.documentElement.clientWidth
  const viewH = (): number => document.documentElement.clientHeight
  // The canvas region in document space (CSS px): origin (the anchor) and
  // size. It covers the viewport plus `margin` above and below, clamped to
  // the document's scrollable size so it never grows the page.
  let anchorX = 0
  let anchorY = 0
  let canvasW = 0
  let canvasH = 0
  let reanchors = 0
  const maxDim = gpu.device.limits.maxTextureDimension2D
  // The document's scrollable size without the canvas: once content
  // shrinks, a canvas at the old bottom/right edge would hold scrollHeight
  // up. Forces layout; call only when re-anchoring.
  const docSize = (vw: number, vh: number): [number, number] => {
    const de = document.documentElement
    let w = de.scrollWidth
    let h = de.scrollHeight
    const right = anchorX + canvasW
    const bottom = anchorY + canvasH
    if ((h <= bottom && bottom > vh) || (w <= right && right > vw)) {
      canvas.style.display = 'none'
      w = de.scrollWidth
      h = de.scrollHeight
      canvas.style.display = ''
    }
    return [w, h]
  }
  // Re-anchor when the visible viewport is not inside the canvas (or on
  // `force`: a resize). Vertically the new canvas starts `margin` above the
  // viewport; horizontally there is no slack, so any horizontal scroll
  // re-anchors.
  const place = (
    scrollX: number,
    scrollY: number,
    vw: number,
    vh: number,
    force: boolean
  ): void => {
    if (pinned) {
      // The canvas is the viewport: its document origin is the scroll.
      if (scrollX !== anchorX || scrollY !== anchorY) {
        anchorX = scrollX
        anchorY = scrollY
        reanchors++
      }
      if (vw !== canvasW || vh !== canvasH) {
        canvasW = vw
        canvasH = vh
        canvas.style.width = `${vw}px`
        canvas.style.height = `${vh}px`
        canvas.width = Math.min(Math.floor(vw * dpr), maxDim)
        canvas.height = Math.min(Math.floor(vh * dpr), maxDim)
      }
      return
    }
    if (
      !force &&
      scrollX >= anchorX &&
      scrollX + vw <= anchorX + canvasW &&
      scrollY >= anchorY &&
      scrollY + vh <= anchorY + canvasH
    ) {
      return
    }
    const margin = Math.max(0, Math.round(options.canvasMargin ?? vh))
    const [docW, docH] = docSize(vw, vh)
    // The swapchain texture is capped at maxTextureDimension2D (8192 on
    // most adapters): a tall viewport at a high dpr shrinks the margin.
    const w = vw
    const h = Math.min(
      vh + 2 * margin,
      Math.max(docH, vh),
      Math.max(vh, Math.floor(maxDim / dpr))
    )
    anchorX = Math.min(Math.max(scrollX, 0), Math.max(docW - w, 0))
    anchorY = Math.min(Math.max(scrollY - margin, 0), Math.max(docH - h, 0))
    reanchors++
    const s = canvas.style
    s.left = `${anchorX}px`
    s.top = `${anchorY}px`
    if (w !== canvasW || h !== canvasH) {
      canvasW = w
      canvasH = h
      s.width = `${w}px`
      s.height = `${h}px`
      canvas.width = Math.min(Math.floor(w * dpr), maxDim)
      canvas.height = Math.min(Math.floor(h * dpr), maxDim)
    }
  }
  place(window.scrollX, window.scrollY, viewW(), viewH(), true)

  /** Each video's last frame (decoded-frame count, else currentTime). */
  const videoFrames = new WeakMap<HTMLVideoElement, number>()
  /** Videos with a requestVideoFrameCallback outstanding. */
  const watching = new WeakSet<HTMLVideoElement>()
  /** Ask for a compositor frame when `v` presents its next frame (play,
   * playback, a seek). False where the browser has no
   * requestVideoFrameCallback: the loop then runs while it plays. */
  const watchVideo = (v: HTMLVideoElement): boolean => {
    if (typeof v.requestVideoFrameCallback !== 'function') {
      return false
    }
    if (!watching.has(v)) {
      watching.add(v)
      v.requestVideoFrameCallback(() => {
        watching.delete(v)
        scheduler.request()
      })
    }
    return true
  }
  /** The scene's live media: a canvas (redrawn every frame), a video
   * playing on the canvas region, and whether one showed a new frame
   * since the last look. */
  const mediaState = (): MediaState => {
    const m: MediaState = {
      canvas: false,
      playing: false,
      changed: false,
      fresh: [],
      rows: [],
      key: '',
      fixed: false
    }
    let n = 0
    const x0 = anchorX
    const y0 = anchorY
    const x1 = anchorX + canvasW
    const y1 = anchorY + canvasH
    for (const r of scene.images) {
      if (!r.dynamic) {
        continue
      }
      const src = r.source
      if (!(src instanceof HTMLVideoElement)) {
        m.canvas = true
        continue
      }
      const ox = r.space === 'viewport' ? window.scrollX : 0
      const oy = r.space === 'viewport' ? window.scrollY : 0
      const b = r.rect
      if (
        b.x + ox >= x1 ||
        b.x + b.width + ox <= x0 ||
        b.y + oy >= y1 ||
        b.y + b.height + oy <= y0
      ) {
        continue
      }
      const q = src.getVideoPlaybackQuality?.().totalVideoFrames
      const key = q === undefined || q === 0 ? src.currentTime : q
      if (videoFrames.get(src) !== key) {
        videoFrames.set(src, key)
        m.changed = true
        m.fresh.push(src)
      }
      m.key += `${n++}:${key};`
      m.fixed ||= r.space === 'viewport'
      m.rows.push([b.y - 2, b.y + b.height + 2])
      // A playing video wakes the loop when it shows a frame (~30 a
      // second), not every display refresh: a frame between two of its
      // frames has nothing new to draw, and on a page whose content counts
      // as changed every frame (a backdrop) it would redraw the band.
      if (!watchVideo(src) && !src.paused && !src.ended) {
        m.playing = true
      }
    }
    return m
  }

  const isScrolling = (): boolean =>
    performance.now() - lastScrollAt < SCROLL_SETTLE_MS

  const frame = (time: number, dt: number): void => {
    const t0 = performance.now()
    const requestedAt = scheduler.requestedAt
    // Longest gap between frames over the last second: a hitch detector.
    if (time - maxDtAt >= 1000) {
      maxDtMs = maxDtWindow
      maxDtWindow = 0
      maxDtAt = time
    }
    maxDtWindow = Math.max(maxDtWindow, dt * 1000)
    const dirty = sync.take()
    let flags = dirty.flags | pendingReadFlags
    pendingReadFlags = Dirty.NONE
    // Running CSS transitions/animations fire no mutation records: re-read
    // their scopes every frame while any run (dirty.scopes is ours until
    // the next take()).
    let cssAnimating = false
    const scopes = dirty.scopes as Set<Element>
    if (isolationScopes.size > 0) {
      for (const el of isolationScopes) {
        scopes.add(el)
      }
      isolationScopes.clear()
      flags |= Dirty.MUTATION
    }
    if (lazy && lazyScopes(scopes)) {
      flags |= Dirty.MUTATION
    }
    // Paint-only animation scopes skip the partial read's rect check,
    // except when a mutation in the same frame lies inside one (it could
    // change its layout size). A mutation outside one is covered by its
    // own boundary's rect check: if that boundary didn't move, neither did
    // anything outside it.
    paintOnly.clear()
    const mutated = scopes.size > 0
    const mutationScopes = mutated ? [...scopes] : null
    for (const el of sync.animatingScopes(paintOnly)) {
      scopes.add(el)
      cssAnimating = true
    }
    // A sticky element's offset is a paint-time shift that depends on
    // scroll: re-read each one that moved (paint-only — layout doesn't
    // change) once per frame that scrolled.
    const scrollX = window.scrollX
    const scrollY = window.scrollY
    if (scrollX !== lastScrollX || scrollY !== lastScrollY) {
      lastScrollX = scrollX
      lastScrollY = scrollY
      for (const el of reader.movedStickies()) {
        scopes.add(el)
        paintOnly.add(el)
        flags |= Dirty.MUTATION
      }
    }
    // Elements held as groups at opacity 1 whose hold ended: re-read each
    // once, paint-only (its layout didn't change), to drop the group.
    const holds = reader.expiredHolds(performance.now())
    for (const el of holds.els) {
      scopes.add(el)
      paintOnly.add(el)
      flags |= Dirty.MUTATION
    }
    if (holdTimer === null && Number.isFinite(holds.deadline)) {
      holdTimer = setTimeout(
        () => {
          holdTimer = null
          scheduler.request()
        },
        Math.max(0, holds.deadline - performance.now()) + 16
      )
    }
    if (mutationScopes) {
      for (const el of paintOnly) {
        if (mutationScopes.some((m) => el.contains(m))) {
          paintOnly.delete(el)
        }
      }
    }
    if (cssAnimating) {
      flags |= Dirty.MUTATION
    }

    let read: ReadKind = 'none'
    let frameReadMs = 0
    if (flags & (Dirty.LAYOUT | Dirty.STYLE | Dirty.CONTENT)) {
      const t0 = performance.now()
      reader.fullRead()
      readMs = frameReadMs = performance.now() - t0
      read = 'full'
    } else if (flags & Dirty.MUTATION) {
      const t0 = performance.now()
      reader.lazyDeadline =
        lazyCut.size > 0 ? { at: t0 + lazyBudgetMs, els: lazyCut } : null
      reader.partialRead(dirty.scopes, paintOnly)
      reader.lazyDeadline = null
      readMs = frameReadMs = performance.now() - t0
      read = reader.lastRead.kind
      if (reader.lazySkipped > 0) {
        scheduler.request()
      }
    }
    lazyCut.clear()
    // After the reads (layout is clean, so docSize() costs no extra
    // reflow when it doesn't toggle the canvas), and in the same task as
    // render(), so the new position and the new pixels land in one paint.
    // The viewport size is read first: after place() moves the canvas,
    // reading it would force another layout.
    const width = viewW()
    const height = viewH()
    place(scrollX, scrollY, width, height, (flags & Dirty.LAYOUT) !== 0)

    const ctx: FrameContext = {
      time,
      dt,
      scrollX,
      scrollY,
      width,
      height,
      canvasX: anchorX,
      canvasY: anchorY,
      canvasWidth: canvasW,
      canvasHeight: canvasH,
      pointer: null
    }
    const hooksAt = performance.now()
    for (const h of hooks) {
      if (h.beforeFrame) {
        guarded('frame hook', () => h.beforeFrame?.(ctx))
      }
    }

    const onGlyph = options.onGlyph
    if (onGlyph) {
      guarded('onGlyph', () => {
        for (const run of scene.runs) {
          for (const g of run.glyphs) {
            onGlyph(g, ctx)
          }
        }
      })
      // Only glyph offsets changed: re-upload just the text layer.
      scene.markDirty('text')
    }
    // A live <video>/<canvas> changes without a DOM mutation: re-upload just the
    // image layer (which re-copies its texture) and keep the loop running.
    // A video only when it shows a new frame and is on the canvas (a 30 fps
    // video at 120 Hz otherwise redraws the page four times a frame of it,
    // and one scrolled away forever); a canvas every frame.
    const media = scene.hasDynamic ? mediaState() : NO_MEDIA
    // A video's new frame: re-copy just its texture and redraw just its
    // rows (renderer.media), rather than re-uploading every image and
    // redrawing the whole band. A canvas (redrawn every frame), a fade, or
    // a video whose texture isn't there yet (or changed size) takes the
    // full image upload.
    const videosOnly =
      media.fresh.length > 0 &&
      !media.canvas &&
      (imagePass?.refreshDynamic(media.fresh) ?? false)
    if (
      media.canvas ||
      (media.changed && !videosOnly) ||
      imagePass?.fades.active
    ) {
      scene.markDirty('images')
    }
    renderer.media = { rows: media.rows, key: media.key, fixed: media.fixed }
    const onFrame = options.onFrame
    if (onFrame) {
      guarded('onFrame', () => onFrame(ctx))
    }
    const hooksMs = performance.now() - hooksAt

    // The swapchain texture can't be created at 0x0 (e.g. before the canvas
    // has laid out, when innerWidth is briefly 0). Skip the frame; a resize
    // re-requests one once the viewport has a size.
    if (canvas.width === 0 || canvas.height === 0) {
      if (
        animating ||
        media.canvas ||
        media.playing ||
        cssAnimating ||
        isScrolling() ||
        hooksAlive()
      ) {
        scheduler.request()
      }
      return
    }

    frameTimes.push(time)
    while ((frameTimes[0] ?? time) <= time - 1000) {
      frameTimes.shift()
    }
    // Group textures are kept only once what they draw is final.
    renderer.cacheReady =
      fontsPending === 0 &&
      !text?.facesPending &&
      (reader.vectors?.pending ?? 0) === 0 &&
      (imagePass?.pending ?? 0) === 0 &&
      materialPipelinesPending() === 0
    renderer.imagesVolatile = imagePass?.fades.active ?? false
    renderer.render(scene, ctx, dpr)
    if (handoffAt !== null) {
      const complete = mirrorComplete()
      if (complete || performance.now() >= handoffAt) {
        handoffAt = null
        if (handoffHide) {
          handoffHide = false
          setSourceHidden(true)
          unveil()
          // Our own opacity/attribute writes, in the same task as this
          // frame's read: nothing to re-read (the reader uses HIDDEN_ATTR).
          sync.discardPending()
        }
        startImageFades()
        resolveReady()
      } else {
        // Wake again to check (uploads and compiles also request frames).
        scheduler.request()
      }
    }
    frameMs = performance.now() - t0
    const wasContinued = continued
    // A re-anchor's rows not yet drawn (reanchorStrips) also keep it.
    continued =
      animating ||
      media.canvas ||
      media.playing ||
      (imagePass?.fades.active ?? false) ||
      cssAnimating ||
      isScrolling() ||
      hooksAlive() ||
      renderer.pendingRowCount > 0 ||
      renderer.scaleSettling
    if (continued) {
      scheduler.request()
    }
    if (profiler.active) {
      const upload = renderer.lastUploadMs
      const encode = renderer.lastEncodeMs
      const info = reader.lastRead
      // What kept the loop going (the conditions of `continued`).
      const alive: string[] = []
      if (animating) {
        alive.push(options.onGlyph ? 'onGlyph' : 'onFrame')
      }
      if (media.canvas) {
        alive.push('canvas')
      }
      if (media.playing) {
        alive.push('video')
      }
      if (imagePass?.fades.active) {
        alive.push('image fades')
      }
      if (cssAnimating) {
        alive.push(`css animation (${sync.diag.animating})`)
      }
      if (isScrolling()) {
        alive.push('scroll')
      }
      for (const h of hooks) {
        if (h.keepAlive?.()) {
          alive.push(...(h.alive?.() ?? ['effects']))
        }
      }
      if (renderer.pendingRowCount > 0) {
        alive.push('canvas rows')
      }
      if (renderer.scaleSettling) {
        alive.push('group scale settling')
      }
      const partial = read === 'partial' || read === 'escalated'
      profiler.push(
        {
          id: renderer.frames,
          start: t0,
          t: time,
          dt: dt * 1000,
          continuous: wasContinued,
          requested: wasContinued ? 0 : Math.max(0, requestedAt - lastFrameAt),
          wait: Math.max(0, time - requestedAt),
          cpu: {
            total: frameMs,
            read: frameReadMs,
            hooks: hooksMs,
            upload,
            encode,
            cull: renderer.lastCullMs,
            scene: read === 'none' ? 0 : reader.lastSceneMs,
            batches: read === 'none' ? 0 : scene.lastBatchesMs,
            text: renderer.lastUploadByLayer.text ?? 0,
            other: Math.max(
              0,
              frameMs - frameReadMs - hooksMs - upload - encode
            )
          },
          read,
          cause:
            read === 'full'
              ? fullReadCause(flags, sync.diag.last)
              : read === 'escalated'
                ? `${info.reason}${info.el ? ` ${describeEl(info.el)}` : ''}`
                : '',
          readElements: read === 'none' ? 0 : reader.readElements,
          uploads: renderer.lastUploadByLayer,
          batches: renderer.lastBatches,
          draws: renderer.lastDraws,
          groups: renderer.lastGroups,
          reused: renderer.lastReused,
          skipped: renderer.lastSkipped,
          fillRows: renderer.lastFillRows,
          gpu: null
        },
        {
          scopes: partial ? scopes : [],
          scopeCount: partial ? scopes.size : 0,
          alive,
          groups: {
            hits: renderer.lastGroupHits,
            why: renderer.lastGroupWhy,
            rendered: renderer.lastGroupRendered
          }
        }
      )
    }
    lastFrameAt = time
  }

  const scheduler = new FrameScheduler(frame)
  const profileHost: ProfileHost = {
    setGpuTiming: (cb) => renderer.setGpuTiming(cb),
    gpuTimingPending: () => renderer.gpuTimingPending,
    requestFrame: () => scheduler.request(),
    sceneReuse: () => renderer.reuseScene,
    setSceneReuse: (on) => {
      renderer.reuseScene = on
      scheduler.request()
    },
    setTrace: (sink) => {
      sync.trace = sink
    },
    describe: () => {
      const a = (gpu.device as GPUDevice & { adapterInfo?: GPUAdapterInfo })
        .adapterInfo
      const adapter = a
        ? [a.vendor, a.architecture, a.description].filter(Boolean).join(' ')
        : undefined
      return { adapter: adapter || undefined, mode }
    },
    view: () => ({
      canvas,
      sx: Math.max(0, (lastScrollX - anchorX) * dpr),
      sy: Math.max(0, (lastScrollY - anchorY) * dpr),
      sw: Math.min(viewW() * dpr, canvas.width),
      sh: Math.min(viewH() * dpr, canvas.height),
      background: pageBackground()
    })
  }
  const profiler = new Profiler(profileHost)
  // The effects layer's hooks (gpu/graph.ts).
  const hooks = new Set<FrameHook>()
  const hooksAlive = (): boolean => {
    for (const h of hooks) {
      if (h.keepAlive?.()) {
        return true
      }
    }
    return false
  }
  const graph: RenderGraph = {
    assets: options.assets ?? null,
    shared: renderer.shared,
    setPostChain(chain) {
      renderer.postChain = chain
      scheduler.request()
    },
    addHook(hook) {
      hooks.add(hook)
      return () => {
        hooks.delete(hook)
      }
    },
    requestFrame: () => scheduler.request(),
    addLayer(layer) {
      const id = nextExtra++
      renderer.extras.set(id, layer)
      rebatch()
      return () => {
        if (renderer.extras.delete(id)) {
          rebatch()
        }
      }
    },
    replace: () => rebatch(),
    isolate(el, handler) {
      const id = regionIds.get(el)
      if (!handler && (id === undefined || !renderer.regions.has(id))) {
        return
      }
      const rid = isolationId(el)
      if (handler) {
        renderer.regions.set(rid, handler)
      } else {
        renderer.regions.delete(rid)
      }
      updateIsolation(el, rid)
    },
    depth(el, on) {
      const n = (reader.depth.get(el) ?? 0) + (on ? 1 : -1)
      if (n > 0) {
        reader.depth.set(el, n)
      } else {
        reader.depth.delete(el)
      }
      if (on && n === 1) {
        pinRead(el)
        isolationScopes.add(el)
        scheduler.request()
      }
    },
    transform(el, t) {
      const id = regionIds.get(el)
      if (!t && (id === undefined || !renderer.transforms.has(id))) {
        return
      }
      const rid = isolationId(el)
      if (t) {
        renderer.transforms.set(rid, t)
      } else {
        renderer.transforms.delete(rid)
      }
      updateIsolation(el, rid)
    },
    addMaterial(entry) {
      renderer.materials.set(entry.id, entry)
      rebatch()
      return () => {
        if (renderer.materials.get(entry.id) === entry) {
          renderer.dropMaterial(entry.id)
          rebatch()
        }
      }
    },
    warmMaterial: (entry) => renderer.warmMaterial(entry),
    nextMaterialId: () => nextMaterial++,
    materialsPending: () => materialPipelinesPending(),
    mirrorComplete: () =>
      mirrorComplete() && pendingReadFlags === Dirty.NONE && !holdPending(),
    readPending: () => holdPending(),
    hideSource(el, hidden) {
      if (!(el instanceof HTMLElement) || destroyed || lost) {
        return
      }
      if (hidden) {
        fxWanted.add(el)
        // Before the handoff the page paints itself and the canvas is
        // transparent: hiding the element now would leave a hole.
        if (!stopped && !handoffHide) {
          applyFx(el)
        }
      } else {
        fxWanted.delete(el)
        releaseFx(el)
      }
    },
    nodeOf: (el) => {
      pinRead(el)
      return reader.nodeOf(el)
    },
    imageOf(el) {
      pinRead(el)
      const own = reader.nodeOf(el)?.own
      const rec = own?.find((r) => r.kind === 'image')
      return rec && imagePass ? imagePass.regionOf(rec) : null
    },
    glyphTable: () => text?.glyphTable() ?? null,
    glyphGhost: (runs) => text?.ghost(runs) ?? null,
    get version() {
      return scene.version
    },
    inspect() {
      const out = new Map<
        Element,
        {
          el: Element
          kinds: InspectKind[]
          alpha?: number
          materials: string[]
          depth: number
        }
      >()
      const at = (el: Element, depth: number) => {
        let e = out.get(el)
        if (!e) {
          e = { el, kinds: [], materials: [], depth }
          out.set(el, e)
        }
        return e
      }
      const add = (kinds: InspectKind[], k: InspectKind): void => {
        if (!kinds.includes(k)) {
          kinds.push(k)
        }
      }
      for (const g of scene.groups) {
        const el = (g.key as ElNode | undefined)?.el
        if (!el) {
          continue
        }
        const e = at(el, g.depth)
        if (g.region !== undefined) {
          if (renderer.regions.has(g.region)) {
            add(e.kinds, 'region')
          }
          if (renderer.transforms.has(g.region)) {
            add(e.kinds, 'transform')
          }
        }
        if (g.filter) {
          add(e.kinds, 'filter')
        }
        if (g.blend) {
          add(e.kinds, 'blend')
        }
        if (g.alpha < 1) {
          add(e.kinds, 'opacity')
          e.alpha = g.alpha
        }
      }
      for (const m of renderer.materials.values()) {
        if (m.builtin || !m.target.isConnected || !m.active()) {
          continue
        }
        const e = at(m.target, 0)
        add(e.kinds, 'material')
        e.materials.push(m.label)
      }
      return [...out.values()]
    }
  }
  // Extra layers: ids into renderer.extras, placed in paint order by the
  // anchors resolved each time batches are built (after every read, and
  // on addLayer/replace).
  let nextExtra = 1
  let nextMaterial = 1
  let nextRegion = 1
  const regionIds = new Map<Element, number>()
  // An element is isolated (one group) while it has a region handler or a
  // layer transform; both share its id.
  const isolationId = (el: Element): number => {
    let id = regionIds.get(el)
    if (id === undefined) {
      id = nextRegion++
      regionIds.set(el, id)
    }
    return id
  }
  const updateIsolation = (el: Element, id: number): void => {
    const want = renderer.regions.has(id) || renderer.transforms.has(id)
    if (want === reader.isolated.has(el)) {
      scheduler.request()
      return
    }
    if (want) {
      reader.isolated.set(el, id)
      pinRead(el)
    } else {
      reader.isolated.delete(el)
      regionIds.delete(el)
    }
    // Only the element's own node changes (it becomes, or stops being, a
    // stacking context): a partial read of it, then the scene re-flattens.
    // A partial read escalates to a full one if anything moved.
    isolationScopes.add(el)
    scheduler.request()
  }
  const rebatch = (): void => {
    scene.sort()
    scheduler.request()
  }
  // 'below' sits over the page background: after the own records (the
  // background boxes) of the mirrored root and of <html>/<body>.
  const belowZ = (): number => {
    let z = -1
    for (const el of [root, document.documentElement, document.body]) {
      const node = el ? reader.nodeOf(el) : undefined
      for (const r of node?.own ?? []) {
        z = Math.max(z, r.z)
      }
    }
    return z + 1
  }
  const anchorOf = (id: number, place: LayerPlace): Anchor | null => {
    if (place === 'above') {
      return { id, z: Number.POSITIVE_INFINITY, depth: 0 }
    }
    if (place === 'below') {
      return { id, z: belowZ(), depth: 0 }
    }
    const before = 'before' in place
    pinRead(before ? place.before : place.after)
    const node = reader.nodeOf(before ? place.before : place.after)
    const range = node ? subtreeZ(node) : null
    if (!node || !range) {
      return null
    }
    // Opacity groups enclosing the element (contexts with alpha < 1 or
    // isolated for a region), as assignPaintOrder nests them.
    let depth = 0
    for (let p = node.parent; p; p = p.parent) {
      if (p.isContext && (p.alpha < 1 || p.region !== undefined)) {
        depth++
      }
    }
    // Before: at the subtree's first z (extras precede records and group
    // pushes there); after: past its last.
    return { id, z: before ? range[0] : range[1] + 1, depth }
  }
  // Materials: tag the records of each active material's target subtree
  // (registration order, so a later material wins on overlap). Tags from
  // the previous build are undone first (back to the reader's own tag, a
  // mix-blend-mode material, or none); records rebuilt by a read have only
  // the reader's.
  let tagged: [{ material?: number }, number | undefined][] = []
  /** Glyph runs' bases from this build (a later material overwrites an
   * earlier one's, as it wins the run). */
  const bases = new Map<GlyphRun, number>()
  const tagSubtree = (
    node: ElNode,
    m: MaterialEntry,
    glyphs: { n: number }
  ): void => {
    const tag = (r: { material?: number }): void => {
      tagged.push([r, r.material])
      r.material = m.id
    }
    for (const r of node.own) {
      if (
        (r.kind === 'box' && m.kinds.has('box')) ||
        (r.kind === 'image' && m.kinds.has('image'))
      ) {
        tag(r)
      }
    }
    for (const kid of node.kids) {
      if (kid.kind === 'element') {
        tagSubtree(kid, m, glyphs)
      } else if (kid.kind === 'box') {
        if (m.kinds.has('box')) {
          tag(kid)
        }
      } else {
        if (m.kinds.has('glyph')) {
          tag(kid)
          bases.set(kid, glyphs.n)
          glyphs.n += kid.glyphs.length
        }
        if (m.kinds.has('box')) {
          for (const d of kid.decorations ?? []) {
            tag(d)
          }
          for (const d of kid.decorationsOver ?? []) {
            tag(d)
          }
        }
      }
    }
  }
  scene.assign = () => {
    // Undo in reverse, so overlapping tags unwind to the reader's.
    for (let i = tagged.length - 1; i >= 0; i--) {
      const [r, prev] = tagged[i] as [{ material?: number }, number | undefined]
      if (prev === undefined) {
        delete r.material
      } else {
        r.material = prev
      }
    }
    tagged = []
    for (const m of renderer.materials.values()) {
      if (m.active() && !m.builtin) {
        pinRead(m.target)
      }
      const node =
        m.active() && !m.builtin ? reader.nodeOf(m.target) : undefined
      if (node) {
        const glyphs = { n: 0 }
        tagSubtree(node, m, glyphs)
        m.glyphs = glyphs.n
      }
    }
    // A moved base re-uploads the text (mat_index reads gref.z).
    let moved = false
    for (const [run, base] of bases) {
      if (run.glyphBase !== base) {
        run.glyphBase = base
        moved = true
      }
    }
    bases.clear()
    if (moved) {
      scene.markDirty('text')
    }
  }
  scene.anchors = () => {
    const out: Anchor[] = []
    for (const [id, layer] of renderer.extras) {
      const a = anchorOf(id, layer.place)
      if (a) {
        out.push(a)
      }
    }
    return out
  }
  const sync = new DomSync(root, () => scheduler.request())
  const lazy = options.lazyRead === true && options.canvasPin !== 'viewport'
  /** This frame's lazy scopes the read may leave for later, and the ms
   * it may spend on them. */
  const lazyCut = new Set<Element>()
  let lazyBudgetMs = 0
  /** An effect draws from `el` (lazy reads): keep it read, and read the
   * deferred subtrees hiding it on the next frame. */
  const pinRead = (el: Element): void => {
    if (!lazy) {
      return
    }
    const due = reader.pin(el)
    for (const d of due) {
      isolationScopes.add(d)
    }
    if (due.length > 0) {
      scheduler.request()
    }
  }
  /** A transition shows its held snapshot instead of the page. */
  const holding = (): boolean => {
    for (const h of hooks) {
      if (h.holding?.()) {
        return true
      }
    }
    return false
  }
  /** The canvas region's rows, doc CSS px. */
  const canvasRows = (): [number, number] => {
    const vh = window.innerHeight
    const sy = window.scrollY
    const margin = Math.max(0, options.canvasMargin ?? vh)
    return [sy - margin, sy + vh + margin]
  }
  /** Deferred subtrees the canvas reaches are still unread while a
   * transition holds: its hold waits for them (mirrorComplete). */
  const holdPending = (): boolean => {
    if (!lazy || reader.deferredCount === 0 || !holding()) {
      return false
    }
    // Where they are after this frame's read (a script may have moved
    // them since they were deferred).
    reader.measureDeferred(true)
    const [c0, c1] = canvasRows()
    return reader.dueDeferred(c0, c1, 0).length > 0
  }
  /** Set the read window for this frame's reads and queue the deferred
   * subtrees now inside it: those the canvas reaches all, the rest
   * nearest first within the budget. True when it queued any. While a
   * transition holds its snapshot (nothing of the page is shown), a full
   * read defers everything off the viewport's middle row and every
   * subtree waits its turn in a larger budget. */
  const lazyScopes = (scopes: Set<Element>): boolean => {
    const vh = window.innerHeight
    const sy = window.scrollY
    const extra = Math.max(0, options.lazyMargin ?? vh)
    const [c0, c1] = canvasRows()
    const held = holding()
    reader.readWindow = {
      y0: c0 - extra,
      y1: c1 + extra,
      safe: Math.max(0, options.lazySafe ?? vh)
    }
    const mid = sy + vh / 2
    reader.holdWindow = held ? { y0: mid, y1: mid, safe: 0 } : null
    if (reader.deferredCount === 0) {
      return false
    }
    reader.measureDeferred(held)
    lazyBudgetMs = held ? HOLD_BUDGET_MS : (options.lazyBudget ?? 2)
    let queued = 0
    for (const el of reader.dueDeferred(c0 - extra, c1 + extra, sy + vh / 2)) {
      const r = el.getBoundingClientRect()
      const onCanvas = r.bottom + sy >= c0 && r.top + sy <= c1
      if (held || !onCanvas) {
        if (queued >= LAZY_SCOPES_MAX) {
          continue
        }
        // The read stops taking these once the budget is spent
        // (SceneReader.lazyDeadline); the rest wait for a later frame.
        lazyCut.add(el)
      }
      queued++
      scopes.add(el)
      sync.trace?.('lazy', el)
    }
    // Left for a later frame: ask for one.
    if (queued < reader.dueDeferred(c0 - extra, c1 + extra, 0).length) {
      scheduler.request()
    }
    return queued > 0
  }
  sync.varUsers = (names) => reader.varUsers(names)
  sync.fontScope = (families) =>
    reader.elementsWithFont(families, FONT_SCOPE_MAX)
  // Every glyph uploads again: atlas glyphs re-rasterise (the atlas
  // drops them on `loadingdone`) and a new face moves the text pass's
  // glyph tables.
  sync.onFonts = () => scene.markDirty('text')
  /** Faces of `families` became drawable: re-read the text using them,
   * or everything when that can't be scoped. */
  const fontsReady = (families: readonly string[]): void => {
    if (!sync.invalidateFonts(families)) {
      pendingReadFlags |= Dirty.STYLE
    }
  }

  // Faces reach the text pass as the page uses them. 'auto' (the
  // default) takes the document's faces the browser has loaded or is
  // loading (an unused @font-face stays 'unloaded' and is never
  // fetched), then each face the browser loads later; an explicit list
  // resolves just those, at start. Either way the bytes are fetched at
  // runtime, then a re-read re-uploads the glyphs.
  const prepareFaces = (faces: FontFace[]): void => {
    if (!text || faces.length === 0) {
      return
    }
    fontsPending++
    void text
      .prepare(faces)
      .then(() => {
        fontsReady(faces.map((f) => f.family))
      })
      .finally(() => {
        fontsPending--
        scheduler.request()
      })
  }
  const fontsAuto = (options.fonts ?? 'auto') === 'auto'
  const onFontsLoaded = (e: Event): void => {
    prepareFaces([...(e as FontFaceSetLoadEvent).fontfaces])
  }
  if (text && options.assets) {
    text.useAssets(options.assets)
  }
  if (text) {
    text.onFace = (family) => {
      if (family) {
        fontsReady([family])
      } else {
        pendingReadFlags |= Dirty.STYLE
      }
      scheduler.request()
    }
    const fonts = options.fonts ?? 'auto'
    prepareFaces(
      fonts === 'auto'
        ? Array.from(document.fonts).filter((f) => f.status !== 'unloaded')
        : fonts
    )
    if (fontsAuto) {
      document.fonts.addEventListener('loadingdone', onFontsLoaded)
    }
  }
  const onResize = (): void => {
    pendingReadFlags |= Dirty.LAYOUT
    scheduler.request()
  }
  // Positions are absolute document space (or viewport space for fixed
  // subtrees), so scrolling only needs a re-render (updated frame.scroll),
  // not a re-read — except sticky elements, re-read in frame() when the
  // scroll position changed since the last frame. The canvas is absolute,
  // so the browser's compositor thread scrolls it with the page and
  // doc-space content never trails the DOM; frame() only has to re-anchor
  // it before the viewport leaves it. Viewport-space (fixed) content is
  // drawn at its position at frame time and moves with the page until the
  // next frame, as do sticky offsets. `scroll` events can arrive at half
  // the rAF rate (60 Hz events on a 120 Hz display), so the event stamps
  // the time and frame() keeps requesting rAF ticks until SCROLL_SETTLE_MS
  // after the last event, rendering each with the current
  // window.scrollX/Y.
  const onScroll = (): void => {
    lastScrollAt = performance.now()
    scheduler.request()
  }

  // Replace mode: hide the mirrored root's own paint while keeping its layout,
  // focus, selection, hit-testing and a11y tree intact (opacity leaves all of
  // those untouched). Reversible; the GPU canvas provides the pixels.
  // Subtrees marked `data-gpu-ignore` aren't mirrored, so they must keep
  // their own paint: opacity goes on the outermost elements that contain no
  // ignored element instead of on the root. An ancestor of an ignored
  // element therefore keeps painting its own background/borders (its text
  // and other children are still hidden) — keep ignored elements under
  // paint-free wrappers. The split follows the DOM while hidden (see
  // reconcileHidden).
  let sourceHidden = false
  // Replace mode's handoff: the page keeps its own paint and the canvas
  // renders at opacity 0 until the mirror is complete — fonts resolved,
  // visible images loaded and uploaded, material pipelines compiled — then
  // the canvas is shown and the source hidden in the same task as a render,
  // so the two swap in one paint. Hiding the source at start() showed a
  // frame of half-built mirror (no images, fallback text); drawing the
  // canvas over the page meanwhile doubled the text (Slug and the browser
  // anti-alias differently). Materials that hide their element
  // (graph.hideSource) wait for the handoff too. `handoffTimeout` caps the
  // wait.
  let handoffAt: number | null = null
  const reducedMotion =
    typeof matchMedia === 'function'
      ? matchMedia('(prefers-reduced-motion: reduce)')
      : null
  let fadesStarted = false
  const setImageFade = (): void => {
    if (imagePass) {
      imagePass.fades.duration = reducedMotion?.matches
        ? 0
        : (options.imageFadeIn ?? 0)
    }
  }
  /** After the handoff: images arriving from now on fade in. */
  const startImageFades = (): void => {
    if (!options.imageFadeIn || !imagePass || fadesStarted) {
      return
    }
    fadesStarted = true
    setImageFade()
    reducedMotion?.addEventListener('change', setImageFade)
  }
  /** <img>s ImagePass can't upload (cross-origin without CORS), with the
   * source that failed: marked ignored so the page paints them through a
   * hole, until they load another source. */
  const opaqueImgs = new Map<HTMLImageElement, string>()
  const imgSrc = (img: HTMLImageElement): string => img.currentSrc || img.src
  const onOpaqueLoad = (e: Event): void => {
    const img = e.currentTarget as HTMLImageElement
    if (imgSrc(img) !== opaqueImgs.get(img)) {
      unmarkOpaque(img)
    }
  }
  const markOpaque = (img: HTMLImageElement): void => {
    if (destroyed || img.hasAttribute(IGNORE_ATTR) || !root.contains(img)) {
      return
    }
    opaqueImgs.set(img, imgSrc(img))
    img.setAttribute(IGNORE_ATTR, OPAQUE_IGNORE)
    img.addEventListener('load', onOpaqueLoad)
    log.warn(
      `${imgSrc(img)} is cross-origin without CORS headers: the page paints it`
    )
  }
  const unmarkOpaque = (img: HTMLImageElement): void => {
    img.removeEventListener('load', onOpaqueLoad)
    opaqueImgs.delete(img)
    if (img.getAttribute(IGNORE_ATTR) === OPAQUE_IGNORE) {
      img.removeAttribute(IGNORE_ATTR)
    }
  }
  /** An `<img>` in the viewport that hasn't finished loading: the reader
   * skips it until its load event, so ImagePass doesn't count it yet. */
  const mirrorComplete = (): boolean =>
    fontsPending === 0 &&
    !text?.facesPending &&
    (reader.vectors?.pending ?? 0) === 0 &&
    (imagePass?.pending ?? 0) === 0 &&
    materialPipelinesPending() === 0 &&
    !imagesLoading()
  const imagesLoading = (): boolean => {
    const vw = window.innerWidth
    const vh = window.innerHeight
    for (const img of root.querySelectorAll('img')) {
      if (img.complete || isIgnored(img)) {
        continue
      }
      const r = img.getBoundingClientRect()
      if (r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw) {
        return true
      }
    }
    return false
  }
  /** The handoff hides the source (replace mode, unless setSourceHidden
   * was called meanwhile). */
  let handoffHide = false
  let resolveReady: () => void = () => {}
  const ready = new Promise<void>((r) => {
    resolveReady = r
  })
  const hiddenEls = new Map<HTMLElement, string>()
  // graph.hideSource (displacing materials): the elements materials want
  // hidden, and those this code hid (with the inline opacity to restore).
  // An element replace mode already hides stays in hiddenEls; turning
  // replace mode off hands it to fxHidden while a material still wants it.
  const fxWanted = new Set<HTMLElement>()
  const fxHidden = new Map<HTMLElement, string>()
  let stopped = false
  const applyFx = (el: HTMLElement): void => {
    if (fxHidden.has(el) || hiddenEls.has(el)) {
      return
    }
    fxHidden.set(el, el.style.opacity)
    el.setAttribute(HIDDEN_ATTR, getComputedStyle(el).opacity)
    el.style.opacity = '0'
  }
  /** Show the canvas and apply the hides materials asked for meanwhile. */
  const unveil = (): void => {
    canvas.style.opacity = ''
    if (stopped) {
      return
    }
    for (const el of fxWanted) {
      applyFx(el)
    }
  }
  const releaseFx = (el: HTMLElement): void => {
    const saved = fxHidden.get(el)
    if (saved === undefined) {
      return
    }
    fxHidden.delete(el)
    el.style.opacity = saved
    el.removeAttribute(HIDDEN_ATTR)
  }
  // The reader must not see the hiding opacity (it would make every
  // hidden element an opacity-0 group and skip it): HIDDEN_ATTR carries
  // the computed opacity from before, which readOpacity() prefers.
  const hide = (el: HTMLElement): void => {
    // Already hidden by a material: take it over (its HIDDEN_ATTR holds the
    // real opacity), restoring the pre-material inline value later.
    const fx = fxHidden.get(el)
    if (fx !== undefined) {
      fxHidden.delete(el)
      hiddenEls.set(el, fx)
      return
    }
    hiddenEls.set(el, el.style.opacity)
    el.setAttribute(HIDDEN_ATTR, getComputedStyle(el).opacity)
    el.style.opacity = '0'
  }
  const unhide = (el: HTMLElement): void => {
    const saved = hiddenEls.get(el)
    if (saved === undefined) {
      return
    }
    hiddenEls.delete(el)
    if (fxWanted.has(el)) {
      fxHidden.set(el, saved)
      return
    }
    el.style.opacity = saved
    el.removeAttribute(HIDDEN_ATTR)
  }
  /** The elements replace mode hides: the root, or (when it holds ignored
   * elements) the outermost descendants that hold none. */
  const hideTargets = (): Set<HTMLElement> => {
    const out = new Set<HTMLElement>()
    const walk = (el: Element): void => {
      for (const child of Array.from(el.children)) {
        if (
          !(child instanceof HTMLElement) ||
          child.hasAttribute(IGNORE_ATTR)
        ) {
          continue
        }
        if (child.querySelector(`[${IGNORE_ATTR}]`)) {
          walk(child)
        } else {
          out.add(child)
        }
      }
    }
    if (root.querySelector(`[${IGNORE_ATTR}]`)) {
      walk(root)
    } else {
      out.add(root as HTMLElement)
    }
    return out
  }
  /** Bring the hidden set in line with the DOM: elements added beside the
   * hidden ones are hidden, and ignored elements added (or marked) after
   * the handoff get their ancestors split so they paint. */
  const reconcileHidden = (): void => {
    const want = hideTargets()
    for (const el of [...hiddenEls.keys()]) {
      if (!want.has(el)) {
        unhide(el)
      }
    }
    for (const el of want) {
      if (!hiddenEls.has(el)) {
        hide(el)
      }
    }
  }
  const insideHidden = (n: Node): boolean => {
    for (
      let a = n instanceof Element ? n : n.parentElement;
      a;
      a = a.parentElement
    ) {
      if (hiddenEls.has(a as HTMLElement)) {
        return true
      }
    }
    return false
  }
  const holdsIgnored = (nodes: NodeList): boolean => {
    for (const n of nodes) {
      if (
        n instanceof Element &&
        (n.hasAttribute(IGNORE_ATTR) || n.querySelector(`[${IGNORE_ATTR}]`))
      ) {
        return true
      }
    }
    return false
  }
  // Runs as a microtask after the mutation, so the change and the new
  // hiding land in the same paint.
  const hiddenMo = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type !== 'attributes' && isIgnored(r.target)) {
        continue
      }
      if (
        r.type === 'attributes' ||
        !insideHidden(r.target) ||
        holdsIgnored(r.addedNodes) ||
        holdsIgnored(r.removedNodes)
      ) {
        reconcileHidden()
        return
      }
    }
  })
  const setSourceHidden = (hidden: boolean): void => {
    if (hidden === sourceHidden || !(root instanceof HTMLElement)) {
      return
    }
    sourceHidden = hidden
    if (hidden) {
      reconcileHidden()
      hiddenMo.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: [IGNORE_ATTR]
      })
    } else {
      hiddenMo.disconnect()
      for (const el of [...hiddenEls.keys()]) {
        unhide(el)
      }
    }
  }

  let destroyed = false
  let lost = false
  const stop = (): void => {
    scheduler.stop()
    sync.stop()
    window.removeEventListener('resize', onResize)
    window.removeEventListener('scroll', onScroll)
    handoffAt = null
    handoffHide = false
    canvas.style.opacity = ''
    setSourceHidden(false)
    stopped = true
    for (const el of [...fxHidden.keys()]) {
      releaseFx(el)
    }
  }
  // A lost device can't render again: give the page its own paint back.
  void gpu.device.lost.then((info) => {
    if (destroyed) {
      return
    }
    log.error(`GPU device lost (${info.reason}): ${info.message}`)
    lost = true
    stop()
    // stop() shows the canvas (opacity ''); its last frame would sit over
    // the live page.
    canvas.style.display = 'none'
  })

  log.info(`compositor ready — layers: ${[...layers].join(', ')}`)

  return {
    active: true,
    canvas,
    text,
    scene,
    graph,
    profile: profiler,
    stats: () => ({
      active: true,
      boxes: scene.boxes.length,
      images: scene.images.length,
      glyphs: scene.glyphCount(),
      cutouts: scene.cutouts.length,
      paths: scene.paths.length,
      fallback: text?.fallbackCount ?? 0,
      fallbackSamples: text ? Array.from(text.fallbackSamples) : [],
      ligatures: text?.ligatureCount ?? 0,
      faces: text?.faceCount ?? 0,
      uploads: renderer.lastUploads,
      batches: renderer.lastBatches,
      draws: renderer.lastDraws,
      instances: renderer.lastInstances,
      fillRows: renderer.lastFillRows,
      pendingRows: renderer.pendingRowCount,
      skippedFrames: renderer.skippedFrames,
      groups: renderer.lastGroups,
      groupPasses: renderer.lastGroupPasses,
      groupCacheHits: renderer.lastGroupHits,
      groupCacheMisses: renderer.lastGroupMisses,
      sceneReused: renderer.lastReused,
      readElements: reader.readElements,
      partialReads: reader.partialReads,
      deferred: reader.deferredCount,
      patchedReads: reader.patchedReads,
      refits: scene.refits,
      sync: { ...sync.diag },
      textRead: { ...reader.textRead },
      readMs,
      uploadMs: renderer.lastUploadMs,
      encodeMs: renderer.lastEncodeMs,
      cullMs: renderer.lastCullMs,
      // Frames rendered in the last second (0 while idle).
      fps: frameTimes.filter((t) => t > performance.now() - 1000).length,
      frameMs,
      maxDtMs,
      scrolling: isScrolling(),
      anchorX,
      anchorY,
      reanchors
    }),
    start() {
      if (destroyed || lost) {
        return
      }
      scheduler.start()
      sync.start()
      stopped = false
      handoffAt = performance.now() + (options.handoffTimeout ?? 1500)
      handoffHide = mode === 'replace' && hideSource
      if (handoffHide) {
        canvas.style.opacity = '0'
      } else {
        unveil()
      }
      window.addEventListener('resize', onResize)
      window.addEventListener('scroll', onScroll, { passive: true })
      scheduler.request()
    },
    stop,
    ready,
    setSourceHidden(hidden) {
      handoffHide = false
      unveil()
      setSourceHidden(hidden)
    },
    get sceneReuse() {
      return renderer.reuseScene
    },
    set sceneReuse(on: boolean) {
      profileHost.setSceneReuse(on)
    },
    get skeleton() {
      return renderer.skeleton
    },
    set skeleton(on: boolean) {
      renderer.skeleton = on
      scheduler.request()
    },
    invalidate() {
      if (destroyed || lost) {
        return
      }
      pendingReadFlags = Dirty.ALL
      scheduler.request()
    },
    destroy() {
      if (destroyed) {
        return
      }
      destroyed = true
      if (holdTimer !== null) {
        clearTimeout(holdTimer)
      }
      stop()
      reducedMotion?.removeEventListener('change', setImageFade)
      document.fonts.removeEventListener('loadingdone', onFontsLoaded)
      for (const img of [...opaqueImgs.keys()]) {
        unmarkOpaque(img)
      }
      profiler.destroy()
      reader.destroy()
      renderer.destroy()
      gpu.root.destroy()
      canvas.remove()
    }
  }
}

/** The `data-gpu-ignore` value on <img>s the compositor left to the page
 * (cross-origin without CORS). */
const OPAQUE_IGNORE = 'cross-origin'

/** A full read's dirty flags and the last mutation's target. */
/** The colour the page shows behind everything: the body's background,
 * else the root's, else white (for the filmstrip). */
function pageBackground(): string {
  for (const el of [document.body, document.documentElement]) {
    const c = el ? getComputedStyle(el).backgroundColor : ''
    if (c && c !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(c)) {
      return c
    }
  }
  return '#fff'
}

interface MediaState {
  canvas: boolean
  playing: boolean
  changed: boolean
  /** Videos on the canvas region that showed a new frame. */
  fresh: HTMLVideoElement[]
  /** Doc-y CSS px rows the videos on the canvas region paint. */
  rows: [number, number][]
  /** Each such video's current frame: changes when one shows a new one. */
  key: string
  /** One of them is in viewport space (moves against the canvas). */
  fixed: boolean
}
const NO_MEDIA: MediaState = {
  canvas: false,
  playing: false,
  changed: false,
  fresh: [],
  rows: [],
  key: '',
  fixed: false
}

/** Deferred subtrees queued in one frame at most beyond those the canvas
 * reaches (partial reads past MAX_BOUNDARIES read everything). */
const LAZY_SCOPES_MAX = 32
/** ms a frame of lazy reads gets while a transition holds its snapshot
 * (the page isn't shown, so its read can take a few frames). The scene
 * patch or rebuild after the read comes on top (~2-3 ms for a few dozen
 * subtrees). */
const HOLD_BUDGET_MS = 4

/** Elements a font load re-reads at most before it reads everything
 * (DomSync.invalidateFonts). */
const FONT_SCOPE_MAX = 64

function fullReadCause(flags: number, last: string): string {
  const names: string[] = []
  if (flags & Dirty.LAYOUT) {
    names.push('layout')
  }
  if (flags & Dirty.STYLE) {
    names.push('style')
  }
  if (flags & Dirty.CONTENT) {
    names.push('content')
  }
  return `${names.join('+')}${last ? ` (last: ${last})` : ''}`
}
