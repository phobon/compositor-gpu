// 3D linear parts of CSS transforms (src/dom/transform3d.ts).
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  apply3,
  chainLinear3,
  type Mat3,
  mul3,
  ownLinear3,
  parseRotate3,
  parseScale3,
  parseTransform3
} from '../../src/dom/transform3d'

const near = (a: readonly number[], b: readonly number[], eps = 1e-9) => {
  assert.equal(a.length, b.length)
  for (const [i, v] of a.entries()) {
    assert.ok(Math.abs(v - (b[i] ?? 0)) < eps, `${a} ≈ ${b}`)
  }
}

const rad = (deg: number) => (deg * Math.PI) / 180

// What Chrome computes for `transform: rotateX(55deg)`.
const rotX = (deg: number): string => {
  const c = Math.cos(rad(deg))
  const s = Math.sin(rad(deg))
  return `matrix3d(1, 0, 0, 0, 0, ${c}, ${s}, 0, 0, ${-s}, ${c}, 0, 0, 0, 0, 1)`
}

test('matrix3d columns are the images of the local axes', () => {
  const m = parseTransform3(rotX(55)) as Mat3
  const s = Math.sin(rad(55))
  const c = Math.cos(rad(55))
  // rotateX tips the top away: local +z ends up pointing up the screen.
  near(apply3(m, 0, 0, 1), [0, -s, c])
  near(apply3(m, 0, 1, 0), [0, c, s])
})

test('2D matrix() and identity', () => {
  near(
    parseTransform3('matrix(2, 0, 0, 3, 10, 20)') as Mat3,
    [2, 0, 0, 0, 3, 0, 0, 0, 1]
  )
  assert.equal(parseTransform3('none'), null)
  assert.equal(parseTransform3('matrix(1, 0, 0, 1, 5, 5)'), null)
})

test('rotate property matches the transform function', () => {
  near(parseRotate3('x 55deg') as Mat3, parseTransform3(rotX(55)) as Mat3)
  // About z it is a 2D rotation: x goes to (cos, sin).
  const z = parseRotate3('30deg') as Mat3
  near(apply3(z, 1, 0, 0), [Math.cos(rad(30)), Math.sin(rad(30)), 0])
  near(parseRotate3('0 0 1 0.5turn') as Mat3, [-1, 0, 0, 0, -1, 0, 0, 0, 1])
  assert.equal(parseRotate3('none'), null)
})

test('scale property, with an optional z', () => {
  near(parseScale3('2') as Mat3, [2, 0, 0, 0, 2, 0, 0, 0, 1])
  near(parseScale3('1 50% 3') as Mat3, [1, 0, 0, 0, 0.5, 0, 0, 0, 3])
  assert.equal(parseScale3('1'), null)
})

test('own transform is rotate · scale · transform', () => {
  const m = ownLinear3({
    transform: rotX(40),
    rotate: '20deg',
    scale: '2'
  }) as Mat3
  const want = mul3(
    mul3(parseRotate3('20deg') as Mat3, parseScale3('2') as Mat3),
    parseTransform3(rotX(40)) as Mat3
  )
  near(m, want)
  assert.equal(ownLinear3({ transform: 'none' }), null)
})

test('a flat parent flattens only under a transform above it', () => {
  const tilt = parseTransform3(rotX(60)) as Mat3
  const turn = parseRotate3('30deg') as Mat3
  // A tilted plate in a flat page: the flattening is only the projection
  // onto the screen, so the depth (its facing) is kept.
  const kept = chainLinear3([
    { own: null, preserve3d: false },
    { own: tilt, preserve3d: true },
    { own: null, preserve3d: false },
    { own: null, preserve3d: false }
  ])
  near(kept, tilt)
  // Under a flat parent that turns: flattened first, then turned.
  const flat = chainLinear3([
    { own: tilt, preserve3d: false },
    { own: turn, preserve3d: false }
  ])
  // Its x and y lie in the parent's plane (foreshortened by the tilt),
  // its depth axis is the parent's normal, scaled by sqrt(area).
  near(apply3(flat, 0, 1, 0), apply3(turn, 0, Math.cos(rad(60)), 0))
  near(apply3(flat, 0, 0, 1), [0, 0, Math.sqrt(Math.cos(rad(60)))])
  // The same parent preserving 3D: no flattening.
  const deep = chainLinear3([
    { own: tilt, preserve3d: false },
    { own: turn, preserve3d: true }
  ])
  near(deep, mul3(turn, tilt))
  // A translateZ-only lift on the child, the tilt on its preserve-3d
  // parent: the chain is the tilt.
  const lifted = chainLinear3([
    { own: null, preserve3d: false },
    { own: null, preserve3d: true },
    { own: tilt, preserve3d: true }
  ])
  near(lifted, tilt)
})
