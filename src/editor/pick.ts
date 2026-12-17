// Editor helpers (docs/EDITOR.md, E2) that need no live DOM: a short
// selector matching one element, a name to suggest for `data-fx`, and a
// label for lists and outlines.

/** What these helpers read of an element. */
export interface PickNode {
  readonly tagName: string
  readonly id: string
  readonly classList: Iterable<string>
  readonly parentElement: PickNode | null
  readonly children: ArrayLike<PickNode>
  getAttribute(name: string): string | null
}

const IDENT = /^-?[A-Za-z_][\w-]*$/
/** Classes that look generated (CSS modules, styled-components, hashes)
 * don't survive a rebuild. */
const GENERATED = /^(css|sc|jsx|svelte|emotion)-|__|[A-Za-z]*\d{3,}|^_/

const stableClasses = (n: PickNode): string[] =>
  [...n.classList].filter((c) => IDENT.test(c) && !GENERATED.test(c))

const nth = (n: PickNode): string => {
  const p = n.parentElement
  if (p) {
    const same = Array.from(p.children).filter((c) => c.tagName === n.tagName)
    if (same.length > 1) {
      return `:nth-of-type(${same.indexOf(n) + 1})`
    }
  }
  return ''
}

const segment = (n: PickNode, withNth = true): string =>
  n.tagName.toLowerCase() +
  stableClasses(n)
    .slice(0, 2)
    .map((c) => `.${c}`)
    .join('') +
  (withNth ? nth(n) : '')

const fxAttr = (n: PickNode): string | null => {
  const fx = n.getAttribute('data-fx')
  return fx && !/["\\]/.test(fx) ? `[data-fx="${fx}"]` : null
}

/**
 * A selector matching `el` alone (`count(sel)` tells how many elements
 * one matches), walking up until it is unique: an id or `data-fx`
 * ancestor anchors it, else it grows toward `body`. A `data-fx` name
 * that several elements share is pinned by tag and position.
 */
export function selectorFor(
  el: PickNode,
  count: (sel: string) => number
): string {
  const parts: string[] = []
  for (let n: PickNode | null = el; n; n = n.parentElement) {
    const tag = n.tagName.toLowerCase()
    const fx = fxAttr(n)
    if (n.id && IDENT.test(n.id)) {
      parts.unshift(`#${n.id}`)
    } else if (fx) {
      parts.unshift(count(fx) === 1 ? fx : `${tag}${fx}${nth(n)}`)
    } else if (tag === 'html') {
      break
    } else {
      parts.unshift(tag === 'body' ? 'body' : segment(n))
    }
    const sel = parts.join(' > ')
    if (tag === 'body' || count(sel) === 1) {
      return sel
    }
  }
  return parts.join(' > ')
}

// Content keys (E9): attributes that tell list items apart and survive
// markup changes, unlike positions: a media `src`, a link's `href`, an
// image's `alt`, an `aria-label`, a `data-fx` name or id.

const SAFE = /^[^"\\\n]{1,200}$/

/** `el`'s own keys, most telling first. */
function ownKeys(n: PickNode): string[] {
  const tag = n.tagName.toLowerCase()
  const out: string[] = []
  const attr = (name: string, prefix = tag): void => {
    const v = n.getAttribute(name)
    if (v && SAFE.test(v)) {
      out.push(`${prefix}[${name}="${v}"]`)
    }
  }
  if (n.id && IDENT.test(n.id)) {
    out.push(`#${n.id}`)
  }
  const fx = fxAttr(n)
  if (fx) {
    out.push(fx)
  }
  if (/^(img|video|source|iframe|audio|embed)$/.test(tag)) {
    attr('src')
  }
  if (tag === 'video') {
    attr('poster')
  }
  if (tag === 'a') {
    attr('href')
  }
  if (tag === 'img') {
    attr('alt')
  }
  attr('aria-label')
  return out
}

/** Keys of `el`'s descendants (breadth first, at most `max` nodes). */
function descendantKeys(n: PickNode, max = 40): string[] {
  const out: string[] = []
  const queue = Array.from(n.children)
  for (let i = 0; i < queue.length && i < max; i++) {
    const d = queue[i] as PickNode
    out.push(...ownKeys(d).filter((k) => !k.startsWith('[data-fx')))
    queue.push(...Array.from(d.children))
  }
  return out
}

/**
 * A selector for `el` alone built from content keys rather than
 * positions: its own key, a key of something inside it
 * (`section:has(img[src="…"])`), or the path below an ancestor with
 * one. Null when none is unique (then selectorFor's positions).
 */
export function keyedSelector(
  el: PickNode,
  count: (sel: string) => number
): string | null {
  for (const k of ownKeys(el)) {
    if (count(k) === 1) {
      return k
    }
  }
  const self = segment(el, false)
  for (const k of descendantKeys(el)) {
    const s = `${self}:has(${k})`
    if (count(s) === 1) {
      return s
    }
  }
  const path = [self]
  let depth = 0
  for (let a = el.parentElement; a && depth < 6; a = a.parentElement) {
    const tag = a.tagName.toLowerCase()
    if (tag === 'body' || tag === 'html') {
      break
    }
    const seg = segment(a, false)
    const keys = [
      ...ownKeys(a),
      ...descendantKeys(a, 20).map((k) => `${seg}:has(${k})`)
    ]
    for (const k of keys) {
      const s = `${k} > ${path.join(' > ')}`
      if (count(s) === 1) {
        return s
      }
    }
    path.unshift(seg)
    depth++
  }
  return null
}

/**
 * A selector for the elements like `el`: its `data-fx` name when others
 * share it, else its path of tags and classes (no positions) from the
 * nearest id or `data-fx` ancestor. Null when only `el` matches.
 */
export function similarSelector(
  el: PickNode,
  count: (sel: string) => number
): string | null {
  const own = fxAttr(el)
  if (own) {
    return count(own) > 1 ? own : null
  }
  const parts: string[] = []
  for (let n: PickNode | null = el; n; n = n.parentElement) {
    const tag = n.tagName.toLowerCase()
    const fx = fxAttr(n)
    if (n !== el && n.id && IDENT.test(n.id)) {
      parts.unshift(`#${n.id}`)
      break
    }
    if (fx) {
      parts.unshift(fx)
      break
    }
    if (tag === 'html' || tag === 'body') {
      break
    }
    parts.unshift(segment(n, false))
  }
  const sel = parts.join(' > ')
  return parts.length && count(sel) > 1 ? sel : null
}

const slug = (s: string): string =>
  s
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

/** A `data-fx` name from words: the first few, slugged (`image-gravitics`). */
export function slugName(words: string): string {
  return (
    slug(words.split(/\s+/).slice(0, 4).join(' '))
      .slice(0, 32)
      .replace(/-+$/, '') || 'element'
  )
}

/** A `data-fx` name for `el` from its id, first stable class or tag. */
export function suggestName(el: PickNode): string {
  const own = el.getAttribute('data-fx')
  if (own) {
    return own
  }
  const base =
    (el.id && slug(el.id)) ||
    slug(stableClasses(el)[0] ?? '') ||
    el.tagName.toLowerCase()
  return base || 'element'
}

/** `tag#id.class.class` or `tag[data-fx=name]`, at most `max` chars. */
export function labelOf(el: PickNode, max = 48): string {
  const tag = el.tagName.toLowerCase()
  const fx = el.getAttribute('data-fx')
  const s = fx
    ? `${tag}[data-fx=${fx}]`
    : tag +
      (el.id ? `#${el.id}` : '') +
      [...el.classList]
        .slice(0, 2)
        .map((c) => `.${c}`)
        .join('')
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}
