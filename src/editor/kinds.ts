// What an element is, for people (docs/EDITOR.md, E9): the tree, the
// outlines and the inspector say "Image · gravitics.jpg" or "Text ·
// Audio stimulation…" rather than its tag and classes.

/** What these read of an element (a DOM Element in the editor). */
export interface KindNode {
  readonly tagName: string
  readonly textContent: string | null
  getAttribute(name: string): string | null
  querySelector(sel: string): KindNode | null
}

export type Kind =
  | 'image'
  | 'video'
  | 'canvas'
  | 'vector'
  | 'heading'
  | 'text'
  | 'link'
  | 'button'
  | 'group'

const NAMES: Record<Kind, string> = {
  image: 'Image',
  video: 'Video',
  canvas: 'Canvas',
  vector: 'Vector',
  heading: 'Heading',
  text: 'Text',
  link: 'Link',
  button: 'Button',
  group: 'Group'
}

const TEXT = new Set([
  'P',
  'SPAN',
  'LI',
  'BLOCKQUOTE',
  'FIGCAPTION',
  'LABEL',
  'EM',
  'STRONG',
  'SMALL',
  'TIME',
  'DD',
  'DT',
  'TD',
  'TH',
  'CODE',
  'PRE'
])

export function kindOf(el: KindNode): Kind {
  const t = el.tagName.toUpperCase()
  if (t === 'IMG' || t === 'PICTURE') {
    return 'image'
  }
  if (t === 'VIDEO') {
    return 'video'
  }
  if (t === 'CANVAS') {
    return 'canvas'
  }
  if (t === 'SVG') {
    return 'vector'
  }
  if (/^H[1-6]$/.test(t)) {
    return 'heading'
  }
  if (t === 'A') {
    return 'link'
  }
  if (t === 'BUTTON') {
    return 'button'
  }
  // A list item or span holding media or blocks is a group, not text.
  if (
    TEXT.has(t) &&
    !el.querySelector(
      'img, picture, video, canvas, svg, div, section, article, ul, ol, figure'
    )
  ) {
    return 'text'
  }
  return 'group'
}

/** The last path segment of a URL, without its query or extension. */
export function fileName(url: string | null): string {
  if (!url) {
    return ''
  }
  const path = url.split(/[?#]/)[0] ?? ''
  const last = decodeURIComponent(path.split('/').filter(Boolean).pop() ?? '')
  return last.replace(/\.[a-z0-9]{2,5}$/i, '')
}

const clip = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

const mediaName = (el: KindNode): string =>
  el.getAttribute('alt')?.trim() ||
  fileName(el.getAttribute('src') ?? el.getAttribute('poster'))

/** A few words telling `el` apart from others of its kind. */
export function hintOf(el: KindNode, max = 36): string {
  const k = kindOf(el)
  const fx = el.getAttribute('data-fx')
  if (k === 'image' || k === 'video') {
    const img =
      el.tagName.toUpperCase() === 'PICTURE' ? el.querySelector('img') : el
    return clip((img && mediaName(img)) || fx || '', max)
  }
  if (k === 'group' || k === 'canvas' || k === 'vector') {
    const head = el.querySelector('h1, h2, h3, h4, h5, h6')?.textContent
    const media = el.querySelector('img, video')
    return clip(
      fx ||
        el.getAttribute('aria-label') ||
        head ||
        (media && mediaName(media)) ||
        el.textContent ||
        '',
      max
    )
  }
  return clip(el.textContent || el.getAttribute('aria-label') || fx || '', max)
}

/** "Image · gravitics", or "Image". */
export function describe(el: KindNode, max = 36): string {
  const h = hintOf(el, max)
  const name = NAMES[kindOf(el)]
  return h ? `${name} · ${h}` : name
}

export const kindName = (k: Kind): string => NAMES[k]
