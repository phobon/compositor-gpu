// Edit tab helpers (src/editor/pick.ts): selectors that match one
// element, data-fx name suggestions, labels.
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  keyedSelector,
  labelOf,
  type PickNode,
  selectorFor,
  similarSelector,
  suggestName
} from '../../src/editor/pick'

class N implements PickNode {
  parentElement: N | null = null
  readonly children: N[] = []
  constructor(
    readonly tagName: string,
    readonly id = '',
    readonly classList: string[] = [],
    readonly attrs: Record<string, string> = {}
  ) {}
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null
  }
  add(...kids: N[]): this {
    for (const k of kids) {
      k.parentElement = this
      this.children.push(k)
    }
    return this
  }
}

/** Every node under `root`, for a selector counter that understands the
 * selectors selectorFor writes (only by structure: each segment is
 * matched against the node at that depth from the end). */
function counter(root: N): (sel: string) => number {
  const all: N[] = []
  const walk = (n: N): void => {
    all.push(n)
    n.children.forEach(walk)
  }
  walk(root)
  const matches = (n: N, seg: string): boolean => {
    if (seg.startsWith('#')) {
      return n.id === seg.slice(1)
    }
    const fx = /^\[data-fx="(.*)"\]$/.exec(seg)?.[1]
    if (fx !== undefined) {
      return n.attrs['data-fx'] === fx
    }
    const m =
      /^([a-z0-9]+)((?:\.[\w-]+)*)(?:\[data-fx="([^"]*)"\])?(?::nth-of-type\((\d+)\))?$/.exec(
        seg
      )
    if (!m) {
      return false
    }
    const [, tag, cls, named, nth] = m
    if (n.tagName.toLowerCase() !== tag) {
      return false
    }
    if (named !== undefined && n.attrs['data-fx'] !== named) {
      return false
    }
    for (const c of (cls ?? '').split('.').filter(Boolean)) {
      if (!n.classList.includes(c)) {
        return false
      }
    }
    if (nth) {
      const same = (n.parentElement?.children ?? []).filter(
        (c) => c.tagName === n.tagName
      )
      return same.indexOf(n) + 1 === Number(nth)
    }
    return true
  }
  return (sel) => {
    const segs = sel.split(' > ')
    return all.filter((n) => {
      let cur: N | null = n
      for (let i = segs.length - 1; i >= 0; i--) {
        if (!cur || !matches(cur, segs[i] as string)) {
          return false
        }
        cur = cur.parentElement
      }
      return true
    }).length
  }
}

test('an id or data-fx ancestor anchors the selector', () => {
  const img = new N('IMG')
  const card = new N('DIV', '', ['card']).add(img)
  const root = new N('BODY').add(
    new N('MAIN', 'main').add(
      card,
      new N('DIV', '', ['card']).add(new N('IMG'))
    )
  )
  const sel = selectorFor(img, counter(root))
  assert.equal(sel, 'div.card:nth-of-type(1) > img')
  assert.equal(counter(root)(sel), 1)

  const a = new N('A')
  const r1 = new N('BODY').add(new N('NAV', 'nav').add(a), new N('A'))
  assert.equal(selectorFor(a, counter(r1)), '#nav > a')

  const named = new N('SECTION', '', [], { 'data-fx': 'hero' }).add(new N('H2'))
  const r2 = new N('BODY').add(named, new N('SECTION').add(new N('H2')))
  assert.equal(
    selectorFor(named.children[0] as N, counter(r2)),
    '[data-fx="hero"] > h2'
  )
})

test('a data-fx name several elements share is pinned by position', () => {
  // ul > li[data-fx=tile-a] > a > img, li[data-fx=tile-b] > ..., twice.
  const tile = (name: string): N =>
    new N('LI', '', [], { 'data-fx': name }).add(
      new N('A', '', ['grid']).add(new N('IMG', '', ['cover']))
    )
  const tiles = [tile('tile-a'), tile('tile-b'), tile('tile-a'), tile('tile-b')]
  const root = new N('BODY').add(new N('UL').add(...tiles))
  const count = counter(root)
  const img = (tiles[2] as N).children[0]?.children[0] as N
  const sel = selectorFor(img, count)
  assert.equal(sel, 'li[data-fx="tile-a"]:nth-of-type(3) > a.grid > img.cover')
  assert.equal(count(sel), 1)
  // Like it: every tile's image.
  assert.equal(
    similarSelector(img, count),
    '[data-fx="tile-a"] > a.grid > img.cover'
  )
  assert.equal(count('[data-fx="tile-a"] > a.grid > img.cover'), 2)
  // The shared name itself.
  assert.equal(similarSelector(tiles[0] as N, count), '[data-fx="tile-a"]')
})

test('nothing similar: null', () => {
  const p = new N('P', '', ['lede'])
  const root = new N('BODY').add(new N('ARTICLE').add(p))
  assert.equal(similarSelector(p, counter(root)), null)
})

test('stops as soon as the selector is unique', () => {
  const p = new N('P', '', ['lede'])
  const root = new N('BODY').add(new N('ARTICLE').add(p))
  assert.equal(selectorFor(p, counter(root)), 'p.lede')
})

test('generated classes are left out', () => {
  const b = new N('BUTTON', '', ['css-1x2y3z', 'Button_root__a8f3k', 'cta'])
  const root = new N('BODY').add(b)
  assert.equal(selectorFor(b, counter(root)), 'button.cta')
})

test('suggested names and labels', () => {
  assert.equal(suggestName(new N('DIV', 'heroCard')), 'hero-card')
  assert.equal(suggestName(new N('DIV', '', ['feature_tile'])), 'feature-tile')
  assert.equal(suggestName(new N('IMG')), 'img')
  assert.equal(
    suggestName(new N('IMG', '', [], { 'data-fx': 'photo' })),
    'photo'
  )
  assert.equal(labelOf(new N('DIV', 'a', ['b', 'c', 'd'])), 'div#a.b.c')
  assert.equal(
    labelOf(new N('IMG', '', [], { 'data-fx': 'photo' })),
    'img[data-fx=photo]'
  )
  assert.ok(labelOf(new N('DIV', 'x'.repeat(80)), 20).length <= 20)
})

test('list items are matched by what is unique in them', () => {
  // Tiles from one line of JSX: same name, different images.
  const tile = (src: string): N =>
    new N('LI', '', [], { 'data-fx': 'tile' }).add(
      new N('SECTION', '', ['card']).add(new N('IMG', '', [], { src }))
    )
  const tiles = [tile('/a.jpg'), tile('/b.jpg')]
  new N('BODY').add(new N('UL').add(...tiles))
  // A count that knows exactly the selectors the test expects.
  const known: Record<string, number> = {
    'img[src="/b.jpg"]': 1,
    '[data-fx="tile"]': 2,
    'section.card:has(img[src="/b.jpg"])': 1
  }
  const count = (s: string): number => known[s] ?? 0
  const sec = (tiles[1] as N).children[0] as N
  const img = sec.children[0] as N
  assert.equal(keyedSelector(img, count), 'img[src="/b.jpg"]')
  assert.equal(keyedSelector(sec, count), 'section.card:has(img[src="/b.jpg"])')
  // Nothing unique: null (positions next).
  assert.equal(
    keyedSelector(tiles[0] as N, () => 2),
    null
  )
})
