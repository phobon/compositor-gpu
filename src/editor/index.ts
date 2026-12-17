// `compositor-gpu/editor` (docs/EDITOR.md): edit the page's effects on
// the page itself. While open, clicks select (hold Space, or Preview, to
// use the page); a tree of the page's effects and composited elements is
// docked on the left and the selection's inspector on the right; ⌘K
// lists them and the actions. Edits go to the page's config
// (fx/config.ts) and its file (dev_file.ts through compositor-gpu/vite,
// else store.ts). Previews: hovering an effect in the add list shows it,
// holding \ (or Compare) shows the saved file, and an edited trigger
// replays.
//
// Opens with `?edit` in the URL, ⌥E, or the devtools' Edit page button.
// One editor per compositor (mountEditor is memoised). The UI sits in a
// shadow root on <html> marked data-gpu-ignore, above the canvas.

import type { Compositor } from '../types'
import { h } from '../util/h'
import { addList, clipRow, effectCard, type LiveRow } from './cards'
import { CSS } from './css'
import { effectGlyph } from './glyphs'
import { type IconName, icon } from './icons'
import { describe, hintOf, type Kind, kindName, kindOf } from './kinds'
import { labelOf, suggestName } from './pick'
import { type Banner, EditSession } from './session'

export interface EditorOptions {
  /** Open now: default when the URL has `?edit` (not `?edit=0`). */
  open?: boolean
  /** The toggle, e.g. 'Alt+E' (the default); false: none. */
  shortcut?: string | false
}

export interface Editor {
  open(): void
  close(): void
  toggle(): void
  readonly isOpen: boolean
  destroy(): void
}

/** The elements picked (`el` first, Shift-click adds `more`), or the
 * page (its effects; `focus` opens one). */
type ElSelection = { el: Element; more?: Element[] }
type Selection = ElSelection | { page: true; focus?: string }

const isEl = (s: Selection | null): s is ElSelection => s !== null && 'el' in s

const MEDIA = new Set(['IMG', 'SVG', 'svg', 'CANVAS', 'VIDEO', 'PICTURE'])
const REFRESH_MS = 500
const PANELS_KEY = 'compositor-gpu:edit-panels'
/** The top bar's height and a collapsed panel's width, px. */
const BAR = 44
const RAIL = 36
const TREE_W: [number, number, number] = [200, 280, 520]
const INSP_W: [number, number, number] = [300, 360, 640]
const clamp = (v: number, [lo, , hi]: [number, number, number]): number =>
  Math.round(Math.max(lo, Math.min(hi, v)))

/** How the page sits between the panels: laid out at the window's
 * width and scaled to fit (zoomable), laid out in the space between
 * them, or under them. */
type PageView = 'fit' | 'push' | 'over'

interface PanelPrefs {
  tree: boolean
  insp: boolean
  tw: number
  iw: number
  view: PageView
  /** The fitted view's scale; 0: fit the space. */
  zoom: number
}

const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2]

// While docked, <html> gets margins for the bar and panels. 'push': the
// page lays out in the space between them. 'fit': it lays out at the
// window's width and <body> is scaled into that space (the reader reads
// the scale as an ancestor transform); a negative bottom margin takes
// back the height the scale saves.
const DOCK_ATTR = 'data-compositor-editing'
const DOCK_CSS = `html[${DOCK_ATTR}] {
  margin-top: var(--gpu-ed-t, 0px) !important;
  margin-left: var(--gpu-ed-l, 0px) !important;
  margin-right: var(--gpu-ed-r, 0px) !important;
}
html[${DOCK_ATTR}="fit"] { width: var(--gpu-ed-hw) !important; }
html[${DOCK_ATTR}="fit"] > body {
  width: var(--gpu-ed-bw) !important;
  transform: translateX(var(--gpu-ed-dx)) scale(var(--gpu-ed-z)) !important;
  transform-origin: 0 0 !important;
  margin-bottom: var(--gpu-ed-mb) !important;
}`
const DOCK_VARS = [
  '--gpu-ed-t',
  '--gpu-ed-l',
  '--gpu-ed-r',
  '--gpu-ed-bw',
  '--gpu-ed-dx',
  '--gpu-ed-z',
  '--gpu-ed-mb',
  '--gpu-ed-hw'
]

const px = (s: string): number => Number.parseFloat(s) || 0

const KIND_ICON: Record<Kind, IconName> = {
  image: 'kImage',
  video: 'kVideo',
  canvas: 'kCanvas',
  vector: 'kVector',
  heading: 'kHeading',
  text: 'kText',
  link: 'kLink',
  button: 'kButton',
  group: 'kGroup'
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const DIM_KEY = 'compositor-gpu:edit-dim'

/** A selection frame: the name tag, the size, four corner handles. */
const selFrame = (): HTMLElement =>
  h(
    'div',
    { class: 'box sel' },
    h('span', { class: 'tag' }),
    h('span', { class: 'size' }),
    h('i', { class: 'hd tl' }),
    h('i', { class: 'hd tr' }),
    h('i', { class: 'hd bl' }),
    h('i', { class: 'hd br' })
  )

/** A rounded rect as a subpath (a hole in the dimming). */
function holePath(
  x: number,
  y: number,
  w: number,
  hh: number,
  radius: number
): string {
  const r = Math.max(0, Math.min(radius, w / 2, hh / 2))
  return (
    `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}` +
    `V${y + hh - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + hh}` +
    `H${x + r}A${r} ${r} 0 0 1 ${x} ${y + hh - r}` +
    `V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`
  )
}

const docOrder = (a: Element, b: Element): number =>
  a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1

/** A number per element, so the tree notices a replaced element. */
const ids = new WeakMap<Element, number>()
let nextId = 0
const idOf = (el: Element): number => {
  let n = ids.get(el)
  if (n === undefined) {
    n = nextId++
    ids.set(el, n)
  }
  return n
}

const ownText = (el: Element): boolean => {
  for (const n of el.childNodes) {
    if (n.nodeType === 3 && n.textContent?.trim()) {
      return true
    }
  }
  return false
}

const typingIn = (e: Event): boolean => {
  const t = e.composedPath()[0]
  return (
    t instanceof HTMLElement &&
    (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
  )
}

function matchShortcut(e: KeyboardEvent, spec: string): boolean {
  const parts = spec.toLowerCase().split('+')
  const key = parts.pop()
  return (
    e.code.toLowerCase() === `key${key}` &&
    e.altKey === parts.includes('alt') &&
    e.shiftKey === parts.includes('shift') &&
    (e.ctrlKey || e.metaKey) ===
      (parts.includes('ctrl') ||
        parts.includes('meta') ||
        parts.includes('mod'))
  )
}

const editors = new WeakMap<Compositor, Editor>()

const inert: Editor = {
  open() {},
  close() {},
  toggle() {},
  isOpen: false,
  destroy() {}
}

/** The editor for `compositor` (one per compositor; inert on the
 * server). */
export function mountEditor(
  compositor: Compositor,
  opts: EditorOptions = {}
): Editor {
  if (typeof window === 'undefined') {
    return inert
  }
  const had = editors.get(compositor)
  if (had) {
    if (opts.open) {
      had.open()
    }
    return had
  }
  const ed = new OnPageEditor(compositor, opts)
  editors.set(compositor, ed)
  return ed
}

interface PalItem {
  group: string
  label: string
  chips?: string[]
  el?: Element
  /** An effect kind: its glyph replaces the group's icon. */
  glyph?: string
  run(): void
}

class OnPageEditor implements Editor {
  private readonly s: EditSession
  private readonly host = document.createElement('div')
  private readonly ui = h('div', { class: 'ed' })
  private readonly catcher = h('div', { class: 'catch' })
  private readonly hoverBox = h(
    'div',
    { class: 'box hover' },
    h('span', { class: 'tag' })
  )
  private readonly selBox = selFrame()
  /** Frames for the selection's other elements. */
  private readonly selMore = h('div')
  /** Dims the page outside the selection (a path with a hole per
   * selected element). */
  private readonly spot = document.createElementNS(SVG_NS, 'svg')
  private readonly spotPath = document.createElementNS(SVG_NS, 'path')
  /** Points to a selection scrolled out of view. */
  private readonly offChip = h('button', { class: 'offchip', type: 'button' })
  private readonly marks = h('div')
  private readonly toolbar = h('div', { class: 'toolbar' })
  private readonly selectBtn = h(
    'button',
    {
      class: 'tab',
      type: 'button',
      title: 'Clicks select (hold Space to use the page)'
    },
    icon('pointer', 14),
    'Select'
  )
  private readonly previewBtn = h(
    'button',
    {
      class: 'tab',
      type: 'button',
      title: 'Use the page: hovers and clicks reach it (hold Space)'
    },
    icon('eye', 14),
    'Preview'
  )
  private readonly fileDot = h('span', { class: 'dot' })
  private readonly fileText = h('span', { class: 'ft' })
  private readonly fileBtn = h(
    'button',
    { class: 'file', type: 'button' },
    this.fileDot,
    this.fileText
  )
  private readonly saveBtn = h('button', {
    class: 'btn secondary sm',
    type: 'button',
    text: 'Save',
    title: 'Save (⌘S)'
  })
  private readonly undoBtn = h(
    'button',
    {
      class: 'btn ghost icon',
      type: 'button',
      title: 'Undo (⌘Z)',
      'aria-label': 'Undo'
    },
    icon('undo')
  )
  private readonly redoBtn = h(
    'button',
    {
      class: 'btn ghost icon',
      type: 'button',
      title: 'Redo (⇧⌘Z)',
      'aria-label': 'Redo'
    },
    icon('redo')
  )
  private readonly moreBtn = h(
    'button',
    {
      class: 'btn ghost icon',
      type: 'button',
      title: 'More',
      'aria-label': 'More'
    },
    icon('more')
  )
  private readonly leftBtn = h(
    'button',
    {
      class: 'btn ghost icon',
      type: 'button',
      title: 'Show the element tree',
      'aria-label': 'Element tree'
    },
    icon('panelLeft')
  )
  private readonly rightBtn = h(
    'button',
    {
      class: 'btn ghost icon',
      type: 'button',
      title: 'Show the inspector',
      'aria-label': 'Inspector'
    },
    icon('panelRight')
  )
  private readonly compareBtn = h(
    'button',
    {
      class: 'btn ghost sm',
      type: 'button',
      title: 'Hold to see the saved file (or hold \\)'
    },
    icon('compare', 14),
    'Compare'
  )
  private readonly zoomLabel = h('button', {
    class: 'zoomlbl',
    type: 'button',
    text: '100%'
  })
  private readonly zoomBox = h('span', { class: 'zoom' })
  private readonly changesBtn = h('button', {
    class: 'chg',
    type: 'button',
    title: 'What the edits change against the saved file'
  })
  private readonly cmpPill = h(
    'div',
    { class: 'cmp' },
    icon('compare', 14),
    h('span', { text: 'Showing the saved file: release to see your edits' })
  )
  private readonly menu = h('div', { class: 'menu' })
  private readonly banner = h('div', { class: 'banner' })
  private readonly toast = h('div', { class: 'toast' })
  private readonly pop = h('div', { class: 'pop' })
  private readonly insp = h('div', { class: 'insp panel' })
  private readonly tree = h('div', { class: 'tree panel' })
  private dockKey = ''
  private dockStyle: HTMLStyleElement | null = null
  private prefs: PanelPrefs = {
    tree: true,
    insp: true,
    tw: TREE_W[1],
    iw: INSP_W[1],
    view: 'fit',
    zoom: 0
  }
  /** <body>'s own bottom margin, read before the fitted view overrides
   * it. */
  private bodyMb = 0
  private bodyObs: ResizeObserver | null = null
  /** The fitted view's scale last applied (the zoom label). */
  private scale = 1
  private readonly treeList = h('div', {
    class: 'tlist',
    role: 'tree',
    'aria-label': 'Elements'
  })
  private readonly treeFilter = h('input', {
    type: 'text',
    class: 'input',
    placeholder: 'Filter elements and effects',
    'aria-label': 'Filter elements and effects'
  })
  private treeKey = ''
  private treeRows = new Map<Element | 'page', HTMLElement>()
  /** Tree rows closed by their twisty. */
  private readonly collapsed = new Set<Element>()
  /** The tree row marked as hovered (the page's hover outline). */
  private hoverRow: HTMLElement | null = null
  /** The tree's "Other layers" group is open. */
  private showOthers = false
  /** Scroll the selection's tree row into view on the next render. */
  private revealSel = false
  /** Open the add list on the next inspector build. */
  private autoAdd = false
  private compareKey = false
  private readonly pal = h('div', { class: 'pal' })
  private readonly palInput = h('input', {
    type: 'text',
    placeholder: 'Search elements, effects and actions…',
    'aria-label': 'Search'
  })
  private readonly palList = h('ul', { role: 'listbox' })
  private palItems: PalItem[] = []
  private palIndex = 0
  private opened = false
  private preview = false
  private spaceHeld = false
  private point: [number, number] | null = null
  private depth = 0
  private hovered: Element | null = null
  private sel: Selection | null = null
  /** Cards open by effect id (the first of a selection opens). */
  private readonly openCards = new Set<string>()
  private popKey = ''
  /** The selection changed since the popover was built. */
  private freshSel = false
  private liveRows: LiveRow[] = []
  private timer: ReturnType<typeof setInterval> | undefined
  private toastTimer: ReturnType<typeof setTimeout> | undefined
  private readonly shortcut: string | false

  constructor(
    private readonly compositor: Compositor,
    opts: EditorOptions
  ) {
    this.s = new EditSession(compositor)
    this.shortcut = opts.shortcut ?? 'Alt+E'
    this.s.status = (t) => this.say(t)
    this.s.banner = (b) => this.showBanner(b)
    this.s.onChange(() => this.refresh())

    this.host.setAttribute('data-gpu-ignore', '')
    this.host.setAttribute('data-compositor-editor', '')
    const shadow = this.host.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = CSS
    this.ui.hidden = true
    for (const el of [
      this.hoverBox,
      this.menu,
      this.banner,
      this.toast,
      this.pal
    ]) {
      el.hidden = true
    }
    this.selBox.hidden = true
    this.spot.setAttribute('class', 'spot')
    this.spotPath.setAttribute('fill-rule', 'evenodd')
    this.spot.append(this.spotPath)
    this.offChip.hidden = true
    this.offChip.addEventListener('click', () => {
      const el = isEl(this.sel) ? this.sel.el : null
      el?.scrollIntoView({ block: 'center', inline: 'center' })
    })
    this.buildToolbar()
    this.buildTree()
    this.insp.append(this.pop)
    this.buildEdge(this.tree, 'tree')
    this.buildEdge(this.insp, 'insp')
    try {
      const p = JSON.parse(
        localStorage.getItem(PANELS_KEY) ?? '{}'
      ) as Partial<PanelPrefs>
      this.setPanels(p, false)
    } catch {
      this.setPanels({}, false)
    }
    const kbd = (k: string) => h('kbd', { text: k })
    this.pal.append(
      h('div', { class: 'psearch' }, icon('search'), this.palInput),
      this.palList,
      h(
        'div',
        { class: 'pfoot' },
        kbd('↑'),
        kbd('↓'),
        h('span', { text: 'to move' }),
        kbd('↵'),
        h('span', { text: 'to choose' }),
        kbd('esc'),
        h('span', { text: 'to close' })
      )
    )
    this.ui.append(
      this.catcher,
      this.marks,
      this.spot,
      this.hoverBox,
      this.selMore,
      this.selBox,
      this.offChip,
      this.tree,
      this.insp,
      this.toolbar,
      this.cmpPill,
      this.menu,
      this.banner,
      this.pal,
      this.toast
    )
    shadow.append(style, this.ui)
    document.documentElement.append(this.host)

    this.catcher.addEventListener('pointermove', (e) => {
      this.point = [e.clientX, e.clientY]
      this.depth = 0
      this.updateHover()
    })
    this.catcher.addEventListener('pointerleave', () => {
      this.point = null
      this.hovered = null
      this.hoverOff()
    })
    this.catcher.addEventListener('click', (e) => {
      e.preventDefault()
      this.point = [e.clientX, e.clientY]
      if (!this.hovered) {
        this.updateHover()
      }
      if ((e.shiftKey || e.metaKey) && this.hovered) {
        this.toggleSel(this.hovered)
      } else {
        const next = this.hovered ? this.clickTarget(this.hovered) : null
        this.select(next ? { el: next } : null)
      }
      this.revealSel = true
    })
    this.catcher.addEventListener(
      'wheel',
      (e) => {
        if (e.altKey) {
          e.preventDefault()
          this.step(e.deltaY < 0 ? 1 : -1)
        }
      },
      { passive: false }
    )
    this.palInput.addEventListener('input', () => {
      this.palIndex = 0
      this.renderPalette()
    })
    document.addEventListener('keydown', this.onKey, true)
    document.addEventListener('keyup', this.onKeyUp, true)
    window.addEventListener('scroll', this.onScroll, {
      passive: true,
      capture: true
    })
    window.addEventListener('resize', this.onResize, { passive: true })

    const q = new URLSearchParams(location.search)
    if (opts.open ?? (q.has('edit') && q.get('edit') !== '0')) {
      this.open()
    }
  }

  get isOpen(): boolean {
    return this.opened
  }

  open(): void {
    if (this.opened) {
      return
    }
    this.opened = true
    this.ui.hidden = false
    this.dock()
    void this.s.load()
    this.timer = setInterval(() => this.refresh(), REFRESH_MS)
    this.refresh(true)
  }

  close(): void {
    if (!this.opened) {
      return
    }
    this.opened = false
    this.s.endTry()
    this.s.compare(false)
    this.s.flush()
    this.ui.hidden = true
    this.dock()
    this.closePalette()
    this.menu.hidden = true
    clearInterval(this.timer)
  }

  toggle(): void {
    if (this.opened) {
      this.close()
    } else {
      this.open()
    }
  }

  destroy(): void {
    this.close()
    document.removeEventListener('keydown', this.onKey, true)
    document.removeEventListener('keyup', this.onKeyUp, true)
    window.removeEventListener('scroll', this.onScroll, true)
    window.removeEventListener('resize', this.onResize)
    this.bodyObs?.disconnect()
    this.host.remove()
    editors.delete(this.compositor)
  }

  // Toolbar.

  private buildToolbar(): void {
    const seg = h(
      'span',
      { class: 'tabs', role: 'group', 'aria-label': 'Mode' },
      this.selectBtn,
      this.previewBtn
    )
    this.selectBtn.addEventListener('click', () => this.setPreview(false))
    this.previewBtn.addEventListener('click', () => this.setPreview(true))
    const layers = h(
      'button',
      {
        class: 'btn ghost sm',
        type: 'button',
        title: 'Elements, page effects and actions (⌘K)'
      },
      icon('search', 14),
      'Find',
      h('kbd', { text: '⌘K' })
    )
    layers.addEventListener('click', () => this.openPalette())
    const close = h(
      'button',
      {
        class: 'btn ghost icon',
        type: 'button',
        title: 'Close the editor (⌥E)',
        'aria-label': 'Close the editor'
      },
      icon('x')
    )
    close.addEventListener('click', () => this.close())
    this.fileBtn.addEventListener('click', () => {
      if (this.s.store.state === 'needs-permission') {
        void this.s.allow()
      } else {
        void this.s.save()
      }
    })
    this.saveBtn.addEventListener('click', () => void this.s.save())
    this.undoBtn.addEventListener('click', () => this.s.undo())
    this.redoBtn.addEventListener('click', () => this.s.redo())
    this.moreBtn.addEventListener('click', () => this.toggleMenu())
    this.leftBtn.addEventListener('click', () =>
      this.setPanels({ tree: !this.showTree })
    )
    this.rightBtn.addEventListener('click', () =>
      this.setPanels({ insp: !this.showInsp })
    )
    // Compare while the button is held.
    this.compareBtn.addEventListener('pointerdown', (e) => {
      this.compareBtn.setPointerCapture(e.pointerId)
      this.s.compare(true)
    })
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      this.compareBtn.addEventListener(ev, () => this.s.compare(false))
    }
    this.changesBtn.addEventListener('click', () => this.toggleChanges())
    const zoomBtn = (d: -1 | 1): HTMLElement => {
      const b = h(
        'button',
        {
          class: 'btn ghost icon sm',
          type: 'button',
          title: d > 0 ? 'Zoom in (⌘+)' : 'Zoom out (⌘−)',
          'aria-label': d > 0 ? 'Zoom in' : 'Zoom out'
        },
        icon(d > 0 ? 'plus' : 'minus', 14)
      )
      b.addEventListener('click', () => this.zoomBy(d))
      return b
    }
    this.zoomLabel.addEventListener('click', () => this.zoomBy(0))
    this.zoomBox.append(zoomBtn(-1), this.zoomLabel, zoomBtn(1))
    this.toolbar.append(
      this.leftBtn,
      h('span', { class: 'brand' }, icon('layers', 14), 'Effects'),
      h('span', { class: 'sep' }),
      seg,
      layers,
      h('span', { class: 'spacer' }),
      this.undoBtn,
      this.redoBtn,
      this.compareBtn,
      this.zoomBox,
      h('span', { class: 'spacer' }),
      this.changesBtn,
      this.fileBtn,
      this.saveBtn,
      this.moreBtn,
      close,
      this.rightBtn
    )
    this.setPreview(false)
  }

  private get showTree(): boolean {
    return this.prefs.tree
  }

  private get showInsp(): boolean {
    return this.prefs.insp
  }

  /** Expand, collapse or resize the panels; `save` keeps it. */
  private setPanels(p: Partial<PanelPrefs>, save = true): void {
    const was = this.prefs
    const n: PanelPrefs = {
      tree: p.tree ?? was.tree,
      insp: p.insp ?? was.insp,
      tw: clamp(p.tw ?? was.tw, TREE_W),
      iw: clamp(p.iw ?? was.iw, INSP_W),
      view:
        p.view === 'fit' || p.view === 'push' || p.view === 'over'
          ? p.view
          : was.view,
      zoom: Math.max(0, Math.min(4, p.zoom ?? was.zoom))
    }
    this.prefs = n
    this.tree.classList.toggle('collapsed', !n.tree)
    this.insp.classList.toggle('collapsed', !n.insp)
    this.ui.style.setProperty('--lw', `${n.tree ? n.tw : RAIL}px`)
    this.ui.style.setProperty('--rw', `${n.insp ? n.iw : RAIL}px`)
    this.leftBtn.setAttribute('aria-pressed', String(n.tree))
    this.rightBtn.setAttribute('aria-pressed', String(n.insp))
    this.leftBtn.title = `${n.tree ? 'Collapse' : 'Expand'} the element tree`
    this.rightBtn.title = `${n.insp ? 'Collapse' : 'Expand'} the inspector`
    this.dock()
    if (save) {
      try {
        localStorage.setItem(PANELS_KEY, JSON.stringify(n))
      } catch {
        // Storage blocked.
      }
    }
    if (n.tree !== was.tree || n.insp !== was.insp) {
      this.treeKey = ''
      this.popKey = ''
      this.refresh(true)
    } else {
      this.placeSelection()
      this.placeMarks()
    }
  }

  /** Margins on <html> for the bar and panels, and in the fitted view
   * <body>'s width and scale; the compositor re-reads, since a centred
   * root moves without resizing. Called again on resize and when
   * <body>'s height changes. */
  private dock(): void {
    const p = this.prefs
    const view = this.opened ? p.view : null
    const l = p.tree ? p.tw : RAIL
    const r = p.insp ? p.iw : RAIL
    const html = document.documentElement
    const body = document.body
    let vars: Record<string, string> = {}
    if (view === 'fit' && body) {
      if (html.getAttribute(DOCK_ATTR) !== 'fit') {
        this.bodyMb = px(getComputedStyle(body).marginBottom)
      }
      const bs = getComputedStyle(body)
      // The window's width without a scrollbar: what the page lays out at.
      const w = html.clientWidth
      const room = Math.max(120, w - l - r)
      const z = p.zoom || room / w
      const dx = Math.max(0, (room - z * w) / 2)
      const hb = body.offsetHeight
      this.scale = z
      vars = {
        '--gpu-ed-t': `${BAR}px`,
        '--gpu-ed-l': `${l}px`,
        '--gpu-ed-r': '0px',
        '--gpu-ed-bw': `${w - px(bs.marginLeft) - px(bs.marginRight)}px`,
        '--gpu-ed-dx': `${dx}px`,
        '--gpu-ed-z': `${z}`,
        '--gpu-ed-mb': `${this.bodyMb - (1 - z) * hb}px`,
        // Zoomed past the space: wide enough to scroll the page's right
        // edge out from under the inspector.
        '--gpu-ed-hw': `${Math.max(w - l, z * w + 2 * dx + r)}px`
      }
    } else if (view === 'push') {
      vars = {
        '--gpu-ed-t': `${BAR}px`,
        '--gpu-ed-l': `${l}px`,
        '--gpu-ed-r': `${r}px`
      }
    }
    const key = view && view !== 'over' ? JSON.stringify([view, vars]) : ''
    this.syncZoom()
    if (key === this.dockKey) {
      return
    }
    this.dockKey = key
    if (key) {
      if (!this.dockStyle?.isConnected) {
        this.dockStyle = document.createElement('style')
        this.dockStyle.setAttribute('data-compositor-editor', '')
        this.dockStyle.textContent = DOCK_CSS
        document.head.append(this.dockStyle)
      }
      for (const v of DOCK_VARS) {
        const x = vars[v]
        if (x === undefined) {
          html.style.removeProperty(v)
        } else {
          html.style.setProperty(v, x)
        }
      }
      html.setAttribute(DOCK_ATTR, view ?? '')
    } else {
      html.removeAttribute(DOCK_ATTR)
      for (const v of DOCK_VARS) {
        html.style.removeProperty(v)
      }
      this.dockStyle?.remove()
      this.dockStyle = null
    }
    // Follow <body>'s height while fitted (the scale's bottom margin).
    if (view === 'fit' && body && !this.bodyObs) {
      this.bodyObs = new ResizeObserver(() => this.dock())
      this.bodyObs.observe(body)
    } else if (view !== 'fit' && this.bodyObs) {
      this.bodyObs.disconnect()
      this.bodyObs = null
    }
    this.compositor.invalidate()
  }

  /** The zoom controls: shown in the fitted view, with its scale. */
  private syncZoom(): void {
    const fit = this.prefs.view === 'fit'
    this.zoomBox.hidden = !fit
    this.zoomLabel.textContent = `${Math.round(this.scale * 100)}%`
    this.zoomLabel.title = this.prefs.zoom
      ? 'Fit the page to the space (⌘0)'
      : 'Fitted to the space'
    this.zoomLabel.setAttribute('aria-pressed', String(!this.prefs.zoom))
  }

  /** Zoom in (1) or out (-1) a step, or fit (0). */
  private zoomBy(d: -1 | 0 | 1): void {
    if (d === 0) {
      this.setPanels({ zoom: 0 })
      return
    }
    const z = this.scale
    const next =
      d > 0
        ? (ZOOMS.find((s) => s > z + 0.001) ?? z)
        : ([...ZOOMS].reverse().find((s) => s < z - 0.001) ?? z)
    this.setPanels({ zoom: next })
  }

  /** A panel's resize grip (its inner edge; double-click collapses) and
   * the rail it shows collapsed. */
  private buildEdge(panel: HTMLElement, which: 'tree' | 'insp'): void {
    const grip = h('div', {
      class: 'grip',
      title: 'Drag to resize · double-click to collapse'
    })
    let raf = 0
    let x = 0
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      grip.setPointerCapture(e.pointerId)
      grip.classList.add('drag')
      this.ui.classList.add('resizing')
    })
    grip.addEventListener('pointermove', (e) => {
      if (!grip.hasPointerCapture(e.pointerId)) {
        return
      }
      x = e.clientX
      if (raf) {
        return
      }
      raf = requestAnimationFrame(() => {
        raf = 0
        this.setPanels(
          which === 'tree' ? { tw: x } : { iw: window.innerWidth - x },
          false
        )
      })
    })
    const end = (): void => {
      if (!grip.classList.contains('drag')) {
        return
      }
      grip.classList.remove('drag')
      this.ui.classList.remove('resizing')
      this.setPanels({})
    }
    grip.addEventListener('pointerup', end)
    grip.addEventListener('lostpointercapture', end)
    grip.addEventListener('dblclick', () =>
      this.setPanels(which === 'tree' ? { tree: false } : { insp: false })
    )
    const label = which === 'tree' ? 'Layers' : 'Inspector'
    const rail = h(
      'button',
      {
        class: 'rail',
        type: 'button',
        title: `Expand the ${which === 'tree' ? 'element tree' : 'inspector'}`
      },
      icon(which === 'tree' ? 'panelLeft' : 'panelRight', 14),
      h('span', { class: 'rlabel', text: label })
    )
    rail.addEventListener('click', () =>
      this.setPanels(which === 'tree' ? { tree: true } : { insp: true })
    )
    panel.append(grip, rail)
  }

  /** The list of changes against the saved file, under its chip. */
  private toggleChanges(): void {
    if (!this.menu.hidden && this.menu.classList.contains('changes')) {
      this.menu.hidden = true
      return
    }
    const d = this.s.changes()
    if (!d) {
      return
    }
    const where = new Map<string, Element | null>()
    for (const i of this.s.instances()) {
      if (!where.has(i.id)) {
        where.set(i.id, i.el)
      }
    }
    const row = (
      sign: string,
      cls: string,
      id: string,
      what: string
    ): HTMLElement => {
      const el = where.get(id)
      const b = h(
        'button',
        { type: 'button', role: 'menuitem', disabled: el === undefined },
        h('span', { class: `sg ${cls}`, text: sign }),
        h('span', { class: 'cid', text: id }),
        h('span', { class: 'hint', text: what })
      )
      b.addEventListener('click', () => {
        this.menu.hidden = true
        this.openCards.add(id)
        if (el) {
          this.reveal(el)
        } else if (el === null) {
          this.select({ page: true, focus: id })
        }
      })
      return b
    }
    const revert = h('button', {
      class: 'btn secondary sm',
      type: 'button',
      text: 'Revert all'
    })
    revert.addEventListener('click', () => {
      this.menu.hidden = true
      this.s.revertAll()
    })
    const save = h('button', {
      class: 'btn primary sm',
      type: 'button',
      text: 'Save'
    })
    save.addEventListener('click', () => {
      this.menu.hidden = true
      void this.s.save()
    })
    this.menu.replaceChildren(
      h('div', { class: 'mlabel', text: 'Changed since the saved file' }),
      ...d.added.map((id) => row('+', 'add', id, 'added')),
      ...d.removed.map((id) => row('−', 'rm', id, 'removed')),
      ...d.changed.map((id) => row('~', 'ch', id, 'changed')),
      h('div', { class: 'msep' }),
      h(
        'div',
        { class: 'mfoot' },
        h('span', { class: 'hint', text: 'Hold \\ to compare' }),
        revert,
        save
      )
    )
    this.menu.classList.add('changes')
    const r = this.changesBtn.getBoundingClientRect()
    Object.assign(this.menu.style, {
      top: `${r.bottom + 6}px`,
      left: `${Math.max(8, r.left)}px`
    })
    this.menu.hidden = false
  }

  private toggleMenu(): void {
    if (!this.menu.hidden && !this.menu.classList.contains('changes')) {
      this.menu.hidden = true
      return
    }
    this.menu.classList.remove('changes')
    const item = (
      name: Parameters<typeof icon>[0],
      text: string,
      run: () => void,
      hint?: string
    ): HTMLElement => {
      const b = h(
        'button',
        { type: 'button', role: 'menuitem' },
        icon(name, 14),
        h('span', { text }),
        hint ? h('span', { class: 'hint', text: hint }) : null
      )
      b.addEventListener('click', () => {
        this.menu.hidden = true
        run()
      })
      return b
    }
    const auto = h(
      'button',
      {
        type: 'button',
        role: 'menuitemcheckbox',
        'aria-checked': this.s.autosave
      },
      this.s.autosave ? icon('check', 14) : h('span', { class: 'i' }),
      h('span', { text: 'Autosave' })
    )
    auto.addEventListener('click', () => {
      this.s.autosave = !this.s.autosave
      this.menu.hidden = true
    })
    const replay = h(
      'button',
      {
        type: 'button',
        role: 'menuitemcheckbox',
        'aria-checked': this.s.autoReplay,
        title: 'Run a trigger again after you edit it'
      },
      this.s.autoReplay ? icon('check', 14) : h('span', { class: 'i' }),
      h('span', { text: 'Replay edited triggers' })
    )
    replay.addEventListener('click', () => {
      this.s.autoReplay = !this.s.autoReplay
      this.menu.hidden = true
    })
    const dim = h(
      'button',
      {
        type: 'button',
        role: 'menuitemcheckbox',
        'aria-checked': this.dimSel
      },
      this.dimSel ? icon('check', 14) : h('span', { class: 'i' }),
      h('span', { text: 'Dim around the selection' }),
      h('span', { class: 'hint', text: 'D' })
    )
    dim.addEventListener('click', () => {
      this.menu.hidden = true
      this.dimSel = !this.dimSel
    })
    const viewItem = (
      view: PageView,
      text: string,
      title: string
    ): HTMLElement => {
      const on = this.prefs.view === view
      const b = h(
        'button',
        { type: 'button', role: 'menuitemradio', 'aria-checked': on, title },
        on ? icon('check', 14) : h('span', { class: 'i' }),
        h('span', { text })
      )
      b.addEventListener('click', () => {
        this.menu.hidden = true
        this.setPanels({ view })
      })
      return b
    }
    const views = [
      viewItem(
        'fit',
        'Fit the page between the panels',
        'Laid out at the window’s width, scaled to fit; zoom with ⌘+ / ⌘− / ⌘0'
      ),
      viewItem(
        'push',
        'Lay the page out between them',
        'Laid out in the space between the panels (media queries still see the whole window)'
      ),
      viewItem(
        'over',
        'Panels over the page',
        'The page keeps the whole window; the panels cover its edges'
      )
    ]
    const live = this.s.live()
    this.menu.replaceChildren(
      h('div', { class: 'mlabel', text: 'File' }),
      item(
        'folder',
        this.s.store.supported ? 'Open…' : 'Upload…',
        () => void this.s.openFile()
      ),
      ...(this.s.store.supported
        ? [item('download', 'Save as…', () => void this.s.saveAs())]
        : []),
      auto,
      h('div', { class: 'msep' }),
      h('div', { class: 'mlabel', text: 'Preview' }),
      replay,
      dim,
      h('div', { class: 'msep' }),
      h('div', { class: 'mlabel', text: 'Page' }),
      ...views,
      h('div', { class: 'msep' }),
      ...(live
        ? [
            item('copy', 'Copy config', () => {
              void navigator.clipboard
                ?.writeText(JSON.stringify(this.s.edited(), null, 2))
                .then(() => this.say('Copied the config.'))
            })
          ]
        : [])
    )
    const r = this.moreBtn.getBoundingClientRect()
    Object.assign(this.menu.style, {
      top: `${r.bottom + 6}px`,
      left: `${Math.max(8, Math.min(r.right - 200, window.innerWidth - 228))}px`
    })
    this.menu.hidden = false
  }

  private setPreview(on: boolean): void {
    this.preview = on
    this.ui.classList.toggle('preview', on)
    this.selectBtn.setAttribute('aria-pressed', String(!on))
    this.previewBtn.setAttribute('aria-pressed', String(on))
    if (on) {
      this.hovered = null
      this.hoverOff()
    }
  }

  private syncToolbar(): void {
    const live = this.s.live()
    const f = this.s.fileLabel()
    this.fileText.textContent = f.text
    this.fileBtn.title = f.title
    const st = this.s.fileState()
    this.fileDot.className = `dot ${
      st === 'needs-permission' || st === 'warn'
        ? 'warn'
        : this.s.dirty
          ? 'dirty'
          : st === 'ready'
            ? 'ok'
            : ''
    }`
    this.saveBtn.disabled = !live
    this.undoBtn.disabled = !this.s.history.canUndo
    this.redoBtn.disabled = !this.s.history.canRedo
    const d = this.s.changes()
    const n = d ? d.added.length + d.removed.length + d.changed.length : 0
    this.changesBtn.hidden = n === 0
    this.compareBtn.disabled = n === 0 && !this.s.comparing
    if (n) {
      const part = (k: string, cls: string, m: number): HTMLElement | null =>
        m ? h('span', { class: `sg ${cls}`, text: `${k}${m}` }) : null
      this.changesBtn.replaceChildren(
        h(
          'span',
          {},
          h('span', { text: 'Changes ' }),
          part('+', 'add', d?.added.length ?? 0),
          part('−', 'rm', d?.removed.length ?? 0),
          part('~', 'ch', d?.changed.length ?? 0)
        )
      )
    }
    this.ui.classList.toggle('comparing', this.s.comparing)
  }

  private showBanner(b: Banner | null): void {
    if (!b) {
      this.banner.hidden = true
      this.banner.replaceChildren()
      return
    }
    this.banner.replaceChildren(
      icon('info'),
      h('span', { class: 'bt', text: b.text }),
      ...Object.entries(b.actions).map(([label, run], n) => {
        const btn = h('button', {
          class: `btn sm ${n === 0 ? 'primary' : 'secondary'}`,
          type: 'button',
          text: label
        })
        btn.addEventListener('click', () => {
          this.showBanner(null)
          run()
        })
        return btn
      })
    )
    this.banner.hidden = false
  }

  private say(text: string): void {
    if (!text) {
      return
    }
    this.toast.replaceChildren(icon('check', 14), h('span', { text }))
    this.toast.hidden = false
    clearTimeout(this.toastTimer)
    this.toastTimer = setTimeout(() => {
      this.toast.hidden = true
    }, 2500)
  }

  // Keys.

  private readonly onKey = (e: KeyboardEvent): void => {
    if (this.shortcut && matchShortcut(e, this.shortcut)) {
      e.preventDefault()
      this.toggle()
      return
    }
    if (!this.opened) {
      return
    }
    const mod = e.metaKey || e.ctrlKey
    const k = e.key.toLowerCase()
    if (mod && k === 'k') {
      e.preventDefault()
      if (this.pal.hidden) {
        this.openPalette()
      } else {
        this.closePalette()
      }
      return
    }
    if (
      mod &&
      this.prefs.view === 'fit' &&
      (k === '=' || k === '+' || k === '-' || k === '0')
    ) {
      // The fitted view's zoom, not the browser's.
      e.preventDefault()
      this.zoomBy(k === '0' ? 0 : k === '-' ? -1 : 1)
      return
    }
    if (mod && k === 's') {
      e.preventDefault()
      void this.s.save()
      return
    }
    if (!this.pal.hidden) {
      this.paletteKey(e)
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      const t = e.composedPath()[0]
      if (typingIn(e) && t instanceof HTMLElement) {
        t.blur()
      } else if (!this.menu.hidden) {
        this.menu.hidden = true
      } else if (this.sel) {
        this.select(null)
      } else {
        this.close()
      }
      return
    }
    if (typingIn(e)) {
      return
    }
    if (mod && (k === 'c' || k === 'v') && this.clipKey(k)) {
      e.preventDefault()
      return
    }
    if (mod && k === 'z') {
      e.preventDefault()
      if (e.shiftKey) {
        this.s.redo()
      } else {
        this.s.undo()
      }
    } else if (mod && k === 'y') {
      e.preventDefault()
      this.s.redo()
    } else if (e.key === '\\' && !mod) {
      // Hold to see the saved file.
      e.preventDefault()
      if (!this.compareKey) {
        this.compareKey = true
        this.s.compare(true)
      }
    } else if (e.key === ' ' && !this.preview) {
      // Hold to use the page.
      e.preventDefault()
      if (!this.spaceHeld) {
        this.spaceHeld = true
        this.setPreview(true)
      }
    } else if (
      e.key === 'Enter' &&
      !mod &&
      isEl(this.sel) &&
      !e.composedPath().includes(this.host)
    ) {
      // Shift+Enter: the layer above; Enter: the first layer inside.
      e.preventDefault()
      this.stepLayer(e.shiftKey ? 1 : -1)
    } else if (k === 'd' && !mod && !e.altKey && !e.shiftKey) {
      this.dimSel = !this.dimSel
    } else if (e.key === '[' && this.hovered) {
      this.step(1)
    } else if (e.key === ']' && this.hovered) {
      this.step(-1)
    }
  }

  /** ⌘C: copy the selection's effects; ⌘V: paste the copied ones onto
   * it. False (the browser's own copy) with text selected on the page
   * or nothing to copy or paste. */
  private clipKey(k: 'c' | 'v'): boolean {
    if (!this.sel) {
      return false
    }
    const els = this.selected()
    const page = els.length === 0
    if (k === 'c') {
      if (!window.getSelection()?.isCollapsed) {
        return false
      }
      const ids = this.selIds()
      if (!ids.length) {
        return false
      }
      this.s.copy(ids, page ? 'page' : describe(els[0] as Element, 40))
      this.refresh(true)
      return true
    }
    if (!this.s.pastable(page ? 'page' : 'element').length) {
      return false
    }
    for (const id of this.s.paste(page ? null : els)) {
      this.openCards.add(id)
    }
    this.refresh(true)
    return true
  }

  /** The effects the inspector shows for the selection: on the page, or
   * on every selected element. */
  private selIds(): string[] {
    const els = this.selected()
    const insts = this.s
      .instances()
      .filter((i) =>
        els.length ? i.el !== null && els.includes(i.el) : i.el === null
      )
    return [...new Set(insts.map((i) => i.id))].filter(
      (id) =>
        els.length < 2 ||
        els.every((e) => insts.some((i) => i.id === id && i.el === e))
    )
  }

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    if (e.key === ' ' && this.spaceHeld) {
      this.spaceHeld = false
      this.setPreview(false)
    }
    if (e.key === '\\' && this.compareKey) {
      this.compareKey = false
      this.s.compare(false)
    }
  }

  private readonly onResize = (): void => {
    if (this.opened) {
      this.dock()
    }
    this.onScroll()
  }

  private readonly onScroll = (): void => {
    if (!this.opened) {
      return
    }
    this.placeSelection()
    this.placeMarks()
    if (this.point && !this.preview) {
      this.updateHover()
    }
  }

  // Picking.

  private hit(x: number, y: number): Element | null {
    this.catcher.style.pointerEvents = 'none'
    const els = document.elementsFromPoint(x, y)
    this.catcher.style.pointerEvents = ''
    for (const el of els) {
      if (el === this.host || el.hasAttribute('data-compositor-devtools')) {
        return null
      }
      if (el !== this.compositor.canvas) {
        return el
      }
    }
    return null
  }

  private step(d: number): void {
    this.depth += d
    this.updateHover()
  }

  private updateHover(): void {
    const p = this.point
    const hit = p ? this.hit(p[0], p[1]) : null
    if (!hit) {
      this.hovered = null
      this.hoverOff()
      return
    }
    const chain: Element[] = []
    for (let n: Element | null = hit; n && n !== document.documentElement; ) {
      chain.push(n)
      n = n.parentElement
    }
    const known = this.s.known()
    let i = chain.findIndex(
      (el) =>
        el.hasAttribute('data-fx') ||
        known.has(el) ||
        MEDIA.has(el.tagName) ||
        ownText(el)
    )
    if (i < 0) {
      i = 0
    }
    this.depth = Math.max(-i, Math.min(chain.length - 1 - i, this.depth))
    const el = chain[i + this.depth] ?? hit
    this.hovered = el
    // Inside the selection the outline shows what a click selects.
    const target = this.clickTarget(el)
    this.hoverOn(
      target,
      target === el ? this.hoverText(el) : `click: ${this.hoverText(target)}`
    )
  }

  /** The hover outline's label: what it is, and its effects. */
  private hoverText(el: Element): string {
    const fx = new Set(
      this.s
        .instances()
        .filter((i) => i.el === el)
        .map((i) => i.id)
    )
    return [describe(el), ...fx].join(' · ')
  }

  /** What a click on `el` (the element under the pointer) selects: `el`,
   * or, inside the selection, the layer above the selection (from the
   * outermost back to `el`). */
  private clickTarget(el: Element): Element {
    const cur = isEl(this.sel) && !this.sel.more?.length ? this.sel.el : null
    const chain = this.layerChain(el)
    const at = cur ? chain.indexOf(cur) : -1
    return at >= 0 ? (chain[(at + 1) % chain.length] ?? el) : el
  }

  private place(box: HTMLElement, el: Element | null, text?: string): void {
    if (!el?.isConnected) {
      box.hidden = true
      return
    }
    const r = el.getBoundingClientRect()
    Object.assign(box.style, {
      left: `${r.left - 2}px`,
      top: `${r.top - 2}px`,
      width: `${r.width + 4}px`,
      height: `${r.height + 4}px`
    })
    const tag = box.querySelector('.tag')
    if (text !== undefined && tag) {
      tag.textContent = text
      // Under the bar: the label goes inside the box.
      box.classList.toggle('lin', r.top - 24 < BAR)
    }
    const size = box.querySelector('.size')
    if (size) {
      // The element's own CSS size (unscaled in the fitted view).
      const he = el as HTMLElement
      const w = he.offsetWidth ?? r.width
      const hh = he.offsetHeight ?? r.height
      size.textContent = `${Math.round(w)} × ${Math.round(hh)}`
      box.classList.toggle('small', r.width < 72 || r.height < 28)
    }
    box.hidden = false
  }

  /** Outline `el` as hovered, here and on its tree row. */
  private hoverOn(el: Element | null, text?: string): void {
    this.place(this.hoverBox, el, text)
    this.markHoverRow(el)
    // Over the selection's own bounds the tags would overlap: this one
    // goes a row higher.
    const sel = isEl(this.sel) ? this.sel.el : null
    let same = false
    if (el && sel && el !== sel) {
      const a = el.getBoundingClientRect()
      const b = sel.getBoundingClientRect()
      same =
        Math.abs(a.left - b.left) < 3 &&
        Math.abs(a.top - b.top) < 3 &&
        Math.abs(a.width - b.width) < 3
      if (same) {
        this.hoverBox.classList.toggle('lin', a.top - 50 < BAR)
      }
    }
    this.hoverBox.classList.toggle('same', same)
  }

  private hoverOff(): void {
    this.hoverBox.hidden = true
    this.markHoverRow(null)
  }

  private markHoverRow(el: Element | null): void {
    const row = el ? (this.treeRows.get(el) ?? null) : null
    if (row !== this.hoverRow) {
      this.hoverRow?.classList.remove('hover')
      row?.classList.add('hover')
      this.hoverRow = row
    }
  }

  /** Faint outlines on the elements that carry config effects (not
   * the selected ones, which have frames). */
  private placeMarks(): void {
    const sel = new Set(this.selected())
    const els = [
      ...new Set(
        this.s
          .instances()
          .map((i) => i.el)
          .filter((el): el is Element => el !== null && !sel.has(el))
      )
    ]
    while (this.marks.children.length < els.length) {
      this.marks.append(h('div', { class: 'box mark' }))
    }
    while (this.marks.children.length > els.length) {
      this.marks.lastElementChild?.remove()
    }
    els.forEach((el, i) => {
      this.place(this.marks.children[i] as HTMLElement, el)
    })
  }

  // Selection and its popover.

  private select(s: Selection | null): void {
    this.s.endTry()
    const had = this.selected().length > 0
    this.sel = s
    if (s && !isEl(s) && s.focus) {
      this.openCards.add(s.focus)
    }
    this.popKey = ''
    this.freshSel = true
    this.refresh(true)
    if (isEl(s) && !s.more?.length) {
      this.flash(!had)
    }
  }

  /** A pulse on a new selection's frame; the dimming fades in only
   * when nothing was selected (else its hole just moves). */
  private flash(fadeIn: boolean): void {
    const runs: [Element, string][] = [[this.selBox, 'pulse']]
    if (fadeIn) {
      runs.push([this.spot, 'fade'])
    }
    for (const [n, cls] of runs) {
      n.classList.remove(cls)
      void n.getBoundingClientRect()
      n.classList.add(cls)
    }
  }

  /** Elements worth selecting as a layer: with an effect, a `data-fx`
   * name, or composited on their own. */
  private layerSet(): Set<Element> {
    const out = new Set<Element>()
    for (const i of this.s.instances()) {
      if (i.el) {
        out.add(i.el)
      }
    }
    for (const i of this.s.inspected()) {
      out.add(i.el)
    }
    for (const e of document.querySelectorAll('[data-fx]')) {
      out.add(e)
    }
    return out
  }

  /** `el`, then each layer above it, innermost first. */
  private layerChain(el: Element, layers = this.layerSet()): Element[] {
    const out = [el]
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p === document.body || p === document.documentElement) {
        break
      }
      if (layers.has(p)) {
        out.push(p)
      }
    }
    return out
  }

  /** Layers inside `el` whose nearest layer above is `el` (at most `n`). */
  private childLayers(el: Element, layers = this.layerSet(), n = 8): Element[] {
    const out: Element[] = []
    for (const d of layers) {
      if (d === el || !el.contains(d) || !d.isConnected) {
        continue
      }
      let p = d.parentElement
      while (p && p !== el && !layers.has(p)) {
        p = p.parentElement
      }
      if (p === el) {
        out.push(d)
      }
    }
    return out.sort(docOrder).slice(0, n)
  }

  /** Select the layer above (1) or the first inside (-1) the selection. */
  private stepLayer(d: 1 | -1): void {
    const el = isEl(this.sel) ? this.sel.el : null
    if (!el) {
      return
    }
    // In: the first layer inside, else its first media or text element.
    const next =
      d > 0
        ? this.layerChain(el)[1]
        : (this.childLayers(el)[0] ??
          el.querySelector('img, picture, video, canvas, svg') ??
          [...el.querySelectorAll('*')].find((c) => ownText(c)) ??
          null)
    if (next) {
      this.reveal(next)
    }
  }

  /** Dim the page outside the selection (D). */
  private get dimSel(): boolean {
    try {
      return localStorage.getItem(DIM_KEY) !== '0'
    } catch {
      return true
    }
  }

  private set dimSel(on: boolean) {
    try {
      localStorage.setItem(DIM_KEY, on ? '1' : '0')
    } catch {
      // Storage blocked.
    }
    this.placeSelection()
    this.say(on ? 'Dimming around the selection.' : 'Not dimming.')
  }

  /** The selected elements (none for the page). */
  private selected(): Element[] {
    return isEl(this.sel) ? [this.sel.el, ...(this.sel.more ?? [])] : []
  }

  /** Add `el` to the selection, or take it out (Shift-click). */
  private toggleSel(el: Element): void {
    const cur = this.selected()
    const next = cur.includes(el) ? cur.filter((e) => e !== el) : [...cur, el]
    const [first, ...more] = next
    this.select(first ? { el: first, more } : null)
  }

  /** Select `el` and scroll it into view when it's off screen. */
  private reveal(el: Element): void {
    this.select({ el })
    this.revealSel = true
    const r = el.getBoundingClientRect()
    if (r.bottom < 0 || r.top > window.innerHeight) {
      el.scrollIntoView({ block: 'center' })
    }
    this.markTree()
  }

  private refresh(force = false): void {
    if (!this.opened) {
      return
    }
    this.s.watch()
    if (isEl(this.sel)) {
      const live = this.selected().filter((e) => e.isConnected)
      const [first, ...more] = live
      if (live.length !== this.selected().length) {
        this.sel = first ? { el: first, more } : null
      }
    }
    this.syncToolbar()
    this.placeMarks()
    this.renderTree()
    this.renderPopover(force)
    this.placeSelection()
    for (const r of this.liveRows) {
      r.live(r.handle.params[r.key])
    }
  }

  private placeSelection(): void {
    const el = isEl(this.sel) ? this.sel.el : null
    this.place(this.selBox, el, el ? describe(el) : undefined)
    const more = isEl(this.sel) ? (this.sel.more ?? []) : []
    while (this.selMore.children.length < more.length) {
      this.selMore.append(selFrame())
    }
    while (this.selMore.children.length > more.length) {
      this.selMore.lastElementChild?.remove()
    }
    more.forEach((m, i) => {
      this.place(this.selMore.children[i] as HTMLElement, m, describe(m))
    })
    // The dimming: the viewport, less a rounded hole per selected
    // element (an even-odd path).
    const all = this.selected().filter((e) => e.isConnected)
    if (all.length && this.dimSel) {
      const vw = window.innerWidth
      const vh = window.innerHeight
      let d = `M0 0H${vw}V${vh}H0Z`
      for (const e of all) {
        const r = e.getBoundingClientRect()
        const scale = r.width / ((e as HTMLElement).offsetWidth || r.width || 1)
        d += holePath(
          r.left - 3,
          r.top - 3,
          r.width + 6,
          r.height + 6,
          px(getComputedStyle(e).borderTopLeftRadius) * scale + 3
        )
      }
      this.spot.setAttribute('viewBox', `0 0 ${vw} ${vh}`)
      this.spotPath.setAttribute('d', d)
      this.spot.style.display = ''
    } else {
      this.spot.style.display = 'none'
    }
    // Scrolled out of view: a chip at that edge leads back to it.
    if (el?.isConnected) {
      const r = el.getBoundingClientRect()
      const above = r.bottom < BAR + 8
      const below = r.top > window.innerHeight - 8
      this.offChip.hidden = !(above || below)
      if (above || below) {
        this.offChip.textContent = `${above ? '↑' : '↓'} ${describe(el, 32)}`
        this.offChip.classList.toggle('below', below)
      }
    } else {
      this.offChip.hidden = true
    }
  }

  // The tree (left).

  private buildTree(): void {
    const addPage = h(
      'button',
      {
        class: 'btn ghost icon sm',
        type: 'button',
        title: 'Add a page effect',
        'aria-label': 'Add a page effect'
      },
      icon('plus', 14)
    )
    addPage.addEventListener('click', () => {
      this.autoAdd = true
      this.select({ page: true })
      if (!this.showInsp) {
        this.setPanels({ insp: true })
      }
    })
    this.treeFilter.addEventListener('input', () => this.renderTree())
    this.treeList.addEventListener('pointerleave', () => {
      if (this.pal.hidden) {
        this.hoverOff()
      }
    })
    this.tree.append(
      h(
        'div',
        { class: 'thead' },
        h('span', { class: 'ttitle', text: 'Layers' }),
        h('span', { class: 'spacer' }),
        addPage
      ),
      h('div', { class: 'tsearch' }, icon('search', 14), this.treeFilter),
      this.treeList
    )
  }

  private renderTree(): void {
    if (!this.showTree) {
      return
    }
    // Effect ids and kinds (for glyphs) per element, and the page's.
    const fxOf = new Map<Element, string[]>()
    const typesOf = new Map<Element, string[]>()
    const pageTypes: string[] = []
    for (const i of this.s.instances()) {
      if (!i.el) {
        pageTypes.push(i.effect)
        continue
      }
      const l = fxOf.get(i.el) ?? []
      if (!l.includes(i.id)) {
        l.push(i.id)
        typesOf.set(i.el, [...(typesOf.get(i.el) ?? []), i.effect])
      }
      fxOf.set(i.el, l)
    }
    const keep = (el: Element): boolean =>
      el.isConnected && !this.host.contains(el)
    const withFx = [...fxOf.keys()].filter(keep).sort(docOrder)
    const others = this.s
      .inspected()
      .map((i) => i.el)
      .filter((el) => !fxOf.has(el) && keep(el))
      .sort(docOrder)
    const words = this.treeFilter.value
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
    const textOf = (el: Element): string =>
      [describe(el, 80), ...(fxOf.get(el) ?? []), ...(typesOf.get(el) ?? [])]
        .join(' ')
        .toLowerCase()
    const match = (el: Element): boolean =>
      words.every((w) => textOf(el).includes(w))
    const showRest = this.showOthers || words.length > 0
    // Layers nest by containment: effects, then (shown) the other
    // composited layers, dimmed, in one tree.
    const nodes = [...withFx, ...(showRest ? others : [])].sort(docOrder)
    const parent = new Map<Element, Element | null>()
    const stack: Element[] = []
    for (const el of nodes) {
      while (stack.length && !stack[stack.length - 1]?.contains(el)) {
        stack.pop()
      }
      parent.set(el, stack[stack.length - 1] ?? null)
      stack.push(el)
    }
    const ancestors = (el: Element): Element[] => {
      const out: Element[] = []
      for (let p = parent.get(el); p; p = parent.get(p)) {
        out.push(p)
      }
      return out
    }
    // A selection made on the page opens the layers around it.
    if (this.revealSel && isEl(this.sel)) {
      const sel = this.sel.el
      for (const c of [...this.collapsed]) {
        if (c !== sel && c.contains(sel)) {
          this.collapsed.delete(c)
        }
      }
    }
    // Filtered: the matches and the layers around them.
    const shown = new Set<Element>()
    for (const el of nodes) {
      if (!words.length || match(el)) {
        shown.add(el)
        for (const a of ancestors(el)) {
          shown.add(a)
        }
      }
    }
    const kids = new Map<Element | null, Element[]>()
    for (const el of nodes) {
      if (shown.has(el)) {
        const p = parent.get(el) ?? null
        kids.set(p, [...(kids.get(p) ?? []), el])
      }
    }
    /** Effects on the layers inside `el` (shown when it's collapsed). */
    const nestedFx = (el: Element): number =>
      (kids.get(el) ?? []).reduce(
        (n, k) => n + (fxOf.get(k)?.length ?? 0) + nestedFx(k),
        0
      )
    const restCount = others.filter(match).length
    const order: [Element, number][] = []
    const walk = (p: Element | null, depth: number): void => {
      for (const el of kids.get(p) ?? []) {
        order.push([el, depth])
        if (!this.collapsed.has(el) || words.length) {
          walk(el, depth + 1)
        }
      }
    }
    walk(null, 0)
    const key = JSON.stringify([
      words,
      showRest,
      pageTypes,
      order.map(([el, d]) => [
        idOf(el),
        d,
        describe(el),
        typesOf.get(el),
        kids.has(el),
        this.collapsed.has(el)
      ]),
      restCount
    ])
    if (key !== this.treeKey) {
      this.treeKey = key
      this.treeRows = new Map()
      const out: HTMLElement[] = []
      const page = this.treeRow({
        label: 'Page',
        hint: '',
        title: 'Effects over the whole page',
        types: pageTypes,
        icon: 'layers',
        run: () => this.select({ page: true })
      })
      page.classList.add('page')
      this.treeRows.set('page', page)
      out.push(page)
      const row = (el: Element, depth: number): HTMLElement => {
        const k = kindOf(el)
        const open = !this.collapsed.has(el) || words.length > 0
        const hasKids = kids.has(el)
        const hidden = hasKids && !open ? nestedFx(el) : 0
        const r = this.treeRow({
          label: kindName(k),
          hint: hintOf(el, 60),
          title: [describe(el, 120), labelOf(el, 200), ...(fxOf.get(el) ?? [])]
            .filter(Boolean)
            .join(' · '),
          types: typesOf.get(el) ?? [],
          icon: KIND_ICON[k],
          el,
          depth,
          twisty: hasKids
            ? {
                open,
                hidden,
                toggle: () => {
                  if (this.collapsed.has(el)) {
                    this.collapsed.delete(el)
                  } else {
                    this.collapsed.add(el)
                  }
                  this.renderTree()
                }
              }
            : undefined,
          run: (e) => {
            if (e.shiftKey || e.metaKey) {
              this.toggleSel(el)
              this.revealSel = true
            } else {
              this.reveal(el)
            }
          }
        })
        if (!fxOf.has(el)) {
          r.classList.add('dim')
        }
        this.treeRows.set(el, r)
        return r
      }
      out.push(...order.map(([el, d]) => row(el, d)))
      if (!order.length) {
        out.push(
          h('p', {
            class: 'tempty',
            text: words.length
              ? 'No effects match.'
              : 'No effects on elements yet. Click one on the page to add one.'
          })
        )
      }
      if (restCount && !words.length) {
        const head = h(
          'button',
          {
            class: 'tgroup',
            type: 'button',
            'aria-pressed': String(showRest),
            title:
              'Also list the elements the compositor draws as their own layer (opacity, transforms, filters) with no effects, dimmed, where they sit in the tree'
          },
          icon(showRest ? 'eye' : 'layers', 12),
          h('span', {
            text: showRest ? 'Hide other layers' : 'Show other layers'
          }),
          h('span', { class: 'muted', text: String(restCount) })
        )
        head.addEventListener('click', () => {
          this.showOthers = !this.showOthers
          this.renderTree()
        })
        out.push(head)
      }
      this.treeList.replaceChildren(...out)
    }
    this.markTree()
  }

  private treeRow(o: {
    label: string
    hint: string
    title: string
    /** Effect kinds, for glyphs. */
    types: readonly string[]
    icon: IconName
    el?: Element
    /** Nesting level (0: top). */
    depth?: number
    /** A layer with layers inside: open or not, and the effects its
     * closed rows hide. */
    twisty?: { open: boolean; hidden: number; toggle(): void }
    run(e: MouseEvent): void
  }): HTMLElement {
    const tw = h('span', { class: 'tw' })
    if (o.twisty) {
      const t = o.twisty
      tw.append(icon('chevronRight', 12))
      tw.title = t.open ? 'Collapse' : 'Expand'
      tw.addEventListener('click', (e) => {
        e.stopPropagation()
        t.toggle()
      })
    }
    const row = h(
      'div',
      {
        class: 'trow',
        role: 'treeitem',
        title: o.title,
        'aria-selected': 'false',
        'aria-level': (o.depth ?? 0) + 1,
        'aria-expanded': o.twisty ? String(o.twisty.open) : undefined,
        style: o.depth ? `--d: ${o.depth}` : undefined
      },
      o.el ? tw : null,
      icon(o.icon, 14),
      h('span', { class: 'tk', text: o.label }),
      o.hint ? h('span', { class: 'tl', text: o.hint }) : null,
      h(
        'span',
        { class: 'tc' },
        ...o.types.slice(0, 3).map((t) => {
          const d = this.s.mods?.registry.getEffect(t)
          return effectGlyph(t, d?.label ?? t, 16, d?.glyph)
        }),
        o.types.length > 3
          ? h('span', { class: 'badge fx', text: `+${o.types.length - 3}` })
          : null,
        o.twisty && !o.twisty.open && o.twisty.hidden > 0
          ? h('span', {
              class: 'badge nest',
              text: `${o.twisty.hidden} inside`,
              title: `${o.twisty.hidden} effect${o.twisty.hidden === 1 ? '' : 's'} on layers inside`
            })
          : null
      )
    )
    row.addEventListener('click', (e) => o.run(e))
    const el = o.el
    if (el) {
      row.addEventListener('pointerenter', () => {
        if (!this.preview) {
          this.hoverOn(el, describe(el))
        }
      })
    }
    return row
  }

  /** The selection's row, scrolled into view after a selection. */
  private markTree(): void {
    const selKey: Element | 'page' | null = isEl(this.sel)
      ? this.sel.el
      : this.sel
        ? 'page'
        : null
    const sel = new Set<Element | 'page'>(this.selected())
    if (selKey === 'page') {
      sel.add('page')
    }
    for (const [k, row] of this.treeRows) {
      row.setAttribute('aria-selected', String(sel.has(k)))
    }
    if (this.revealSel && selKey) {
      this.revealSel = false
      this.treeRows.get(selKey)?.scrollIntoView({ block: 'nearest' })
    }
  }

  // The inspector (right).

  private renderPopover(force: boolean): void {
    if (!this.showInsp) {
      return
    }
    // Hovering an effect in the add list changes the instances: keep the
    // list where it is until the trial ends.
    if (this.s.trying && !force) {
      return
    }
    const sel = this.sel
    if (!sel) {
      this.liveRows = []
      if (this.popKey !== 'none') {
        this.popKey = 'none'
        this.pop.replaceChildren(
          h(
            'div',
            { class: 'pnone' },
            icon('pointer', 20),
            h('p', { text: 'Nothing selected.' }),
            h('p', {
              class: 'muted small',
              text: 'Click an element on the page, or pick one or the Page in the tree. Hold Space to use the page.'
            })
          )
        )
      }
      return
    }
    const live = this.s.live()
    const els = this.selected()
    const el = els[0] ?? null
    const multi = els.length > 1
    const all = this.s.instances()
    const insts = all.filter((i) =>
      el ? i.el !== null && els.includes(i.el) : i.el === null
    )
    const info =
      el && !multi ? this.s.inspected().find((i) => i.el === el) : undefined
    const key = JSON.stringify([
      el ? els.map((e) => [idOf(e), labelOf(e)]) : sel,
      el && !multi
        ? [...this.layerChain(el), ...this.childLayers(el)].map(idOf)
        : null,
      all.map((i) => i.id),
      info?.kinds,
      insts.map((i) => [i.cfg, i.handle.enabled]),
      live?.version,
      this.s.mods !== null,
      live !== null,
      this.s.clipboard()?.effects.map((e) => e.from)
    ])
    const focused = this.pop.contains(
      (this.host.shadowRoot?.activeElement as Node | null) ?? null
    )
    if (!force && (key === this.popKey || focused)) {
      return
    }
    if (force && focused && key === this.popKey) {
      return
    }
    // Remember which cards are open before rebuilding.
    for (const d of this.pop.querySelectorAll<HTMLDetailsElement>(
      'details.sec'
    )) {
      const id = d.dataset.id
      if (id) {
        if (d.open) {
          this.openCards.add(id)
        } else {
          this.openCards.delete(id)
        }
      }
    }
    this.popKey = key
    this.liveRows = []
    const close = h(
      'button',
      {
        class: 'btn ghost icon',
        type: 'button',
        title: 'Deselect (Esc)',
        'aria-label': 'Deselect'
      },
      icon('x')
    )
    close.addEventListener('click', () => this.select(null))
    // With several selected: the effects on every one of them.
    const ids = [...new Set(insts.map((i) => i.id))].filter(
      (id) =>
        !multi || els.every((e) => insts.some((i) => i.id === id && i.el === e))
    )
    const count = ids.length
    const parts: HTMLElement[] = [
      h(
        'div',
        { class: 'phead' },
        h(
          'div',
          { class: 'ptitle' },
          h('h3', {
            text: multi
              ? `${els.length} elements`
              : el
                ? describe(el, 40)
                : 'Page'
          }),
          h('p', {
            class: 'muted small',
            text: multi
              ? `${count} effect${count === 1 ? '' : 's'} on all of them · Shift-click to add or remove`
              : `${count} ${el ? '' : 'page '}effect${count === 1 ? '' : 's'}`
          })
        ),
        close
      )
    ]
    if (el && !multi) {
      const stack = this.layerStack(el, all)
      if (stack) {
        parts.push(stack)
      }
    }
    if (multi) {
      parts.push(
        h(
          'div',
          { class: 'psec' },
          h(
            'div',
            { class: 'selchips' },
            ...els.map((e) => {
              const x = h(
                'button',
                {
                  class: 'btn ghost icon xs',
                  type: 'button',
                  title: 'Remove from the selection',
                  'aria-label': 'Remove from the selection'
                },
                icon('x', 12)
              )
              x.addEventListener('click', (ev) => {
                ev.stopPropagation()
                this.toggleSel(e)
              })
              const chip = h(
                'span',
                { class: 'selchip', title: labelOf(e, 200) },
                h('span', { text: describe(e, 24) }),
                x
              )
              chip.addEventListener('click', () => this.reveal(e))
              return chip
            })
          )
        )
      )
    } else if (el) {
      const chips = [
        ...(info?.kinds ?? []).map((k) =>
          k === 'opacity' && info?.alpha !== undefined
            ? `opacity ${Number(info.alpha.toFixed(2))}`
            : k
        ),
        ...(info?.materials ?? [])
      ]
      parts.push(
        h(
          'div',
          { class: 'psec' },
          this.matchRow(el),
          h(
            'div',
            { class: 'field' },
            h(
              'div',
              { class: 'fl' },
              h('span', { class: 'flt', text: 'Composited' })
            ),
            h(
              'div',
              { class: 'fc wrap' },
              ...(chips.length
                ? chips.map((c) => h('span', { class: 'badge', text: c }))
                : [h('span', { class: 'muted', text: 'In its parent' })])
            )
          )
        )
      )
    }
    const body: HTMLElement[] = []
    let foot: HTMLElement | null = null
    if (!this.s.mods) {
      body.push(h('p', { class: 'empty', text: 'Loading…' }))
    } else if (!live) {
      const start = h('button', {
        class: 'btn primary',
        type: 'button',
        text: 'Start a config'
      })
      start.addEventListener('click', () => this.s.startConfig())
      body.push(
        h('p', { class: 'empty', text: 'No config on this page.' }),
        start
      )
    } else {
      if (ids.length === 0) {
        body.push(
          h('p', {
            class: 'empty',
            text: multi
              ? 'No effect is on all of them.'
              : el
                ? 'No effects on this element.'
                : 'No page effects: they draw over the whole page.'
          })
        )
      }
      const first = ids[0]
      if (this.freshSel && first && !ids.some((x) => this.openCards.has(x))) {
        this.openCards.add(first)
      }
      this.freshSel = false
      for (const id of ids) {
        const i = insts.find((x) => x.id === id)
        if (!i) {
          continue
        }
        const copies = all.filter((x) => x.id === id).length
        body.push(
          effectCard(this.s, i, {
            copies,
            open: this.openCards.has(id),
            liveRows: this.liveRows,
            rebuild: () => this.refresh(true),
            narrowTo: !multi && el && copies > 1 ? el : undefined
          })
        )
      }
      const clip = clipRow(
        this.s,
        ids,
        el ? describe(el, 40) : 'page',
        el ? els : null,
        (added) => {
          for (const id of added) {
            this.openCards.add(id)
          }
          this.refresh(true)
        }
      )
      body.push(clip)
      foot = addList(
        this.s,
        el ? 'element' : 'page',
        els,
        (id) => {
          this.openCards.add(id)
          this.refresh(true)
        },
        this.autoAdd
      )
      this.autoAdd = false
    }
    parts.push(h('div', { class: 'psec fx' }, ...body))
    if (foot) {
      parts.push(h('div', { class: 'pfoot2' }, foot))
    }
    this.pop.replaceChildren(...parts)
  }

  /** How effects added here find the element: its name, a name the
   * editor will write into its JSX, content keys, or (fragile)
   * positions. */
  /** The layers around `el`: those above it (outermost first), `el`,
   * and those inside it, each with its effects; a click selects one. */
  private layerStack(
    el: Element,
    all: readonly { id: string; effect: string; el: Element | null }[]
  ): HTMLElement | null {
    const layers = this.layerSet()
    const above = this.layerChain(el, layers).slice(1).reverse()
    const inside = this.childLayers(el, layers)
    if (!above.length && !inside.length) {
      return null
    }
    const typesOf = (e: Element): string[] => {
      const seen = new Set<string>()
      const out: string[] = []
      for (const i of all) {
        if (i.el === e && !seen.has(i.id)) {
          seen.add(i.id)
          out.push(i.effect)
        }
      }
      return out
    }
    const row = (e: Element, depth: number): HTMLElement => {
      const k = kindOf(e)
      const r = this.treeRow({
        label: kindName(k),
        hint: hintOf(e, 40),
        title: describe(e, 120),
        types: typesOf(e),
        icon: KIND_ICON[k],
        el: e,
        run: () => {
          if (e !== el) {
            this.reveal(e)
          }
        }
      })
      r.style.paddingLeft = `${8 + depth * 14}px`
      r.setAttribute('aria-selected', String(e === el))
      if (!typesOf(e).length && e !== el) {
        r.classList.add('dim')
      }
      return r
    }
    const list = h('div', { class: 'stack' })
    above.forEach((e, i) => {
      list.append(row(e, i))
    })
    list.append(row(el, above.length))
    for (const e of inside) {
      list.append(row(e, above.length + 1))
    }
    list.addEventListener('pointerleave', () => this.hoverOff())
    return h(
      'div',
      { class: 'psec' },
      h(
        'div',
        { class: 'subhead' },
        h('span', { text: 'Layers here' }),
        h('span', {
          class: 'muted',
          text: '⇧↵ up · ↵ in · click again: up'
        })
      ),
      list
    )
  }

  private matchRow(el: Element): HTMLElement {
    const row = (...ctl: (Node | string | null)[]): HTMLElement =>
      h(
        'div',
        { class: 'field' },
        h('div', { class: 'fl' }, h('span', { class: 'flt', text: 'Match' })),
        h('div', { class: 'fc wrap' }, ...ctl)
      )
    const badge = (cls: string, text: string, title: string): HTMLElement =>
      h('span', { class: `badge ${cls}`, text, title })
    const m = this.s.matchFor(el)
    const kind = this.s.matchKind(el)
    if ('fx' in m) {
      return row(
        h('code', { class: 'code', text: `[data-fx="${m.fx}"]` }),
        badge('ok', 'Named', 'Matched by its data-fx name')
      )
    }
    if (kind === 'source') {
      const src = el.getAttribute('data-gpu-src') ?? ''
      return row(
        h('span', { class: 'muted', text: 'Named in source on first effect' }),
        badge(
          'ok',
          src.replace(/^.*\//, ''),
          `Adding an effect writes a data-fx name into ${src}`
        )
      )
    }
    if (kind === 'content') {
      return row(
        h('code', { class: 'code', text: m.selector }),
        badge(
          'ok',
          'By content',
          el.hasAttribute('data-gpu-src')
            ? 'A list item (its line of JSX makes several elements): matched by what is unique in it'
            : 'Matched by what is unique in it (its image, link or label)'
        )
      )
    }
    const attr = `data-fx="${suggestName(el)}"`
    const copy = h(
      'button',
      {
        class: 'btn ghost icon xs',
        type: 'button',
        title: `Copy ${attr} to paste into the markup`,
        'aria-label': 'Copy a data-fx attribute'
      },
      icon('copy', 12)
    )
    copy.addEventListener('click', () => {
      void navigator.clipboard
        ?.writeText(attr)
        .then(() => this.say(`Copied ${attr}`))
    })
    return row(
      h('code', { class: 'code', text: m.selector }),
      badge(
        'warn',
        'Fragile',
        'Matched by its position: breaks when the markup changes. Copy a data-fx attribute into the markup.'
      ),
      copy
    )
  }

  // Palette.

  private openPalette(): void {
    this.menu.hidden = true
    this.pal.hidden = false
    this.palInput.value = ''
    this.palIndex = 0
    this.renderPalette()
    this.palInput.focus()
  }

  private closePalette(): void {
    this.pal.hidden = true
    if (this.sel === null) {
      this.hoverOff()
    }
  }

  private items(): PalItem[] {
    const out: PalItem[] = []
    const insts = this.s.instances()
    for (const i of insts) {
      if (i.el === null) {
        out.push({
          group: 'page',
          label: i.id,
          chips: [i.effect, i.handle.enabled ? 'on' : 'off'],
          glyph: i.effect,
          run: () => this.select({ page: true, focus: i.id })
        })
      }
    }
    const rows = new Map<Element, string[]>()
    for (const i of insts) {
      if (i.el) {
        rows.set(i.el, [...(rows.get(i.el) ?? []), i.id])
      }
    }
    for (const i of this.s.inspected()) {
      rows.set(i.el, [...(rows.get(i.el) ?? []), ...i.kinds])
    }
    for (const [el, chips] of rows) {
      out.push({
        group: 'element',
        label: describe(el, 60),
        chips,
        el,
        run: () => this.reveal(el)
      })
    }
    if (this.s.live()) {
      for (const d of this.s.effectDefs('page')) {
        out.push({
          group: 'add',
          label: d.label,
          glyph: d.id,
          run: () => {
            const id = this.s.add(d, null)
            if (id) {
              this.select({ page: true, focus: id })
            }
          }
        })
      }
    } else if (this.s.mods) {
      out.push({
        group: 'action',
        label: 'Start a config',
        run: () => this.s.startConfig()
      })
    }
    const act = (label: string, run: () => void): void => {
      out.push({ group: 'action', label, run })
    }
    act('Save', () => void this.s.save())
    if (this.s.store.supported) {
      act('Save as…', () => void this.s.saveAs())
    }
    act(
      this.s.store.supported ? 'Open…' : 'Upload…',
      () => void this.s.openFile()
    )
    if (this.sel && this.s.live()) {
      const ids = this.selIds()
      if (ids.length) {
        act(`Copy effects (${ids.length})`, () => this.clipKey('c'))
      }
      const n = this.s.pastable(
        this.selected().length ? 'element' : 'page'
      ).length
      if (n) {
        act(`Paste effects (${n})`, () => this.clipKey('v'))
      }
    }
    act('Undo', () => this.s.undo())
    act('Redo', () => this.s.redo())
    act(this.preview ? 'Select mode' : 'Preview mode', () =>
      this.setPreview(!this.preview)
    )
    act('Close the editor', () => this.close())
    return out
  }

  private renderPalette(): void {
    const words = this.palInput.value.toLowerCase().split(/\s+/).filter(Boolean)
    this.palItems = this.items().filter((it) => {
      const text =
        `${it.group} ${it.label} ${(it.chips ?? []).join(' ')}`.toLowerCase()
      return words.every((w) => text.includes(w))
    })
    this.palIndex = Math.min(
      this.palIndex,
      Math.max(0, this.palItems.length - 1)
    )
    const heads: Record<string, string> = {
      page: 'Page effects',
      element: 'Elements',
      add: 'Add to the page',
      action: 'Actions'
    }
    const icons: Record<string, Parameters<typeof icon>[0]> = {
      page: 'layers',
      element: 'pointer',
      add: 'plus',
      action: 'chevronRight'
    }
    const rows: HTMLElement[] = []
    let group = ''
    this.palItems.forEach((it, n) => {
      if (it.group !== group) {
        group = it.group
        rows.push(
          h('li', {
            class: 'ghead',
            role: 'presentation',
            text: heads[group] ?? group
          })
        )
      }
      const li = h(
        'li',
        {
          role: 'option',
          'data-n': n,
          'aria-selected': n === this.palIndex
        },
        it.glyph
          ? effectGlyph(
              it.glyph,
              it.label,
              18,
              this.s.mods?.registry.getEffect(it.glyph)?.glyph
            )
          : icon(icons[it.group] ?? 'chevronRight', 14),
        h('span', { class: 'lbl', text: it.label }),
        h(
          'span',
          { class: 'chips' },
          ...(it.chips ?? []).map((c) => h('span', { class: 'badge', text: c }))
        )
      )
      li.addEventListener('click', () => this.runItem(n))
      li.addEventListener('mousemove', () => {
        if (this.palIndex !== n) {
          this.palIndex = n
          this.markPalette()
        }
      })
      rows.push(li)
    })
    if (!rows.length) {
      rows.push(h('li', { class: 'none', text: 'Nothing matches.' }))
    }
    this.palList.replaceChildren(...rows)
    this.markPalette()
  }

  private markPalette(): void {
    for (const li of this.palList.querySelectorAll('li[role="option"]')) {
      const on = Number(li.getAttribute('data-n')) === this.palIndex
      li.setAttribute('aria-selected', String(on))
      if (on) {
        li.scrollIntoView({ block: 'nearest' })
      }
    }
    const el = this.palItems[this.palIndex]?.el ?? null
    if (el) {
      this.hoverOn(el, describe(el))
    } else {
      this.hoverOff()
    }
  }

  private paletteKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault()
      this.closePalette()
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const n = this.palItems.length
      if (n) {
        this.palIndex =
          (this.palIndex + (e.key === 'ArrowDown' ? 1 : -1) + n) % n
        this.markPalette()
      }
    } else if (e.key === 'Enter') {
      e.preventDefault()
      this.runItem(this.palIndex)
    }
  }

  private runItem(n: number): void {
    const it = this.palItems[n]
    this.closePalette()
    it?.run()
  }
}
