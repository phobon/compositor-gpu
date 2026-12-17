import { applyOptions, presetDef } from '../define'
import type { Effects } from '../effects'
import type { Material } from '../material'
import type { Target } from '../target'

// Dissolve: an element appears (or disappears) speck by speck as
// `progress` goes 0 → 1.
//
// A Material over the element's boxes, images and glyphs. Every pixel gets
// a threshold 0..1 and shows once progress passes it:
//
// - noise: three octaves of value noise with features about `scale` CSS px
//   across, fixed to the page (so it doesn't swim when the element moves);
// - sweep: a straight ramp across the element's box along `direction`
//   (y down: [0, 1] runs top to bottom);
// - `sweep` mixes the two (0 noise only, 1 a clean wipe).
//
// Each pixel fades in over `softness` (in threshold units) after its
// threshold, and with `edge` > 0 a rim of `edgeColor` that wide glows at
// the front. Progress 0 hides the element, 1 draws it as usual.
//
// The element's DOM paint is hidden while enabled, and its records aren't
// drawn until the material's pipelines have compiled (`hold`), so a
// reveal never flashes the finished state.

const FRAGMENT = /* wgsl */ `
// A repeatable 0..1 random number per lattice point.
fn dsv_hash(p : vec2f) -> f32 {
  let q = fract(p * vec2f(127.1, 311.7));
  return fract(sin(dot(q, vec2f(12.9898, 78.233)) + q.x * q.y) * 43758.5453);
}

// Value noise: the four surrounding lattice values, blended smoothly.
fn dsv_noise(p : vec2f) -> f32 {
  let cell = floor(p);
  let inCell = fract(p);
  let blend = inCell * inCell * (3.0 - 2.0 * inCell);
  return mix(
    mix(dsv_hash(cell), dsv_hash(cell + vec2f(1.0, 0.0)), blend.x),
    mix(dsv_hash(cell + vec2f(0.0, 1.0)), dsv_hash(cell + vec2f(1.0, 1.0)), blend.x),
    blend.y);
}

fn fragment(m : MatIn) -> vec4f {
  // Noise threshold: three octaves (60% / 30% / 10%).
  let noisePos = m.page / max(params.scale, 1.0);
  let noise = dsv_noise(noisePos) * 0.6
    + dsv_noise(noisePos * 2.03 + 7.1) * 0.3
    + dsv_noise(noisePos * 4.01 + 3.7) * 0.1;

  // Sweep threshold: 0 where the sweep starts, 1 at the far side of the
  // element's box (params.rect: x, y, width, height on the page).
  let box = params.rect;
  let inBox = clamp((m.page - box.xy) / max(box.zw, vec2f(1.0)), vec2f(0.0), vec2f(1.0));
  var sweep = noise;
  let directionLength = length(params.direction);
  if (directionLength > 1e-4) {
    let direction = params.direction / directionLength;
    sweep = dot(inBox - 0.5, direction) / max(abs(direction.x) + abs(direction.y), 1e-4) + 0.5;
  }
  let threshold = mix(noise, sweep, clamp(params.sweep, 0.0, 1.0));

  // How far progress is past this pixel's threshold. progress is
  // stretched so that at 1 even the last pixel is fully in, rim included.
  let softness = max(params.softness, 1e-3);
  let rimWidth = max(params.edge, 0.0);
  let past = params.progress * (1.0 + softness + rimWidth) - threshold;
  let shown = smoothstep(0.0, softness, past);
  let rim = select(0.0, 1.0 - smoothstep(softness, softness + rimWidth, past), rimWidth > 0.0);
  let rimColour = vec4f(params.edgeColor.rgb, 1.0) * m.color.a;
  return mix(m.color, rimColour, rim * params.edgeColor.a) * shown;
}
`

export const schema = {
  /** 0 hidden, 1 shown. */
  progress: { type: 'f32', default: 0, min: 0, max: 1 },
  /** Noise feature size, CSS px. */
  scale: { type: 'f32', default: 40, min: 2, max: 400 },
  /** How long each pixel takes to fade in, threshold units. */
  softness: { type: 'f32', default: 0.1, min: 0, max: 0.5 },
  /** The sweep's direction across the box (y down). [0, 0]: noise only. */
  direction: { type: 'vec2', default: [0, 1] },
  /** 0 noise only, 1 a straight wipe along `direction`. */
  sweep: { type: 'f32', default: 0.35, min: 0, max: 1 },
  /** The rim's width at the front, threshold units (0: none). */
  edge: { type: 'f32', default: 0, min: 0, max: 0.3 },
  edgeColor: { type: 'color', default: [1, 1, 1, 1] },
  /** Runtime: the element's box on the page (x, y, w, h), kept up to
   * date every frame. */
  rect: { type: 'vec4', default: [0, 0, 1, 1] }
} as const

export type DissolveSchema = typeof schema

export interface DissolveOptions {
  /** The element to dissolve (its subtree's records). */
  target: Target | Element
  /** 0 hidden, 1 shown. Default 0. */
  progress?: number
  /** Noise feature size, CSS px. Default 40. */
  scale?: number
  /** Fade width, threshold units. Default 0.1. */
  softness?: number
  /** Sweep direction across the target's box (y down; [0, 1]: top to
   * bottom, the default). [0, 0]: noise only. */
  direction?: [number, number]
  /** 0: noise only, 1: a straight wipe along `direction`. Default 0.35. */
  sweep?: number
  /** Rim width at the dissolve front, threshold units. Default 0 (none). */
  edge?: number
  /** Rim colour (CSS colour or rgba 0..1). Default white. */
  edgeColor?: string | [number, number, number, number]
  /** Don't draw the target until the material has compiled. Default
   * true. */
  hold?: boolean
  enabled?: boolean
  name?: string
}

/** Dissolve `opts.target`'s subtree in (or out) with `progress`. */
export function dissolve(
  fx: Effects,
  opts: DissolveOptions
): Material<DissolveSchema> {
  const mat = fx.material({
    name: opts.name ?? 'dissolve',
    target: opts.target,
    fragment: FRAGMENT,
    params: schema,
    enabled: opts.enabled,
    hideSource: true,
    hold: opts.hold ?? true,
    // Keep `rect` on the element's box.
    update(m) {
      const r = m.target.rect
      const q = m.params.rect
      if (
        q[0] !== r.x ||
        q[1] !== r.y ||
        q[2] !== r.width ||
        q[3] !== r.height
      ) {
        m.params.rect = [r.x, r.y, r.width, r.height]
      }
    }
  })
  applyOptions(mat.params, opts, [
    'progress',
    'scale',
    'softness',
    'sweep',
    'edge',
    'direction',
    'edgeColor'
  ])
  return mat
}

export const dissolveDef = presetDef(
  { id: 'dissolve', label: 'Dissolve', scopes: ['element'], schema },
  dissolve
)
