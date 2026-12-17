// Param blocks (src/fx/params.ts): packing and the vec4 arrays (`count`)
// that tables such as layoutMorph's pairs use.
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createParams } from '../../src/fx/params'

test('scalars and vectors pack at their WGSL offsets', () => {
  const b = createParams(
    {
      a: { type: 'f32', default: 1 },
      v: { type: 'vec4', default: [2, 3, 4, 5] }
    },
    () => {}
  )
  assert.equal(b.byteSize, 32)
  assert.deepEqual(Array.from(b.pack()), [1, 0, 0, 0, 2, 3, 4, 5])
  assert.match(b.wgsl, /v\s*:\s*vec4f/)
})

test('a vec4 array declares array<vec4f, n> and packs flat', () => {
  let writes = 0
  const b = createParams(
    {
      t: { type: 'f32', default: 0 },
      rows: { type: 'vec4', default: [1, 2, 3, 4], count: 3 }
    },
    () => {
      writes++
    }
  )
  assert.match(b.wgsl, /rows\s*:\s*array<vec4f, 3>/)
  // f32 at 0, the array aligned to 16 bytes: 4 + 3 × 16 bytes = 64.
  assert.equal(b.byteSize, 64)
  const v = b.values as unknown as { rows: number[] }
  // A one-element default fills every element.
  assert.deepEqual(
    Array.from(b.pack().slice(4)),
    [1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4]
  )
  v.rows = Array.from({ length: 12 }, (_, i) => i)
  assert.equal(writes, 1)
  assert.deepEqual(
    Array.from(b.pack().slice(4)),
    Array.from({ length: 12 }, (_, i) => i)
  )
  // Element writes mark it dirty too; a wrong length is ignored.
  v.rows[5] = 50
  assert.equal(b.pack()[9], 50)
  v.rows = [1, 2]
  assert.equal(b.pack()[4], 0)
})

test('count needs a vec4', () => {
  assert.throws(() =>
    createParams({ x: { type: 'f32', default: 0, count: 2 } }, () => {})
  )
})

test('i32, u32 and bool pack as integers and round on write', () => {
  const b = createParams(
    {
      n: { type: 'i32', default: -3 },
      u: { type: 'u32', default: 7 },
      on: { type: 'bool', default: true },
      f: { type: 'f32', default: 0.5 }
    },
    () => {}
  )
  assert.match(b.wgsl, /n\s*:\s*i32/)
  assert.match(b.wgsl, /on\s*:\s*u32/)
  const v = b.values
  assert.equal(v.on, true)
  const ints = () => new Int32Array(b.pack().buffer)
  assert.deepEqual(Array.from(ints().slice(0, 3)), [-3, 7, 1])
  assert.equal(b.pack()[3], 0.5)
  // A slider or tween writes fractions: ints round, u32 stops at 0, a
  // number flips a bool at 0.5.
  v.n = 2.6
  v.u = -4
  ;(v as Record<string, unknown>).on = 0.4
  assert.deepEqual([v.n, v.u, v.on], [3, 0, false])
  assert.deepEqual(Array.from(ints().slice(0, 3)), [3, 0, 0])
  v.on = true
  assert.equal(ints()[2], 1)
})
