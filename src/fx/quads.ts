import tgpu from 'typegpu'
import * as d from 'typegpu/data'
import { gpu, type Hook } from './gpu'
import type { Layer, LayerOptions } from './layer'
import type { ParamSchema } from './params'

// Quads: a Layer whose instances are described by a TypeGPU struct
// (docs/EFFECTS.md "Quads"). The struct gives the stride and where each
// field sits in `layer.data`; `set()` writes plain numbers there, and
// `gpu.layer.item(schema)` loads one instance as that struct in a tgpu.fn
// hook. With a `corners` field (and optionally `color`, `extra`) the
// default hooks draw each quad as the shape between its four corners in
// one colour, so a solid quad needs no shader.

/** The default per-quad struct: four corners in the layer's space, CSS
 * px (top-left, top-right, bottom-left, bottom-right; the vertex hook
 * interpolates between them), and a straight-alpha colour. */
export const QuadItem = d
  .struct({ corners: d.arrayOf(d.vec2f, 4), color: d.vec4f })
  .$name('fx_quad_item')

/** A quad struct: f32 and vec2f-vec4f fields, and fixed-size arrays of
 * them (checked when a Quads is made). */
// biome-ignore lint/suspicious/noExplicitAny: any struct; fields are checked at runtime
export type QuadSchema = d.WgslStruct<Record<string, any>>

type ValueOf<T> = T extends d.F32
  ? number
  : T extends d.WgslArray<infer E>
    ? readonly ValueOf<E>[]
    : ArrayLike<number>

/** What `set()` takes: any of the struct's fields, as numbers (a vector
 * as an array of its components, an array as an array of those). Fields
 * left out keep their values. */
export type QuadValue<S extends QuadSchema> = {
  [K in keyof S['propTypes']]?: ValueOf<S['propTypes'][K]>
}

export interface QuadsOptions<
  S extends QuadSchema = typeof QuadItem,
  P extends ParamSchema = ParamSchema
> extends Omit<LayerOptions<P>, 'stride' | 'data' | 'vertex' | 'fragment'> {
  /** The per-quad struct (default QuadItem). f32 and vec2f-vec4f fields,
   * and fixed-size arrays of them. */
  schema?: S
  /** As LayerOptions.vertex. Default (with a `corners` field): the shape
   * between the four corners, `uv` the corner, `color` and `extra` from
   * fields of those names. */
  vertex?: Hook
  /** As LayerOptions.fragment. Default: `color`, premultiplied. */
  fragment?: Hook
}

export interface Quads<
  S extends QuadSchema = typeof QuadItem,
  P extends ParamSchema = ParamSchema
> {
  /** The Layer drawing them (params, place, enabled, ...). */
  readonly layer: Layer<P>
  readonly schema: S
  /** Floats per quad in `layer.data`. */
  readonly stride: number
  /** Quads drawn (the layer's count). */
  count: number
  /** Write fields of quad `i` and mark it for upload. */
  set(i: number, value: QuadValue<S>): void
  /** Zero quad `i` (all of them without `i`): it draws nothing. */
  clear(i?: number): void
  destroy(): void
}

interface Slot {
  name: string
  /** Float offset in the instance. */
  at: number
  /** Floats per element (a scalar or vector: its component count). */
  width: number
  /** Array length (0: not an array). */
  length: number
  /** Floats from one array element to the next. */
  step: number
  /** WGSL type of the element. */
  wgsl: string
}

const LEAF_WIDTH: Record<string, number> = {
  f32: 1,
  vec2f: 2,
  vec3f: 3,
  vec4f: 4
}

/** The float layout of a quad struct. Throws on a field type it can't
 * hold. */
export function quadLayout(schema: QuadSchema): {
  stride: number
  slots: Slot[]
} {
  const slots: Slot[] = []
  for (const [name, type] of Object.entries(schema.propTypes)) {
    const t = type as d.AnyWgslData
    const at =
      d.memoryLayoutOf(schema, (s) => (s as Record<string, unknown>)[name])
        .offset / 4
    if (t.type === 'array') {
      const arr = t as d.WgslArray<d.AnyWgslData>
      const el = arr.elementType as d.AnyWgslData
      const width = LEAF_WIDTH[el.type]
      if (width === undefined) {
        throw new Error(`quads: field ${name}: array of ${el.type}`)
      }
      const step =
        Math.ceil(d.sizeOf(el) / d.alignmentOf(el)) * (d.alignmentOf(el) / 4)
      slots.push({
        name,
        at,
        width,
        length: arr.elementCount,
        step,
        wgsl: el.type
      })
    } else {
      const width = LEAF_WIDTH[t.type]
      if (width === undefined) {
        throw new Error(`quads: field ${name}: ${t.type}`)
      }
      slots.push({ name, at, width, length: 0, step: width, wgsl: t.type })
    }
  }
  return { stride: d.sizeOf(schema) / 4, slots }
}

/** WGSL for one value at float `k` of instance i, read with `read`. */
function leafExpr(read: string, wgsl: string, k: number): string {
  const n = LEAF_WIDTH[wgsl] ?? 1
  const parts = Array.from({ length: n }, (_, j) => `${read}(i, ${k + j}u)`)
  return n === 1 ? (parts[0] as string) : `${wgsl}(${parts.join(', ')})`
}

/** WGSL for one field of instance i. */
function slotExpr(read: string, s: Slot): string {
  if (s.length === 0) {
    return leafExpr(read, s.wgsl, s.at)
  }
  const els = Array.from({ length: s.length }, (_, k) =>
    leafExpr(read, s.wgsl, s.at + k * s.step)
  )
  return `array<${s.wgsl}, ${s.length}>(${els.join(', ')})`
}

const loaders = new WeakMap<QuadSchema, unknown>()

/**
 * A tgpu.fn `(i: u32) -> S` loading instance i of a Quads (or any Layer
 * whose data is laid out as `schema`) as the struct, for its tgpu.fn
 * hooks: `const q = item(i)`. Only resolves inside a Layer's hooks.
 */
export function quadLoader<S extends QuadSchema>(schema: S) {
  const known = loaders.get(schema)
  if (known) {
    return known as ReturnType<typeof makeLoader<S>>
  }
  const fn = makeLoader(schema)
  loaders.set(schema, fn)
  return fn
}

function makeLoader<S extends QuadSchema>(schema: S) {
  const { slots } = quadLayout(schema)
  const body = `(i) { return S(${slots.map((s) => slotExpr('D', s)).join(', ')}); }`
  return tgpu
    .fn(
      [d.u32],
      schema
    )(body)
    .$uses({ S: schema, D: gpu.layer.data })
    .$name('fx_quad_load')
}

/** The default hooks' WGSL for a layout, or null without `corners`. */
export function defaultQuadHooks(slots: readonly Slot[]): {
  vertex: string | null
  fragment: string
} {
  const by = new Map(slots.map((s) => [s.name, s]))
  const corners = by.get('corners')
  const color = by.get('color')
  const extra = by.get('extra')
  const vec4 = (s: Slot | undefined) =>
    s && s.length === 0 && s.wgsl === 'vec4f'
      ? leafExpr('data', 'vec4f', s.at)
      : null
  const okCorners = corners && corners.wgsl === 'vec2f' && corners.length === 4
  const at = (k: number) =>
    leafExpr('data', 'vec2f', (corners?.at ?? 0) + k * (corners?.step ?? 2))
  const vertex = okCorners
    ? /* wgsl */ `
fn vertex(i : u32, corner : vec2f) -> Quad {
  let top = mix(${at(0)}, ${at(1)}, corner.x);
  let bottom = mix(${at(2)}, ${at(3)}, corner.x);
  return Quad(mix(top, bottom, corner.y), corner,
    ${vec4(color) ?? 'vec4f(1.0)'}, ${vec4(extra) ?? 'vec4f(0.0)'});
}
`
    : null
  const fragment = /* wgsl */ `
fn fragment(q : Quad, i : u32) -> vec4f {
  return vec4f(q.color.rgb * q.color.a, q.color.a);
}
`
  return { vertex, fragment }
}

/** Write `value`'s fields into instance `base` (a float index) of `data`
 * by `slots`. */
export function writeQuad(
  data: Float32Array,
  base: number,
  slots: readonly Slot[],
  value: Record<string, unknown>
): void {
  for (const s of slots) {
    const v = value[s.name]
    if (v === undefined) {
      continue
    }
    if (s.length === 0) {
      writeLeaf(data, base + s.at, s.width, v)
      continue
    }
    const arr = v as ArrayLike<unknown>
    const n = Math.min(arr.length, s.length)
    for (let k = 0; k < n; k++) {
      writeLeaf(data, base + s.at + k * s.step, s.width, arr[k])
    }
  }
}

function writeLeaf(
  data: Float32Array,
  at: number,
  width: number,
  v: unknown
): void {
  if (width === 1) {
    data[at] = typeof v === 'number' ? v : Number((v as ArrayLike<number>)[0])
    return
  }
  const a = v as ArrayLike<number>
  for (let j = 0; j < width; j++) {
    data[at + j] = a[j] ?? 0
  }
}

/** A Quads over `layer`, made by `makeLayer` from `o` (effects.ts). */
export function createQuads<S extends QuadSchema, P extends ParamSchema>(
  o: QuadsOptions<S, P>,
  makeLayer: (opts: LayerOptions<P>) => Layer<P>
): Quads<S, P> {
  const schema = (o.schema ?? QuadItem) as S
  const { stride, slots } = quadLayout(schema)
  const defaults = defaultQuadHooks(slots)
  const vertex = o.vertex ?? defaults.vertex
  if (!vertex) {
    throw new Error(
      `quads ${o.name}: no vertex hook, and the schema has no ` +
        '`corners: array<vec2f, 4>` for the default one'
    )
  }
  const { schema: _s, vertex: _v, fragment: _f, ...rest } = o
  const layer = makeLayer({
    ...rest,
    stride,
    vertex,
    fragment: o.fragment ?? defaults.fragment
  })
  return {
    layer,
    schema,
    stride,
    get count() {
      return layer.count
    },
    set count(n: number) {
      layer.count = n
    },
    set(i, value) {
      if (i < 0 || i >= layer.count) {
        return
      }
      writeQuad(layer.data, i * stride, slots, value as Record<string, unknown>)
      layer.markDirty(i, 1)
    },
    clear(i) {
      if (i === undefined) {
        layer.data.fill(0)
        layer.markDirty()
        return
      }
      if (i < 0 || i >= layer.count) {
        return
      }
      layer.data.fill(0, i * stride, (i + 1) * stride)
      layer.markDirty(i, 1)
    },
    destroy() {
      layer.destroy()
    }
  }
}
