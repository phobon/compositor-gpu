import { applyOptions, presetDef, type Targeted } from '../define'
import type { Effects, Pass } from '../effects'
import type { Target } from '../target'

// Glitch slices: the page (or, with `target`, one element) cut into
// horizontal bands, some of which jump sideways with their colours
// pulled apart.
//
// - Bands are about `height` CSS px tall. Their boundaries are jittered
//   per group of three bands, so they don't line up in a regular grid.
// - A `density` share of the bands (picked at random) shift sideways by up
//   to `amount` CSS px, either way; in those, red and blue split a further
//   `split` px apart in the direction of the shift.
// - The random pattern changes `rate` times a second (0 holds it); `seed`
//   picks a different pattern.
//
// Tween `amount` and `split` to 0 to settle it.

const FRAGMENT = /* wgsl */ `
// A repeatable 0..1 random number per point.
fn gls_hash(p : vec2f) -> f32 {
  let q = fract(p * vec2f(127.1, 311.7));
  return fract(sin(dot(q, vec2f(12.9898, 78.233)) + q.x * q.y) * 43758.5453);
}

fn effect(uv : vec2f) -> vec4f {
  let here = uv * fx.viewport;                      // CSS px
  let bandHeight = max(params.height, 1.0);
  // Which random pattern is showing now.
  let tick = floor(fx.time * params.rate) + params.seed;

  // Shift y by a random amount per group of three bands, then find the
  // band: boundaries vary from group to group.
  let groupJitter = gls_hash(vec2f(floor(here.y / (bandHeight * 3.0)), tick)) * bandHeight;
  let band = floor((here.y + groupJitter) / bandHeight);

  if (gls_hash(vec2f(band, tick + 0.37)) >= params.density) {
    return sample(uv);
  }

  // This band's shift: -1..1 of amount, and the colour split along it.
  let shift = gls_hash(vec2f(band + 11.0, tick)) * 2.0 - 1.0;
  let cssPxInUv = fx.dpr * fx.texel.x;
  let x = shift * params.amount * cssPxInUv;
  let splitUv = params.split * cssPxInUv * sign(shift);
  let red = sample(uv + vec2f(x + splitUv, 0.0));
  let green = sample(uv + vec2f(x, 0.0));
  let blue = sample(uv + vec2f(x - splitUv, 0.0));
  return vec4f(red.r, green.g, blue.b, max(max(red.a, green.a), blue.a));
}
`

export const schema = {
  /** The largest sideways shift, CSS px. */
  amount: { type: 'f32', default: 24, min: 0, max: 200 },
  /** Band height, CSS px. */
  height: { type: 'f32', default: 14, min: 1, max: 200 },
  /** The share of bands that shift, 0..1. */
  density: { type: 'f32', default: 0.3, min: 0, max: 1 },
  /** Extra red/blue offset in shifted bands, CSS px. */
  split: { type: 'f32', default: 4, min: 0, max: 40 },
  /** New patterns per second (0: hold). */
  rate: { type: 'f32', default: 12, min: 0, max: 60 },
  /** Picks the pattern. */
  seed: { type: 'f32', default: 0, min: 0, max: 1000 }
} as const

export type GlitchSlicesSchema = typeof schema

export interface GlitchSlicesOptions extends Targeted {
  /** Largest sideways shift, CSS px. Default 24. */
  amount?: number
  /** Band height, CSS px. Default 14. */
  height?: number
  /** Share of bands shifted, 0..1. Default 0.3. */
  density?: number
  /** Extra red/blue offset in shifted bands, CSS px. Default 4. */
  split?: number
  /** Reseeds per second; 0 holds the pattern. Default 12. */
  rate?: number
  seed?: number
  enabled?: boolean
  /** Default true (the pattern reseeds with time). */
  continuous?: boolean
  name?: string
  /** The older name for `target`. */
  region?: Target | Element
}

export function glitchSlices(
  fx: Effects,
  opts: GlitchSlicesOptions = {}
): Pass<GlitchSlicesSchema> {
  const pass = fx.pass({
    name: opts.name ?? 'glitch-slices',
    fragment: FRAGMENT,
    params: schema,
    radius: (p) => p.amount + p.split,
    enabled: opts.enabled,
    continuous: opts.continuous ?? true,
    region: opts.target ?? opts.region
  })
  applyOptions(pass.params, opts, [
    'amount',
    'height',
    'density',
    'split',
    'rate',
    'seed'
  ])
  return pass
}

export const glitchSlicesDef = presetDef(
  {
    id: 'glitchSlices',
    label: 'Glitch slices',
    scopes: ['page', 'element'],
    schema
  },
  glitchSlices
)
