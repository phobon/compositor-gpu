// The editor's slider steps (src/editor/form.ts): stepOf and snap.
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lineOf, marginOf, snap, stepOf } from '../../src/editor/form'

test('a param slider steps by its step, 1 for ints, else by its range', () => {
  assert.equal(stepOf({ type: 'f32', default: 0, step: 0.25 }, 0, 1), 0.25)
  assert.equal(stepOf({ type: 'i32', default: 4 }, 2, 16), 1)
  assert.equal(stepOf({ type: 'u32', default: 4 }, 0, 1000), 1)
  assert.equal(stepOf({ type: 'f32', default: 0 }, 0, 1), 0.01)
  assert.equal(stepOf({ type: 'f32', default: 0 }, 0, 16), 0.1)
  assert.equal(stepOf({ type: 'f32', default: 0 }, -400, 400), 1)
})

test('snap lands on the grid without float noise', () => {
  assert.equal(snap(0.30000000000000004, 0.1), 0.3)
  assert.equal(snap(3.694, 1), 4)
  assert.equal(snap(0.4891, 0.01), 0.49)
  assert.equal(snap(0.4891, 0.001), 0.489)
  assert.equal(snap(-1.26, 0.25), -1.25)
})

test('a trigger line maps to a bottom rootMargin and back', () => {
  assert.equal(lineOf(undefined), 100)
  assert.equal(lineOf('0px 0px -40% 0px'), 60)
  assert.equal(lineOf('0 0 -20% 0'), 80)
  assert.equal(lineOf('10px 0px 0px 0px'), null)
  assert.equal(marginOf(60), '0px 0px -40% 0px')
  assert.equal(marginOf(100), undefined)
  assert.equal(lineOf(marginOf(72.5)), 72.5)
})
