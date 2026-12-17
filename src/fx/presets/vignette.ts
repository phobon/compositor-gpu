import { applyOptions, presetDef } from '../define'
import type { Effects, Pass } from '../effects'

// Vignette and flash, over the visible viewport.
//
// 1. Vignette: the page is mixed toward `color` by up to `amount`, more
//    toward the edges. The mix starts at `inner` and is full at `outer`,
//    measured as the distance from `center` (uv), scaled so the corners of
//    a centred vignette are at 1.
// 2. Flash: the result is then mixed toward `flashColor` by `flash`
//    everywhere (a white-out, or a fade to black), so transitions can
//    tween it.

const FRAGMENT = /* wgsl */ `
// Paint colour (straight alpha) over premultiplied base at strength k.
fn vig_over(base : vec4f, colour : vec4f, k : f32) -> vec4f {
  let alpha = colour.a * k;
  return base * (1.0 - alpha) + vec4f(colour.rgb * alpha, alpha);
}

fn effect(uv : vec2f) -> vec4f {
  // 0 at the centre, 1 at a centred vignette's corners.
  let distance = length((uv - params.center) * 2.0) * 0.70710678;
  let darken = smoothstep(params.inner, max(params.outer, params.inner + 1e-3), distance);
  let vignetted = vig_over(sample(uv), params.color, darken * params.amount);
  return vig_over(vignetted, params.flashColor, params.flash);
}
`

export const schema = {
  /** The vignette's strength at `outer`, 0..1. */
  amount: { type: 'f32', default: 0.5, min: 0, max: 1 },
  /** Where it starts, as a distance from the centre (1: the corners). */
  inner: { type: 'f32', default: 0.45, min: 0, max: 2 },
  /** Where it reaches `amount`. */
  outer: { type: 'f32', default: 1.1, min: 0, max: 2 },
  /** The whole viewport's mix toward `flashColor`, 0..1. */
  flash: { type: 'f32', default: 0, min: 0, max: 1 },
  /** The vignette's centre, uv. */
  center: { type: 'vec2', default: [0.5, 0.5] },
  color: { type: 'color', default: '#000000' },
  flashColor: { type: 'color', default: '#ffffff' }
} as const

export type VignetteSchema = typeof schema

export interface VignetteOptions {
  /** Strength at `outer`, 0..1. Default 0.5. */
  amount?: number
  /** Where darkening starts. Default 0.45. */
  inner?: number
  /** Where it reaches `amount`. Default 1.1. */
  outer?: number
  /** Whole-viewport mix toward `flashColor`, 0..1. Default 0. */
  flash?: number
  center?: [number, number]
  color?: string | number[]
  flashColor?: string | number[]
  enabled?: boolean
  name?: string
}

export function vignette(
  fx: Effects,
  opts: VignetteOptions = {}
): Pass<VignetteSchema> {
  const pass = fx.pass({
    name: opts.name ?? 'vignette',
    fragment: FRAGMENT,
    params: schema,
    radius: 0,
    enabled: opts.enabled
  })
  applyOptions(pass.params, opts, [
    'amount',
    'inner',
    'outer',
    'flash',
    'center',
    'color',
    'flashColor'
  ])
  return pass
}

export const vignetteDef = presetDef(
  { id: 'vignette', label: 'Vignette', scopes: ['page'], schema },
  vignette
)
