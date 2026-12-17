import { applyOptions } from '../define'
import type { Effects } from '../effects'
import type { Layer } from '../layer'
import type { Target } from '../target'

// Gallery: a 3D carousel of the given elements' images.
//
// One plane per image on a ring of `radius` CSS px, seen in perspective:
// a camera `distance` px in front of the ring's centre with a vertical
// field of view of `fov` degrees, the ring tilted `tilt` degrees toward
// it. The ring is turned `rotation` degrees, spins at `speed` degrees a
// second, and is centred on the viewport plus `offset` px.
//
// Planes are `width` px wide with their image's aspect (the image cover-
// fitted, the corners rounded by `corner` px), darkened toward `far` at
// the back of the ring, and drawn back to front over everything
// (viewport space) at `opacity`. An optional `backdrop` colour fills the
// viewport behind them.
//
// The projection runs on the CPU each frame (there are only a handful of
// planes). A Layer with a raw stride: each instance is 16 floats,
//
//   0..11  the four corners, top-left, top-right, bottom-left,
//          bottom-right: x, y (viewport px) and q = distance / depth
//   12     which image (-1: the backdrop instance)
//   13     shade (1 at the front, `far` at the back)
//   14     the plane's aspect (w / h)
//
// The vertex stage passes (uv · q, q) on, and the fragment divides by
// the interpolated q, so the image is perspective-correct.

const VERTEX = /* wgsl */ `
fn vertex(i : u32, corner : vec2f) -> Quad {
  let index = u32(corner.x + 0.5) + 2u * u32(corner.y + 0.5);
  let q = data(i, index * 3u + 2u);
  var out : Quad;
  out.pos = vec2f(data(i, index * 3u), data(i, index * 3u + 1u));
  out.uv = corner;
  // image, shade, aspect, unused
  out.color = vec4f(data(i, 12u), data(i, 13u), data(i, 14u), data(i, 15u));
  out.extra = vec4f(corner * q, q, 0.0);
  return out;
}
`

const FRAGMENT = /* wgsl */ `
fn gal_box(p : vec2f, half_size : vec2f, radius : f32) -> f32 {
  let q = abs(p) - half_size + radius;
  return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - radius;
}

fn fragment(q : Quad, i : u32) -> vec4f {
  let uv = q.extra.xy / q.extra.z;          // perspective-correct
  let isBackdrop = q.color.x < 0.0;
  let image = u32(max(q.color.x, 0.0) + 0.5);
  let shade = q.color.y;
  let aspect = max(q.color.z, 1e-3);

  // Cover-fit the image into the plane.
  let imageSize = image_size_at(image);
  let imageAspect = select(aspect, imageSize.x / max(imageSize.y, 1.0), imageSize.x > 0.0);
  let wider = imageAspect > aspect;
  let scaleX = select(1.0, aspect / imageAspect, wider);
  let scaleY = select(imageAspect / aspect, 1.0, wider);
  let texel = vec2f(0.5) + (uv - vec2f(0.5)) * vec2f(scaleX, scaleY);
  let colour = image_at(image, texel);

  // Rounded corners, anti-aliased in screen space.
  let size = vec2f(params.width, params.width / aspect);
  let edge = gal_box(uv * size - size * 0.5, size * 0.5,
    min(params.corner, min(size.x, size.y) * 0.5));
  let coverage = clamp(0.5 - edge / max(fwidth(edge), 1e-4), 0.0, 1.0);

  let plane = vec4f(colour.rgb * shade, colour.a) * coverage;
  let backdrop = vec4f(params.backdrop.rgb * params.backdrop.a, params.backdrop.a);
  return select(plane, backdrop, isBackdrop) * params.opacity;
}
`

const schema = {
  /** Degrees the ring is turned (added to the spin). */
  rotation: { type: 'f32', default: 0, min: -360, max: 360 },
  /** Spin, degrees a second. */
  speed: { type: 'f32', default: 12, min: -180, max: 180 },
  /** The ring's radius, CSS px. */
  radius: { type: 'f32', default: 420, min: 0, max: 2000 },
  /** A plane's width, CSS px. */
  width: { type: 'f32', default: 220, min: 10, max: 1200 },
  /** Degrees the ring leans toward the camera. */
  tilt: { type: 'f32', default: 12, min: -80, max: 80 },
  /** Vertical field of view, degrees. */
  fov: { type: 'f32', default: 50, min: 10, max: 120 },
  /** From the camera to the ring's centre, CSS px. */
  distance: { type: 'f32', default: 1200, min: 100, max: 6000 },
  /** Brightness at the back of the ring (1 at the front). */
  far: { type: 'f32', default: 0.45, min: 0, max: 1 },
  /** Corner radius, CSS px. */
  corner: { type: 'f32', default: 10, min: 0, max: 200 },
  opacity: { type: 'f32', default: 1, min: 0, max: 1 },
  /** The ring's centre from the viewport's, CSS px. */
  offset: { type: 'vec2', default: [0, 0] },
  /** Fills the viewport behind the planes. */
  backdrop: { type: 'color', default: '#00000000' }
} as const

export type GallerySchema = typeof schema

export interface GalleryOptions {
  /** The elements whose images become planes, in ring order. */
  images: readonly (Target | Element)[]
  /** Fallback plane aspect (w / h) until an image's size is known.
   * Default 0.75. */
  aspect?: number
  /** Texture slice size per image, texels. Default 512. */
  imageSize?: number
  /** Backdrop colour behind the planes (default none). */
  backdrop?: string | number[]
  rotation?: number
  speed?: number
  radius?: number
  width?: number
  tilt?: number
  fov?: number
  distance?: number
  far?: number
  corner?: number
  opacity?: number
  /** Default true. */
  enabled?: boolean
  name?: string
}

const STRIDE = 16
const RAD = Math.PI / 180

export function gallery(
  fx: Effects,
  opts: GalleryOptions
): Layer<GallerySchema> {
  const targets = opts.images.map((x) =>
    x instanceof Element ? fx.target(x) : x
  )
  const count = targets.length
  const fallbackAspect = opts.aspect ?? 0.75
  // Per plane: its instance floats and mean depth, for sorting back to
  // front.
  const planes = targets.map((target, index) => ({
    index,
    target,
    depth: 0,
    floats: new Float32Array(STRIDE)
  }))
  let lastTime: number | null = null
  let spun = 0 // degrees turned by `speed` so far

  const layer = fx.layer({
    name: opts.name ?? 'gallery',
    count: count + 1, // the backdrop, then the planes
    stride: STRIDE,
    space: 'viewport',
    place: 'above',
    images: targets,
    imageSize: opts.imageSize,
    params: schema,
    vertex: VERTEX,
    fragment: FRAGMENT,
    enabled: opts.enabled,
    continuous: (opts.speed ?? schema.speed.default) !== 0,
    update(l, time, ctx) {
      const p = l.params
      const dt = lastTime === null ? 0 : Math.min(time - lastTime, 1 / 15)
      lastTime = time
      if (!fx.reducedMotion) {
        spun += p.speed * dt
      }
      l.continuous = p.speed !== 0

      const viewW = ctx.width
      const viewH = ctx.height
      const centreX = viewW / 2 + (p.offset[0] ?? 0)
      const centreY = viewH / 2 + (p.offset[1] ?? 0)
      const focal = viewH / 2 / Math.tan((p.fov * RAD) / 2)
      const cosTilt = Math.cos(p.tilt * RAD)
      const sinTilt = Math.sin(p.tilt * RAD)
      const distance = p.distance

      for (const plane of planes) {
        const image = plane.target.image
        const aspect =
          image && image.height > 0
            ? image.width / image.height
            : fallbackAspect
        const w = p.width
        const h = w / aspect
        const angle =
          (p.rotation + spun) * RAD + (2 * Math.PI * plane.index) / count
        const cosA = Math.cos(angle)
        const sinA = Math.sin(angle)
        let depthSum = 0
        for (let corner = 0; corner < 4; corner++) {
          const x = ((corner & 1) - 0.5) * w
          const y = ((corner >> 1) - 0.5) * h
          // Around the ring (about y), then tilted (about x); y is down.
          const ringX = x * cosA - p.radius * sinA
          const ringZ = -x * sinA - p.radius * cosA
          const tiltedY = y * cosTilt - ringZ * sinTilt
          const tiltedZ = y * sinTilt + ringZ * cosTilt
          const depth = Math.max(distance + tiltedZ, 1)
          plane.floats[corner * 3] = centreX + (focal * ringX) / depth
          plane.floats[corner * 3 + 1] = centreY + (focal * tiltedY) / depth
          plane.floats[corner * 3 + 2] = distance / depth
          depthSum += depth
        }
        plane.depth = depthSum / 4
        // 0 at the front of the ring, 1 at the back.
        const back = Math.min(
          Math.max(
            (plane.depth - (distance - p.radius)) / (2 * p.radius || 1),
            0
          ),
          1
        )
        plane.floats[12] = plane.index
        plane.floats[13] = 1 - back * (1 - p.far)
        plane.floats[14] = aspect
        plane.floats[15] = 0
      }
      planes.sort((a, b) => b.depth - a.depth)

      const data = l.data
      // Instance 0: the backdrop, over the whole viewport at q = 1.
      data.fill(0, 0, STRIDE)
      const viewCorners = [0, 0, viewW, 0, 0, viewH, viewW, viewH]
      for (let corner = 0; corner < 4; corner++) {
        data[corner * 3] = viewCorners[corner * 2] ?? 0
        data[corner * 3 + 1] = viewCorners[corner * 2 + 1] ?? 0
        data[corner * 3 + 2] = 1
      }
      data[12] = -1
      planes.forEach((plane, order) => {
        data.set(plane.floats, (order + 1) * STRIDE)
      })
      l.markDirty()
    }
  })
  applyOptions(layer.params, opts, [
    'rotation',
    'speed',
    'radius',
    'width',
    'tilt',
    'fov',
    'distance',
    'far',
    'corner',
    'opacity',
    'backdrop'
  ])
  return layer
}
