import { applyOptions, presetDef } from '../define'
import type { Effects } from '../effects'
import type { Material } from '../material'
import type { Target } from '../target'

// Develop: an element's images come up like a photographic print as
// `progress` goes 0 → 1.
//
// An image Material (fragment only). With e = (1 − progress)², which
// falls from 1 to 0 and slows at the end:
//
// - the images are greyed by `desaturate` × e and mixed toward `washColor`
//   by `wash` × e, so the colour comes up as e falls;
// - they fade in over the first `fade` of progress.
//
// At progress 1 they draw as plain images: the page drives
// `params.progress` and destroys the material there. `hold` keeps the
// images hidden until the pipeline compiles, so they don't flash in
// finished first.

const FRAGMENT = /* wgsl */ `
fn fragment(m : MatIn) -> vec4f {
  let progress = clamp(params.progress, 0.0, 1.0);
  let undeveloped = (1.0 - progress) * (1.0 - progress);
  let colour = m.color;
  if (colour.a <= 0.0) {
    return colour;
  }
  var rgb = colour.rgb / colour.a;                       // straight colour
  let grey = dot(rgb, vec3f(0.2126, 0.7152, 0.0722));    // luminance
  rgb = mix(rgb, vec3f(grey), params.desaturate * undeveloped);
  rgb = mix(rgb, params.washColor.rgb, params.wash * undeveloped * params.washColor.a);
  let alpha = colour.a * smoothstep(0.0, max(params.fade, 1e-3), progress);
  return vec4f(rgb * alpha, alpha);
}
`

export const schema = {
  /** 0 hidden, 1 the plain images. */
  progress: { type: 'f32', default: 0, min: 0, max: 1 },
  /** How far toward `washColor` they start. */
  wash: { type: 'f32', default: 0.6, min: 0, max: 1 },
  /** How grey they start. */
  desaturate: { type: 'f32', default: 1, min: 0, max: 1 },
  /** The share of progress the fade-in takes. */
  fade: { type: 'f32', default: 0.3, min: 0, max: 1 },
  washColor: { type: 'color', default: '#ffffff' }
} as const

export type DevelopSchema = typeof schema

export interface DevelopOptions {
  /** The element whose images develop (its subtree's image records). */
  target: Target | Element
  /** Default 0 (hidden). */
  progress?: number
  /** Starting mix toward washColor. Default 0.6. */
  wash?: number
  /** Starting desaturation. Default 1. */
  desaturate?: number
  /** Share of progress the fade-in takes. Default 0.3. */
  fade?: number
  washColor?: string | number[]
  enabled?: boolean
  name?: string
}

export function develop(
  fx: Effects,
  opts: DevelopOptions
): Material<DevelopSchema> {
  const mat = fx.material({
    name: opts.name ?? 'develop',
    target: opts.target,
    kinds: ['image'],
    params: schema,
    hold: true,
    fragment: FRAGMENT,
    enabled: opts.enabled
  })
  applyOptions(mat.params, opts, [
    'progress',
    'wash',
    'desaturate',
    'fade',
    'washColor'
  ])
  return mat
}

export const developDef = presetDef(
  { id: 'develop', label: 'Develop', scopes: ['element'], schema },
  develop
)
