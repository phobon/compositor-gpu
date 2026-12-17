import tgpu from 'typegpu'
import * as d from 'typegpu/data'
import { resolveShader } from '../gpu/frame'
import { floatOffsets, structWgsl } from '../gpu/schema'
import { log } from '../util/log'
import { POINTER_WGSL } from './pointer'
import { sdfWgsl } from './sdf'
import { trailWgsl } from './trail'

// Shader assembly for fullscreen passes. The author supplies
//   fn effect(uv: vec2f, src: texture_2d<f32>, smp: sampler) -> vec4f
// (as WGSL, or a tgpu.fn with that signature); this file wraps it with the
// Frame/Effect/Params/Pointer declarations, the bindings and the entry
// points. The contract is documented in src/fx/README.md.

/** The per-stage uniform (`fx`, group 2 binding 0). "runtime" fields
 * are set by the runtime for its own helpers. */
export const EffectData = d
  .struct({
    /** Page clock, s. */
    time: d.f32,
    /** s since this effect was last enabled. */
    elapsed: d.f32,
    /** The visible viewport (a region pass: the element's box), CSS px. */
    viewport: d.vec2f,
    /** The same, device px. */
    size_px: d.vec2f,
    /** One device px in uv (1 / size_px). */
    texel: d.vec2f,
    /** The real document scroll, CSS px. */
    scroll: d.vec2f,
    /** Where uv (0, 0) is on the page, CSS px: the viewport's top-left,
     * or a region pass's element box's. */
    page_origin: d.vec2f,
    dpr: d.f32,
    /** Runtime: device px per output texel (1 unless the stage is
     * downsampled; 0 is read as 1). */
    scale: d.f32,
    /** Runtime: viewport top-left in canvas device px. */
    origin: d.vec2f,
    /** Runtime: src texel (0,0) in canvas device px. */
    src_origin: d.vec2f,
    /** Runtime: src's valid region, src texels. */
    src_size: d.vec2f,
    /** Runtime: target texel (0,0) in canvas device px. */
    dst_origin: d.vec2f,
    /** Runtime: 1 / src texture size. */
    src_texel: d.vec2f,
    /** Runtime: region group opacity (1 fullscreen). */
    alpha: d.f32,
    /** Runtime: device px per source texel (as scale). */
    src_scale: d.f32
  })
  .$name('Effect')

/** Bytes in the Effect uniform. */
export const EFFECT_BYTES = d.sizeOf(EffectData)
/** Float offset of each Effect field. */
export const EFFECT_AT = floatOffsets(EffectData)

export const EFFECT_WGSL: string = structWgsl(EffectData)

const BINDINGS_WGSL = /* wgsl */ `
@group(1) @binding(0) var fx_src : texture_2d<f32>;
@group(1) @binding(1) var fx_smp : sampler;
@group(2) @binding(0) var<uniform> fx : Effect;
@group(2) @binding(1) var<uniform> params : Params;
@group(2) @binding(2) var<uniform> pointer : Pointer;

// uv over the visible viewport -> texture coordinates of the source,
// clamped half a texel inside its valid region (edge texels repeat; a
// pooled texture can be larger than what was drawn into it).
fn src_uv(uv : vec2f) -> vec2f {
  let p = (fx.origin + uv * fx.size_px - fx.src_origin) / max(fx.src_scale, 1.0);
  return clamp(p, vec2f(0.5), fx.src_size - 0.5) * fx.src_texel;
}

// The source (the scene, or the previous stage), premultiplied, at uv.
// Level 0 with no derivatives, so it is legal in non-uniform control flow.
fn sample(uv : vec2f) -> vec4f {
  return textureSampleLevel(fx_src, fx_smp, src_uv(uv), 0.0);
}

// Viewport CSS px -> uv (the pointer's pos/follow).
fn viewport_to_uv(p : vec2f) -> vec2f {
  return page_to_uv(p + fx.scroll);
}

// Page (document) CSS px -> uv (pointer.page, clicks).
fn page_to_uv(p : vec2f) -> vec2f {
  return (p - fx.page_origin) * fx.dpr / fx.size_px;
}

// uv -> page / viewport CSS px (the inverses of the two above).
fn uv_to_page(uv : vec2f) -> vec2f {
  return fx.page_origin + uv * fx.size_px / fx.dpr;
}
fn uv_to_viewport(uv : vec2f) -> vec2f {
  return uv_to_page(uv) - fx.scroll;
}
`

const ENTRY_WGSL = /* wgsl */ `
@vertex
fn fx_vs(@builtin(vertex_index) vi : u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fx_fs(@builtin(position) pos : vec4f) -> @location(0) vec4f {
  let uv = (pos.xy * max(fx.scale, 1.0) + fx.dst_origin - fx.origin) / fx.size_px;
  return fx_call(uv);
}

// A region pass's last stage, blended over the parent target with the
// element's own opacity.
@fragment
fn fx_fs_over(@builtin(position) pos : vec4f) -> @location(0) vec4f {
  let uv = (pos.xy + fx.dst_origin - fx.origin) / fx.size_px;
  return fx_call(uv) * fx.alpha;
}
`

const CALL_WGSL = /* wgsl */ `
fn fx_call(uv : vec2f) -> vec4f {
  return effect(uv, fx_src, fx_smp);
}
`

/** A transition's uniform (`fx_prev_info`, group 3 binding 2). */
export const FxPrevData = d
  .struct({
    /** Runtime: snapshot size, device px. */
    size: d.vec2f,
    /** Runtime: 1 while waiting for the incoming page. */
    hold: d.f32,
    /** Runtime: 1 when the transition's layer drew this frame. */
    overlay: d.f32
  })
  .$name('FxPrev')

// A transition (fx.transition): the held snapshot of the outgoing page
// (bind group 3), and the hold that shows only it until the incoming
// page's mirror is complete.
const PREV_WGSL = /* wgsl */ `
${structWgsl(FxPrevData)}
@group(3) @binding(0) var fx_prev : texture_2d<f32>;
@group(3) @binding(1) var fx_prev_smp : sampler;
@group(3) @binding(2) var<uniform> fx_prev_info : FxPrev;
@group(3) @binding(3) var fx_overlay : texture_2d<f32>;

// The transition's layer (TransitionOptions.layer) at uv, premultiplied:
// drawn on its own, not in the page; transparent without one.
fn overlay(uv : vec2f) -> vec4f {
  if (fx_prev_info.overlay < 0.5) {
    return vec4f(0.0);
  }
  let size = vec2i(textureDimensions(fx_overlay));
  let p = vec2i(floor(fx.origin + uv * fx.size_px));
  return textureLoad(fx_overlay, clamp(p, vec2i(0), size - 1), 0);
}

// The outgoing page at uv (over the visible viewport), premultiplied.
fn prev(uv : vec2f) -> vec4f {
  let t = clamp(uv, vec2f(0.0), vec2f(1.0));
  return textureSampleLevel(fx_prev, fx_prev_smp, t, 0.0);
}

fn fx_call(uv : vec2f) -> vec4f {
  if (fx_prev_info.hold > 0.5) {
    return prev(uv);
  }
  return effect(uv, fx_src, fx_smp);
}
`

/** Bytes in the FxPrev uniform. */
export const FX_PREV_BYTES = d.sizeOf(FxPrevData)
/** Float offset of each FxPrev field. */
export const FX_PREV_AT = floatOffsets(FxPrevData)

/** A pass's image uniform (`fx_image_info`, group 3 binding 2). */
export const FxImageData = d
  .struct({
    /** Runtime: the image's texels in fx_image. */
    uv: d.vec4f,
    /** Texel size (0 until decoded). */
    size: d.vec2f,
    _pad: d.vec2f
  })
  .$name('FxImage')

// With `image`: the target's pixels (bind group 3).
const IMAGE_WGSL = /* wgsl */ `
${structWgsl(FxImageData)}
@group(3) @binding(0) var fx_image : texture_2d<f32>;
@group(3) @binding(1) var fx_image_smp : sampler;
@group(3) @binding(2) var<uniform> fx_image_info : FxImage;

// The image at uv (0..1 over it, y down), premultiplied, at mip level
// lod (> 0 can bleed across atlas neighbours). Transparent until decoded.
fn image_level(uv : vec2f, lod : f32) -> vec4f {
  let t = mix(fx_image_info.uv.xy, fx_image_info.uv.zw,
              clamp(uv, vec2f(0.0), vec2f(1.0)));
  let c = textureSampleLevel(fx_image, fx_image_smp, t, lod);
  return vec4f(c.rgb * c.a, c.a);
}
fn image(uv : vec2f) -> vec4f {
  return image_level(uv, 0.0);
}
fn image_size() -> vec2f {
  return fx_image_info.size;
}
`

/** Bytes in the FxImage uniform. */
export const FX_IMAGE_BYTES = d.sizeOf(FxImageData)
/** Float offset of each FxImage field. */
export const FX_IMAGE_AT = floatOffsets(FxImageData)

// With `trail`: the field (group 2, bindings 3 and 4) and trail(uv).
const TRAIL_WGSL = /* wgsl */ `
${trailWgsl(2, 3)}
// The trail at uv (viewport, or the element's box in a region pass).
fn trail(uv : vec2f) -> vec4f {
  return trail_at(uv_to_viewport(uv));
}
`

const PASSTHROUGH = /* wgsl */ `
fn effect(uv : vec2f, src : texture_2d<f32>, smp : sampler) -> vec4f {
  return sample(uv);
}
`

/** The shape of a TypeGPU function this module accepts (`tgpu.fn`). */
export interface TgpuFnLike {
  readonly resourceType: 'function'
  readonly shell: {
    readonly argTypes: readonly { readonly type: string }[]
    readonly returnType: { readonly type: string }
  }
}

/** A Pass fragment: WGSL defining `effect`, or a `tgpu.fn`. */
export type Fragment = string | TgpuFnLike

export function isTgpuFn(f: unknown): f is TgpuFnLike {
  if ((typeof f !== 'function' && typeof f !== 'object') || f === null) {
    return false
  }
  const o = f as Partial<TgpuFnLike>
  return o.resourceType === 'function' && Array.isArray(o.shell?.argTypes)
}

/** The long form's argument types (`effect(uv, src, smp)`). */
const SIGNATURE = ['vec2f', 'texture_2d', 'sampler']

/** `fn effect(<name> : vec2f) -> ...`: the short form, uv only. */
const SHORT_EFFECT = /\bfn\s+effect\s*\(\s*[A-Za-z_]\w*\s*:\s*vec2f\s*\)/

/**
 * WGSL defining `fn effect(uv, src, smp) -> vec4f` (what the entry points
 * call) for `fragment`, or an error. `fragment` may define the short form,
 * `fn effect(uv : vec2f) -> vec4f`, which is renamed and wrapped; a
 * tgpu.fn may take `(vec2f)` or `(vec2f, texture2d, sampler)` and return
 * vec4f, and is resolved by TypeGPU behind a wrapper that calls it.
 */
function resolveEffect(
  fragment: Fragment
): { wgsl: string } | { error: string } {
  if (typeof fragment === 'string') {
    if (!SHORT_EFFECT.test(fragment)) {
      return { wgsl: fragment }
    }
    return {
      wgsl:
        fragment.replace(/\bfn\s+effect\s*\(/, 'fn fx_effect_uv(') +
        '\nfn effect(uv : vec2f, src : texture_2d<f32>, smp : sampler) ' +
        '-> vec4f {\n  return fx_effect_uv(uv);\n}\n'
    }
  }
  if (!isTgpuFn(fragment)) {
    return { error: 'fragment is neither WGSL nor a tgpu.fn' }
  }
  const args = fragment.shell.argTypes.map((t) => t.type)
  const ret = fragment.shell.returnType.type
  const short = args.length === 1 && args[0] === 'vec2f'
  const long = args.length === 3 && args.every((t, i) => t === SIGNATURE[i])
  if (!(short || long) || ret !== 'vec4f') {
    return {
      error:
        'tgpu.fn must be (vec2f) -> vec4f or (vec2f, texture2d, sampler) ' +
        `-> vec4f, got (${args.join(', ')}) -> ${ret}`
    }
  }
  try {
    const call = short ? 'fx_user(uv)' : 'fx_user(uv, src, smp)'
    return {
      wgsl: tgpu.resolve({
        template:
          'fn effect(uv : vec2f, src : texture_2d<f32>, smp : sampler) ' +
          `-> vec4f { return ${call}; }`,
        externals: { fx_user: fragment },
        // Suffixed names: an author fn called `effect` or `sample` can't
        // clash with the module's own declarations.
        names: 'random'
      })
    }
  } catch (e) {
    return { error: `tgpu.resolve failed: ${(e as Error).message}` }
  }
}

/**
 * WGSL defining `fn effect(uv, src, smp)` for `fragment` (see
 * resolveEffect). Null, with the error logged under `name`, when it
 * doesn't fit or fails to resolve.
 */
export function effectSource(fragment: Fragment, name: string): string | null {
  const r = resolveEffect(fragment)
  if ('error' in r) {
    log.error(`fx:${name}: ${r.error}`)
    return null
  }
  return r.wgsl
}

/** The complete module source for one stage, with the Frame items it
 * names (resolveShader). */
export function stageSource(
  effect: string | null,
  paramsWgsl: string,
  image = false,
  trail = false,
  prev = false,
  sdf = false,
  /** texturesWgsl(...) for the stage's textures (group 2). */
  textures = ''
): string {
  return resolveShader(
    [
      EFFECT_WGSL,
      paramsWgsl,
      POINTER_WGSL,
      BINDINGS_WGSL,
      textures,
      image ? IMAGE_WGSL : '',
      sdf ? sdfWgsl(3, 0) : '',
      trail ? TRAIL_WGSL : '',
      effect ?? PASSTHROUGH,
      prev ? PREV_WGSL : CALL_WGSL,
      ENTRY_WGSL
    ].join('\n')
  )
}

/** True when WGSL hook code reads the clock (`fx.time` / `fx.elapsed`):
 * the default for `continuous`, so time-driven hooks animate without
 * input. tgpu.fn values aren't inspected. */
export function readsTime(...code: (unknown | undefined)[]): boolean {
  return code.some(
    (c) => typeof c === 'string' && /\bfx\s*\.\s*(time|elapsed)\b/.test(c)
  )
}

/** Whether pass `fragments` read the clock: WGSL as written, a tgpu.fn
 * as resolved (`gpu.time` counts). One that fails to resolve doesn't
 * count (its error is logged when the stage builds). */
export function fragmentsReadTime(fragments: readonly Fragment[]): boolean {
  return fragments.some((f) => {
    const r = resolveEffect(f)
    return 'wgsl' in r && readsTime(r.wgsl)
  })
}
