import { applyOptions, presetDef } from '../define'
import type { Effects } from '../effects'
import type { Layer } from '../layer'
import type { Target } from '../target'

// Cursor glow: a soft round light that follows the pointer.
//
// One quad in viewport space, centred on the eased pointer follower and
// `radius` CSS px out in each direction. Its fragment fades from
// `intensity` at the middle to 0 at the edge (a squared smoothstep, so
// the falloff is soft). `place: 'below'` puts it over the page background
// and under the mirrored content, so it lights up behind text and cards.

const VERTEX = /* wgsl */ `
fn vertex(i : u32, corner : vec2f) -> Quad {
  var q : Quad;
  let radius = max(params.radius, 1.0);
  // corner is 0..1; centred, it's -1..1.
  let centred = corner * 2.0 - 1.0;
  q.pos = pointer.follow + centred * radius;
  q.uv = centred;
  return q;
}
`

const FRAGMENT = /* wgsl */ `
fn fragment(q : Quad, i : u32) -> vec4f {
  let distance = length(q.uv);                    // 0 middle, 1 edge
  let falloff = 1.0 - smoothstep(0.0, 1.0, distance);
  let alpha = params.intensity * falloff * falloff * params.color.a * pointer.seen;
  return vec4f(params.color.rgb * alpha, alpha);
}
`

export const schema = {
  /** How far the light reaches, CSS px. */
  radius: { type: 'f32', default: 160, min: 8, max: 800 },
  /** Its opacity at the middle. */
  intensity: { type: 'f32', default: 0.35, min: 0, max: 1 },
  color: { type: 'color', default: '#ffffff' }
} as const

export type CursorGlowSchema = typeof schema

export interface CursorGlowOptions {
  /** CSS px. Default 160. */
  radius?: number
  /** Peak alpha. Default 0.35. */
  intensity?: number
  /** Default white. */
  color?: string | number[]
  /** Default 'above'. */
  place?: 'above' | 'below' | { after: Target | Element }
  enabled?: boolean
  name?: string
}

export function cursorGlow(
  fx: Effects,
  opts: CursorGlowOptions = {}
): Layer<CursorGlowSchema> {
  const layer = fx.layer({
    name: opts.name ?? 'cursorGlow',
    count: 1,
    stride: 1,
    space: 'viewport',
    place: opts.place ?? 'above',
    vertex: VERTEX,
    fragment: FRAGMENT,
    params: schema,
    enabled: opts.enabled
  })
  applyOptions(layer.params, opts, ['radius', 'intensity', 'color'])
  return layer
}

export const cursorGlowDef = presetDef(
  { id: 'cursorGlow', label: 'Cursor glow', scopes: ['page'], schema },
  cursorGlow
)
