import { presetDef, type Targeted } from '../define'
import type { Effects, Pass } from '../effects'
import type { Target } from '../target'

// Blur: a Gaussian blur of the page (a fullscreen pass) or of one element
// (a region pass, with `target`).
//
// A 2D Gaussian is separable: blurring along x and then along y gives the
// same result as the full 2D kernel for a fraction of the taps. So the
// pass has three stages sharing one `radius` param:
//
//   1. blur along x
//   2. blur along y
//   3. copy (the last stage of a downsampled pass writes full resolution)
//
// `radius` is the kernel's reach in CSS px; σ = radius / 3, so the
// weights have fallen to about 1% at the reach.
//
// Cost control:
// - From DOWNSAMPLE_AT device px of radius the two blur stages run at half
//   resolution and the copy upsamples (bilinear) to full: a quarter of the
//   pixels and half the taps, for a kernel too wide to show the
//   difference. From QUARTER_AT, at a quarter (a sixteenth of the pixels).
// - Taps are one per source or target texel, whichever is coarser, capped
//   at MAX_TAPS per side and spread evenly past that; the sampler's
//   bilinear filter covers the gaps.
// - As a region pass its `key` is the radius in steps (half a device px up
//   to 8, then 5%): a group around the element keeps its texture while an
//   animated radius stays within a step, drawn at most a step behind.

const MAX_TAPS = 16
const DOWNSAMPLE_AT = 8
const QUARTER_AT = 24

/** The radius step (PassOptions.key) for `r` device px. */
export function radiusStep(r: number): number {
  if (!(r >= 0.5)) {
    return 0
  }
  if (r < DOWNSAMPLE_AT) {
    return Math.round(r * 2)
  }
  return 100 + Math.round(Math.log(r / DOWNSAMPLE_AT) / Math.log(1.05))
}

/** One blur stage along `dir` (a WGSL vec2f: x or y). */
const axis = (dir: string): string => /* wgsl */ `
fn effect(uv : vec2f) -> vec4f {
  let reach = params.radius * fx.dpr;            // device px
  if (reach < 0.5) {
    return sample(uv);
  }
  let sigma = reach / 3.0;
  // Device px per texel at this stage (> 1 when downsampled).
  let texel = max(max(fx.scale, fx.src_scale), 1.0);
  let taps = min(i32(ceil(reach / texel)), ${MAX_TAPS});
  let spacing = reach / f32(taps);               // device px between taps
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

const copy = /* wgsl */ `
fn effect(uv : vec2f) -> vec4f {
  return sample(uv);
}
`

export const schema = {
  /** The kernel's reach, CSS px (0: off). */
  radius: { type: 'f32', default: 8, min: 0, max: 64 }
} as const

export type BlurSchema = typeof schema

export interface BlurOptions extends Targeted {
  /** CSS px. Default 8. */
  radius?: number
  enabled?: boolean
  name?: string
  /** The older name for `target`. */
  region?: Target | Element
}

export function blur(fx: Effects, opts: BlurOptions = {}): Pass<BlurSchema> {
  const pass = fx.pass({
    name: opts.name ?? 'blur',
    fragment: [axis('vec2f(1.0, 0.0)'), axis('vec2f(0.0, 1.0)'), copy],
    params: schema,
    radius: (p) => p.radius,
    downsample: (p, dpr) => {
      const reach = p.radius * dpr
      return reach >= QUARTER_AT ? 4 : reach >= DOWNSAMPLE_AT ? 2 : 1
    },
    // Under half a device px the stages sample their input as is.
    idle: (p, dpr) => p.radius * dpr < 0.5,
    key: (p, dpr) => radiusStep(p.radius * dpr),
    enabled: opts.enabled,
    region: opts.target ?? opts.region
  })
  if (opts.radius !== undefined) {
    pass.params.radius = opts.radius
  }
  return pass
}

export const blurDef = presetDef(
  { id: 'blur', label: 'Blur', scopes: ['page', 'element'], schema },
  blur
)
