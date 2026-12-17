import type { Effects } from '../effects'
import type { Trail } from '../trail'

// Touch trail: feeds a trail (fx.trail) from touch, for pages where the
// trail's own pointer tracking is off because touch moves are scrolls.
//
// A finger's path leaves strokes, scrolling drags included: touch events
// keep arriving while the browser pans, unlike pointer events, which it
// cancels. A tap (a touch shorter than `tapMs` that moved under 10 px)
// leaves a burst of `spokes` strokes radiating from where it landed.
// One finger at a time. `params` is read on every event, so it can be
// changed live.

/** The params' schema (TouchTrail.schema), for building a config entry
 * before any touch trail exists. */
export const touchTrailSchema = {
  drag: { type: 'f32', default: 1, min: 0, max: 4 },
  tap: { type: 'f32', default: 56, min: 0, max: 200 },
  tapSpeed: { type: 'f32', default: 2400, min: 100, max: 6000 },
  spokes: { type: 'f32', default: 6, min: 0, max: 16 },
  tapMs: { type: 'f32', default: 250, min: 50, max: 1000 }
} as const

export type TouchTrailSchema = typeof touchTrailSchema
const schema = touchTrailSchema

export interface TouchTrailParams {
  /** Scales a finger's speed. Default 1. */
  drag: number
  /** A tap's stroke length, CSS px. Default 56. */
  tap: number
  /** A tap's stroke speed, CSS px/s. Default 2400. */
  tapSpeed: number
  /** Strokes per tap. Default 6. */
  spokes: number
  /** Longest touch that counts as a tap, ms (also under 10 px of
   * movement). Default 250. */
  tapMs: number
}

export interface TouchTrail {
  readonly params: TouchTrailParams
  readonly schema: TouchTrailSchema
  destroy(): void
}

export interface TouchTrailOptions extends Partial<TouchTrailParams> {
  /** The trail to draw into. */
  trail: Trail
}

/** A touch position in viewport CSS px, with its event time in ms. */
type TouchPoint = { x: number; y: number; t: number }

export function touchTrail(
  _fx: Effects,
  { trail, ...opts }: TouchTrailOptions
): TouchTrail {
  const params: TouchTrailParams = {
    drag: schema.drag.default,
    tap: schema.tap.default,
    tapSpeed: schema.tapSpeed.default,
    spokes: schema.spokes.default,
    tapMs: schema.tapMs.default,
    ...opts
  }
  // The finger being followed, where it started and was last, and how
  // far it has moved in all.
  let finger: number | null = null
  let start: TouchPoint | null = null
  let last: TouchPoint | null = null
  let travelled = 0

  const followed = (list: TouchList): Touch | null => {
    for (const touch of Array.from(list)) {
      if (touch.identifier === finger) {
        return touch
      }
    }
    return null
  }
  const onStart = (e: TouchEvent): void => {
    const touch = e.changedTouches[0]
    if (finger !== null || !touch) {
      return
    }
    finger = touch.identifier
    last = start = { x: touch.clientX, y: touch.clientY, t: e.timeStamp }
    travelled = 0
  }
  const onMove = (e: TouchEvent): void => {
    const touch = followed(e.changedTouches)
    if (!touch || !last) {
      return
    }
    const now = { x: touch.clientX, y: touch.clientY, t: e.timeStamp }
    const distance = Math.hypot(now.x - last.x, now.y - last.y)
    const seconds = Math.max(now.t - last.t, 1) / 1000
    travelled += distance
    if (distance > 0.5) {
      trail.stroke(last, now, (distance / seconds) * params.drag)
    }
    last = now
  }
  const burst = (from: TouchPoint): void => {
    const turn = Math.random() * Math.PI
    const spokes = Math.round(params.spokes)
    for (let i = 0; i < spokes; i++) {
      const angle = turn + (i / spokes) * Math.PI * 2
      const end = {
        x: from.x + Math.cos(angle) * params.tap,
        y: from.y + Math.sin(angle) * params.tap
      }
      trail.stroke(from, end, params.tapSpeed)
    }
  }
  const onEnd = (e: TouchEvent): void => {
    if (!followed(e.changedTouches)) {
      return
    }
    const tapped =
      e.type === 'touchend' &&
      start !== null &&
      travelled < 10 &&
      e.timeStamp - start.t < params.tapMs
    if (tapped && start) {
      burst(start)
    }
    finger = null
    last = start = null
  }

  const opt = { passive: true } as const
  window.addEventListener('touchstart', onStart, opt)
  window.addEventListener('touchmove', onMove, opt)
  window.addEventListener('touchend', onEnd, opt)
  window.addEventListener('touchcancel', onEnd, opt)
  return {
    params,
    schema,
    destroy() {
      window.removeEventListener('touchstart', onStart)
      window.removeEventListener('touchmove', onMove)
      window.removeEventListener('touchend', onEnd)
      window.removeEventListener('touchcancel', onEnd)
    }
  }
}
