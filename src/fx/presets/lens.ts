import { applyOptions, presetDef, type Targeted } from '../define'
import type { Effects, Pass } from '../effects'
import type { Target } from '../target'

// Lens: a fisheye around the pointer (or a fixed centre).
//
// Within `radius` CSS px of the centre (the eased pointer follower, or
// `center` in uv with followPointer off), each pixel reads the page from
// nearer the centre:
//
//   source = centre + offset × (1 − strength × (1 − t²)),  t = distance / radius
//
// so the middle (t = 0) is magnified by up to `strength`, and content
// toward the rim (t → 1) is squeezed: text near the edge bends round it.
// Near the rim, red and blue split radially by up to `fringe` CSS px
// (starting at 0.6 × radius), fading out over `edge` px past the rim.
// Outside that the page is unchanged; `radius` 0 turns it off.

const FRAGMENT = /* wgsl */ `
fn effect(uv : vec2f) -> vec4f {
  let here = uv * fx.viewport;                        // CSS px
  var centre = params.center * fx.viewport;
  if (params.followPointer > 0.5 && pointer.seen > 0.5) {
    centre = viewport_to_uv(pointer.follow) * fx.viewport;
  }
  let lensRadius = params.radius;
  let fromCentre = here - centre;
  let distance = length(fromCentre);
  if (lensRadius <= 0.0 || distance >= lensRadius + params.edge) {
    return sample(uv);
  }

  // Inside the rim: read from nearer the centre.
  var source = here;
  if (distance < lensRadius) {
    let t = distance / lensRadius;
    source = centre + fromCentre * (1.0 - params.strength * (1.0 - t * t));
  }

  // The fringe: strongest at the rim, none before 0.6 × radius or past
  // the edge.
  let outward = select(vec2f(0.0), fromCentre / max(distance, 1e-3), distance > 1e-3);
  let fringeWeight = smoothstep(lensRadius * 0.6, lensRadius, distance)
    * (1.0 - smoothstep(lensRadius, lensRadius + max(params.edge, 1e-3), distance));
  let fringe = outward * params.fringe * fringeWeight;

  let red = sample((source + fringe) / fx.viewport);
  let green = sample(source / fx.viewport);
  let blue = sample((source - fringe) / fx.viewport);
  return vec4f(red.r, green.g, blue.b, max(max(red.a, green.a), blue.a));
}
`

export const schema = {
  /** The lens's radius, CSS px (0: off). */
  radius: { type: 'f32', default: 160, min: 0, max: 2000 },
  /** Magnification at the centre: 0 none, toward 1 strong. */
  strength: { type: 'f32', default: 0.4, min: 0, max: 0.95 },
  /** The largest red/blue split near the rim, CSS px. */
  fringe: { type: 'f32', default: 4, min: 0, max: 40 },
  /** CSS px outside the rim over which the fringe fades. */
  edge: { type: 'f32', default: 24, min: 0, max: 200 },
  /** 1: centred on the eased pointer follower; 0: on `center`. */
  followPointer: { type: 'f32', default: 1, min: 0, max: 1 },
  /** The centre without the pointer, uv. */
  center: { type: 'vec2', default: [0.5, 0.5] }
} as const

export type LensSchema = typeof schema

export interface LensOptions extends Targeted {
  /** CSS px. Default 160. */
  radius?: number
  /** Default 0.4. */
  strength?: number
  /** Largest red/blue split at the rim, CSS px. Default 4. */
  fringe?: number
  /** Default 24. */
  edge?: number
  /** Default true: centred on the eased pointer follower. */
  followPointer?: boolean
  /** Centre in uv when not following the pointer. */
  center?: [number, number]
  enabled?: boolean
  name?: string
  /** The older name for `target`. */
  region?: Target | Element
}

export function lens(fx: Effects, opts: LensOptions = {}): Pass<LensSchema> {
  const pass = fx.pass({
    name: opts.name ?? 'lens',
    fragment: FRAGMENT,
    params: schema,
    // Magnifying samples move inward; the fringe reaches out by `fringe`.
    radius: (p) => p.fringe,
    enabled: opts.enabled,
    region: opts.target ?? opts.region
  })
  if (opts.followPointer === false) {
    pass.params.followPointer = 0
  }
  applyOptions(pass.params, opts, [
    'radius',
    'strength',
    'fringe',
    'edge',
    'center'
  ])
  return pass
}

export const lensDef = presetDef(
  { id: 'lens', label: 'Lens', scopes: ['page', 'element'], schema },
  lens
)
