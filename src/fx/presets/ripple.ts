import { applyOptions, presetDef } from '../define'
import type { Effects } from '../effects'
import type { Material } from '../material'
import type { Target } from '../target'

// Ripple: water rings on an element's images, one from each recent click.
//
// An image Material (fragment only): nothing moves geometrically, each
// image pixel just reads the image from a little way off, so the element's
// DOM paint can stay. For every click in the pointer's click buffer that's
// younger than `duration` s, a wave packet travels out from the click at
// `speed` CSS px/s:
//
//   phase  = (distance − age × speed) / wavelength   (0 at the packet's middle)
//   height = sin(2π × phase) × exp(−phase²) × (1 − age / duration) × amplitude
//
// and the pixel reads the image `height` px along the line from the click
// (the waves of several clicks add). The material keeps the frame loop
// running only while the newest ripple does.

const FRAGMENT = /* wgsl */ `
fn fragment(m : MatIn) -> vec4f {
  var offset = vec2f(0.0);
  let clicks = u32(pointer.clicks_n);
  for (var i = 0u; i < clicks; i = i + 1u) {
    let click = pointer.clicks[i];                 // x, y (page), time
    let age = fx.time - click.z;
    if (age < 0.0 || age > params.duration) {
      continue;
    }
    let fromClick = m.page - click.xy;
    let distance = length(fromClick);
    // Where this pixel is in the travelling packet, in wavelengths.
    let phase = (distance - age * params.speed) / max(params.wavelength, 1.0);
    let envelope = exp(-phase * phase) * (1.0 - age / params.duration);
    let height = sin(phase * 6.2831853) * envelope * params.amplitude;
    offset += select(vec2f(0.0), fromClick / distance, distance > 1e-3) * height;
  }
  return mat_sample(-offset) * m.coverage;
}
`

export const schema = {
  /** The waves' peak displacement, CSS px. */
  amplitude: { type: 'f32', default: 8, min: 0, max: 40 },
  /** The packet's width, CSS px. */
  wavelength: { type: 'f32', default: 24, min: 2, max: 200 },
  /** How fast it travels, CSS px per second. */
  speed: { type: 'f32', default: 360, min: 10, max: 2000 },
  /** How long one ripple lasts, s. */
  duration: { type: 'f32', default: 1.2, min: 0.1, max: 5 }
} as const

export type RippleSchema = typeof schema

export interface RippleOptions {
  /** The element whose images ripple (its subtree's image records). */
  target: Target | Element
  /** Peak displacement, CSS px. Default 8. */
  amplitude?: number
  /** Ring width, CSS px. Default 24. */
  wavelength?: number
  /** CSS px per second. Default 360. */
  speed?: number
  /** Seconds. Default 1.2. */
  duration?: number
  enabled?: boolean
  name?: string
}

/** Ripples on the images in `opts.target`'s subtree. */
export function ripple(
  fx: Effects,
  opts: RippleOptions
): Material<RippleSchema> {
  const mat = fx.material({
    name: opts.name ?? 'ripple',
    target: opts.target,
    kinds: ['image'],
    fragment: FRAGMENT,
    params: schema,
    enabled: opts.enabled,
    update(m, time, ctx) {
      const newest = ctx.pointer?.clicks[0]
      // A click after the clock was held (reduced motion) is in its future.
      const age = newest ? time - newest.t : -1
      m.continuous = age >= 0 && age < m.params.duration
    }
  })
  applyOptions(mat.params, opts, [
    'amplitude',
    'wavelength',
    'speed',
    'duration'
  ])
  return mat
}

export const rippleDef = presetDef(
  { id: 'ripple', label: 'Ripple', scopes: ['element'], schema },
  ripple
)
