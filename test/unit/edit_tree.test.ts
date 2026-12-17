// The editor's element tree (src/editor/tree.ts).
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filterTree, flatten, nest } from '../../src/editor/tree'

// a > b > c > d, a > e; listed: a, c, d, e (b isn't).
const parent: Record<string, string | null> = {
  a: null,
  b: 'a',
  c: 'b',
  d: 'c',
  e: 'a'
}
const up = (n: string): string | null => parent[n] ?? null

test('nest skips unlisted ancestors', () => {
  const t = nest(['a', 'c', 'd', 'e'], up)
  assert.deepEqual(
    flatten(t, () => true).map((r) => `${r.depth}${r.node}`),
    ['0a', '1c', '2d', '1e']
  )
})

test('nodes without a listed ancestor are roots', () => {
  const t = nest(['c', 'e'], up)
  assert.deepEqual(
    t.map((i) => i.node),
    ['c', 'e']
  )
})

test('filterTree keeps the ancestors of matches only', () => {
  const t = filterTree(nest(['a', 'c', 'd', 'e'], up), (n) => n === 'd')
  assert.deepEqual(
    flatten(t, () => true).map((r) => r.node),
    ['a', 'c', 'd']
  )
})

test('flatten leaves out the kids of closed nodes', () => {
  const t = nest(['a', 'c', 'd', 'e'], up)
  const rows = flatten(t, (n) => n !== 'c')
  assert.deepEqual(
    rows.map((r) => [r.node, r.kids]),
    [
      ['a', 2],
      ['c', 1],
      ['e', 0]
    ]
  )
})
