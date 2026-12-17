import { applyOptions, presetDef } from '../define'
import type { Effects, Pass } from '../effects'

// Edge lens: the page swells as it scrolls in at the top and out at the
// bottom of the viewport.
//
// A band along the top edge (`topBand` × the viewport's height) and one
// along the bottom (`bottomBand` ×) magnify toward that edge's middle by
// up to `top` / `bottom`. The magnification fades in from the band's inner
// edge (smoothly), so the middle of the page is untouched.
//
// It's fixed to the viewport: with the default page-anchored canvas the
// bands lag a frame behind momentum scrolling, so pair it with
// `canvasPin: 'viewport'`.

const FRAGMENT = /* wgsl */ `
// Magnify toward (the viewport's middle, edgeY) by up to strength, as
// depth (0 at the band's inner edge, 1 at the viewport's edge) grows.
fn edge_lens(p : vec2f, edgeY : f32, depth : f32, strength : f32, viewport : vec2f) -> vec2f {
  let amount = smoothstep(0.0, 1.0, clamp(depth, 0.0, 1.0));
  let centre = vec2f(viewport.x * 0.5, edgeY);
  return centre + (p - centre) * (1.0 - strength * amount);
}

fn effect(uv : vec2f) -> vec4f {
  let viewport = fx.viewport;
  let here = uv_to_viewport(uv);
  let bottomBand = max(params.bottomBand * viewport.y, 1.0);
  let topBand = max(params.topBand * viewport.y, 1.0);
  var source = here;
  if (here.y > viewport.y - bottomBand) {
    let depth = (here.y - (viewport.y - bottomBand)) / bottomBand;
    source = edge_lens(here, viewport.y, depth, params.bottom, viewport);
  } else if (here.y < topBand) {
    let depth = (topBand - here.y) / topBand;
    source = edge_lens(here, 0.0, depth, params.top, viewport);
  } else {
    return sample(uv);
  }
  return sample(viewport_to_uv(clamp(source, vec2f(0.0), viewport)));
}
`

export const schema = {
  /** Magnification at the top edge (0 none). */
  top: { type: 'f32', default: 0.15, min: 0, max: 0.9 },
  /** The top band's height, × the viewport's. */
  topBand: { type: 'f32', default: 0.2, min: 0.05, max: 0.5 },
  /** Magnification at the bottom edge. */
  bottom: { type: 'f32', default: 0.15, min: 0, max: 0.9 },
  /** The bottom band's height, × the viewport's. */
  bottomBand: { type: 'f32', default: 0.2, min: 0.05, max: 0.5 }
} as const

export type EdgeLensSchema = typeof schema

export interface EdgeLensOptions {
  /** Magnification at the top edge, 0..0.9. Default 0.15. */
  top?: number
  /** Top band height, × the viewport's. Default 0.2. */
  topBand?: number
  /** Magnification at the bottom edge. Default 0.15. */
  bottom?: number
  /** Bottom band height, × the viewport's. Default 0.2. */
  bottomBand?: number
  enabled?: boolean
  name?: string
}

export function edgeLens(
  fx: Effects,
  opts: EdgeLensOptions = {}
): Pass<EdgeLensSchema> {
  const pass = fx.pass({
    name: opts.name ?? 'edge-lens',
    params: schema,
    // Samples are clamped to the viewport.
    radius: 0,
    fragment: FRAGMENT,
    enabled: opts.enabled
  })
  applyOptions(pass.params, opts, ['top', 'topBand', 'bottom', 'bottomBand'])
  return pass
}

export const edgeLensDef = presetDef(
  { id: 'edgeLens', label: 'Edge lens', scopes: ['page'], schema },
  edgeLens
)
