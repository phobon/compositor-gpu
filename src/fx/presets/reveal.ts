import { applyOptions, presetDef } from '../define'
import type { Effects, Pass } from '../effects'
import type { Target } from '../target'

// Reveal: an element's entrance, as one region pass driven by `progress`
// (0 hidden, 1 settled).
//
// With e = (1 − progress)², which falls from 1 to 0 and slows at the end,
// every distortion below is scaled by e, so they all clear together:
//
// - blur: a Gaussian of `blur` × e CSS px (two stages, x then y);
// - colour split: red and blue `split` × e px apart;
// - slices: horizontal bands `height` px tall, a `density` share of them
//   shifted sideways by up to `glitch` × e px (the pattern picked by
//   `seed`; vary it per element);
// - wash: mixed toward `washColor` by `wash` × e.
//
// The element also fades in over the first `fade` of progress. Tween
// progress (GSAP, Motion, a config trigger; stagger several), then disable
// or destroy the pass at 1: every term is zero there, but the element
// still renders through its own texture while the pass is enabled.

const MAX_TAPS = 12

/** rv_e(): e = (1 − progress)². */
const AMOUNT = /* wgsl */ `
fn rv_e() -> f32 {
  let remaining = 1.0 - clamp(params.progress, 0.0, 1.0);
  return remaining * remaining;
}
`

/** One blur stage along `dir` (a WGSL vec2f: x or y). */
const axis = (dir: string): string => /* wgsl */ `${AMOUNT}
fn effect(uv : vec2f) -> vec4f {
  let reach = params.blur * rv_e() * fx.dpr;         // device px
  if (reach < 0.5) {
    return sample(uv);
  }
  let sigma = reach / 3.0;
  let taps = min(i32(ceil(reach)), ${MAX_TAPS});
  let spacing = reach / f32(taps);
  let stepUv = ${dir} * fx.texel * spacing;
  var sum = vec4f(0.0);
  var weights = 0.0;
  for (var i = -taps; i <= taps; i++) {
    let x = f32(i) * spacing;
    let weight = exp(-0.5 * x * x / (sigma * sigma));
    sum += weight * sample(uv + stepUv * f32(i));
    weights += weight;
  }
  return sum / weights;
}
`

/** The last stage: slices, colour split, wash and fade. */
const FINISH = /* wgsl */ `${AMOUNT}
// A repeatable 0..1 random number per point.
fn rv_hash(p : vec2f) -> f32 {
  let q = fract(p * vec2f(127.1, 311.7));
  return fract(sin(dot(q, vec2f(12.9898, 78.233)) + q.x * q.y) * 43758.5453);
}

fn effect(uv : vec2f) -> vec4f {
  let e = rv_e();
  let here = uv * fx.viewport;                       // CSS px in the box
  let cssPxInUv = fx.dpr * fx.texel.x;

  // Slices: this pixel's band, and whether (and how far) it's shifted.
  var shift = 0.0;
  let band = floor(here.y / max(params.height, 1.0));
  if (rv_hash(vec2f(band, params.seed)) < params.density) {
    shift = (rv_hash(vec2f(band + 7.0, params.seed)) * 2.0 - 1.0) * params.glitch * e * cssPxInUv;
  }

  // Colour split around the shifted position.
  let split = params.split * e * cssPxInUv;
  let red = sample(uv + vec2f(shift + split, 0.0));
  let green = sample(uv + vec2f(shift, 0.0));
  let blue = sample(uv + vec2f(shift - split, 0.0));
  var colour = vec4f(red.r, green.g, blue.b, max(max(red.a, green.a), blue.a));

  // Wash toward washColor (premultiplied by the pixel's alpha).
  let wash = params.wash * e * params.washColor.a;
  colour = vec4f(mix(colour.rgb, params.washColor.rgb * colour.a, wash), colour.a);

  return colour * smoothstep(0.0, max(params.fade, 1e-3), params.progress);
}
`

export const schema = {
  /** 0 hidden, 1 settled. */
  progress: { type: 'f32', default: 0, min: 0, max: 1 },
  /** The starting blur, CSS px. */
  blur: { type: 'f32', default: 12, min: 0, max: 48 },
  /** The starting red/blue split, CSS px. */
  split: { type: 'f32', default: 8, min: 0, max: 40 },
  /** The starting slice shift, CSS px. */
  glitch: { type: 'f32', default: 24, min: 0, max: 120 },
  /** Slice height, CSS px. */
  height: { type: 'f32', default: 10, min: 1, max: 100 },
  /** The share of slices shifted. */
  density: { type: 'f32', default: 0.35, min: 0, max: 1 },
  /** The starting mix toward `washColor`. */
  wash: { type: 'f32', default: 0, min: 0, max: 1 },
  /** The share of progress the fade-in takes. */
  fade: { type: 'f32', default: 0.35, min: 0, max: 1 },
  /** Picks the slice pattern. */
  seed: { type: 'f32', default: 0, min: 0, max: 1000 },
  washColor: { type: 'color', default: '#ffffff' }
} as const

export type RevealSchema = typeof schema

export interface RevealOptions {
  /** The element to reveal (a region pass on it). */
  target: Target | Element
  /** Default 0 (hidden). */
  progress?: number
  /** Starting blur, CSS px. Default 12. */
  blur?: number
  /** Starting red/blue split, CSS px. Default 8. */
  split?: number
  /** Starting slice shift, CSS px. Default 24. */
  glitch?: number
  /** Slice height, CSS px. Default 10. */
  height?: number
  /** Share of slices shifted. Default 0.35. */
  density?: number
  /** Starting mix toward washColor (a white-out), 0..1. Default 0. */
  wash?: number
  washColor?: string | number[]
  /** Share of progress the fade-in takes. Default 0.35. */
  fade?: number
  /** Picks the slice pattern (vary it per element). */
  seed?: number
  /** Default true. */
  enabled?: boolean
  name?: string
}

export function reveal(fx: Effects, opts: RevealOptions): Pass<RevealSchema> {
  const pass = fx.pass({
    name: opts.name ?? 'reveal',
    fragment: [axis('vec2f(1.0, 0.0)'), axis('vec2f(0.0, 1.0)'), FINISH],
    params: schema,
    // The starting reach (constant, so the group texture keeps its size).
    radius: (p) => Math.max(p.blur, p.glitch + p.split),
    enabled: opts.enabled,
    region: opts.target
  })
  applyOptions(pass.params, opts, [
    'progress',
    'blur',
    'split',
    'glitch',
    'height',
    'density',
    'wash',
    'fade',
    'seed',
    'washColor'
  ])
  return pass
}

export const revealDef = presetDef(
  { id: 'reveal', label: 'Reveal', scopes: ['element'], schema },
  reveal
)
