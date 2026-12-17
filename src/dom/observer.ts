/**
 * Kinds of invalidation a frame may need to service. LAYOUT, STYLE and
 * CONTENT each demand a full re-read; MUTATION means only the scopes
 * collected alongside it need re-reading (see SceneReader.partialRead).
 */
export enum Dirty {
  NONE = 0,
  SCROLL = 1,
  LAYOUT = 2,
  STYLE = 4,
  CONTENT = 8,
  ALL = 2 | 4 | 8,
  MUTATION = 16
}

export interface DirtyState {
  flags: number
  /** Elements whose subtree must be re-read; valid until the next take(). */
  scopes: ReadonlySet<Element>
}

const STYLESHEET = 'style, link[rel~="stylesheet"]'

const ANIM_START = ['transitionrun', 'transitionstart', 'animationstart']
const TRANSITION_END = ['transitionend', 'transitioncancel']
const ANIMATION_END = ['animationend', 'animationcancel']

/** `el`'s own animations and its pseudo-elements' (`::before`/`::after`
 * transitions fire their events on `el` but aren't in `getAnimations()`),
 * not its descendants'. */
function ownAnimations(el: Element): Animation[] {
  return el
    .getAnimations({ subtree: true })
    .filter((a) => (a.effect as KeyframeEffect | null)?.target === el)
}

/** Does `el` still have an unfinished (running or paused) CSS transition
 * or animation of the given kind? `getAnimations()` includes finished
 * animations that are still filling, so check playState. Without the Web
 * Animations API, assume nothing is left. */
function hasPending(el: Element, kind: 'transition' | 'animation'): boolean {
  if (typeof el.getAnimations !== 'function') {
    return false
  }
  for (const a of ownAnimations(el)) {
    if (a.playState === 'finished' || a.playState === 'idle') {
      continue
    }
    const isTransition =
      typeof CSSTransition !== 'undefined' && a instanceof CSSTransition
    if (isTransition === (kind === 'transition')) {
      return true
    }
  }
  return false
}

/** Is any of `el`'s animations actually advancing (not paused)? True
 * without the Web Animations API, to stay on the safe side. */
function isAdvancing(el: Element): boolean {
  if (typeof el.getAnimations !== 'function') {
    return true
  }
  for (const a of ownAnimations(el)) {
    if (a.playState === 'running') {
      return true
    }
  }
  return false
}

/** Properties (lowercased, hyphens removed) whose animation cannot change
 * layout; any `*color` property also qualifies. */
const PAINT_ONLY = new Set([
  'transform',
  'translate',
  'rotate',
  'scale',
  'opacity',
  'filter',
  'backdropfilter',
  'boxshadow',
  'textshadow',
  'visibility'
])
const KEYFRAME_META = new Set([
  'offset',
  'computedOffset',
  'easing',
  'composite'
])

function paintOnlyProperty(name: string): boolean {
  const n = name.replace(/-/g, '').toLowerCase()
  return PAINT_ONLY.has(n) || n.endsWith('color')
}

/** Can this animation only change paint (never layout)? False when it is
 * unknown (not a CSS transition/animation, or a `transition: all`). */
function animatesPaintOnly(a: Animation): boolean {
  if (typeof CSSTransition !== 'undefined' && a instanceof CSSTransition) {
    return paintOnlyProperty(a.transitionProperty)
  }
  if (typeof CSSAnimation !== 'undefined' && a instanceof CSSAnimation) {
    const effect = a.effect as KeyframeEffect | null
    if (!effect || typeof effect.getKeyframes !== 'function') {
      return false
    }
    for (const kf of effect.getKeyframes()) {
      for (const prop of Object.keys(kf)) {
        if (!KEYFRAME_META.has(prop) && !paintOnlyProperty(prop)) {
          return false
        }
      }
    }
    return true
  }
  return false
}

/** Are all of `el`'s unfinished animations paint-only? */
function paintOnlyAnimations(el: Element): boolean {
  if (typeof el.getAnimations !== 'function') {
    return false
  }
  for (const a of ownAnimations(el)) {
    if (a.playState === 'finished' || a.playState === 'idle') {
      continue
    }
    if (!animatesPaintOnly(a)) {
      return false
    }
  }
  return true
}

/** Could adding/removing this node change which stylesheets apply? */
/** A record from outside the root that can restyle the page: an
 * attribute on <html>, or a stylesheet in <head> added, removed, edited
 * or switched (media, disabled, href). */
export function outerRestyles(r: MutationRecord): boolean {
  const t = r.target
  if (t === document.documentElement) {
    return r.type === 'attributes'
  }
  if (r.type === 'childList') {
    return (
      [...r.addedNodes, ...r.removedNodes].some(carriesStylesheet) ||
      (t instanceof Element && t.matches(STYLESHEET))
    )
  }
  if (r.type === 'characterData') {
    return t.parentElement?.matches(STYLESHEET) === true
  }
  return t instanceof Element && t.matches(STYLESHEET)
}

/** <html>'s computed style past what only scrolls (custom properties
 * apart: those are compared by name). */
function htmlStyleKey(): string {
  const cs = getComputedStyle(document.documentElement)
  let key = ''
  for (let i = 0; i < cs.length; i++) {
    const p = cs.item(i)
    if (
      p.startsWith('--') ||
      SCROLL_ONLY.has(p) ||
      (p.startsWith('overflow-') && p !== 'overflow-clip-margin')
    ) {
      continue
    }
    key += `${p}:${cs.getPropertyValue(p)};`
  }
  return key
}

/** An inline style change on <html>. */
function htmlStyle(r: MutationRecord): boolean {
  return (
    r.target === document.documentElement &&
    r.type === 'attributes' &&
    r.attributeName === 'style'
  )
}

function carriesStylesheet(n: Node): boolean {
  if (n.nodeType !== Node.ELEMENT_NODE) {
    return false
  }
  const el = n as Element
  return el.matches(STYLESHEET) || el.querySelector(STYLESHEET) !== null
}

/**
 * Wires DOM observers to a single coalesced invalidation callback. Observers
 * never touch GPU state — they only set flags, collect scopes and request a
 * frame.
 *
 * Mutation records map to scopes (the element whose subtree is re-read):
 * childList → the target; characterData → the text node's parent element;
 * attributes on T → T's parent (T's margin box may change and move its
 * siblings; the parent's own style did not change). An <img> `load` scopes
 * to the image itself. Anything touching a stylesheet (in the root or in
 * <head>), an attribute on the root or on <html> (past a scroll lock's
 * overflow), and every non-mutation source (resize, fonts, other loads)
 * is a full read.
 *
 * CSS transitions and animations change computed style without producing
 * mutation records. Their targets are tracked from the animation events
 * (captured on the root) in `animating`; while any run, the frame re-reads
 * `animatingScopes()` every frame.
 */
/** Elements carrying this attribute (and their subtrees) are not mirrored
 * and their subtrees are not watched: debug overlays, the page's own stats
 * readouts, site chrome the page paints itself. The reader leaves a hole
 * (a CutoutRecord) over each one so its DOM paint shows through the
 * canvas; an attribute change on the element itself still re-reads its
 * parent, so the hole follows class/style toggles. */
export const IGNORE_ATTR = 'data-gpu-ignore'
/** Never defer reading this element's subtree (docs/LAZY_READ.md): for
 * content that paints far from where it sits in the page. */
export const EAGER_ATTR = 'data-gpu-eager'

/** Selected text parents a selection change re-reads before it falls back
 * to a full read. */
const SELECTION_MAX = 256
/** Set by replace mode on the elements whose paint it hides with
 * `opacity: 0`; the value is the element's computed opacity before that,
 * which the reader uses instead of the hidden one. */
export const HIDDEN_ATTR = 'data-gpu-hidden'

export const isIgnored = (n: Node): boolean => {
  const el = n instanceof Element ? n : n.parentElement
  return el !== null && el.closest(`[${IGNORE_ATTR}]`) !== null
}

/** Does `t` own a hole? The ignored root itself, or — when the root (and
 * every element between) is `display: contents` — one of its children, which
 * then carry the cutouts. Nested ignored subtrees don't count. */
const isHoleElement = (t: Element): boolean => {
  let a: Element | null = t
  while (a) {
    if (a.hasAttribute(IGNORE_ATTR)) {
      return a.parentElement === null || !isIgnored(a.parentElement)
    }
    a = a.parentElement
    if (a && getComputedStyle(a).display !== 'contents') {
      return false
    }
  }
  return false
}

/** A mutation that can move, resize, add or remove a hole: an attribute
 * change on a hole element, or a childList change on an ignored
 * `display: contents` root (its children are the holes). */
const isIgnoreRoot = (r: MutationRecord): boolean => {
  const t = r.target
  if (!(t instanceof Element)) {
    return false
  }
  if (r.type === 'attributes') {
    return isHoleElement(t)
  }
  return (
    r.type === 'childList' &&
    t.hasAttribute(IGNORE_ATTR) &&
    getComputedStyle(t).display === 'contents' &&
    (t.parentElement === null || !isIgnored(t.parentElement))
  )
}

/** Text-node parents the selection touches (under `root`), or null when
 * there are more than `max` of them. */
export function selectedParents(
  root: Element,
  max: number
): Set<Element> | null {
  const out = new Set<Element>()
  const sel = document.getSelection()
  if (!sel || sel.isCollapsed) {
    return out
  }
  for (let i = 0; i < sel.rangeCount; i++) {
    const r = sel.getRangeAt(i)
    const common = r.commonAncestorContainer
    if (common.nodeType === Node.TEXT_NODE) {
      const p = common.parentElement
      if (p && root.contains(p)) {
        out.add(p)
      }
      continue
    }
    if (!root.contains(common) && !common.contains(root)) {
      continue
    }
    // Walk from the range's start to its end only (selectionchange fires
    // on every pointer move of a drag).
    const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT)
    const sc = r.startContainer
    walker.currentNode = sc
    let n: Node | null = sc.nodeType === Node.TEXT_NODE ? sc : walker.nextNode()
    for (; n; n = walker.nextNode()) {
      if (r.comparePoint(n, 0) > 0) {
        break
      }
      if (!r.intersectsNode(n)) {
        continue
      }
      const p = n.parentElement
      if (p && root.contains(p)) {
        out.add(p)
        if (out.size > max) {
          return null
        }
      }
    }
  }
  return out
}

/** Why the mirror was invalidated, cumulative since start(), plus the last
 * mutation's target — for `stats().sync`. */
export interface SyncDiagnostics {
  layout: number
  style: number
  content: number
  mutation: number
  /** Elements currently tracked as running a CSS transition/animation. */
  animating: number
  /** Tag/id/class of the last mutation record's target. */
  last: string
}

export const describeEl = (n: Node): string => {
  const el = n instanceof Element ? n : n.parentElement
  if (!el) {
    return String(n.nodeName)
  }
  const cls = typeof el.className === 'string' ? el.className : ''
  return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${
    cls ? `.${cls.trim().split(/\s+/).slice(0, 2).join('.')}` : ''
  }`
}

/**
 * Animations made from script (`element.animate()`, an Animation's
 * `play()`, or setting its `startTime`) fire none of the
 * transition/animation events DomSync tracks, so the three entry points
 * are wrapped, once, the first time a DomSync starts, and report their
 * targets to every started DomSync. Motion 15 retargets an interrupted
 * animation with `new Animation(new KeyframeEffect(…))` started by
 * `startTime`, never calling the other two. The wrappers call through
 * unchanged. CSS animations and transitions are left
 * to their events. Not covered: a paused script animation scrubbed by
 * setting `currentTime` (no call to observe).
 */
const scriptAnimationSyncs = new Set<DomSync>()
let scriptAnimationsHooked = false

function reportScriptAnimation(a: Animation): void {
  if (
    (typeof CSSAnimation !== 'undefined' && a instanceof CSSAnimation) ||
    (typeof CSSTransition !== 'undefined' && a instanceof CSSTransition)
  ) {
    return
  }
  const t = (a.effect as KeyframeEffect | null)?.target
  if (!(t instanceof Element)) {
    return
  }
  for (const sync of scriptAnimationSyncs) {
    sync.trackScriptAnimation(t, a)
  }
}

function hookScriptAnimations(): void {
  if (
    scriptAnimationsHooked ||
    typeof Element === 'undefined' ||
    typeof Animation === 'undefined' ||
    typeof Element.prototype.animate !== 'function'
  ) {
    return
  }
  scriptAnimationsHooked = true
  const animate = Element.prototype.animate
  Element.prototype.animate = function (
    this: Element,
    ...args: Parameters<Element['animate']>
  ): Animation {
    const a = animate.apply(this, args)
    reportScriptAnimation(a)
    return a
  }
  const play = Animation.prototype.play
  Animation.prototype.play = function (this: Animation): void {
    play.call(this)
    reportScriptAnimation(this)
  }
  const start = Object.getOwnPropertyDescriptor(
    Animation.prototype,
    'startTime'
  )
  const setStart = start?.set
  if (start && setStart) {
    Object.defineProperty(Animation.prototype, 'startTime', {
      ...start,
      set(this: Animation, t: CSSNumberish | null): void {
        setStart.call(this, t)
        if (t !== null && this.playState === 'running') {
          reportScriptAnimation(this)
        }
      }
    })
  }
}

/** Computed properties of the root that change how it scrolls or takes
 * input, not what's drawn (DomSync.rootStyleChanged). */
const SCROLL_ONLY = new Set([
  'overscroll-behavior-x',
  'overscroll-behavior-y',
  'overscroll-behavior-block',
  'overscroll-behavior-inline',
  'touch-action',
  'pointer-events',
  'cursor',
  'user-select',
  '-webkit-user-select',
  'scroll-behavior'
])

/** Video events that need a frame (they don't bubble: captured). */
const MEDIA_EVENTS = ['playing', 'seeked', 'loadeddata'] as const

export class DomSync {
  private dirty: number = Dirty.ALL
  readonly diag: SyncDiagnostics = {
    layout: 0,
    style: 0,
    content: 0,
    mutation: 0,
    animating: 0,
    last: ''
  }
  /** The profiler's sink for invalidations (profile/trace.ts), while it
   * samples. */
  trace: ((kind: string, node?: Node | null, detail?: string) => void) | null =
    null
  private scopes = new Set<Element>()
  private spare = new Set<Element>()
  private ro: ResizeObserver
  private mo: MutationObserver
  /** Outside the root: stylesheets in <head> and <html>'s attributes
   * (a theme class), either of which can restyle anything. */
  private outer: MutationObserver
  private htmlVars = new Map<string, string>()
  private htmlKey = ''
  private io: IntersectionObserver
  private started = false
  private animating = new Set<Element>()
  /** Targets yielded as paint-only by the last animatingScopes() pass. */
  private paintOnlyLast = new Set<Element>()
  /** Paint-only targets that just settled: one final re-read of their own
   * subtree on the next animatingScopes() pass. */
  private settled = new Set<Element>()

  constructor(
    private readonly root: HTMLElement,
    private readonly onInvalidate: () => void
  ) {
    this.ro = new ResizeObserver(() => {
      this.trace?.('resize', this.root)
      this.mark(Dirty.LAYOUT)
    })
    this.mo = new MutationObserver((records) => {
      let flag = Dirty.NONE
      for (const r of records) {
        if (isIgnored(r.target) && !isIgnoreRoot(r)) {
          continue
        }
        const f = this.scope(r)
        if (f !== Dirty.NONE) {
          this.diag.last = `${r.type} ${describeEl(r.target)}${
            r.attributeName ? `[${r.attributeName}]` : ''
          }`
          this.trace?.(r.type, r.target, r.attributeName ?? undefined)
        }
        flag |= f
      }
      this.mark(flag)
    })
    this.outer = new MutationObserver((records) => {
      let flag = Dirty.NONE
      for (const r of records) {
        let f = Dirty.NONE
        if (htmlStyle(r)) {
          f = this.htmlStyleFlag()
        } else if (outerRestyles(r)) {
          f = Dirty.CONTENT
          // A stylesheet or <html> class can restyle <html> itself.
          this.htmlKey = htmlStyleKey()
        }
        if (f !== Dirty.NONE) {
          this.diag.last = `${r.type} ${describeEl(r.target)}${
            r.attributeName ? `[${r.attributeName}]` : ''
          }`
          this.trace?.(r.type, r.target, r.attributeName ?? undefined)
        }
        flag |= f
      }
      this.mark(flag)
    })
    this.io = new IntersectionObserver(() => {
      this.trace?.('intersection')
      this.mark(Dirty.LAYOUT)
    })
  }

  /** Record `r`'s scope; returns the flag it implies. */
  private scope(r: MutationRecord): number {
    const t = r.target
    if (r.type === 'attributes') {
      if (t === this.root) {
        // A scroll lock's `overflow: hidden` on <body> changes nothing
        // drawn. Its inline style reaches the subtree only by inheritance
        // (captured in the root's computed style) or custom properties;
        // any other attribute can match selectors below it.
        const inline = this.root.getAttribute('style') ?? ''
        const vars = inline.includes('--') || this.rootInline.includes('--')
        this.rootInline = inline
        const changed = this.rootStyleChanged()
        return r.attributeName !== 'style' || vars || changed
          ? Dirty.STYLE
          : Dirty.NONE
      }
      const p = t.parentElement
      // Detached: its removal is a childList record on the old parent.
      if (!p) {
        return Dirty.NONE
      }
      this.scopes.add(p)
      return Dirty.MUTATION
    }
    if (r.type === 'characterData') {
      const p = t.parentElement
      if (!p) {
        return Dirty.NONE
      }
      if (p.tagName === 'STYLE') {
        return Dirty.CONTENT
      }
      this.scopes.add(p)
      return Dirty.MUTATION
    }
    // childList
    const el = t as Element
    if (el.tagName === 'STYLE') {
      return Dirty.CONTENT
    }
    for (const n of r.addedNodes) {
      if (carriesStylesheet(n)) {
        return Dirty.CONTENT
      }
    }
    for (const n of r.removedNodes) {
      if (carriesStylesheet(n)) {
        return Dirty.CONTENT
      }
    }
    this.scopes.add(el)
    return Dirty.MUTATION
  }

  /** The root's computed style at the last check (rootStyleChanged). */
  private rootStyle: string | null = null
  /** The root's style attribute at the last root attribute change. */
  private rootInline = ''

  /** Whether the root's computed style differs from the last check, but
   * for scrolling-only properties: overflow (when the root is <body> and
   * <html> doesn't clip, the viewport takes it over), overscroll, touch
   * and pointer behaviour. */
  private rootStyleChanged(): boolean {
    const cs = getComputedStyle(this.root)
    const de = document.documentElement
    const propagates =
      this.root === document.body &&
      getComputedStyle(de).overflowX === 'visible' &&
      getComputedStyle(de).overflowY === 'visible'
    let key = ''
    for (let i = 0; i < cs.length; i++) {
      const p = cs.item(i)
      if (
        SCROLL_ONLY.has(p) ||
        (propagates &&
          p.startsWith('overflow-') &&
          p !== 'overflow-clip-margin')
      ) {
        continue
      }
      key += `${p}:${cs.getPropertyValue(p)};`
    }
    const changed = this.rootStyle === null || key !== this.rootStyle
    this.rootStyle = key
    return changed
  }

  /** An inline style change on <html>: everything when its computed
   * style changed past what only scrolls (its overflow is the
   * viewport's: a scroll lock reads nothing); for custom properties set
   * there, the elements whose style uses them (`varUsers`; everything
   * when that can't be told). A page driving a custom property every
   * frame (marketplace's chrome fade) then reads only its users. */
  private htmlStyleFlag(): number {
    const de = document.documentElement
    const vars = new Map<string, string>()
    for (let i = 0; i < de.style.length; i++) {
      const p = de.style.item(i)
      if (p.startsWith('--')) {
        vars.set(p, de.style.getPropertyValue(p))
      }
    }
    const changed: string[] = []
    for (const n of new Set([...vars.keys(), ...this.htmlVars.keys()])) {
      if (vars.get(n) !== this.htmlVars.get(n)) {
        changed.push(n)
      }
    }
    this.htmlVars = vars
    const key = htmlStyleKey()
    const computed = key !== this.htmlKey
    this.htmlKey = key
    if (computed) {
      return Dirty.CONTENT
    }
    if (changed.length === 0) {
      return Dirty.NONE
    }
    const users = this.varUsers?.(changed) ?? null
    if (users === null) {
      return Dirty.CONTENT
    }
    let flag = Dirty.NONE
    for (const el of users) {
      if (isIgnored(el)) {
        continue
      }
      this.scopes.add(el === this.root ? el : (el.parentElement ?? el))
      flag = Dirty.MUTATION
    }
    return flag
  }

  /** Elements whose style can use one of the named custom properties, or
   * null when unknown (set by the compositor: SceneReader.varUsers). */
  varUsers: ((names: readonly string[]) => Element[] | null) | null = null

  private mark(flag: number): void {
    if (flag === Dirty.NONE) {
      return
    }
    const d = this.diag
    if (flag & Dirty.LAYOUT) {
      d.layout++
    }
    if (flag & Dirty.STYLE) {
      d.style++
    }
    if (flag & Dirty.CONTENT) {
      d.content++
    }
    if (flag & Dirty.MUTATION) {
      d.mutation++
    }
    this.dirty |= flag
    this.onInvalidate()
  }

  /** Scope a re-read to `el`'s subtree (e.g. a background-image finished
   * loading). Goes through the same partial-read path as a mutation; the
   * rect-change check in SceneReader.partialRead escalates to a full read
   * if needed. */
  invalidateScope(el: Element): void {
    this.trace?.('invalidate', el)
    this.scopes.add(el)
    this.mark(Dirty.MUTATION)
  }

  private onScroll = (): void => {
    this.trace?.('scroll')
    this.mark(Dirty.SCROLL)
  }
  private onResize = (): void => {
    this.trace?.('viewport')
    this.mark(Dirty.LAYOUT)
  }
  private onFontsLoaded = (e: Event): void => {
    const faces = (e as FontFaceSetLoadEvent).fontfaces ?? []
    if (!this.invalidateFonts(faces.map((f) => f.family))) {
      this.trace?.('font')
      this.mark(Dirty.CONTENT)
    }
  }

  /** Elements whose text uses one of the given families
   * (SceneReader.elementsWithFont), or null when it can't say. */
  fontScope: ((families: string[]) => Element[] | null) | null = null
  /** Called when a font load was scoped (invalidateFonts): what a full
   * read would have refreshed beyond the DOM (the glyph atlas, cleared on
   * `loadingdone`, and the text pass's face tables). */
  onFonts: (() => void) | null = null

  /** Web fonts of `families` finished loading (or their faces were
   * prepared): re-read the elements whose text names them, a partial
   * read whose rect check escalates when the new metrics move anything.
   * False when that can't be scoped (the caller reads everything). */
  invalidateFonts(families: readonly string[]): boolean {
    const els =
      families.length > 0 && this.fontScope
        ? this.fontScope([...families])
        : null
    if (!els) {
      return false
    }
    for (const el of els) {
      if (this.root.contains(el)) {
        this.trace?.('font', el)
        this.scopes.add(el)
      }
    }
    this.onFonts?.()
    this.mark(Dirty.MUTATION)
    return true
  }

  // Focus changes no attribute, but `:focus` / `:focus-visible` styles
  // (the focus ring is an outline) do: re-read the element's parent, as
  // for an attribute change on it.
  private onFocus = (e: Event): void => {
    const t = e.target
    if (!(t instanceof Element) || !this.root.contains(t) || isIgnored(t)) {
      return
    }
    this.trace?.('focus', t, e.type)
    const p = t.parentElement
    this.scopes.add(p && this.root.contains(p) ? p : t)
    this.mark(Dirty.MUTATION)
  }

  /** Text-node parents the selection touched at the last change. */
  private selected = new Set<Element>()
  /** The last change re-read everything (more than SELECTION_MAX): the
   * next one must too, to clear what it highlighted. */
  private selectedAll = false

  // The selection highlight is read with the text: re-read the elements
  // whose text was or is selected (a full read past SELECTION_MAX).
  private onSelection = (): void => {
    this.trace?.('selection')
    const next = selectedParents(this.root, SELECTION_MAX)
    if (next === null || this.selectedAll) {
      this.selected = next ?? new Set()
      this.selectedAll = next === null
      this.mark(Dirty.STYLE)
      return
    }
    if (next.size === 0 && this.selected.size === 0) {
      return
    }
    for (const el of this.selected) {
      if (el.isConnected && !isIgnored(el)) {
        this.scopes.add(el)
      }
    }
    for (const el of next) {
      if (!isIgnored(el)) {
        this.scopes.add(el)
      }
    }
    this.selected = next
    this.mark(Dirty.MUTATION)
  }

  private onLoad = (e: Event): void => {
    const t = e.target
    this.trace?.('load', t instanceof Node ? t : null)
    if (t instanceof HTMLImageElement) {
      this.scopes.add(t)
      this.mark(Dirty.MUTATION)
    } else {
      this.mark(Dirty.CONTENT)
    }
  }

  // A video starting, seeking or getting its first frame changes no DOM:
  // wake the loop (the compositor redraws it from its frames while it
  // plays on the canvas, compositor.ts mediaState).
  private onMedia = (e: Event): void => {
    const t = e.target
    if (t instanceof HTMLVideoElement && !isIgnored(t)) {
      this.trace?.('video', t, e.type)
      this.onInvalidate()
    }
  }

  private onAnimStart = (e: Event): void => {
    const t = e.target
    // Hole elements animate their own hole; anything deeper is unwatched.
    if (!(t instanceof Element) || (isIgnored(t) && !isHoleElement(t))) {
      return
    }
    const had = this.animating.size
    this.animating.add(t)
    this.trace?.('animation', t, e.type)
    if (had === 0) {
      this.mark(Dirty.MUTATION)
    }
  }

  private onTransitionEnd = (e: Event): void => {
    const t = e.target
    if (!(t instanceof Element) || !this.animating.has(t)) {
      return
    }
    // Another transition on the same element may still be running.
    if (hasPending(t, 'transition')) {
      return
    }
    this.settle(t)
  }

  private onAnimationEnd = (e: Event): void => {
    const t = e.target
    if (!(t instanceof Element) || !this.animating.has(t)) {
      return
    }
    // An element can run several animations; keep it until all are done.
    if (hasPending(t, 'animation')) {
      return
    }
    this.settle(t)
  }

  /** A script animation on `t` started (see hookScriptAnimations): track
   * it like a CSS one, until it and every other animation on `t` end. */
  trackScriptAnimation(t: Element, a: Animation): void {
    if (!this.started || !this.root.contains(t)) {
      return
    }
    if (isIgnored(t) && !isHoleElement(t)) {
      return
    }
    const had = this.animating.size
    this.animating.add(t)
    this.trace?.('animation', t, 'script')
    if (had === 0) {
      this.mark(Dirty.MUTATION)
    }
    const done = (): void => this.onScriptAnimationEnd(t)
    // `finished` rejects when the animation is cancelled.
    a.finished.then(done, done)
  }

  private onScriptAnimationEnd(t: Element): void {
    if (!this.animating.has(t)) {
      return
    }
    if (hasPending(t, 'animation') || hasPending(t, 'transition')) {
      return
    }
    this.settle(t)
  }

  /** Stop tracking `t`, with one final re-read of its end state. */
  private settle(t: Element): void {
    this.trace?.('animation end', t)
    this.animating.delete(t)
    if (this.paintOnlyLast.delete(t)) {
      this.settled.add(t)
      this.mark(Dirty.MUTATION)
      return
    }
    const p = t.parentElement
    if (p) {
      this.scopes.add(p)
    }
    this.mark(p ? Dirty.MUTATION : Dirty.STYLE)
  }

  /**
   * Re-read scopes for running transitions/animations. A target whose
   * animations can only change paint (transform, opacity, filter, colours
   * — see PAINT_ONLY) is its own scope and is added to `paintOnly`: its
   * margin box can't move, so SceneReader.partialRead may skip the
   * rect-change check for it. Otherwise the scope is the target's parent
   * (the attribute-scope rule — the target's own margin box may change),
   * or the target itself at the root. Targets whose animations are all
   * paused stay tracked but yield nothing (a paused animation's resumption
   * is a style/class mutation, which requests a frame).
   */
  *animatingScopes(paintOnly?: Set<Element>): Iterable<Element> {
    for (const el of this.settled) {
      if (!el.isConnected) {
        continue
      }
      paintOnly?.add(el)
      yield el
    }
    this.settled.clear()
    this.paintOnlyLast.clear()
    this.diag.animating = this.animating.size
    for (const el of this.animating) {
      if (!el.isConnected) {
        this.animating.delete(el)
        continue
      }
      if (!isAdvancing(el)) {
        continue
      }
      if (el !== this.root && paintOnlyAnimations(el)) {
        this.paintOnlyLast.add(el)
        paintOnly?.add(el)
        yield el
      } else {
        yield el.parentElement ?? el
      }
    }
  }

  start(): void {
    if (this.started) {
      return
    }
    this.started = true
    // Nothing was observed while stopped: the tree may be stale.
    this.dirty = Dirty.ALL
    for (const type of ANIM_START) {
      this.root.addEventListener(type, this.onAnimStart, true)
    }
    for (const type of TRANSITION_END) {
      this.root.addEventListener(type, this.onTransitionEnd, true)
    }
    for (const type of ANIMATION_END) {
      this.root.addEventListener(type, this.onAnimationEnd, true)
    }
    scriptAnimationSyncs.add(this)
    hookScriptAnimations()
    // Transitions/animations already running (started before start(), so
    // their start events were missed).
    if (typeof this.root.getAnimations === 'function') {
      for (const a of this.root.getAnimations({ subtree: true })) {
        const t = (a.effect as KeyframeEffect | null)?.target
        if (t) {
          this.animating.add(t)
        }
      }
    }
    this.ro.observe(this.root)
    this.mo.observe(this.root, {
      subtree: true,
      childList: true,
      characterData: true,
      // Any attribute can drive CSS (`data-*`, `aria-*`, `hidden`, `open`).
      attributes: true
    })
    const html = document.documentElement
    if (document.head && !this.root.contains(document.head)) {
      this.outer.observe(document.head, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['media', 'disabled', 'href', 'rel']
      })
    }
    if (html !== this.root) {
      this.outer.observe(html, { attributes: true })
      this.htmlStyleFlag()
    }
    window.addEventListener('scroll', this.onScroll, { passive: true })
    window.addEventListener('resize', this.onResize, { passive: true })
    // <img> load doesn't bubble; capture it to mirror images once decoded.
    this.root.addEventListener('load', this.onLoad, true)
    for (const type of MEDIA_EVENTS) {
      this.root.addEventListener(type, this.onMedia, true)
    }
    this.root.addEventListener('focusin', this.onFocus, true)
    this.root.addEventListener('focusout', this.onFocus, true)
    document.addEventListener('selectionchange', this.onSelection)
    document.fonts?.ready.then(() => {
      this.htmlKey = htmlStyleKey()
      this.mark(Dirty.CONTENT)
    })
    // Each later font load reflows text and invalidates atlas glyphs drawn
    // with a fallback face: full re-read.
    document.fonts?.addEventListener('loadingdone', this.onFontsLoaded)
    this.rootInline = this.root.getAttribute('style') ?? ''
    this.rootStyleChanged()
  }

  /** Drop mutation records not yet delivered: the compositor's own
   * writes (replace mode hiding the source) when nothing else can have
   * changed since the read. */
  discardPending(): void {
    this.mo.takeRecords()
    // Those writes may have been to the root (replace mode hides it).
    this.rootStyleChanged()
  }

  stop(): void {
    if (!this.started) {
      return
    }
    this.started = false
    scriptAnimationSyncs.delete(this)
    this.ro.disconnect()
    this.mo.disconnect()
    this.outer.disconnect()
    this.io.disconnect()
    window.removeEventListener('scroll', this.onScroll)
    window.removeEventListener('resize', this.onResize)
    document.fonts?.removeEventListener('loadingdone', this.onFontsLoaded)
    this.root.removeEventListener('load', this.onLoad, true)
    for (const type of MEDIA_EVENTS) {
      this.root.removeEventListener(type, this.onMedia, true)
    }
    this.root.removeEventListener('focusin', this.onFocus, true)
    this.root.removeEventListener('focusout', this.onFocus, true)
    document.removeEventListener('selectionchange', this.onSelection)
    for (const type of ANIM_START) {
      this.root.removeEventListener(type, this.onAnimStart, true)
    }
    for (const type of TRANSITION_END) {
      this.root.removeEventListener(type, this.onTransitionEnd, true)
    }
    for (const type of ANIMATION_END) {
      this.root.removeEventListener(type, this.onAnimationEnd, true)
    }
    this.animating.clear()
    this.paintOnlyLast.clear()
    this.settled.clear()
  }

  /** Read + clear the pending dirty flags and scopes for this frame. */
  take(): DirtyState {
    const flags = this.dirty
    const scopes = this.scopes
    this.dirty = Dirty.NONE
    this.scopes = this.spare
    this.scopes.clear()
    this.spare = scopes
    return { flags, scopes }
  }
}
