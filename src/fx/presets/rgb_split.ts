import { applyOptions, presetDef, type Targeted } from '../define'
import type { Effects, Pass } from '../effects'
import type { Target } from '../target'

// RGB split (chromatic aberration): the red channel is read `amount` CSS
// px one way, blue the other way, green in place, so edges get coloured
// fringes.
//
// The direction of the split:
// - radial (`mode` 0): along the line from a centre (`center` in uv, or
//   the eased pointer follower with `followPointer`), growing with
//   distance from it until it reaches `amount` at `reach` CSS px.
// - linear (`mode` 1): along `direction` everywhere, at `amount`.
//
// With `radius` > 0 the split also fades out by `radius` CSS px from the
// centre. Alpha is the largest of the three reads, so the fringes show
// over transparent areas too.

const FRAGMENT = /* wgsl */ `
fn effect(uv : vec2f) -> vec4f {
  let here = uv * fx.viewport;                    // CSS px
  var centre = params.center * fx.viewport;
  if (params.followPointer > 0.5 && pointer.seen > 0.5) {
    centre = viewport_to_uv(pointer.follow) * fx.viewport;
  }
  let fromCentre = here - centre;
  let distance = length(fromCentre);

  // The red channel's offset, CSS px (blue gets the opposite).
  var offset = params.direction * params.amount;
  if (params.mode < 0.5) {
    let outward = select(vec2f(0.0), fromCentre / max(distance, 1e-3), distance > 1e-3);
    offset = outward * params.amount * clamp(distance / max(params.reach, 1.0), 0.0, 1.0);
  }
  if (params.radius > 0.0) {
    offset *= 1.0 - smoothstep(0.0, params.radius, distance);
  }

  let offsetUv = offset * fx.dpr * fx.texel;
  let red = sample(uv + offsetUv);
  let green = sample(uv);
  let blue = sample(uv - offsetUv);
  return vec4f(red.r, green.g, blue.b, max(max(red.a, green.a), blue.a));
}
`

export const schema = {
  /** The largest channel offset, CSS px. */
  amount: { type: 'f32', default: 6, min: 0, max: 60 },
  /** Radial: the distance from the centre at which the offset reaches
   * `amount`, CSS px. */
  reach: { type: 'f32', default: 600, min: 1, max: 2000 },
  /** The distance from the centre where the split has faded out, CSS px
   * (0: no limit). */
  radius: { type: 'f32', default: 0, min: 0, max: 2000 },
  /** 0 radial, 1 linear. */
  mode: { type: 'f32', default: 0, min: 0, max: 1 },
  /** 1: centre on the eased pointer follower instead of `center`. */
  followPointer: { type: 'f32', default: 0, min: 0, max: 1 },
  /** Radial centre, uv (0..1 across the viewport or the element). */
  center: { type: 'vec2', default: [0.5, 0.5] },
  /** Linear: the unit direction of the red offset. */
  direction: { type: 'vec2', default: [1, 0] }
} as const

export type RgbSplitSchema = typeof schema

export interface RgbSplitOptions extends Targeted {
  /** Largest channel offset, CSS px. Default 6. */
  amount?: number
  reach?: number
  radius?: number
  /** 'radial' (default) or 'linear'. */
  mode?: 'radial' | 'linear'
  /** Centre on the eased pointer follower instead of `center`. */
  followPointer?: boolean
  /** Radial centre in uv. Default the middle. */
  center?: [number, number]
  /** Linear direction. Default [1, 0]. */
  direction?: [number, number]
  enabled?: boolean
  name?: string
  /** The older name for `target`. */
  region?: Target | Element
}

export function rgbSplit(
  fx: Effects,
  opts: RgbSplitOptions = {}
): Pass<RgbSplitSchema> {
  const pass = fx.pass({
    name: opts.name ?? 'rgb-split',
    fragment: FRAGMENT,
    params: schema,
    radius: (p) => p.amount,
    enabled: opts.enabled,
    region: opts.target ?? opts.region
  })
  const p = pass.params
  if (opts.mode === 'linear') {
    p.mode = 1
  }
  if (opts.followPointer) {
    p.followPointer = 1
  }
  applyOptions(p, opts, ['amount', 'reach', 'radius', 'center', 'direction'])
  return pass
}

export const rgbSplitDef = presetDef(
  { id: 'rgbSplit', label: 'RGB split', scopes: ['page', 'element'], schema },
  rgbSplit
)
