import { applyOptions } from '../define'
import type { Effects } from '../effects'
import type { Target } from '../target'
import type { Transition } from '../transition'

// Radial reveal: a page transition where the incoming page shows inside a
// circle that grows from a point, the outgoing page outside it.
//
// A Transition (fx.transition): its fragment reads both pages, `prev(uv)`
// the held snapshot of the outgoing one and `sample(uv)` the live,
// incoming one. As `progress` goes 0 → 1 the circle's radius grows from 0
// to past the farthest viewport corner from `center` (uv). Its edge is
// `soft` CSS px wide.
//
// Around the edge, within `band` px, both pages bend inward by up to
// `warp` px (a lens at the rim) and red and blue split by up to `fringe`
// px. Both scale with 4 × progress × (1 − progress): they peak half way
// and vanish at 0 and 1, so the ends are exactly the two pages.
//
// capture() centres the circle on the pointer (unless `fromPointer` is
// false), or on `at` when given one.

const FRAGMENT = /* wgsl */ `
// The two pages at uv for a circle of radius r around centre (CSS px):
// the incoming one inside, the outgoing one outside, soft at the edge.
fn rr_at(uv : vec2f, centre : vec2f, radius : f32) -> vec4f {
  let soft = max(params.soft, 1e-3);
  let outside = smoothstep(radius - soft, radius, length(uv * fx.viewport - centre));
  // Exact at either side (mix may round where it's 0 or 1).
  if (outside >= 1.0) {
    return prev(uv);
  }
  if (outside <= 0.0) {
    return sample(uv);
  }
  return mix(sample(uv), prev(uv), outside);
}

fn effect(uv : vec2f) -> vec4f {
  let centre = params.center * fx.viewport;          // CSS px
  // The farthest corner from the centre, plus the soft edge.
  let farthest = length(max(centre, fx.viewport - centre)) + max(params.soft, 1e-3);
  let progress = clamp(params.progress, 0.0, 1.0);
  let radius = progress * farthest;

  // How strongly this pixel bends: peaks on the edge and half way through.
  let fromCentre = uv * fx.viewport - centre;
  let distance = length(fromCentre);
  let outward = select(vec2f(0.0), fromCentre / max(distance, 1e-3), distance > 1e-3);
  let midway = 4.0 * progress * (1.0 - progress);
  let nearEdge = 1.0 - smoothstep(0.0, max(params.band, 1.0), abs(distance - radius));
  let bend = midway * nearEdge;

  // Bend inward, and split red and blue along the same line.
  let bent = uv - outward * params.warp * bend / fx.viewport;
  let fringe = outward * params.fringe * bend / fx.viewport;
  let red = rr_at(bent + fringe, centre, radius);
  let green = rr_at(bent, centre, radius);
  let blue = rr_at(bent - fringe, centre, radius);
  return vec4f(red.r, green.g, blue.b, max(max(red.a, green.a), blue.a));
}
`

const schema = {
  /** 0 the outgoing page, 1 the incoming page. */
  progress: { type: 'f32', default: 0, min: 0, max: 1 },
  /** Where the circle grows from, uv. capture() sets it. */
  center: { type: 'vec2', default: [0.5, 0.5] },
  /** The edge's softness, CSS px. */
  soft: { type: 'f32', default: 48, min: 0, max: 400 },
  /** The width of the bending band around the edge, CSS px. */
  band: { type: 'f32', default: 120, min: 1, max: 600 },
  /** The largest inward bend at the edge, CSS px. */
  warp: { type: 'f32', default: 24, min: 0, max: 200 },
  /** The largest red/blue split at the edge, CSS px. */
  fringe: { type: 'f32', default: 6, min: 0, max: 60 }
} as const

export type RadialRevealSchema = typeof schema

/** Where the circle grows from: an element's centre, a pointer or mouse
 * event's position, or a point in viewport CSS px. */
export type RevealOrigin =
  | Element
  | Target
  | MouseEvent
  | readonly [number, number]

export interface RadialReveal extends Transition<RadialRevealSchema> {
  /** Enable and hold a snapshot of the page now (Transition.capture),
   * with the circle centred on `at`, else the pointer (`fromPointer`),
   * else where `params.center` is. */
  capture(opts?: { at?: RevealOrigin }): Promise<void>
}

export interface RadialRevealOptions {
  /** Edge softness, CSS px. Default 48. */
  soft?: number
  /** Width of the bending band around the edge, CSS px. Default 120. */
  band?: number
  /** Largest inward bend at the edge, CSS px. Default 24. */
  warp?: number
  /** Largest red/blue split at the edge, CSS px. Default 6. */
  fringe?: number
  /** Default true: capture() centres the circle on the pointer (the
   * middle until it has moved). False: `params.center` as set. */
  fromPointer?: boolean
  /** ms settled() waits at most. Default 1500. */
  timeout?: number
  name?: string
}

const isTarget = (v: unknown): v is Target =>
  typeof v === 'object' && v !== null && 'rect' in v && 'found' in v

export function radialReveal(
  fx: Effects,
  opts: RadialRevealOptions = {}
): RadialReveal {
  const t = fx.transition({
    name: opts.name ?? 'radial-reveal',
    fragment: FRAGMENT,
    params: schema,
    timeout: opts.timeout
  })
  const p = t.params
  applyOptions(p, opts, ['soft', 'band', 'warp', 'fringe'])

  /** `at` in viewport CSS px, or null. */
  const pointOf = (at: RevealOrigin | undefined): [number, number] | null => {
    if (at instanceof MouseEvent) {
      return [at.clientX, at.clientY]
    }
    if (Array.isArray(at)) {
      return [at[0] ?? 0, at[1] ?? 0]
    }
    if (at) {
      const target = isTarget(at) ? at : fx.target(at as Element)
      if (target.found) {
        const r = target.rect
        const fixed = target.space === 'viewport'
        return [
          r.x + r.width / 2 - (fixed ? 0 : window.scrollX),
          r.y + r.height / 2 - (fixed ? 0 : window.scrollY)
        ]
      }
    }
    if (opts.fromPointer !== false && fx.pointer.seen) {
      return [fx.pointer.x, fx.pointer.y]
    }
    return null
  }

  const captureSnapshot = t.capture.bind(t)
  const reveal = t as RadialReveal
  reveal.capture = ({ at } = {}) => {
    const point = pointOf(at)
    if (point) {
      p.center = [point[0] / window.innerWidth, point[1] / window.innerHeight]
    }
    p.progress = 0
    return captureSnapshot()
  }
  return reveal
}
