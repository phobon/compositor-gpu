// `compositor-gpu/fx`: the effects layer (docs/EFFECTS.md, src/fx/README.md).
// Importing it does nothing; createEffects() is the only entry to DOM/GPU
// work.
import '../util/env'

export type { Affine } from '../dom/transform'
export type { Mat3 } from '../dom/transform3d'
export type { MaterialKind } from '../gpu/material'
export {
  applyConfig,
  type ConfigClock,
  type ConfigInstance,
  type ConfigOptions,
  type EffectConfig,
  type ElementConfig,
  type FxConfig,
  type LiveConfig,
  liveConfigs,
  type Match,
  type ParamInput,
  type ParamInputs,
  paramVec,
  type TriggerConfig,
  type TriggerOn
} from './config'
export {
  defineEffect,
  type Effect,
  type EffectParts,
  type EffectSpec,
  presetDef,
  type Targeted
} from './define'
export {
  createEffects,
  type Effects,
  type FxOverride,
  type Pass,
  type PassOptions
} from './effects'
export {
  type Follow,
  type FollowFrame,
  type FollowOptions,
  followFrame
} from './follow'
export { gpu, type Hook, MatIn, Quad } from './gpu'
export {
  LAYER_FX_BYTES,
  type Layer,
  type LayerOptions
} from './layer'
export {
  MATERIAL_FX_BYTES,
  type Material,
  type MaterialOptions
} from './material'
export {
  type Bezier,
  cubicBezier,
  type Motion,
  type MotionOptions,
  type MotionSchema,
  type MotionValues,
  type PlayOptions
} from './motion'
export {
  createParams,
  type ParamBlock,
  type ParamDef,
  type ParamSchema,
  type ParamType,
  type ParamValues,
  parseHex
} from './params'
export { MORPH_POINTS, type PathShape } from './path_shapes'
export {
  CLICKS,
  POINTER_BYTES,
  POINTER_WGSL,
  type PointerOverride
} from './pointer'
export { type BlurOptions, type BlurSchema, blur } from './presets/blur'
export {
  type ClickRippleOptions,
  type ClickRippleSchema,
  clickRipple
} from './presets/click_ripple'
export {
  type CursorGlowOptions,
  type CursorGlowSchema,
  cursorGlow
} from './presets/cursor_glow'
export {
  type DevelopOptions,
  type DevelopSchema,
  develop
} from './presets/develop'
export {
  type DisplaceOptions,
  type DisplaceSchema,
  displace
} from './presets/displace'
export {
  type DissolveOptions,
  type DissolveSchema,
  dissolve
} from './presets/dissolve'
export {
  type EdgeLensOptions,
  type EdgeLensSchema,
  edgeLens
} from './presets/edge_lens'
export {
  type GalleryOptions,
  type GallerySchema,
  gallery
} from './presets/gallery'
export {
  type GlitchSlicesOptions,
  type GlitchSlicesSchema,
  glitchSlices
} from './presets/glitch_slices'
export {
  type Glow,
  type GlowOptions,
  type GlowSchema,
  glow
} from './presets/glow'
export {
  type LayoutMorph,
  type LayoutMorphOptions,
  type LayoutMorphSchema,
  layoutMorph,
  MAX_CONTOURS,
  MAX_PAIRS,
  MAX_SHAPES
} from './presets/layout_morph'
export { type LensOptions, type LensSchema, lens } from './presets/lens'
export {
  type Morph,
  type MorphOptions,
  type MorphSchema,
  morph,
  type PoseOptions
} from './presets/morph'
export {
  type ProgressiveBlurOptions,
  type ProgressiveBlurSchema,
  progressiveBlur
} from './presets/progressive_blur'
export {
  type RadialReveal,
  type RadialRevealOptions,
  type RadialRevealSchema,
  type RevealOrigin,
  radialReveal
} from './presets/radial_reveal'
export {
  type RevealOptions,
  type RevealSchema,
  reveal
} from './presets/reveal'
export {
  type RgbSplitOptions,
  type RgbSplitSchema,
  rgbSplit
} from './presets/rgb_split'
export {
  type RippleOptions,
  type RippleSchema,
  ripple
} from './presets/ripple'
export {
  type Shockwave,
  type ShockwaveOptions,
  type ShockwaveSchema,
  shockwave,
  type WaveOrigin
} from './presets/shockwave'
export {
  type SpotlightOptions,
  type SpotlightSchema,
  spotlight
} from './presets/spotlight'
export {
  type TextStaggerOptions,
  type TextStaggerSchema,
  textStagger
} from './presets/text_stagger'
export {
  type TouchTrail,
  type TouchTrailOptions,
  type TouchTrailParams,
  type TouchTrailSchema,
  touchTrail,
  touchTrailSchema
} from './presets/touch_trail'
export {
  type VignetteOptions,
  type VignetteSchema,
  vignette
} from './presets/vignette'
export {
  type ItemLayer,
  type ItemLayerOptions,
  QuadItem,
  type QuadSchema,
  type Quads,
  type QuadsOptions,
  type QuadValue,
  quadLoader
} from './quads'
export {
  type EffectDef,
  type EffectHandle,
  type EffectScope,
  getEffect,
  listEffects,
  registerEffect
} from './registry'
export type { Sdf, SdfOptions } from './sdf'
export {
  EFFECT_BYTES,
  EFFECT_WGSL,
  type Fragment,
  isTgpuFn,
  type TgpuFnLike
} from './shader'
export type { Target, TargetGlyphs, TargetImage } from './target'
export type { Texture, TextureInputs } from './textures'
export {
  TRAIL_INFO_BYTES,
  type Trail,
  type TrailOptions,
  type TrailSchema,
  trailWgsl
} from './trail'
export type {
  Transform,
  TransformOptions,
  TransformValues
} from './transform'
export type { Transition, TransitionOptions } from './transition'
export {
  Animator,
  DEFAULT_DURATION,
  DEFAULT_EASE,
  type Ease,
  type Spring,
  springCoefficients,
  type Timing
} from './tween'
