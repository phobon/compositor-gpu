import { applyOptions, presetDef } from '../define'
import type { Effects } from '../effects'
import type { Layer } from '../layer'
import type { ParamValues } from '../params'
import type { Sdf } from '../sdf'
import type { Target } from '../target'

// Glow: an outline and an outer glow around whatever an element draws
// (text, boxes, images, vector svgs).
//
// It reads the element's distance field (fx.sdf): for any point, how far
// it is from the nearest edge of what the element draws (negative
// inside). One quad covering the field draws, at distance d from the
// shape:
//
// - a stroke `width` px wide, `offset` px out from the shape (anti-aliased
//   over a device pixel);
// - a glow from the offset outward, fading as exp(−(d − offset) / glow),
//   at `strength`, cut off before the field's reach ends.
//
// The quad is drawn right before the element (under it), so the element
// shows unchanged on top; the glow starts a few px inside the shape so it
// meets the edge with no gap.

const VERTEX = /* wgsl */ `
fn vertex(i : u32, corner : vec2f) -> Quad {
  var q : Quad;
  let field = fx_sdf_info.rect;                     // x, y, w, h (page)
  q.pos = field.xy + corner * field.zw;
  q.uv = q.pos;                                     // page px, for sdf()
  return q;
}
`

const FRAGMENT = /* wgsl */ `
fn fragment(q : Quad, i : u32) -> vec4f {
  let d = sdf(q.uv);                                // px from the shape
  if (!sdf_ready()) {
    return vec4f(0.0);
  }
  let devicePx = 1.0 / max(fx.dpr, 1e-3);           // in CSS px

  // The stroke: within width / 2 of its middle line, offset + width / 2
  // out.
  let halfWidth = 0.5 * params.width;
  let middle = params.offset + halfWidth;
  let stroke = clamp((halfWidth - abs(d - middle)) / devicePx + 0.5, 0.0, 1.0)
    * select(0.0, 1.0, params.width > 0.0);

  // The glow: from the offset outward, starting 3 px inside the shape and
  // fading out before the field's reach (spread) ends.
  let beyond = max(d - params.offset, 0.0);
  let reach = fx_sdf_info.info.y;
  let glow = params.strength * exp(-beyond / max(params.glow, 1e-3))
    * clamp((d + 3.0) / 3.0, 0.0, 1.0)
    * (1.0 - smoothstep(0.7 * reach, reach, d))
    * select(0.0, 1.0, params.glow > 0.0);

  // The stroke over the glow, premultiplied.
  let glowAlpha = params.glowColor.a * glow;
  let strokeAlpha = params.color.a * stroke;
  let glowColour = vec4f(params.glowColor.rgb * glowAlpha, glowAlpha);
  return vec4f(params.color.rgb * strokeAlpha, strokeAlpha) + glowColour * (1.0 - strokeAlpha);
}
`

export const schema = {
  color: { type: 'color', default: '#ffffff' },
  /** Stroke width, CSS px (0: none). */
  width: { type: 'f32', default: 2, min: 0, max: 24 },
  /** Gap between the shape and the stroke, CSS px. */
  offset: { type: 'f32', default: 3, min: 0, max: 40 },
  glowColor: { type: 'color', default: '#7aa2ff' },
  /** Fade length past the offset, CSS px (0: no glow). */
  glow: { type: 'f32', default: 10, min: 0, max: 80 },
  strength: { type: 'f32', default: 0.8, min: 0, max: 1 }
} as const

export type GlowSchema = typeof schema

export interface GlowOptions {
  /** The element to glow around. */
  target: Target | Element
  color?: string
  width?: number
  offset?: number
  glowColor?: string
  glow?: number
  strength?: number
  /** The field's reach, CSS px. Default: room for offset, width and
   * three glow lengths (at least 16). */
  spread?: number
  /** A baked mask's name (fx.sdf's `mask`): glow around that shape,
   * placed over the element's content box, instead of what the element
   * draws (its reach is the baked spread). */
  mask?: string
  enabled?: boolean
  name?: string
}

export interface Glow {
  readonly params: ParamValues<GlowSchema>
  readonly schema: GlowSchema
  readonly layer: Layer<GlowSchema>
  readonly sdf: Sdf
  enabled: boolean
  destroy(): void
}

export function glow(fx: Effects, opts: GlowOptions): Glow {
  const width = opts.width ?? 2
  const offset = opts.offset ?? 3
  const glowLength = opts.glow ?? 10
  const sdf = fx.sdf(
    opts.target,
    opts.mask !== undefined
      ? { mask: opts.mask }
      : {
          spread:
            opts.spread ??
            Math.max(16, Math.ceil(offset + width + 3 * glowLength))
        }
  )
  const layer = fx.layer({
    name: opts.name ?? 'glow',
    count: 1,
    stride: 1,
    place: { before: opts.target },
    sdf,
    params: schema,
    vertex: VERTEX,
    fragment: FRAGMENT,
    enabled: opts.enabled ?? true
  })
  layer.params.width = width
  layer.params.offset = offset
  layer.params.glow = glowLength
  applyOptions(layer.params, opts, ['color', 'glowColor', 'strength'])
  return {
    params: layer.params,
    schema,
    layer,
    sdf,
    get enabled() {
      return layer.enabled
    },
    set enabled(v: boolean) {
      layer.enabled = v
    },
    destroy() {
      layer.destroy()
      sdf.destroy()
    }
  }
}

export const glowDef = presetDef(
  { id: 'glow', label: 'Glow', scopes: ['element'], schema },
  glow
)
