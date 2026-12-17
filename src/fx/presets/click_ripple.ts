import { applyOptions, presetDef } from '../define'
import type { Effects } from '../effects'
import type { Layer } from '../layer'
import { CLICKS } from '../pointer'
import type { Target } from '../target'

// Click ripple: an expanding ring at each recent click.
//
// The pointer keeps its last CLICKS clicks (page position and time) in a
// ring buffer the shaders can read, so there's no event code here: a
// Layer of CLICKS quads, one per buffer slot, in document space (a ripple
// stays where it was clicked while the page scrolls). For click i, at
// t = age / `duration` (0..1):
//
// - the ring's radius grows to `radius` CSS px, fast then slowing
//   (ease-out: 1 − (1 − t)²),
// - it is `width` CSS px thick, anti-aliased,
// - and it fades linearly to nothing at t = 1.
//
// Slots with no click, or one that's over, collapse to a point and draw
// nothing. The layer keeps the frame loop running only while the newest
// ripple is.

const VERTEX = /* wgsl */ `
fn vertex(i : u32, corner : vec2f) -> Quad {
  var q : Quad;
  let click = pointer.clicks[i];                        // x, y (page), time
  let t = (fx.time - click.z) / max(params.duration, 1e-3);
  let alive = f32(i) < pointer.clicks_n && t >= 0.0 && t < 1.0;
  // Big enough for the final ring; a point (no fragments) when not alive.
  let size = select(0.0, max(params.radius, 1.0) + params.width, alive);
  let centred = corner * 2.0 - 1.0;
  q.pos = click.xy + centred * size;
  q.uv = centred * size;                                // CSS px from the click
  q.extra = vec4f(t, 0.0, 0.0, 0.0);
  return q;
}
`

const FRAGMENT = /* wgsl */ `
fn fragment(q : Quad, i : u32) -> vec4f {
  let t = q.extra.x;
  let grown = 1.0 - (1.0 - t) * (1.0 - t);              // ease-out
  // Distance from the ring's middle line, minus half its width: <= 0 on it.
  let fromRing = abs(length(q.uv) - grown * params.radius) - params.width * 0.5;
  let coverage = clamp(0.5 - fromRing * fx.dpr, 0.0, 1.0);
  let alpha = coverage * (1.0 - t) * params.color.a;
  return vec4f(params.color.rgb * alpha, alpha);
}
`

export const schema = {
  /** The ring's final radius, CSS px. */
  radius: { type: 'f32', default: 80, min: 4, max: 600 },
  /** The ring's thickness, CSS px. */
  width: { type: 'f32', default: 2, min: 0.5, max: 40 },
  /** How long a ripple runs, s. */
  duration: { type: 'f32', default: 0.6, min: 0.05, max: 5 },
  color: { type: 'color', default: '#ffffff' }
} as const

export type ClickRippleSchema = typeof schema

export interface ClickRippleOptions {
  /** Final ring radius, CSS px. Default 80. */
  radius?: number
  /** Ring width, CSS px. Default 2. */
  width?: number
  /** Seconds. Default 0.6. */
  duration?: number
  color?: string | number[]
  /** Default 'above'. */
  place?: 'above' | 'below' | { after: Target | Element }
  enabled?: boolean
  name?: string
}

export function clickRipple(
  fx: Effects,
  opts: ClickRippleOptions = {}
): Layer<ClickRippleSchema> {
  const layer = fx.layer({
    name: opts.name ?? 'clickRipple',
    count: CLICKS,
    stride: 1,
    space: 'doc',
    place: opts.place ?? 'above',
    vertex: VERTEX,
    fragment: FRAGMENT,
    params: schema,
    enabled: opts.enabled,
    // Run frames only while the newest click's ripple is alive.
    update(l, time, ctx) {
      const newest = ctx.pointer?.clicks[0]
      // A click after the clock was held (reduced motion) is in its future.
      const age = newest ? time - newest.t : -1
      l.continuous = age >= 0 && age < l.params.duration
    }
  })
  applyOptions(layer.params, opts, ['radius', 'width', 'duration', 'color'])
  return layer
}

export const clickRippleDef = presetDef(
  { id: 'clickRipple', label: 'Click ripple', scopes: ['page'], schema },
  clickRipple
)
