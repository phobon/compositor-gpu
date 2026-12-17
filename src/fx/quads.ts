import tgpu from 'typegpu'
import * as d from 'typegpu/data'
import type { Follow, FollowFrame, FollowOptions } from './follow'
import { gpu, type Hook } from './gpu'
import type { Layer, LayerOptions } from './layer'
import type { ParamSchema } from './params'
import type { Target } from './target'

// Layers described by a struct (`fx.layer({ item })`, src/fx/README.md
// "Layers"). A TypeGPU struct gives the stride and where each field sits
// in `layer.data`; `set()` writes plain numbers there, and
// `quadLoader(item)` loads one instance as that struct in a tgpu.fn hook.
// With a `corners` field (and optionally `color`, `extra`) the default
// hooks draw each quad as the shape between its four corners in one
// colour, so a solid quad needs no shader. With `follow: el`, `build`
// runs whenever the element moves (fx.follow) to rewrite the instances.
// `fx.quads` is the older spelling: the same thing with the struct as
// `schema` and the layer under `.layer`.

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

/** What `fx.layer` takes besides LayerOptions when instances are a
 * struct, or geometry follows an element. */
export interface ItemLayerOptions<
  Q extends QuadSchema = typeof QuadItem,
  P extends ParamSchema = ParamSchema
> extends Omit<LayerOptions<P>, 'stride' | 'data' | 'vertex' | 'fragment'> {
  /** The per-instance struct (default QuadItem): f32 and vec2f-vec4f
   * fields, and fixed-size arrays of them. Sets the stride. */
  item?: Q
  /** As LayerOptions.vertex. Default (with a `corners` field): the shape
   * between the four corners, `uv` the corner, `color` and `extra` from
   * fields of those names. */
  vertex?: Hook
  /** As LayerOptions.fragment. Default: `color`, premultiplied. */
  fragment?: Hook
  /** Rebuild the instances from this element's frame whenever it moves
   * (fx.follow), with `build`. */
  follow?: Element | Target
  /** With `follow`: keep its 3D chain (FollowOptions.depth). Default
   * true. */
  depth?: boolean
  /** With `follow`: write the instances for this frame (`layer.set`,
   * `layer.clear`). Runs on the next frame, whenever the element moves,
   * and after `refresh()`. */
  build?(frame: FollowFrame, layer: ItemLayer<Q, P>): void
}

/** A Layer whose instances are a struct (ItemLayerOptions). */
export interface ItemLayer<
  Q extends QuadSchema = typeof QuadItem,
  P extends ParamSchema = ParamSchema
> extends Layer<P> {
  /** The per-instance struct. */
  readonly item: Q
  /** Write fields of instance `i` and mark it for upload. */
  set(i: number, value: QuadValue<Q>): void
  /** Zero instance `i` (all of them without `i`): it draws nothing. */
  clear(i?: number): void
  /** Run `build` again on the next frame (inputs of your own changed). */
  refresh(): void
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

/** What makes an item layer (effects.ts). */
export interface ItemLayerDeps {
  makeLayer<P extends ParamSchema>(opts: LayerOptions<P>): Layer<P>
  follow(
    el: Element | Target,
    cb: (f: FollowFrame) => void,
    opts: FollowOptions
  ): Follow
}

/** A Layer over struct instances (and a follow, with `follow`). */
export function createItemLayer<Q extends QuadSchema, P extends ParamSchema>(
  o: ItemLayerOptions<Q, P>,
  deps: ItemLayerDeps
): ItemLayer<Q, P> {
  const item = (o.item ?? QuadItem) as Q
  const { stride, slots } = quadLayout(item)
  const defaults = defaultQuadHooks(slots)
  const vertex = o.vertex ?? defaults.vertex
  if (!vertex) {
    throw new Error(
      `layer ${o.name}: no vertex hook, and the item has no ` +
        '`corners: array<vec2f, 4>` for the default one'
    )
  }
  const {
    item: _i,
    vertex: _v,
    fragment: _f,
    follow: target,
    depth,
    build,
    ...rest
  } = o
  const layer = deps.makeLayer({
    ...rest,
    stride,
    vertex,
    fragment: o.fragment ?? defaults.fragment
  })
  const destroyLayer = layer.destroy.bind(layer)
  let follow: Follow | null = null
  // The layer's own handle, extended (its getters stay live).
  const out = Object.defineProperties(layer, {
    item: { value: item, enumerable: true },
    set: {
      value(i: number, value: QuadValue<Q>) {
        if (i < 0 || i >= layer.count) {
          return
        }
        writeQuad(
          layer.data,
          i * stride,
          slots,
          value as Record<string, unknown>
        )
        layer.markDirty(i, 1)
      }
    },
    clear: {
      value(i?: number) {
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
      }
    },
    refresh: {
      value() {
        follow?.refresh()
      }
    },
    destroy: {
      value() {
        follow?.destroy()
        follow = null
        destroyLayer()
      }
    }
  }) as ItemLayer<Q, P>
  if (target && build) {
    follow = deps.follow(target, (f) => build(f, out), { depth })
  }
  return out
}

/** `fx.quads`: an item layer under `.layer`, the struct as `schema`. */
export function createQuads<S extends QuadSchema, P extends ParamSchema>(
  o: QuadsOptions<S, P>,
  deps: ItemLayerDeps
): Quads<S, P> {
  const { schema, ...rest } = o
  const layer = createItemLayer<S, P>({ ...rest, item: schema }, deps)
  return {
    layer,
    schema: layer.item,
    stride: layer.stride,
    get count() {
      return layer.count
    },
    set count(n: number) {
      layer.count = n
    },
    set: (i, value) => layer.set(i, value),
    clear: (i) => layer.clear(i),
    destroy: () => layer.destroy()
  }
}
