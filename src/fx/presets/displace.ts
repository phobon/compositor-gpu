import { applyOptions, presetDef, type Targeted } from '../define'
import type { Effects, Pass } from '../effects'
import type { Target } from '../target'

// Displace: the page (or, with `target`, one element) wobbles, as if seen
// through moving glass.
//
// Each pixel reads the scene from a little way off:
//
// 1. Drift: a smooth random vector field (value noise, two channels) with
//    features about `scale` CSS px across, scrolling at `speed` (feature
//    widths per second), scaled to `strength` CSS px.
// 2. Pointer (with `pointerStrength` > 0): within `pointerRadius` CSS px
//    of the eased pointer follower, an extra offset fading to 0 at the
//    radius. `mode` 0 is a lens: the offset grows with distance from the
//    follower (so the middle magnifies without folding; it peaks near
//    0.26 × pointerStrength). `mode` 1 is a push: a constant outward shove
//    of pointerStrength px, which folds through the centre.
//
// Positions are in CSS px so features keep their size at any dpr.

const FRAGMENT = /* wgsl */ `
// A repeatable 0..1 random number per integer lattice point.
fn dsp_hash(p : vec2f) -> f32 {
  let q = fract(p * vec2f(127.1, 311.7));
  return fract(sin(dot(q, vec2f(12.9898, 78.233)) + q.x * q.y) * 43758.5453);
}

// Value noise: the four surrounding lattice values, blended smoothly.
fn dsp_noise(p : vec2f) -> f32 {
  let cell = floor(p);
  let inCell = fract(p);
  let blend = inCell * inCell * (3.0 - 2.0 * inCell);
  let topLeft = dsp_hash(cell);
  let topRight = dsp_hash(cell + vec2f(1.0, 0.0));
  let bottomLeft = dsp_hash(cell + vec2f(0.0, 1.0));
  let bottomRight = dsp_hash(cell + vec2f(1.0, 1.0));
  return mix(mix(topLeft, topRight, blend.x), mix(bottomLeft, bottomRight, blend.x), blend.y);
}

fn effect(uv : vec2f) -> vec4f {
  // CSS px within the viewport (or the region's box).
  let here = uv * fx.viewport;

  // 1. Drift: two noise channels as a vector in -1..1, times strength.
  let noisePos = here / max(params.scale, 1.0) + vec2f(fx.time * params.speed);
  let drift = vec2f(dsp_noise(noisePos), dsp_noise(noisePos + vec2f(17.3, 9.1))) * 2.0 - 1.0;
  var offset = drift * params.strength;

  // 2. Pointer warp around the follower.
  if (params.pointerStrength > 0.0 && pointer.seen > 0.5) {
    let radius = max(params.pointerRadius, 1.0);
    let follower = viewport_to_uv(pointer.follow) * fx.viewport;
    let fromFollower = here - follower;
    let falloff = 1.0 - smoothstep(0.0, radius, length(fromFollower));
    if (params.mode < 0.5) {
      // Lens: grows with distance, fades out by the radius.
      offset += fromFollower * falloff * params.pointerStrength / radius;
    } else {
      // Push: a constant-strength outward shove, fading by the radius.
      let distance = length(fromFollower);
      let outward = select(vec2f(0.0), fromFollower / max(distance, 1e-3), distance > 1e-3);
      offset += outward * falloff * params.pointerStrength;
    }
  }
  // CSS px to uv: × dpr to device px, × texel to uv.
  return sample(uv - offset * fx.dpr * fx.texel);
}
`

export const schema = {
  /** How far the drift moves things, CSS px. */
  strength: { type: 'f32', default: 6, min: 0, max: 40 },
  /** The drift's feature size, CSS px. */
  scale: { type: 'f32', default: 80, min: 4, max: 400 },
  /** How fast the drift moves, feature widths per second. */
  speed: { type: 'f32', default: 0.3, min: 0, max: 4 },
  /** The pointer warp's strength, CSS px (0: off). */
  pointerStrength: { type: 'f32', default: 0, min: 0, max: 80 },
  /** How far from the pointer the warp reaches, CSS px. */
  pointerRadius: { type: 'f32', default: 160, min: 8, max: 600 },
  /** Pointer warp: 0 lens, 1 radial push. */
  mode: { type: 'f32', default: 0, min: 0, max: 1 }
} as const

export type DisplaceSchema = typeof schema

export interface DisplaceOptions extends Targeted {
  strength?: number
  scale?: number
  speed?: number
  pointerStrength?: number
  pointerRadius?: number
  /** 'lens' (default) or 'push'. */
  mode?: 'lens' | 'push'
  enabled?: boolean
  /** Default true: the noise drifts with time. */
  continuous?: boolean
  name?: string
  /** The older name for `target`. */
  region?: Target | Element
}

export function displace(
  fx: Effects,
  opts: DisplaceOptions = {}
): Pass<DisplaceSchema> {
  const pass = fx.pass({
    name: opts.name ?? 'displace',
    fragment: FRAGMENT,
    params: schema,
    // Samples reach at most strength + pointerStrength CSS px.
    radius: (p) => p.strength + p.pointerStrength,
    enabled: opts.enabled,
    continuous: opts.continuous ?? true,
    region: opts.target ?? opts.region
  })
  if (opts.mode === 'push') {
    pass.params.mode = 1
  }
  applyOptions(pass.params, opts, [
    'strength',
    'scale',
    'speed',
    'pointerStrength',
    'pointerRadius'
  ])
  return pass
}

export const displaceDef = presetDef(
  { id: 'displace', label: 'Displace', scopes: ['page', 'element'], schema },
  displace
)
