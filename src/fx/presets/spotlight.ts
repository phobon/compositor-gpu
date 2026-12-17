import type { MaterialKind } from '../../gpu/material'
import { applyOptions, presetDef } from '../define'
import type { Effects } from '../effects'
import type { Material } from '../material'
import type { Target } from '../target'

// Spotlight: light around the pointer, inside the shapes it falls on.
//
// A Material (fragment only) over an element's records (boxes by
// default). For each pixel:
//
// - the light falls off from the eased pointer follower to 0 at `radius`
//   CSS px (squared, so it's soft), at `intensity`;
// - within `rimWidth` px inside the record's edge it is brighter, by
//   `rim` × (so the edges catch the light);
// - it's times the record's edge coverage, so it never spills outside the
//   shape, and painted over the record's own colour.
//
// Being a material, it's clipped to each box's rounded shape and drawn
// under whatever paints over the box. Its `reach` tells the renderer
// where it can change anything (a circle around the follower), so cards
// it doesn't reach keep their cached textures.

const FRAGMENT = /* wgsl */ `
fn fragment(m : MatIn) -> vec4f {
  let here = m.page - fx.scroll;                  // viewport px
  let falloff = 1.0 - smoothstep(0.0, params.radius, distance(here, pointer.follow));
  // m.dist < 0 inside the shape: 1 at the edge, 0 rimWidth px in.
  let rim = (1.0 - smoothstep(0.0, params.rimWidth, -m.dist)) * params.rim;
  let alpha = clamp(falloff * falloff * params.intensity * (1.0 + rim), 0.0, 1.0)
    * m.coverage * pointer.seen;
  return vec4f(params.color.rgb * alpha, alpha) + m.color * (1.0 - alpha);
}
`

export const schema = {
  /** How far the light reaches from the pointer, CSS px. */
  radius: { type: 'f32', default: 280, min: 40, max: 800 },
  /** Its opacity at the pointer. */
  intensity: { type: 'f32', default: 0.35, min: 0, max: 1 },
  /** Extra light in the rim, × intensity. */
  rim: { type: 'f32', default: 1.5, min: 0, max: 6 },
  /** The rim's width inside the edge, CSS px. */
  rimWidth: { type: 'f32', default: 2, min: 0.5, max: 16 },
  color: { type: 'color', default: '#ffffff' }
} as const

export type SpotlightSchema = typeof schema

export interface SpotlightOptions {
  /** The element whose subtree is lit. */
  target: Target | Element
  /** CSS px. Default 280. */
  radius?: number
  /** Peak alpha, 0..1. Default 0.35. */
  intensity?: number
  /** Extra light in the rim, × intensity. Default 1.5. */
  rim?: number
  /** Rim width, CSS px. Default 2. */
  rimWidth?: number
  /** Default white. */
  color?: string | number[]
  /** Record kinds lit. Default boxes only. */
  kinds?: readonly MaterialKind[]
  enabled?: boolean
  name?: string
}

export function spotlight(
  fx: Effects,
  opts: SpotlightOptions
): Material<SpotlightSchema> {
  const mat = fx.material({
    name: opts.name ?? 'spotlight',
    target: opts.target,
    kinds: opts.kinds ?? ['box'],
    fragment: FRAGMENT,
    params: schema,
    enabled: opts.enabled,
    // Nothing until the pointer is seen; then the eased follower's radius.
    reach: (m, ctx) => {
      const p = ctx.pointer
      return p?.seen
        ? { x: p.follow.x, y: p.follow.y, r: m.params.radius }
        : 'none'
    }
  })
  applyOptions(mat.params, opts, [
    'radius',
    'intensity',
    'rim',
    'rimWidth',
    'color'
  ])
  return mat
}

export const spotlightDef = presetDef(
  { id: 'spotlight', label: 'Spotlight', scopes: ['element'], schema },
  spotlight
)
