// Quads (src/fx/quads.ts): layouts from structs, writes, the WGSL loader
// and default hooks, and fx.follow's frame (src/fx/follow.ts).
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { test } from 'node:test'
import tgpu from 'typegpu'
import * as d from 'typegpu/data'
import { parseTransform3 } from '../../src/dom/transform3d'
import { followFrame } from '../../src/fx/follow'
import {
  createQuads,
  defaultQuadHooks,
  QuadItem,
  quadLayout,
  quadLoader,
  writeQuad
} from '../../src/fx/quads'
import type { Target } from '../../src/fx/target'

test('the default struct is four corners and a colour', () => {
  const { stride, slots } = quadLayout(QuadItem)
  assert.equal(stride, 12)
  assert.deepEqual(
    slots.map((s) => [s.name, s.at, s.length, s.step]),
    [
      ['corners', 0, 4, 2],
      ['color', 8, 0, 4]
    ]
  )
})

test('offsets follow WGSL alignment', () => {
  const S = d.struct({
    k: d.f32,
    n: d.vec3f,
    pts: d.arrayOf(d.vec3f, 2),
    w: d.f32
  })
  const { stride, slots } = quadLayout(S)
  const at = Object.fromEntries(slots.map((s) => [s.name, s]))
  assert.equal(at.k?.at, 0)
  assert.equal(at.n?.at, 4)
  // vec3f array elements are 16 bytes apart.
  assert.equal(at.pts?.at, 8)
  assert.equal(at.pts?.step, 4)
  assert.equal(at.w?.at, 16)
  assert.equal(stride, d.sizeOf(S) / 4)
  assert.throws(() => quadLayout(d.struct({ i: d.u32 })))
})

test('writes fields by name and keeps the rest', () => {
  const { stride, slots } = quadLayout(QuadItem)
  const data = new Float32Array(stride * 2)
  writeQuad(data, stride, slots, {
    corners: [
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 8]
    ],
    color: [0.1, 0.2, 0.3, 1]
  })
  writeQuad(data, stride, slots, { color: d.vec4f(1, 0, 0, 0.5) })
  assert.deepEqual(
    [...data.subarray(stride)],
    [1, 2, 3, 4, 5, 6, 7, 8, 1, 0, 0, 0.5]
  )
  assert.ok(data.subarray(0, stride).every((v) => v === 0))
})

test('the loader builds the struct from the layer data', () => {
  const load = quadLoader(QuadItem)
  assert.equal(quadLoader(QuadItem), load)
  const use = tgpu
    .fn(
      [d.u32],
      d.vec4f
    )('(i) { return L(i).color; }')
    .$uses({ L: load })
  const wgsl = tgpu.resolve({
    template: 'fn go(i : u32) -> vec4f { return use_it(i); }',
    externals: { use_it: use },
    names: 'random'
  })
  assert.match(wgsl, /array<vec2f, 4>\(vec2f\(\w+\(i, 0u\), \w+\(i, 1u\)\)/)
  assert.match(wgsl, /vec4f\(\w+\(i, 8u\), \w+\(i, 9u\), \w+\(i, 10u\)/)
})

test('default hooks need corners', () => {
  const { slots } = quadLayout(QuadItem)
  const h = defaultQuadHooks(slots)
  assert.match(h.vertex ?? '', /data2\(i, 6u\)|vec2f\(data\(i, 6u\)/)
  assert.match(h.vertex ?? '', /vec4f\(data\(i, 8u\)/)
  const none = defaultQuadHooks(quadLayout(d.struct({ p: d.vec2f })).slots)
  assert.equal(none.vertex, null)
})

test('set() and clear() write the layer and mark it', () => {
  const marks: [number, number][] = []
  let data = new Float32Array(0)
  const makeLayer = (o: { count: number; stride: number }) => {
    data = new Float32Array(o.count * o.stride)
    return {
      get data() {
        return data
      },
      count: o.count,
      stride: o.stride,
      markDirty(first = 0, n = Number.POSITIVE_INFINITY) {
        marks.push([first, n])
      },
      destroy() {}
    } as never
  }
  const q = createQuads(
    { name: 't', count: 2 },
    { makeLayer: makeLayer as never, follow: () => ({}) as never }
  )
  q.set(1, { color: [1, 1, 1, 1] })
  q.set(5, { color: [1, 1, 1, 1] })
  assert.deepEqual(marks, [[1, 1]])
  assert.equal(data[12 + 8], 1)
  q.clear(1)
  assert.equal(data[12 + 8], 0)
})

const fakeTarget = (xform: number[], depth: number[] | null): Target =>
  ({
    el: {} as Element,
    found: true,
    space: 'doc',
    local: { w: 100, h: 50 },
    xform,
    depth
  }) as unknown as Target

test('follow frames project local 3D points', () => {
  const c = Math.cos(Math.PI / 3)
  const s = Math.sin(Math.PI / 3)
  const tilt = parseTransform3(
    `matrix3d(1, 0, 0, 0, 0, ${c}, ${s}, 0, 0, ${-s}, ${c}, 0, 0, 0, 0, 1)`
  )
  const f = followFrame(fakeTarget([1, 0, 0, c, 10, 20], tilt))
  // z below the face moves straight down the screen by sin(tilt).
  const [x, y] = f.project(100, 50, -10)
  assert.ok(Math.abs(x - 110) < 1e-9)
  assert.ok(Math.abs(y - (20 + 50 * c + 10 * s)) < 1e-9)
  // Tilted back: the near (bottom) side faces the viewer, the far one
  // doesn't; the face does, its underside doesn't.
  assert.ok(f.faces(0, 1, 0))
  assert.ok(!f.faces(0, -1, 0))
  assert.ok(f.faces(0, 0, 1))
  assert.ok(!f.faces(0, 0, -1))
  assert.ok(Math.abs(f.normal[2] - c) < 1e-9)
  // Without depth: flat, z does nothing.
  const flat = followFrame(fakeTarget([1, 0, 0, 1, 0, 0], null))
  assert.deepEqual(flat.project(3, 4, 99), [3, 4])
})
