import { applyOptions, presetDef, type Targeted } from '../define'
import type { Effects, Pass } from '../effects'
import type { Target } from '../target'

// Progressive blur: a Gaussian blur whose radius grows toward chosen edges
// of the viewport (or, with `target`, of an element's border box).
//
// Each pixel's blur amount (0..1) comes from how close it is to the
// weighted edges:
//
// - Each edge (top, right, bottom, left) has a weight in `edges`. Its ramp
//   goes from 0 at `width` (a uv fraction: x for left/right, y for
//   top/bottom) inside the edge to 1 at the edge, times its weight.
// - The side ramps (left/right) and the top/bottom ramps are combined:
//   `corners` 0 takes the larger of the two (bands along every weighted
//   edge), 1 multiplies them (only where a side meets the top or bottom).
// - The result is raised to `curve` (> 1 keeps the start sharp longer).
//
// That amount scales `radius` (CSS px). The blur is separable, x then y,
// and each axis uses the radius at the pixel it writes: the usual
// approximation for a blur whose radius varies.

const MAX_TAPS = 24

/** pb_amount(uv): the blur amount 0..1 at uv. */
const AMOUNT = /* wgsl */ `
fn pb_amount(uv : vec2f) -> f32 {
  let width = max(params.width, vec2f(1e-4));
  // Distance to each edge (top, right, bottom, left) in its ramp's width,
  // turned into 0 (at the ramp's start) .. 1 (at the edge), weighted.
  let toEdge = vec4f(uv.y, 1.0 - uv.x, 1.0 - uv.y, uv.x) / width.yxyx;
  let ramps = clamp(1.0 - toEdge, vec4f(0.0), vec4f(1.0)) * params.edges;
  let sides = max(ramps.y, ramps.w);
  let topBottom = max(ramps.x, ramps.z);
  let amount = mix(max(sides, topBottom), sides * topBottom, clamp(params.corners, 0.0, 1.0));
  return pow(amount, max(params.curve, 0.01));
}
`

/** One blur stage along `dir` (a WGSL vec2f: x or y). */
const axis = (dir: string): string => /* wgsl */ `
${AMOUNT}
fn effect(uv : vec2f) -> vec4f {
  let reach = params.radius * fx.dpr * pb_amount(uv);   // device px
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

export const schema = {
  /** The blur's reach where the amount is 1, CSS px. */
  radius: { type: 'f32', default: 16, min: 0, max: 64 },
  /** Weight per edge: top, right, bottom, left (0 off, 1 full). */
  edges: { type: 'vec4', default: [0, 1, 1, 1] },
  /** Ramp widths as uv fractions: x (left/right), y (top/bottom). */
  width: { type: 'vec2', default: [0.25, 0.4] },
  /** 0: bands along each weighted edge; 1: only the corners where a side
   * meets the top or bottom. */
  corners: { type: 'f32', default: 1, min: 0, max: 1 },
  /** Exponent on the amount: > 1 keeps the start sharp longer. */
  curve: { type: 'f32', default: 1.5, min: 0.25, max: 4 }
} as const

export type ProgressiveBlurSchema = typeof schema

export interface ProgressiveBlurOptions extends Targeted {
  /** CSS px at full strength. Default 16. */
  radius?: number
  /** Weight per edge: top, right, bottom, left. Default [0, 1, 1, 1]. */
  edges?: [number, number, number, number]
  /** Ramp width as a uv fraction for the left/right and top/bottom
   * edges. Default [0.25, 0.4]. */
  width?: [number, number]
  /** 0: bands along each weighted edge; 1: only where a side edge meets
   * the top/bottom one. Default 1 (with the default edges: the bottom
   * corners). */
  corners?: number
  /** Exponent on the ramp; > 1 keeps the start sharp longer. Default 1.5. */
  curve?: number
  enabled?: boolean
  name?: string
  /** The older name for `target`. */
  region?: Target | Element
}

export function progressiveBlur(
  fx: Effects,
  opts: ProgressiveBlurOptions = {}
): Pass<ProgressiveBlurSchema> {
  const pass = fx.pass({
    name: opts.name ?? 'progressive-blur',
    fragment: [axis('vec2f(1.0, 0.0)'), axis('vec2f(0.0, 1.0)')],
    params: schema,
    radius: (p) => p.radius,
    enabled: opts.enabled,
    region: opts.target ?? opts.region
  })
  applyOptions(pass.params, opts, [
    'radius',
    'edges',
    'width',
    'corners',
    'curve'
  ])
  return pass
}

export const progressiveBlurDef = presetDef(
  {
    id: 'progressiveBlur',
    label: 'Progressive blur',
    scopes: ['page', 'element'],
    schema
  },
  progressiveBlur
)
