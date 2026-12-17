import type { VectorStore } from '../assets/vectors'
import { type BlendMode, blendMaterialId } from '../scene/blend'
import { type GroupFilter, parseFilter } from '../scene/filter'
import type {
  BackdropRecord,
  BoxRecord,
  CutoutRecord,
  Glyph,
  GlyphRun,
  ImageRecord,
  PathRecord,
  Rect,
  Space
} from '../scene/records'
import type { Scene } from '../scene/scene'
import {
  contextZIndex,
  createsRealStackingContext,
  createsStackingContext
} from '../scene/stacking'
import type { Layer } from '../types'
import {
  backgroundLayerRecords,
  disposeBackgrounds,
  loadBackground,
  readBackgroundImage
} from './backgrounds'
import {
  buildDecorationBoxes,
  type Decoration,
  propagateDecorations
} from './decorations'
import { GeneratedState } from './generated'
import { EAGER_ATTR, IGNORE_ATTR, isIgnored } from './observer'
import {
  type GlyphRef,
  type OrdinalCache,
  type PseudoHost,
  type PseudoOut,
  paddingPlacement,
  readBeforeAfter,
  readMarker
} from './pseudo'
import { PseudoRules } from './pseudo_rules'
import { ReadPass, type TextReadStats } from './read_pass'
import { patch, rebuild } from './scene_sync'
import { colorSelected, selectionBoxes } from './selection'
import {
  clipRectFor,
  clipShapeFor,
  readBox,
  readImageRecord,
  readOpacity,
  readOutline,
  readShadows,
  recordRadii
} from './styles'
import { disposeSvgImages, isInlineSvgRoot, readSvgRecord } from './svg'
import { readImgPaths, readSvgPaths, wantsVector } from './svg_paths'
import {
  contentHeight,
  FAST_TEXT_READ,
  isPlaced,
  readTextNode
} from './text_runs'
import {
  affine,
  composeIndividual,
  composeLinear,
  hasTransform,
  type Mat2,
  type Placement,
  rectPlacement,
  solveLocalSize,
  solveTranslation,
  solveWidthGivenHeight
} from './transform'
import {
  type ChainLink,
  chainLinear3,
  type Mat3,
  ownLinear3
} from './transform3d'

// The reader: the only place DOM layout and computed style are read.
//
// A persistent element tree (one ElNode per element under the root) holds
// every record the last read produced, in document order. A full read
// rebuilds it; a partial read re-reads only the subtrees a mutation could
// have changed and splices them in. Either way the scene is then rebuilt
// from the tree on the CPU (scene_sync.ts: flatten → assignPaintOrder → sort), with no DOM
// access.
//
// Transforms: every element carries the accumulated linear part of its
// ancestors' and its own computed `transform` (`ElNode.lin`, null for an
// identity chain). The measured rects are AABBs of the transformed boxes;
// under a non-identity chain the reader recovers each record's local
// (untransformed) size and full affine from its AABB (see transform.ts).
// Clip rects of transformed overflow ancestors stay AABBs — over-inclusive
// for rotated clippers, exact for scale/translate.
//
// Fixed positioning: an element with `position: fixed` whose containing
// block is the viewport (no ancestor traps it — see trapsFixed) starts a
// viewport-space subtree. Every record under it, its node rects and its
// clips are measured without the scroll offset (the read pass's
// viewport view, `pass.at('viewport')`), and records
// carry `space: 'viewport'`, so scrolling still re-reads nothing. Ancestor
// clips don't apply across that boundary. A trapped fixed element behaves
// like an absolute one and stays in document space.

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD'])

/** More boundaries than this in one frame → a full read. Was 8, but
 * isolating 12 cards at once on the 400-card page then cost a full read
 * (367 ms in the sandbox) instead of 12 subtree reads (69 ms). */
export const MAX_BOUNDARIES = 64
const RECT_EPSILON = 0.01
/** How long an element stays a group at opacity 1 after a read last saw
 * it below 1 (SceneReader.holds). */
const OPACITY_HOLD_MS = 1000

type OwnRecord =
  | BoxRecord
  | ImageRecord
  | CutoutRecord
  | BackdropRecord
  | PathRecord

const NO_RECORDS: readonly OwnRecord[] = []

/** The most recent read (SceneReader.lastRead). */
export interface ReadInfo {
  kind: 'none' | 'full' | 'partial' | 'escalated'
  /** Why a partial read escalated ('' otherwise). */
  reason: string
  /** Scopes the partial read was asked for. */
  scopes: number
  /** The boundary that escalated, when one did. */
  el: Element | null
}

export interface ElNode {
  kind: 'element'
  /** Built-in `mix-blend-mode` material of this element or its nearest
   * blended ancestor (scene/blend.ts), or undefined. Not inherited from an
   * ancestor that blends as a group. */
  blend?: number
  /** The element's own `mix-blend-mode` is a supported one. */
  ownBlend?: boolean
  /** The element blends its subtree as one group (scene/blend.ts): its
   * records draw normally into the group, which composites with the mode. */
  blendGroup?: BlendMode
  /** A context kept a group at opacity 1: the element was below 1 within
   * OPACITY_HOLD_MS (SceneReader.holds). */
  holdGroup?: boolean
  el: Element
  parent: ElNode | null
  /** Child elements, direct text-node runs and pseudo-element records
   * (`::marker`, `::before` first, `::after` last), in paint order. */
  kids: ElKid[]
  /** Border-box rect (in `space`). Read for every element: it is the
   * escalation check for a partial read. */
  rect: Rect
  /** Space of this node's rects, records and clips ('viewport' inside a
   * `position: fixed` subtree). */
  space: Space
  /** This element or an ancestor establishes the containing block for
   * `position: fixed` descendants (transform, filter, ...). */
  trapsFixed: boolean
  /** The element's own box and/or image record. */
  own: readonly OwnRecord[]
  isContext: boolean
  /** A stacking context in the strict CSS sense (positioned + z-auto
   * isn't one); see createsRealStackingContext. */
  realContext: boolean
  /** Declared z-index of the context, when isContext. */
  ctxZ: number
  /** Clip applied to the element's content (children + text). */
  childClip: Rect | null
  /** Own opacity (1 for the root, whose own is ignored). An element with
   * alpha < 1 is a context and becomes an opacity group; its records keep
   * opacity 1 and the group applies alpha once. */
  alpha: number
  /** A context's CSS `filter` (scene/filter.ts). */
  filter?: GroupFilter
  /** A context with `isolation: isolate`. */
  isolate?: boolean
  /** `display: inline | contents`: the box is fragmented (or absent), so
   * its bounding rect doesn't bound its effect on layout outside it. */
  fragmented: boolean
  /** Its children weren't read: it lay far from the read window
   * (SceneReader.readWindow, docs/LAZY_READ.md). Read later as a partial
   * read scoped to it. */
  deferred?: boolean
  /** Computed `float` is not none. */
  float: boolean
  /** Accumulated linear transform (ancestors · own); null = identity. */
  lin: Mat2 | null
  /** text-decoration entries to thread into children's text (own +
   * propagated from ancestors, reset at an out-of-flow/atomic-inline
   * boundary — see decorations.ts). Null when nothing decorates here. */
  decor: Decoration[] | null
  /** Padding box of the containing block for absolutely positioned
   * content inside this element (its own when positioned/transformed). */
  cb: Placement
  /** A synthetic node wrapping a positioned pseudo-element's records. */
  pseudo?: boolean
  /** Border-box local size + affine to the node's space (Targets). */
  place?: Placement
  /** The 3D linear part, local box -> view (transform3d.ts), for an
   * element effects asked depth of (SceneReader.depth). */
  depth?: Mat3
  /** Region id when isolated for a region effect (SceneReader.isolated). */
  region?: number
  /** With `region`: the clip its ancestors apply to it (null for a fixed
   * element on the viewport, which they don't reach). */
  regionClip?: Rect | null
}

export type ElKid = ElNode | GlyphRun | BoxRecord

/** Tag `node`'s records (own and subtree) with blend material `id`, except
 * records a nested blended element (read first) already tagged. */
function tagBlend(node: ElNode, id: number): void {
  const tag = (r: { material?: number }): void => {
    r.material ??= id
  }
  for (const r of node.own) {
    if (r.kind !== 'cutout' && r.kind !== 'backdrop' && r.kind !== 'path') {
      tag(r)
    }
  }
  for (const kid of node.kids) {
    if (kid.kind === 'element') {
      tagBlend(kid, id)
    } else {
      tag(kid)
      if (kid.kind === 'text') {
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

/** Undo tagBlend(node, id) below a nested blended element's records. */
function untagBlend(node: ElNode, id: number): void {
  const untag = (r: { material?: number }): void => {
    if (r.material === id) {
      r.material = undefined
    }
  }
  for (const r of node.own) {
    if (r.kind !== 'cutout' && r.kind !== 'backdrop' && r.kind !== 'path') {
      untag(r)
    }
  }
  for (const kid of node.kids) {
    if (kid.kind === 'element') {
      if (!kid.ownBlend) {
        untagBlend(kid, id)
      }
    } else {
      untag(kid)
      if (kid.kind === 'text') {
        for (const d of kid.decorations ?? []) {
          untag(d)
        }
        for (const d of kid.decorationsOver ?? []) {
          untag(d)
        }
      }
    }
  }
}

/**
 * Does a blended element need its subtree blended as one group? Only when
 * its records overlap each other (a background under its text, a child's
 * box over another's): records that don't overlap blend the same one by
 * one. Tested as box/image AABBs against every other record's (glyphs
 * one by one).
 */
function blendsAsGroup(node: ElNode): boolean {
  const solid: Rect[] = []
  const all: Rect[] = []
  const visit = (n: ElNode): void => {
    for (const r of n.own) {
      if (r.kind === 'box' || r.kind === 'image' || r.kind === 'path') {
        solid.push(r.rect)
        all.push(r.rect)
      }
    }
    for (const kid of n.kids) {
      if (kid.kind === 'element') {
        visit(kid)
      } else if (kid.kind === 'text') {
        for (const g of kid.glyphs) {
          all.push(g.rect)
        }
        for (const d of kid.decorations ?? []) {
          all.push(d.rect)
        }
      } else {
        solid.push(kid.rect)
        all.push(kid.rect)
      }
    }
  }
  visit(node)
  if (all.length < 2 || solid.length === 0) {
    return false
  }
  for (const a of solid) {
    for (const b of all) {
      if (
        a !== b &&
        a.x < b.x + b.width &&
        b.x < a.x + a.width &&
        a.y < b.y + b.height &&
        b.y < a.y + a.height
      ) {
        return true
      }
    }
  }
  return false
}

function intersect(a: Rect | null, b: Rect | null): Rect | null {
  if (!a) {
    return b
  }
  if (!b) {
    return a
  }
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.width, b.x + b.width)
  const y2 = Math.min(a.y + a.height, b.y + b.height)
  return {
    x: x1,
    y: y1,
    width: Math.max(0, x2 - x1),
    height: Math.max(0, y2 - y1)
  }
}

function sameRect(a: Rect, b: Rect): boolean {
  return (
    Math.abs(a.x - b.x) <= RECT_EPSILON &&
    Math.abs(a.y - b.y) <= RECT_EPSILON &&
    Math.abs(a.width - b.width) <= RECT_EPSILON &&
    Math.abs(a.height - b.height) <= RECT_EPSILON
  )
}

/** Push the rects of every float in `node`'s subtree (incl. itself). */
function collectFloats(node: ElNode, out: Rect[]): void {
  if (node.float) {
    out.push(node.rect)
  }
  for (const kid of node.kids) {
    if (kid.kind === 'element') {
      collectFloats(kid, out)
    }
  }
}

const floatsA: Rect[] = []
const floatsB: Rect[] = []
function sameFloats(a: ElNode, b: ElNode): boolean {
  floatsA.length = 0
  floatsB.length = 0
  collectFloats(a, floatsA)
  collectFloats(b, floatsB)
  if (floatsA.length !== floatsB.length) {
    return false
  }
  for (let i = 0; i < floatsA.length; i++) {
    const fa = floatsA[i]
    const fb = floatsB[i]
    if (!fa || !fb || !sameRect(fa, fb)) {
      return false
    }
  }
  return true
}

interface Linked<E> {
  parentElement: E | null
}

/**
 * Resolve re-read scopes (elements whose subtree must be re-read; see
 * observer.ts for how mutation records map to scopes) to boundary elements.
 *
 * - A scope not inside `root` (detached) is dropped: its removal was itself
 *   a childList mutation on an ancestor that is still attached.
 * - Otherwise the boundary is the nearest ancestor-or-self for which
 *   `usable` holds (has a node in the tree, and isn't fragmented).
 * - Boundaries nested inside another boundary are dropped.
 *
 * Returns null when a full read is needed instead: no usable ancestor, or
 * more than `max` boundaries remain. Generic over the parent link so it can
 * be exercised without a DOM.
 */
export function selectBoundaries<E extends Linked<E>>(
  scopes: Iterable<E>,
  root: E,
  usable: (e: E) => boolean,
  max = MAX_BOUNDARIES
): E[] | null {
  const found = new Set<E>()
  for (const scope of scopes) {
    let b: E | null = null
    let cur: E | null = scope
    while (cur) {
      if (!b && usable(cur)) {
        b = cur
      }
      if (cur === root) {
        break
      }
      cur = cur.parentElement
    }
    if (!cur) {
      continue // not under root
    }
    if (!b) {
      return null
    }
    found.add(b)
  }
  const out: E[] = []
  for (const b of found) {
    let nested = false
    let p = b === root ? null : b.parentElement
    while (p) {
      if (found.has(p)) {
        nested = true
        break
      }
      if (p === root) {
        break
      }
      p = p.parentElement
    }
    if (!nested) {
      out.push(b)
      if (out.length > max) {
        return null
      }
    }
  }
  return out
}

/**
 * Owns the element tree for one root and keeps a Scene in step with it.
 * Deliberately synchronous and allocation-conscious: runs per mutation.
 */
export class SceneReader {
  private tree: ElNode | null = null
  private nodes = new WeakMap<Element, ElNode>()
  /** The current read pass (read_pass.ts): scroll snapshot, selection,
   * per-pass caches and text-read counts. */
  private pass = new ReadPass(0, 0)
  /** List-item ordinals, per list, for the current read (see pseudo.ts). */
  private ordinals: OrdinalCache = new Map()
  /** Counters and quote depth for generated content, for the current
   * read (generated.ts). */
  private readonly generated = new GeneratedState()
  /** Which elements a style rule can give a pseudo-element (read once
   * per pass while the sheets are unchanged). */
  private readonly pseudoRules = new PseudoRules()
  /** Elements visited (DOM-read) by the most recent read, incl. any work
   * discarded by an escalation. */
  readElements = 0
  /** ms the last read spent rebuilding the scene from the tree (flatten,
   * paint order, batches; profile). */
  lastSceneMs = 0
  /** Inside an ignored `display: contents` subtree: children become
   * cutouts too. */
  private inIgnored = false
  /** Elements isolated for region effects, by region id (gpu/graph.ts
   * `isolate`). Read on the next read; changing it needs a full read. */
  readonly isolated = new Map<Element, number>()
  /** Elements whose 3D linear chain effects read (Target.depth), by
   * count of askers (gpu/graph.ts `depth`): kept on their nodes. */
  readonly depth = new Map<Element, number>()
  /** Lazy reads (docs/LAZY_READ.md): the doc-space rows reads cover this
   * frame, and how far outside them an element's subtree must lie to be
   * deferred; null reads everything. */
  readWindow: { y0: number; y1: number; safe: number } | null = null
  /** The window whole reads and changed subtrees use instead, when set
   * (lazy scopes keep readWindow): while a transition holds its snapshot
   * the page isn't shown, so a read defers all it can and the rest is
   * read in budgeted pieces. */
  holdWindow: { y0: number; y1: number; safe: number } | null = null
  /** Lazy scopes a partial read may leave unread once `at`
   * (performance.now()) has passed, after reading at least one; they
   * stay deferred for a later frame. */
  lazyDeadline: { at: number; els: ReadonlySet<Element> } | null = null
  /** Lazy scopes the last partial read left for later. */
  lazySkipped = 0
  /** Elements effects draw from (an image, a glyph run, a material's
   * subtree): never deferred, nor anything holding one or inside one. */
  private readonly pinned = new Set<Element>()
  /** Deferred subtrees' measured rects (measureDeferred), or null. */
  private liveRects: Map<ElNode, Rect> | null = null
  /** Nodes whose children were deferred. */
  private deferredNodes = new Set<ElNode>()
  /** Partial reads that completed without escalating. */
  partialReads = 0
  /** Of those, the ones applied by replacing records in place instead of
   * rebuilding the scene (see patchScene). */
  patchedReads = 0
  /** Try patchScene() after a partial read (CompositorOptions.patchEdits). */
  patchEdits = true
  /** Patch opacity-only edits and hold faded elements as groups
   * (CompositorOptions.patchOpacity). */
  patchOpacity = true
  /** Opacity holds: element -> the last read that saw it below 1. It
   * stays a group at opacity 1 until OPACITY_HOLD_MS after the latest
   * such read of any element (holdUntil: all holds end together), and
   * always through the read after its own (however slow the frames). A
   * fade then never changes the scene's structure while it runs, so its
   * frames can be patched (patchScene); `expiredHolds` re-reads the held
   * elements once afterwards. */
  private readonly holds = new Map<Element, number>()
  /** Reads so far (each full or partial read bumps it). */
  private reads = 0
  /** The latest hold's end: every hold lasts until then, so the holds of
   * a staggered fade end together, in one re-read, not one each. */
  private holdUntil = 0
  /** What the most recent read did (the profiler's hitch attribution):
   * 'escalated' is a partial read that fell back to a full one, with why
   * and on which boundary. */
  lastRead: ReadInfo = { kind: 'none', reason: '', scopes: 0, el: null }
  /** Elements with computed `position: sticky` in the current tree. Their
   * offset depends on scroll, so the compositor re-reads them (paint-only)
   * on scroll. */
  readonly stickies = new Set<Element>()
  /** An ancestor of the root traps fixed descendants (see trapsFixed). */
  private rootTrapsFixed = false
  /** The canvas's z-index (set by the compositor). An ignored element that
   * paints above it needs no hole. */
  canvasZ = Number.POSITIVE_INFINITY
  /** No ancestor of the root creates a stacking context, so the root's
   * top-level contexts share the root stacking context with the canvas. */
  private rootInRootContext = false

  constructor(
    private readonly root: Element,
    private readonly scene: Scene,
    private readonly layers: ReadonlySet<Layer>,
    /** Called when a lazily-loaded asset (a background-image) for `el`
     * finishes loading, so its subtree can be re-read and re-painted. */
    private readonly onAsset: (el: Element) => void
  ) {}

  /** Baked svg files for `<img data-gpu-vector>` (M5f; the compositor's
   * `assets` option), or null. */
  vectors: VectorStore | null = null

  /** The element's node from the most recent read (undefined when it is
   * outside the mirrored root, display:none, or not read yet). */
  nodeOf(el: Element): ElNode | undefined {
    return this.nodes.get(el)
  }

  /** Text-read counts of the most recent read (`stats().textRead`). */
  get textRead(): TextReadStats {
    return this.pass.stats
  }

  /** Start a read: a new pass over the live document, and the reader's
   * per-read counters reset. */
  private startPass(): void {
    this.pass = ReadPass.fromDocument()
    this.readElements = 0
    this.lastSceneMs = 0
    this.ordinals.clear()
    this.generated.clear()
    this.pseudoRules.refresh()
    this.reads++
  }

  /** Re-read the whole root subtree and rebuild the scene. */
  fullRead(): void {
    this.startPass()
    this.lastRead = { kind: 'full', reason: '', scopes: 0, el: null }
    this.readAll()
  }

  /** A partial read falling back to a full one. */
  private escalate(reason: string, el: Element | null = null): void {
    this.lastRead = {
      kind: 'escalated',
      reason,
      scopes: this.lastRead.scopes,
      el
    }
    this.readAll()
  }

  /**
   * Re-read only the subtrees under `scopes`, escalating to a full read
   * when that can't be shown sound.
   *
   * Soundness: in-flow layout outside a boundary B depends only on B's
   * margin box. B's own style is unchanged — childList/characterData scopes
   * are the mutated element itself, and an attribute change on T scopes to
   * T's parent — so an unchanged border-box rect means B's margin box, and
   * with it B's siblings and ancestors, didn't move. Two cases break that
   * inference and are guarded: a fragmented (inline / display:contents) B,
   * whose bounding rect can stay put while its fragments reflow — such
   * elements are never boundaries; and floats inside B, which can overhang
   * B and push later content — any change to their rects escalates.
   * Changes to the root's own size are caught by the root ResizeObserver,
   * which forces a full read.
   *
   * A boundary in `paintOnly` (the target of a running animation that can
   * only change paint — see DomSync.animatingScopes) skips the rect and
   * float checks: its measured AABB moves with its own transform while its
   * margin box, and so everything outside it, stays put.
   */
  partialRead(
    scopes: ReadonlySet<Element>,
    paintOnly?: ReadonlySet<Element>
  ): void {
    this.startPass()
    this.lazySkipped = 0
    this.lastRead = {
      kind: 'partial',
      reason: '',
      scopes: scopes.size,
      el: null
    }
    const tree = this.tree
    if (!tree) {
      this.escalate('no tree')
      return
    }
    const usable = (e: Element): boolean => {
      const n = this.nodes.get(e)
      return n !== undefined && !n.fragmented
    }
    const bounds = selectBoundaries<Element>(scopes, this.root, usable)
    if (!bounds) {
      const many = selectBoundaries(scopes, this.root, usable, Infinity)
      this.escalate(
        many
          ? `${many.length} boundaries (max ${MAX_BOUNDARIES})`
          : 'no boundary'
      )
      return
    }
    if (bounds.length === 0) {
      return
    }

    for (const el of this.stickies) {
      for (const b of bounds) {
        if (b.contains(el)) {
          this.stickies.delete(el)
          break
        }
      }
    }
    const swaps: [ElNode, ElNode][] = []
    const cut = this.lazyDeadline
    let lazyDone = 0
    for (const b of bounds) {
      if (cut?.els.has(b)) {
        if (lazyDone > 0 && performance.now() >= cut.at) {
          this.lazySkipped++
          continue
        }
        lazyDone++
      }
      const old = this.nodes.get(b)
      if (!old) {
        this.escalate('unread boundary', b)
        return
      }
      if (old.deferred && !scopes.has(b)) {
        // A change inside a deferred subtree (an image loading, a
        // mutation), not a read of the subtree itself (a lazy or pinned
        // scope): it is read in full when the canvas nears it; until then
        // only its box matters to the rest of the page.
        const rect = this.pass.at(old.space).docRect(b.getBoundingClientRect())
        if (!sameRect(old.rect, rect)) {
          this.escalate('deferred boundary moved', b)
          return
        }
        continue
      }
      const p = old.parent
      // Drop the old subtree's entries: elements gone from it (removed,
      // display:none) must not resolve to stale nodes.
      this.forget(old)
      // A boundary inside an ignored `display: contents` wrapper (a hole
      // element: its own transition or attribute change made it a scope)
      // must stay ignored: the attribute is on the wrapper, not on it.
      this.inIgnored = b.parentElement !== null && isIgnored(b.parentElement)
      // While a hold shows, a changed subtree defers like a whole read
      // (it may well escalate); a lazy scope reads under the normal window.
      const normal = this.readWindow
      if (this.holdWindow && !cut?.els.has(b)) {
        this.readWindow = this.holdWindow
      }
      let fresh: ElNode | null
      try {
        fresh = this.readNode(
          b,
          p,
          p ? p.childClip : null,
          p === null,
          p ? p.lin : null,
          p ? p.decor : null,
          p ? p.cb : null
        )
      } finally {
        this.readWindow = normal
      }
      this.inIgnored = false
      const trusted = paintOnly?.has(b) === true
      const why = !fresh
        ? 'boundary gone'
        : fresh.fragmented
          ? 'boundary fragmented'
          : trusted
            ? ''
            : !sameRect(old.rect, fresh.rect)
              ? 'boundary moved'
              : !sameFloats(old, fresh)
                ? 'floats moved'
                : ''
      if (!fresh || why) {
        this.escalate(why, b)
        return
      }
      swaps.push([old, fresh])
      if (p) {
        const i = p.kids.indexOf(old)
        if (i < 0) {
          this.escalate('detached boundary', b)
          return
        }
        p.kids[i] = fresh
      } else {
        this.tree = fresh
      }
    }
    this.partialReads++
    if (this.patchEdits && this.patchScene(swaps)) {
      this.patchedReads++
      return
    }
    this.rebuildScene()
  }

  /** Apply re-read subtrees to the scene in place (scene_sync.ts); false
   * (scene untouched) when it has to be rebuilt instead. */
  private patchScene(swaps: readonly [ElNode, ElNode][]): boolean {
    const t0 = performance.now()
    if (!patch(this.scene, swaps, { contexts: this.patchOpacity })) {
      return false
    }
    this.lastSceneMs += performance.now() - t0
    return true
  }

  /**
   * Sticky elements whose border box moved since they were last read (one
   * rect read each; call in the frame's read phase). Unstuck stickies scroll
   * with the document and need no re-read.
   */
  /**
   * Elements held as groups at opacity 1, once every hold has ended
   * (holdUntil): re-read each (its context and group go away). Holds of
   * elements no longer read as held are dropped. `deadline` is when the
   * holds end (Infinity for none), for scheduling a frame then.
   */
  expiredHolds(now: number): { els: Element[]; deadline: number } {
    const els: Element[] = []
    if (this.holds.size === 0) {
      return { els, deadline: Number.POSITIVE_INFINITY }
    }
    if (this.holdUntil > now) {
      return { els, deadline: this.holdUntil }
    }
    for (const [el] of this.holds) {
      const n = this.nodes.get(el)
      if (!el.isConnected || !n) {
        this.holds.delete(el)
      } else if (n.holdGroup) {
        this.holds.delete(el)
        els.push(el)
      } else if (n.alpha >= 1) {
        this.holds.delete(el)
      }
    }
    return { els, deadline: Number.POSITIVE_INFINITY }
  }

  /** Elements whose text the last read drew with a stack naming one of
   * `families` (a web font that just loaded), or null past `cap` or
   * before the first read: a font load re-reads just those
   * (DomSync.invalidateFonts) instead of everything. */
  elementsWithFont(families: readonly string[], cap: number): Element[] | null {
    if (!this.tree) {
      return null
    }
    const want = new Set(families.map(familyKey))
    const out: Element[] = []
    const stack: ElNode[] = [this.tree]
    for (let n = stack.pop(); n; n = stack.pop()) {
      let uses = false
      for (const k of n.kids) {
        if (k.kind === 'element') {
          stack.push(k)
        } else if (
          !uses &&
          k.kind === 'text' &&
          k.fontStack.split(',').some((f) => want.has(familyKey(f)))
        ) {
          uses = true
        }
      }
      if (uses) {
        if (out.length >= cap) {
          return null
        }
        out.push(n.el)
      }
    }
    return out
  }

  /** Whether `node`'s children can wait (docs/LAZY_READ.md): its box and
   * own ink lie at least `safe` outside the read window, and nothing in
   * its subtree can paint far from it that the scan can see. */
  private defers(
    node: ElNode,
    el: Element,
    position: string,
    region: number | undefined,
    hold: boolean
  ): boolean {
    const w = this.readWindow
    if (
      !w ||
      !this.pseudoRules.knowsFixed ||
      node.space !== 'doc' ||
      node.fragmented ||
      position === 'fixed' ||
      position === 'sticky' ||
      region !== undefined ||
      hold ||
      !el.firstChild ||
      el.hasAttribute(EAGER_ATTR) ||
      this.touchesPinned(el)
    ) {
      return false
    }
    let top = node.rect.y
    let bottom = node.rect.y + node.rect.height
    for (const r of node.own) {
      top = Math.min(top, r.rect.y)
      bottom = Math.max(bottom, r.rect.y + r.rect.height)
    }
    if (bottom > w.y0 - w.safe && top < w.y1 + w.safe) {
      return false
    }
    return !this.pseudoRules.mayHoldFixed(el)
  }

  /** A child lying far outside the read window, as a node of its rect
   * alone with its own style unread too (two property reads instead of
   * ~95): read in full, like a deferred node, when the canvas nears.
   * Null for `display: none`; undefined when it must be read now (near,
   * fixed or sticky, fragmented, floated, opted out, or able to hold a
   * fixed element). */
  private farStub(
    el: Element,
    parent: ElNode,
    cb: Placement
  ): ElNode | null | undefined {
    const w = this.readWindow
    if (
      !w ||
      !this.pseudoRules.knowsFixed ||
      parent.space !== 'doc' ||
      this.inIgnored ||
      SKIP_TAGS.has(el.tagName) ||
      el.hasAttribute(IGNORE_ATTR) ||
      el.hasAttribute(EAGER_ATTR) ||
      this.isolated.has(el) ||
      this.holds.has(el) ||
      this.touchesPinned(el)
    ) {
      return undefined
    }
    const rect = this.pass.at('doc').docRect(el.getBoundingClientRect())
    if (rect.y + rect.height > w.y0 - w.safe && rect.y < w.y1 + w.safe) {
      return undefined
    }
    const s = getComputedStyle(el)
    const display = s.display
    if (display === 'none') {
      return null
    }
    if (
      display === 'inline' ||
      display === 'contents' ||
      s.position === 'fixed' ||
      s.position === 'sticky' ||
      s.float !== 'none' ||
      this.pseudoRules.mayHoldFixed(el)
    ) {
      return undefined
    }
    const node: ElNode = {
      kind: 'element',
      el,
      parent,
      kids: [],
      rect,
      space: 'doc',
      trapsFixed: parent.trapsFixed,
      own: NO_RECORDS,
      isContext: false,
      realContext: false,
      ctxZ: 0,
      childClip: null,
      alpha: 1,
      fragmented: false,
      deferred: true,
      float: false,
      lin: parent.lin,
      decor: null,
      cb,
      place: rectPlacement(rect)
    }
    this.nodes.set(el, node)
    this.deferredNodes.add(node)
    return node
  }

  /** Elements whose deferred children now fall inside rows [y0, y1],
   * nearest `focus` first (the compositor reads them as partial reads). */
  dueDeferred(y0: number, y1: number, focus: number): Element[] {
    const out: { el: Element; d: number }[] = []
    for (const n of this.deferredNodes) {
      const r = this.liveRects?.get(n) ?? n.rect
      const top = r.y
      const bottom = r.y + r.height
      if (bottom >= y0 && top <= y1) {
        const d = bottom < focus ? focus - bottom : Math.max(0, top - focus)
        out.push({ el: n.el, d })
      }
    }
    return out.sort((a, b) => a.d - b.d).map((o) => o.el)
  }

  /** Elements whose style can use one of the custom properties `names`
   * (PseudoRules.varUsers), or null when that can't be told. */
  varUsers(names: readonly string[]): Element[] | null {
    return this.pseudoRules.varUsers(names, this.root)
  }

  /** Measure where the deferred subtrees are now (`dueDeferred` then uses
   * these), or stop (null). Their stored rects are what the partial
   * read's escalation check compares against, so they stay as read: a
   * page that places its content by script after rendering it (a masonry
   * grid) moves them before they are read, and a transition's hold must
   * wait for what the canvas reaches by where it is, not where it was. */
  measureDeferred(on: boolean): void {
    if (!on) {
      this.liveRects = null
      return
    }
    const pass = new ReadPass(window.scrollX, window.scrollY)
    const live = new Map<ElNode, Rect>()
    for (const n of this.deferredNodes) {
      if (n.el.isConnected) {
        live.set(n, pass.at(n.space).docRect(n.el.getBoundingClientRect()))
      }
    }
    this.liveRects = live
  }

  /** Keep `el` and its subtree read from now on (lazy reads); returns the
   * deferred subtrees to read now for that: the nearest read ancestor
   * when it is deferred, or those inside `el`. */
  pin(el: Element): Element[] {
    if (!this.pinned.has(el)) {
      this.pinned.add(el)
    }
    if (this.deferredNodes.size === 0) {
      return []
    }
    for (let a: Element | null = el; a; a = a.parentElement) {
      const n = this.nodes.get(a)
      if (n) {
        if (n.deferred) {
          return [a]
        }
        break
      }
    }
    const out: Element[] = []
    for (const n of this.deferredNodes) {
      if (el.contains(n.el)) {
        out.push(n.el)
      }
    }
    return out
  }

  private touchesPinned(el: Element): boolean {
    for (const p of this.pinned) {
      if (!p.isConnected) {
        this.pinned.delete(p)
      } else if (el.contains(p) || p.contains(el)) {
        return true
      }
    }
    return false
  }

  /** Nodes whose children are deferred (stats). */
  get deferredCount(): number {
    return this.deferredNodes.size
  }

  movedStickies(): Element[] {
    const out: Element[] = []
    if (this.stickies.size === 0) {
      return out
    }
    // Only the scroll is needed: no selection snapshot.
    const pass = new ReadPass(window.scrollX, window.scrollY)
    for (const el of this.stickies) {
      const n = this.nodes.get(el)
      if (!el.isConnected || !n) {
        continue
      }
      const rect = pass.at(n.space).docRect(el.getBoundingClientRect())
      if (!sameRect(n.rect, rect)) {
        out.push(el)
      }
    }
    return out
  }

  private forget(node: ElNode): void {
    if (this.nodes.get(node.el) === node) {
      this.nodes.delete(node.el)
    }
    this.deferredNodes.delete(node)
    for (const kid of node.kids) {
      if (kid.kind === 'element') {
        this.forget(kid)
      }
    }
  }

  /** Drop pending asset callbacks and the element tree. */
  destroy(): void {
    disposeBackgrounds(this)
    disposeSvgImages(this)
    this.tree = null
    this.nodes = new WeakMap()
  }

  private readAll(): void {
    this.nodes = new WeakMap()
    this.deferredNodes.clear()
    this.stickies.clear()
    this.rootTrapsFixed = ancestorsTrapFixed(this.root)
    this.rootInRootContext = !ancestorsMakeContext(this.root)
    const normal = this.readWindow
    this.readWindow = this.holdWindow ?? normal
    try {
      this.tree = this.readNode(
        this.root,
        null,
        null,
        true,
        ancestorsLinear(this.root),
        null,
        null
      )
    } finally {
      this.readWindow = normal
    }
    this.rebuildScene()
  }

  private rebuildScene(): void {
    const t0 = performance.now()
    rebuild(this.scene, this.tree)
    this.lastSceneMs += performance.now() - t0
  }

  /** All DOM reads for `el` and its subtree. Registers every new node. */
  private readNode(
    el: Element,
    parent: ElNode | null,
    ancestorClip: Rect | null,
    isRoot: boolean,
    parentLin: Mat2 | null,
    parentDecor: Decoration[] | null,
    parentCb: Placement | null
  ): ElNode | null {
    if (SKIP_TAGS.has(el.tagName)) {
      return null
    }
    const ignored = this.inIgnored || el.hasAttribute(IGNORE_ATTR)
    this.readElements++
    const { scene, layers } = this
    const s = getComputedStyle(el)
    // Nothing in a display:none subtree renders (descendants can't opt
    // back in), so skip its per-glyph and pseudo reads entirely.
    const display = s.display
    if (display === 'none') {
      return null
    }
    const transformable = isTransformable(el, display)
    const position = s.position
    const parentSpace = parent ? parent.space : 'doc'
    const parentTraps = parent ? parent.trapsFixed : this.rootTrapsFixed
    // A fixed element on the viewport starts a viewport-space subtree;
    // ancestor clips don't reach it.
    const fixedRoot =
      position === 'fixed' && parentSpace === 'doc' && !parentTraps
    const space: Space = fixedRoot ? 'viewport' : parentSpace
    const clip = fixedRoot ? null : ancestorClip
    const at = this.pass.at(space)
    if (position === 'sticky') {
      this.stickies.add(el)
    }
    const rect = at.docRect(el.getBoundingClientRect())
    const lin = composeLinear(
      parentLin,
      transformable ? composeIndividual(s) : null
    )
    const place = lin
      ? transformedPlacement(el, lin, rect)
      : rectPlacement(rect)
    const ownAlpha = readOpacity(s, el)
    // An element isolated for a region effect is a context (as with
    // `isolation: isolate`) so its subtree can render as one group.
    const region = ignored || isRoot ? undefined : this.isolated.get(el)
    let hold = false
    if (this.patchOpacity && !isRoot && !ignored) {
      const now = performance.now()
      if (ownAlpha < 1) {
        this.holds.set(el, this.reads)
        this.holdUntil = Math.max(this.holdUntil, now + OPACITY_HOLD_MS)
      } else {
        const h = this.holds.get(el)
        hold = h !== undefined && (this.holdUntil > now || h >= this.reads - 1)
        if (h !== undefined && !hold) {
          this.holds.delete(el)
        }
      }
    }
    const isContext =
      !isRoot &&
      (region !== undefined ||
        hold ||
        createsStackingContext(s, transformable, ownAlpha))
    // Without the positioned/z-auto simplification (paintsAboveCanvas).
    const realContext =
      isContext &&
      (region !== undefined ||
        createsRealStackingContext(s, transformable, ownAlpha))
    const alpha = isContext ? Math.max(0, ownAlpha) : 1
    const decor = layers.has('text')
      ? propagateDecorations(el, s, parentDecor)
      : null
    // An inline svg root paints as one rasterised image; nothing inside its
    // subtree gets its own record (see svg.ts).
    const svgRoot = isInlineSvgRoot(el)

    if (ignored) {
      const node = this.cutoutNode(
        el,
        s,
        parent,
        rect,
        space,
        clip,
        place,
        lin,
        {
          isContext,
          realContext,
          ctxZ: isContext ? contextZIndex(s) : 0,
          trapsFixed: parentTraps || trapsFixed(s, transformable),
          fragmented: display === 'inline' || display === 'contents',
          float: s.float !== 'none',
          cb: parentCb ?? paddingPlacement(s, place)
        }
      )
      // A `display: contents` element has no box of its own to cut out:
      // its children are the ones painting, so each gets the hole instead
      // (recursively, for nested `contents`).
      if (display === 'contents') {
        const wasIgnored = this.inIgnored
        this.inIgnored = true
        for (const child of el.children) {
          const kid = this.readNode(
            child,
            node,
            clip,
            false,
            lin,
            null,
            parentCb
          )
          if (kid) {
            node.kids.push(kid)
          }
        }
        this.inIgnored = wasIgnored
      }
      return node
    }

    let own = NO_RECORDS
    if (layers.has('boxes')) {
      // Outer shadows paint under the element's own background.
      const shadows = readShadows(s, rect, place, () => scene.allocId())
      for (const sh of shadows) {
        sh.clip = clip
      }
      const box = readBox(s, rect, scene.allocId(), place)
      if (box) {
        box.clip = clip
        own = [...shadows, box]
      } else if (shadows.length) {
        own = shadows
      }
    }
    if (s.backgroundImage !== 'none') {
      const box = own.find((r): r is BoxRecord => r.kind === 'box' && !r.shadow)
      const bg = backgroundLayerRecords(
        box,
        s,
        place,
        rect,
        clip,
        () => scene.allocId(),
        layers,
        (bgLayers, i) =>
          readBackgroundImage(
            el,
            s,
            scene.allocId(),
            clip,
            this,
            () => this.onAsset(el),
            place,
            bgLayers,
            i
          )
      )
      if (bg.length) {
        own = [...own, ...bg]
      }
    }
    let replaced: ImageRecord | null = null
    // An svg root opted in to vectors paints as path records (one per
    // shape); under a blend mode, or with anything the path pass can't
    // draw, it is rasterised as before. So does an <img> opted in whose
    // svg file was baked (M5f; drawn as nothing while the file loads).
    let vector: PathRecord[] | null = null
    let vectorPending = false
    const vectorOk =
      layers.has('paths') &&
      wantsVector(el) &&
      blendMaterialId(s.mixBlendMode) === undefined &&
      (parent?.blendGroup || parent?.blend === undefined)
    if (vectorOk && this.vectors && el.tagName === 'IMG') {
      const img = el as HTMLImageElement
      const src = img.currentSrc || img.src
      const svg = src
        ? this.vectors.lookup(src, el, () => this.onAsset(el))
        : null
      if (svg === 'pending') {
        vectorPending = true
      } else if (svg) {
        vector = readImgPaths(img, s, svg, place, clip, () => scene.allocId())
      }
    }
    if (
      !vector &&
      !vectorPending &&
      layers.has('images') &&
      (el.tagName === 'IMG' ||
        el.tagName === 'CANVAS' ||
        el.tagName === 'VIDEO')
    ) {
      replaced = readImageRecord(el, s, rect, scene.allocId(), clip, place)
    }
    if (vectorOk && svgRoot) {
      vector = readSvgPaths(el as SVGSVGElement, s, place, clip, () =>
        scene.allocId()
      )
    }
    if (!vector && layers.has('images') && svgRoot) {
      replaced = readSvgRecord(
        el as SVGSVGElement,
        s,
        rect,
        scene.allocId(),
        clip,
        place,
        this,
        () => this.onAsset(el)
      )
    }
    if (layers.has('boxes') && s.boxShadow.includes('inset')) {
      // Inset shadows paint above the backgrounds, below the content.
      const inset = readShadows(s, rect, place, () => scene.allocId(), true)
      for (const sh of inset) {
        sh.clip = clip
      }
      if (inset.length) {
        own = [...own, ...inset]
      }
    }
    // A replaced element's content paints over its inset shadows.
    if (replaced) {
      own = own.length ? [...own, replaced] : [replaced]
    }
    if (vector?.length) {
      own = own.length ? [...own, ...vector] : vector
    }

    // backdrop-filter: the filtered backdrop paints first, under the
    // element's shadows and background.
    const bf = s.backdropFilter
    if (
      layers.has('boxes') &&
      bf &&
      bf !== 'none' &&
      s.visibility === 'visible' &&
      rect.width > 0 &&
      rect.height > 0
    ) {
      const filter = parseFilter(bf)
      if (filter && (filter.blur > 0 || filter.matrices.length > 0)) {
        const back: BackdropRecord = {
          kind: 'backdrop',
          id: scene.allocId(),
          z: 0,
          rect,
          local: place.local,
          xform: place.xform,
          ...recordRadii(s, {
            x: 0,
            y: 0,
            width: place.local.w,
            height: place.local.h
          }),
          clip,
          filter
        }
        own = [back, ...own]
      }
    }

    // An element's own box is clipped by its ancestors; its content
    // (children and text) is additionally clipped by its own overflow.
    const ownClip = clipRectFor(s, rect)
    let childClip = ownClip ? intersect(clip, ownClip) : clip
    if (ownClip && childClip) {
      // A rounded or rotated clip carries its exact shape; otherwise the
      // nearest ancestor's shape still applies inside this rect.
      const shape = clipShapeFor(s, place) ?? clip?.shape
      childClip = shape ? { ...childClip, shape } : childClip
    }
    const cb =
      parentCb === null ||
      s.position !== 'static' ||
      (transformable && hasTransform(s))
        ? paddingPlacement(s, place)
        : parentCb

    const node: ElNode = {
      kind: 'element',
      el,
      parent,
      kids: [],
      rect,
      space,
      trapsFixed: parentTraps || trapsFixed(s, transformable),
      own,
      isContext,
      realContext,
      ctxZ: isContext ? contextZIndex(s) : 0,
      childClip,
      alpha,
      // A svg root is a replaced element regardless of its computed
      // display (browsers default it to inline): its measured rect always
      // bounds its rasterised content, so it stays a usable partial-read
      // boundary (see selectBoundaries) instead of forcing mutations inside
      // it to escalate to its parent.
      fragmented: svgRoot
        ? false
        : display === 'inline' || display === 'contents',
      float: s.float !== 'none',
      lin,
      decor,
      cb,
      place
    }
    if (region !== undefined) {
      node.region = region
      node.regionClip = clip
    }
    if (this.depth.size > 0 && this.depth.has(el)) {
      node.depth = depthOf(el)
    }
    if (hold) {
      node.holdGroup = true
    }
    if (isContext) {
      const filter = parseFilter(s.filter)
      if (filter) {
        node.filter = filter
      }
      if (s.isolation === 'isolate') {
        node.isolate = true
      }
    }
    const ownBlend = blendMaterialId(s.mixBlendMode)
    const blend = ownBlend ?? (parent?.blendGroup ? undefined : parent?.blend)
    if (blend !== undefined) {
      node.blend = blend
    }
    if (ownBlend !== undefined) {
      node.ownBlend = true
    }
    this.nodes.set(el, node)
    const deferred =
      !svgRoot && !isRoot && this.defers(node, el, position, region, hold)
    if (deferred) {
      node.deferred = true
      this.deferredNodes.add(node)
    }

    if (!svgRoot && !deferred) {
      for (const child of el.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const far = this.farStub(child as Element, node, cb)
          const kid =
            far === undefined
              ? this.readNode(
                  child as Element,
                  node,
                  childClip,
                  false,
                  lin,
                  decor,
                  cb
                )
              : far
          if (kid) {
            node.kids.push(kid)
          }
        } else if (layers.has('text') && child.nodeType === Node.TEXT_NODE) {
          const run = readTextNode(
            at,
            child as Text,
            s,
            scene.allocId(),
            0, // fontId resolved by the text backend in a later stage
            0,
            FAST_TEXT_READ,
            // Under a transform the split solves each line's frame from
            // its AABB; glyphs it can't place are re-derived below.
            lin
          )
          if (run) {
            if (lin) {
              transformGlyphs(run.glyphs, lin, s)
            }
            run.clip = childClip
            if (decor?.length) {
              const d = buildDecorationBoxes(run, decor, childClip, () =>
                scene.allocId()
              )
              if (d.under.length) {
                run.decorations = d.under
              }
              if (d.over.length) {
                run.decorationsOver = d.over
              }
            }
            // The selection highlight paints first, under the
            // decorations and glyphs; it rides in `decorations`.
            const hi = layers.has('boxes')
              ? selectionBoxes(at, child as Text, childClip, () =>
                  scene.allocId()
                )
              : null
            if (hi) {
              run.decorations = [...hi, ...(run.decorations ?? [])]
            }
            colorSelected(this.pass, child as Text, run)
            node.kids.push(run)
          }
        }
      }
      if (layers.has('boxes') || layers.has('text')) {
        this.readPseudos(node, s, place, display)
      }
    }
    // The outline paints over the element's content (CSS paints outlines
    // in a last phase per stacking context; here it goes after the
    // element's own subtree, under later siblings). Clipped by the
    // ancestors only: an element's own overflow doesn't clip its outline.
    if (layers.has('boxes')) {
      const outline = readOutline(s, scene.allocId(), place)
      if (outline) {
        outline.clip = clip
        node.kids.push(outline)
      }
    }
    if (space === 'viewport') {
      tagViewport(node)
    }
    if (node.blend !== undefined) {
      tagBlend(node, node.blend)
      if (node.ownBlend && node.isContext && blendsAsGroup(node)) {
        // Kids read before this decision tagged themselves: undo it.
        untagBlend(node, node.blend)
        node.blendGroup = s.mixBlendMode as BlendMode
      }
    }
    return node
  }

  /**
   * The node for a `data-gpu-ignore` element: one CutoutRecord over its
   * border box (none when it is invisible or empty) and no kids — its
   * subtree is the page's own paint, shown through the hole. It keeps its
   * stacking context (so the hole gets the z the element would paint at)
   * but never an opacity group: a hole inside a group target would only
   * clear the group, not the canvas.
   */
  /**
   * Does an ignored element paint above the canvas? True when its
   * outermost stacking context below the root (itself or an ancestor) has
   * a z-index above the canvas's, and that context sits in the root
   * stacking context with the canvas (the canvas is a child of <html>).
   * Such an element needs no hole: the page paints it over the canvas
   * anyway, and a hole for a fixed element would trail it while scrolling
   * (it is placed at frame time; the canvas scrolls with the page).
   */
  private paintsAboveCanvas(
    parent: ElNode | null,
    ctx: Pick<ElNode, 'isContext' | 'ctxZ' | 'realContext'>
  ): boolean {
    if (!this.rootInRootContext || !Number.isFinite(this.canvasZ)) {
      return false
    }
    // Real contexts only: a relative/absolute z-auto ancestor doesn't
    // nest its descendants' z-indices.
    let z: number | null = ctx.realContext ? ctx.ctxZ : null
    for (let p = parent; p?.parent; p = p.parent) {
      if (p.realContext) {
        z = p.ctxZ
      }
    }
    return z !== null && z > this.canvasZ
  }

  private cutoutNode(
    el: Element,
    s: CSSStyleDeclaration,
    parent: ElNode | null,
    rect: Rect,
    space: Space,
    clip: Rect | null,
    place: Placement,
    lin: Mat2 | null,
    ctx: Pick<
      ElNode,
      | 'isContext'
      | 'realContext'
      | 'ctxZ'
      | 'trapsFixed'
      | 'fragmented'
      | 'float'
      | 'cb'
    >
  ): ElNode {
    let own = NO_RECORDS
    if (
      this.layers.has('cutouts') &&
      !this.paintsAboveCanvas(parent, ctx) &&
      s.visibility === 'visible' &&
      rect.width > 0 &&
      rect.height > 0
    ) {
      const cut: CutoutRecord = {
        kind: 'cutout',
        id: this.scene.allocId(),
        z: 0,
        rect,
        local: place.local,
        xform: place.xform,
        ...recordRadii(s, {
          x: 0,
          y: 0,
          width: place.local.w,
          height: place.local.h
        }),
        clip
      }
      if (space === 'viewport') {
        cut.space = 'viewport'
      }
      own = [cut]
    }
    const node: ElNode = {
      kind: 'element',
      el,
      parent,
      kids: [],
      rect,
      space,
      own,
      childClip: clip,
      alpha: 1,
      lin,
      decor: null,
      place,
      ...ctx
    }
    this.nodes.set(el, node)
    return node
  }

  /**
   * Splice `node`'s pseudo-elements into its kids (after they are read:
   * placement needs their glyphs): `::marker` then `::before` first,
   * `::after` last.
   */
  private readPseudos(
    node: ElNode,
    s: CSSStyleDeclaration,
    place: Placement,
    display: string
  ): void {
    const { scene, layers } = this
    const host: PseudoHost = {
      el: node.el,
      s,
      place,
      clip: node.childClip,
      cb: node.cb,
      boxes: layers.has('boxes'),
      text: layers.has('text'),
      images: layers.has('images'),
      alloc: () => scene.allocId(),
      loadImage: (url) =>
        loadBackground(url, this, node.el, () => this.onAsset(node.el)),
      bgImage: (ps, box, clip, bgLayers, i) =>
        readBackgroundImage(
          node.el,
          ps,
          scene.allocId(),
          clip,
          this,
          () => this.onAsset(node.el),
          box,
          bgLayers,
          i
        ),
      gen: this.generated
    }
    const head: ElKid[] = []
    const el = node.el
    const rules = this.pseudoRules
    if (
      display === 'list-item' &&
      (s.listStyleType !== 'none' ||
        s.listStyleImage !== 'none' ||
        rules.may(el, '::marker'))
    ) {
      const marker = readMarker(host, firstGlyph(node.kids), this.ordinals)
      if (marker) {
        head.push(...this.pseudoKids(node, marker))
      }
    }
    const before = rules.may(el, '::before')
      ? readBeforeAfter(host, '::before', firstGlyph(node.kids))
      : null
    if (before) {
      head.push(...this.pseudoKids(node, before))
    }
    const after = rules.may(el, '::after')
      ? readBeforeAfter(host, '::after', lastGlyph(node.kids))
      : null
    if (head.length) {
      node.kids.unshift(...head)
    }
    if (after) {
      node.kids.push(...this.pseudoKids(node, after))
    }
  }

  /** A pseudo's records as kids; a positioned one (a stacking context)
   * is wrapped in a synthetic context node. */
  private pseudoKids(node: ElNode, out: PseudoOut): ElKid[] {
    const ctx = out.context
    const images = out.items.some((r) => r.kind === 'image')
    if (!ctx && !images) {
      return out.items as ElKid[]
    }
    // Leading boxes and images are the node's own records; an image
    // after text (ElKid has no image) rides in a node of its own.
    const own: OwnRecord[] = []
    const kids: ElKid[] = []
    for (const r of out.items) {
      if (r.kind !== 'text' && kids.length === 0) {
        own.push(r)
      } else if (r.kind === 'image') {
        kids.push(this.pseudoNode(node, [r], [], null, node.rect))
      } else {
        kids.push(r)
      }
    }
    return [this.pseudoNode(node, own, kids, ctx, ctx?.rect ?? node.rect)]
  }

  /** A synthetic node holding a pseudo-element's records: a stacking
   * context when `ctx` is set, else painted in place in its parent's. */
  private pseudoNode(
    node: ElNode,
    own: OwnRecord[],
    kids: ElKid[],
    ctx: PseudoOut['context'],
    rect: Rect
  ): ElNode {
    return {
      kind: 'element',
      el: node.el,
      parent: node,
      kids,
      rect,
      space: node.space,
      trapsFixed: node.trapsFixed,
      own,
      isContext: ctx !== null,
      realContext: ctx !== null,
      ctxZ: ctx?.z ?? 0,
      childClip: node.childClip,
      alpha: ctx?.alpha ?? 1,
      fragmented: false,
      float: false,
      lin: node.lin,
      decor: null,
      cb: node.cb,
      pseudo: true
    }
  }
}

/**
 * Mark `node`'s own records, text runs (with decorations) and pseudo-element
 * records viewport-space. Element kids tag themselves as they are read.
 */
function tagViewport(node: ElNode): void {
  for (const r of node.own) {
    r.space = 'viewport'
  }
  for (const kid of node.kids) {
    if (kid.kind === 'element') {
      if (kid.pseudo) {
        tagViewport(kid)
      }
      continue
    }
    kid.space = 'viewport'
    if (kid.kind !== 'text') {
      continue
    }
    if (kid.decorations) {
      for (const d of kid.decorations) {
        d.space = 'viewport'
      }
    }
    if (kid.decorationsOver) {
      for (const d of kid.decorationsOver) {
        d.space = 'viewport'
      }
    }
  }
}

const TRAP_WILL_CHANGE =
  /(^|,)\s*(transform|translate|rotate|scale|perspective|filter)\s*(,|$)/

/**
 * Does this element establish the containing block for `position: fixed`
 * descendants (so they position — and scroll — like absolute ones)? A
 * transform, filter, backdrop-filter, perspective, the matching will-change
 * values, or paint/layout containment.
 */
function trapsFixed(s: CSSStyleDeclaration, transformable: boolean): boolean {
  if (transformable && hasTransform(s)) {
    return true
  }
  if (s.filter !== 'none' || s.perspective !== 'none') {
    return true
  }
  const bf = s.backdropFilter
  if (bf && bf !== 'none') {
    return true
  }
  if (transformable && TRAP_WILL_CHANGE.test(s.willChange)) {
    return true
  }
  const c = s.contain
  return c !== 'none' && /paint|layout|strict|content/.test(c)
}

/** Whether any ancestor of `root` traps fixed descendants. */
function ancestorsMakeContext(root: Element): boolean {
  const html = root.ownerDocument.documentElement
  // The root itself too: the reader never treats it as a context. Real
  // contexts only: a positioned z-auto ancestor (a common `body` style)
  // doesn't nest its descendants' z-indices.
  for (let p: Element | null = root; p && p !== html; p = p.parentElement) {
    const s = getComputedStyle(p)
    if (createsRealStackingContext(s, isTransformable(p, s.display))) {
      return true
    }
  }
  return false
}

/** `el`'s 3D linear chain to the view: its own transform and its
 * ancestors' up to <html>, flattened where one doesn't preserve 3D. Reads
 * computed style (the read phase's, so it costs no layout). */
function depthOf(el: Element): Mat3 {
  const links: ChainLink[] = []
  for (let p: Element | null = el; p; p = p.parentElement) {
    const s = getComputedStyle(p)
    links.push({
      own: isTransformable(p, s.display) ? ownLinear3(s) : null,
      preserve3d: s.transformStyle === 'preserve-3d'
    })
  }
  return chainLinear3(links)
}

/** The linear part of the transforms on the root's ancestors (null:
 * none), so a transformed wrapper outside the mirrored root (the
 * editor's fitted view scales `<body>`) reaches its text and boxes. */
function ancestorsLinear(root: Element): Mat2 | null {
  let lin: Mat2 | null = null
  for (let p = root.parentElement; p; p = p.parentElement) {
    const s = getComputedStyle(p)
    if (isTransformable(p, s.display)) {
      lin = composeLinear(composeIndividual(s), lin)
    }
  }
  return lin
}

function ancestorsTrapFixed(root: Element): boolean {
  for (let p = root.parentElement; p; p = p.parentElement) {
    if (trapsFixed(getComputedStyle(p), true)) {
      return true
    }
  }
  return false
}

const XHTML = 'http://www.w3.org/1999/xhtml'
const REPLACED = new Set([
  'IMG',
  'VIDEO',
  'CANVAS',
  'IFRAME',
  'EMBED',
  'OBJECT',
  'INPUT',
  'TEXTAREA',
  'SELECT'
])

/** CSS transforms don't apply to non-replaced `display: inline` HTML
 * boxes: their `transform` and individual transform properties are then
 * treated as `none` (placement, stacking and containing block alike). */
function isTransformable(el: Element, display: string): boolean {
  if (display !== 'inline') {
    return true
  }
  return el.namespaceURI !== XHTML || REPLACED.has(el.tagName)
}

/** First glyph in document order under `kids` (skipping positioned
 * pseudo-elements), with its run. */
function firstGlyph(kids: readonly ElKid[]): GlyphRef | null {
  for (const kid of kids) {
    if (kid.kind === 'text') {
      const g = kid.glyphs[0]
      if (g) {
        return { g, run: kid }
      }
    } else if (kid.kind === 'element' && !kid.pseudo) {
      const r = firstGlyph(kid.kids)
      if (r) {
        return r
      }
    }
  }
  return null
}

/** Last glyph in document order under `kids` (see firstGlyph). */
function lastGlyph(kids: readonly ElKid[]): GlyphRef | null {
  for (let i = kids.length - 1; i >= 0; i--) {
    const kid = kids[i]
    if (!kid) {
      continue
    }
    if (kid.kind === 'text') {
      const g = kid.glyphs[kid.glyphs.length - 1]
      if (g) {
        return { g, run: kid }
      }
    } else if (kid.kind === 'element' && !kid.pseudo) {
      const r = lastGlyph(kid.kids)
      if (r) {
        return r
      }
    }
  }
  return null
}

/**
 * Local box of an element under a non-identity linear chain `lin`, from
 * its measured AABB `rect`. The size comes from the 2×2 AABB solve; when
 * that is ill-conditioned (near 45°) or fails, from the integer layout
 * size `offsetWidth/offsetHeight` (the AABB for non-HTML elements).
 */
function transformedPlacement(el: Element, lin: Mat2, rect: Rect): Placement {
  let size = solveLocalSize(lin, rect.width, rect.height)
  if (!size) {
    const h = el as Partial<HTMLElement>
    size =
      typeof h.offsetWidth === 'number' && typeof h.offsetHeight === 'number'
        ? [h.offsetWidth, h.offsetHeight]
        : [rect.width, rect.height]
  }
  const [w, hh] = size
  const [tx, ty] = solveTranslation(lin, w, hh, rect.x, rect.y)
  return { xform: affine(lin, tx, ty), local: { w, h: hh } }
}

/**
 * Re-derive each glyph's local line box and affine under `lin` (the text
 * node's parent element's chain). Glyph rects are AABBs too: the size comes
 * from the same 2×2 solve; when ill-conditioned, h is the font's content
 * area height (what an untransformed grapheme Range reports — see
 * textRuns.contentHeight) and w is solved from one AABB equation.
 */
function transformGlyphs(
  glyphs: Glyph[],
  lin: Mat2,
  s: CSSStyleDeclaration
): void {
  let fallbackH = -1
  for (const g of glyphs) {
    if (isPlaced(g)) {
      continue
    }
    const r = g.rect
    let size = solveLocalSize(lin, r.width, r.height)
    if (!size) {
      if (fallbackH < 0) {
        fallbackH = contentHeight(s)
      }
      const w = solveWidthGivenHeight(lin, fallbackH, r.width, r.height)
      size = [w ?? r.width, fallbackH]
    }
    const [w, h] = size
    const [tx, ty] = solveTranslation(lin, w, h, r.x, r.y)
    g.xform = affine(lin, tx, ty)
    g.local = { w, h }
  }
}

/** Paint-index range [first, last] of every record in `node`'s subtree
 * (own records, kids, decorations), or null when it has none. Valid after
 * flatten() assigned `z`. */
export function subtreeZ(node: ElNode): [number, number] | null {
  let lo = Number.POSITIVE_INFINITY
  let hi = Number.NEGATIVE_INFINITY
  const see = (r: { z: number }): void => {
    if (r.z < lo) {
      lo = r.z
    }
    if (r.z > hi) {
      hi = r.z
    }
  }
  const visit = (n: ElNode): void => {
    for (const r of n.own) {
      see(r)
    }
    for (const kid of n.kids) {
      if (kid.kind === 'element') {
        visit(kid)
      } else {
        see(kid)
        if (kid.kind === 'text') {
          for (const d of kid.decorations ?? []) {
            see(d)
          }
          for (const d of kid.decorationsOver ?? []) {
            see(d)
          }
        }
      }
    }
  }
  visit(node)
  return lo <= hi ? [lo, hi] : null
}

/** A CSS font-family name, unquoted and lowercased. */
function familyKey(f: string): string {
  return f
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase()
}
