import { applyOptions, presetDef } from '../define'
import type { Effects } from '../effects'
import type { Material } from '../material'
import type { Target } from '../target'

// Text stagger: an element's letters rise and fade in one after another
// as `progress` goes 0 → 1.
//
// A glyph Material. `mat_index` numbers the element's glyphs 0 .. n − 1 in
// DOM order. Glyph k gets its own window of progress, starting later the
// further along it is:
//
//   local = clamp(progress × (1 + spread) − k / (n − 1) × spread, 0, 1)
//   arrived = 1 − (1 − local)³        (fast, then settling)
//
// (progress is stretched by 1 + spread so the last glyph finishes at 1.)
// The vertex hook moves the glyph down by (1 − arrived) × `rise` px, the
// fragment hook fades it by `arrived`.
//
// The page drives `params.progress` (GSAP, Motion, a config trigger) and
// destroys the material at 1, where it draws as the plain text. `hold`
// keeps the glyphs hidden until the pipeline compiles, so they never flash
// in at rest first.

const ARRIVE = /* wgsl */ `
fn arrive(record : u32) -> f32 {
  let last = max(fx.glyphs - 1.0, 1.0);
  let along = f32(mat_index(record)) / last;       // 0 first glyph, 1 last
  let local = clamp(params.progress * (1.0 + params.spread) - along * params.spread, 0.0, 1.0);
  return 1.0 - pow(1.0 - local, 3.0);
}
`

const VERTEX = /* wgsl */ `${ARRIVE}
fn vertex(local : vec2f, size : vec2f, uv : vec2f, record : u32) -> vec2f {
  return local + vec2f(0.0, (1.0 - arrive(record)) * params.rise);
}
`

const FRAGMENT = /* wgsl */ `
fn fragment(m : MatIn) -> vec4f {
  return m.color * arrive(m.record);
}
`

export const schema = {
  /** 0 hidden, 1 the plain text. */
  progress: { type: 'f32', default: 0, min: 0, max: 1 },
  /** How far the letters' start times are spread (0: all at once). */
  spread: { type: 'f32', default: 2, min: 0, max: 8 },
  /** How far below its place each letter starts, CSS px. */
  rise: { type: 'f32', default: 14, min: 0, max: 80 }
} as const

export type TextStaggerSchema = typeof schema

export interface TextStaggerOptions {
  /** The element whose glyphs arrive. */
  target: Target | Element
  /** Default 0 (hidden). */
  progress?: number
  /** How far the letters' windows are spread, × the whole run. Default 2. */
  spread?: number
  /** CSS px each letter rises from. Default 14. */
  rise?: number
  enabled?: boolean
  name?: string
}

export function textStagger(
  fx: Effects,
  opts: TextStaggerOptions
): Material<TextStaggerSchema> {
  const mat = fx.material({
    name: opts.name ?? 'text-stagger',
    target: opts.target,
    kinds: ['glyph'],
    params: schema,
    hold: true,
    vertex: VERTEX,
    fragment: FRAGMENT,
    enabled: opts.enabled
  })
  applyOptions(mat.params, opts, ['progress', 'spread', 'rise'])
  return mat
}

export const textStaggerDef = presetDef(
  { id: 'textStagger', label: 'Text stagger', scopes: ['element'], schema },
  textStagger
)
