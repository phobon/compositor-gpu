import type { Match, ParamInput, TriggerConfig, TriggerOn } from '../fx/config'
import type { ParamDef } from '../fx/params'
import type { Ease } from '../fx/tween'
import { h } from '../util/h'
import { icon } from './icons'

// The editor's controls (docs/EDITOR.md, E3): a row per param (slider
// and number, vector fields, colour and alpha) and a row per trigger.
// They report changes; the editor turns them into config updates.

const num = (v: number): string => String(Number(v.toFixed(4)))

const hex2 = (x: number): string =>
  Math.round(Math.min(1, Math.max(0, x)) * 255)
    .toString(16)
    .padStart(2, '0')

/** '#rgb[a]' / '#rrggbb[aa]' → [r, g, b, a] (0..1), or null. */
function hexVec(hex: string): number[] | null {
  const m = /^#([0-9a-f]{3,8})$/i.exec(hex.trim())
  const x = m?.[1]
  if (!x || ![3, 4, 6, 8].includes(x.length)) {
    return null
  }
  const short = x.length <= 4
  const out: number[] = []
  for (let i = 0; i < (short ? x.length : x.length / 2); i++) {
    const p = short ? (x[i] ?? '0').repeat(2) : x.slice(i * 2, i * 2 + 2)
    out.push(Number.parseInt(p, 16) / 255)
  }
  return out.length === 3 ? [...out, 1] : out
}

/** [r, g, b, a] (0..1) → '#rrggbb' and alpha. */
export function toHex(v: readonly number[]): { rgb: string; a: number } {
  return {
    rgb: `#${hex2(v[0] ?? 0)}${hex2(v[1] ?? 0)}${hex2(v[2] ?? 0)}`,
    a: v[3] ?? 1
  }
}

/** A slider range for a param without one. */
export function rangeOf(def: ParamDef, v: number): [number, number] {
  if (def.min !== undefined && def.max !== undefined) {
    return [def.min, def.max]
  }
  const d = typeof def.default === 'number' ? def.default : 0
  const m = Math.max(1, Math.abs(d) * 4, Math.abs(v) * 2)
  return [def.min ?? (d < 0 || v < 0 ? -m : 0), def.max ?? m]
}

export interface ParamRow {
  readonly row: HTMLElement
  /** Show the effect's live value under the control. */
  live(v: unknown): void
}

const AXES = ['X', 'Y', 'Z', 'W']

/** A number field with a short prefix inside it (`X`, `α`). */
const prefixed = (prefix: string, input: HTMLInputElement): HTMLElement =>
  h('span', { class: 'ig' }, h('span', { class: 'pre', text: prefix }), input)

/** The increment a param's slider moves in: its `step`, 1 for i32 and
 * u32, else a round fraction of the range (as the dials pick). */
export function stepOf(def: ParamDef, min: number, max: number): number {
  if (def.step !== undefined && def.step > 0) {
    return def.step
  }
  if (def.type === 'i32' || def.type === 'u32') {
    return 1
  }
  const span = max - min
  return span <= 2 ? 0.01 : span <= 20 ? 0.1 : 1
}

/** `v` on the grid of `step`, without float noise (0.1 + 0.2). */
export function snap(v: number, step: number): number {
  const decimals = Math.max(0, Math.ceil(-Math.log10(step)) + 1)
  return Number((Math.round(v / step) * step).toFixed(Math.min(10, decimals)))
}

interface Scrub {
  readonly el: HTMLElement
  /** Show `v` (a typed value) without reporting it. */
  set(v: number): void
}

/**
 * A slider for one number, easier to steer than a range input. Dragging
 * moves the value by the distance dragged (the track's width is the whole
 * range), so grabbing it doesn't jump; Shift drags ten times finer. A
 * click without a drag sets the value under the pointer. Arrow keys step
 * (Shift: ten steps), Home and End go to the ends. While dragging,
 * `onInput(v, false)` runs at most once a frame; `onInput(v, true)` when
 * it ends.
 */
function scrub(
  label: string,
  min: number,
  max: number,
  step: number,
  value: number,
  onInput: (v: number, done: boolean) => void
): Scrub {
  const el = h('div', {
    class: 'scrub',
    role: 'slider',
    tabindex: 0,
    'aria-label': label,
    'aria-valuemin': min,
    'aria-valuemax': max
  })
  let v = value
  const show = (x: number): void => {
    v = x
    const p = max > min ? ((x - min) / (max - min)) * 100 : 0
    el.style.setProperty('--p', `${Math.min(100, Math.max(0, p))}%`)
    el.setAttribute('aria-valuenow', String(x))
  }
  show(value)

  // A drag: where it started, the unsnapped value it has reached, and
  // the last pointer x. Moves under 3 px are a click.
  let drag: {
    id: number
    startX: number
    lastX: number
    raw: number
    moved: boolean
    width: number
    left: number
  } | null = null
  let frame = 0
  const emitSoon = (): void => {
    frame ||= requestAnimationFrame(() => {
      frame = 0
      onInput(v, false)
    })
  }
  const finish = (x: number): void => {
    cancelAnimationFrame(frame)
    frame = 0
    show(x)
    onInput(x, true)
  }

  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) {
      return
    }
    e.preventDefault()
    el.focus()
    el.setPointerCapture(e.pointerId)
    const box = el.getBoundingClientRect()
    drag = {
      id: e.pointerId,
      startX: e.clientX,
      lastX: e.clientX,
      raw: v,
      moved: false,
      width: Math.max(1, box.width),
      left: box.left
    }
    el.classList.add('dragging')
  })
  el.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) {
      return
    }
    if (!drag.moved && Math.abs(e.clientX - drag.startX) < 3) {
      return
    }
    drag.moved = true
    const fine = e.shiftKey ? 0.1 : 1
    drag.raw += ((e.clientX - drag.lastX) / drag.width) * (max - min) * fine
    drag.lastX = e.clientX
    // Within the range, unless the value started outside it.
    drag.raw = Math.min(Math.max(drag.raw, Math.min(min, v)), Math.max(max, v))
    const next = snap(drag.raw, e.shiftKey ? step / 10 : step)
    if (next !== v) {
      show(next)
      emitSoon()
    }
  })
  const end = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.id) {
      return
    }
    const d = drag
    drag = null
    el.classList.remove('dragging')
    if (d.moved) {
      finish(v)
    } else if (e.type === 'pointerup') {
      const at = min + ((e.clientX - d.left) / d.width) * (max - min)
      finish(snap(Math.min(max, Math.max(min, at)), step))
    }
  }
  el.addEventListener('pointerup', end)
  el.addEventListener('pointercancel', end)
  el.addEventListener('keydown', (e) => {
    const by = e.shiftKey ? step * 10 : step
    const next =
      e.key === 'ArrowRight' || e.key === 'ArrowUp'
        ? v + by
        : e.key === 'ArrowLeft' || e.key === 'ArrowDown'
          ? v - by
          : e.key === 'Home'
            ? min
            : e.key === 'End'
              ? max
              : null
    if (next !== null) {
      e.preventDefault()
      finish(snap(next, step))
    }
  })
  return { el, set: show }
}

/**
 * One param: `value` is the config's (undefined: unset), `shown` what
 * the control starts at (config value or the effect's default as a
 * vector). `change(v, done)`: `done` false while dragging.
 */
export function paramRow(
  key: string,
  def: ParamDef,
  value: ParamInput | undefined,
  shown: readonly number[],
  onChange: (v: ParamInput | undefined, done: boolean) => void
): ParamRow {
  // What the control shows, to show the live value only when it differs
  // (a trigger moving it).
  let cur: number[] | null = [...shown]
  const change = (v: ParamInput | undefined, done: boolean): void => {
    cur =
      v === undefined
        ? null
        : typeof v === 'number'
          ? [v]
          : typeof v === 'boolean'
            ? [v ? 1 : 0]
            : typeof v === 'string'
              ? hexVec(v)
              : [...v]
    row.classList.toggle('set', v !== undefined)
    reset.hidden = v === undefined
    onChange(v, done)
  }
  const liveEl = h('span', { class: 'live' })
  const reset = h(
    'button',
    {
      class: 'btn ghost icon xs',
      type: 'button',
      title: 'Back to the effect’s default',
      'aria-label': `Reset ${key}`,
      hidden: value === undefined
    },
    icon('reset', 12)
  )
  reset.addEventListener('click', () => change(undefined, true))
  const ctl = h('div', { class: 'fc' })
  if (def.count !== undefined) {
    ctl.append(h('span', { class: 'muted', text: `${def.count} × vec4` }))
  } else if (def.type === 'bool') {
    const toggle = h('input', {
      type: 'checkbox',
      class: 'switch',
      'aria-label': key
    })
    toggle.checked = (shown[0] ?? 0) >= 0.5
    toggle.addEventListener('change', () => change(toggle.checked, true))
    ctl.append(toggle)
  } else if (def.type === 'f32' || def.type === 'i32' || def.type === 'u32') {
    const int = def.type !== 'f32'
    const v = shown[0] ?? 0
    const [min, max] = rangeOf(def, v)
    const step = stepOf(def, min, max)
    const box = h('input', {
      type: 'number',
      class: 'input num',
      step: int ? 1 : 'any',
      value: num(v),
      'aria-label': `${key} value`
    })
    const slider = scrub(key, min, max, step, v, (n, done) => {
      box.value = num(n)
      change(n, done)
    })
    box.addEventListener('change', () => {
      const raw = Number(box.value)
      if (Number.isFinite(raw)) {
        const n =
          def.type === 'u32'
            ? Math.max(0, Math.round(raw))
            : int
              ? Math.round(raw)
              : raw
        box.value = num(n)
        slider.set(n)
        change(n, true)
      }
    })
    ctl.append(slider.el, box)
  } else if (def.type === 'color') {
    const { rgb, a } = toHex(shown)
    const pick = h('input', {
      type: 'color',
      class: 'swatch',
      value: rgb,
      'aria-label': key
    })
    const hex = h('input', {
      type: 'text',
      class: 'input mono hex',
      value: rgb,
      spellcheck: 'false',
      'aria-label': `${key} hex`
    })
    const alpha = h('input', {
      type: 'number',
      class: 'input num',
      min: 0,
      max: 1,
      step: 0.05,
      value: num(a),
      'aria-label': `${key} alpha`
    })
    const emit = (done: boolean): void => {
      const al = Math.min(1, Math.max(0, Number(alpha.value) || 0))
      change(al >= 1 ? pick.value : `${pick.value}${hex2(al)}`, done)
    }
    pick.addEventListener('input', () => {
      hex.value = pick.value
      emit(false)
    })
    pick.addEventListener('change', () => emit(true))
    hex.addEventListener('change', () => {
      const v = hexVec(hex.value)
      hex.classList.toggle('bad', !v)
      if (v) {
        pick.value = toHex(v).rgb
        emit(true)
      }
    })
    alpha.addEventListener('change', () => emit(true))
    ctl.append(pick, hex, prefixed('α', alpha))
  } else {
    const n = def.type === 'vec2' ? 2 : def.type === 'vec3' ? 3 : 4
    const boxes = Array.from({ length: n }, (_, i) =>
      h('input', {
        type: 'number',
        class: 'input num',
        step: 'any',
        value: num(shown[i] ?? 0),
        'aria-label': `${key} ${AXES[i]}`
      })
    )
    for (const b of boxes) {
      b.addEventListener('change', () =>
        change(
          boxes.map((x) => Number(x.value) || 0),
          true
        )
      )
    }
    ctl.classList.add('vec')
    ctl.append(...boxes.map((b, i) => prefixed(AXES[i] ?? '', b)))
  }
  const row = h(
    'div',
    { class: `field prow${value === undefined ? '' : ' set'}` },
    h(
      'div',
      { class: 'fl' },
      h('span', { class: 'flt', text: key, title: key }),
      reset
    ),
    ctl,
    liveEl
  )
  return {
    row,
    live(v) {
      const vec =
        typeof v === 'number'
          ? [v]
          : typeof v === 'boolean'
            ? [v ? 1 : 0]
            : Array.isArray(v) || ArrayBuffer.isView(v)
              ? Array.from(v as ArrayLike<number>)
              : null
      const same =
        !!vec &&
        !!cur &&
        vec.length === cur.length &&
        vec.every((x, i) => Math.abs(x - (cur?.[i] ?? 0)) < 2e-3)
      const s = !vec || same ? '' : `now ${vec.map(num).join(', ')}`
      if (liveEl.textContent !== s) {
        liveEl.textContent = s
      }
    }
  }
}

const ONS: TriggerOn[] = [
  'load',
  'enter',
  'exit',
  'pointerenter',
  'pointerleave',
  'pointerdown',
  'pointerup',
  'click'
]

export const EASES: Record<string, [number, number, number, number]> = {
  ease: [0.25, 0.1, 0.25, 1],
  linear: [0, 0, 1, 1],
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1]
}

/** The ease select's value for `e`: a name, 'spring' or 'custom'. */
export function easeName(e: Ease | undefined): string {
  if (!e) {
    return 'ease'
  }
  if ('spring' in e) {
    return 'spring'
  }
  for (const [k, v] of Object.entries(EASES)) {
    if (v.every((x, i) => x === e[i])) {
      return k
    }
  }
  return 'custom'
}

/** A target field's text as a Match: a bare name is a data-fx name. */
export function parseTarget(s: string): Match | undefined {
  const t = s.trim()
  if (!t) {
    return undefined
  }
  return /^[\w-]+$/.test(t) ? { fx: t } : { selector: t }
}

const targetText = (m: Match | undefined): string =>
  m ? ('fx' in m ? m.fx : m.selector) : ''

type Action = 'to' | 'rest' | 'play' | 'none'

/** A rootMargin that moves only the bottom edge up ('0px 0px -40% 0px')
 * as the line's distance from the top of the viewport, in %: 60. Null
 * for any other margin. */
export function lineOf(rootMargin: string | undefined): number | null {
  if (rootMargin === undefined || rootMargin.trim() === '') {
    return 100
  }
  const m = /^0(?:px)?\s+0(?:px)?\s+-?(\d+(?:\.\d+)?)%\s+0(?:px)?$/.exec(
    rootMargin.trim()
  )
  return m ? 100 - Number(m[1]) : null
}

/** The rootMargin for a line `pct` % from the top (100: none). */
export function marginOf(pct: number): string | undefined {
  const p = Math.min(100, Math.max(0, pct))
  return p >= 100 ? undefined : `0px 0px -${Number((100 - p).toFixed(2))}% 0px`
}

const actionOf = (t: TriggerConfig): Action =>
  t.play ? 'play' : t.to === 'rest' ? 'rest' : t.to ? 'to' : 'none'

const select = (
  options: readonly string[],
  value: string,
  label: string
): HTMLSelectElement =>
  h(
    'select',
    { class: 'select', 'aria-label': label },
    ...options.map((o) =>
      h('option', { value: o, text: o, selected: o === value })
    )
  )

/** A label and its control, two cells of the trigger form's grid. */
const field = (label: string, ...ctl: HTMLElement[]): HTMLElement =>
  h(
    'div',
    { class: 'frow' },
    h('span', { class: 'flt', text: label }),
    h('div', { class: 'fc' }, ...ctl)
  )

/** `el` with a hover explanation. */
const titled = (el: HTMLElement, title: string): HTMLElement => {
  el.title = title
  return el
}

const numInput = (v: number, step: number, min?: number, max?: number) =>
  h('input', {
    type: 'number',
    class: 'input num',
    step,
    min,
    max,
    value: num(v)
  })

/** One trigger's form; `change` gets the edited trigger. */
export function triggerRow(
  t: TriggerConfig,
  change: (t: TriggerConfig) => void,
  fire: () => void,
  remove: () => void
): HTMLElement {
  const on = select(ONS, t.on, 'Event')
  const action = select(['to', 'rest', 'play', 'none'], actionOf(t), 'Action')
  const to = h('input', {
    type: 'text',
    class: 'input mono',
    placeholder: '{"progress": 1}',
    spellcheck: 'false',
    value: t.to && t.to !== 'rest' ? JSON.stringify(t.to) : ''
  })
  const play = select(
    ['forward', 'reverse', 'toggle'],
    t.play ?? 'forward',
    'Play'
  )
  const en = select(
    ['—', 'enable', 'disable'],
    t.enabled === undefined ? '—' : t.enabled ? 'enable' : 'disable',
    'Enabled'
  )
  const ease = select(
    [
      ...Object.keys(EASES),
      'spring',
      ...(easeName(t.ease) === 'custom' ? ['custom'] : [])
    ],
    easeName(t.ease),
    'Ease'
  )
  const spring = t.ease && 'spring' in t.ease ? t.ease.spring : {}
  const dur = numInput(t.duration ?? 0.4, 0.05, 0)
  const delay = numInput(t.delay ?? 0, 0.05, 0)
  const vd = numInput(spring.visualDuration ?? 0.3, 0.05, 0.01)
  const bounce = numInput(spring.bounce ?? 0, 0.05, 0, 1)
  const target = h('input', {
    type: 'text',
    class: 'input',
    placeholder: 'its own element',
    value: targetText(t.target)
  })
  const once = h('input', {
    type: 'checkbox',
    class: 'switch',
    checked: !!t.once,
    'aria-label': 'Once'
  })
  const unit = (el: HTMLElement, u: string): HTMLElement =>
    h('span', { class: 'ig' }, el, h('span', { class: 'post', text: u }))
  // enter / exit: where the element counts as in view. A line across the
  // viewport its top crosses (a rootMargin on the bottom edge), or the
  // margin itself when it's anything else; the share of the element
  // that must show; and what an element already in view at load does.
  const line0 = lineOf(t.rootMargin)
  const line = numInput(line0 ?? 100, 5, 0, 100)
  const margin = h('input', {
    type: 'text',
    class: 'input mono',
    placeholder: '0px 0px -20% 0px',
    spellcheck: 'false',
    value: t.rootMargin ?? ''
  })
  const threshold = numInput(t.threshold ?? 0, 0.05, 0, 1)
  const past = select(['land', 'play'], t.past ?? 'land', 'At load')

  const rows = {
    to: field('To', to),
    play: field('Play', play),
    dur: field('Duration', unit(dur, 's')),
    vd: field('Settle', unit(vd, 's')),
    bounce: field('Bounce', bounce),
    line: titled(
      field('Line', unit(line, '%')),
      'Where the element counts as in view: its top crosses a line this far down the viewport (100%: as soon as it shows)'
    ),
    margin: field('Margin', margin),
    threshold: titled(
      field('Threshold', threshold),
      'The share of the element that must show (0..1). An element taller than the viewport can never show all of it: use Line instead'
    ),
    past: titled(
      field('At load', past),
      'An element already in view (or scrolled past) when the page loads: land at the end without animating, or play'
    )
  }
  const sync = (): void => {
    const a = action.value as Action
    rows.to.hidden = a !== 'to'
    rows.play.hidden = a !== 'play'
    const sp = ease.value === 'spring'
    rows.dur.hidden = sp
    rows.vd.hidden = !sp
    rows.bounce.hidden = !sp
    const view = on.value === 'enter' || on.value === 'exit'
    rows.line.hidden = !view || line0 === null
    rows.margin.hidden = !view || line0 !== null
    rows.threshold.hidden = !view
    rows.past.hidden = on.value !== 'enter'
  }
  const build = (): TriggerConfig | null => {
    const a = action.value as Action
    const out: TriggerConfig = { on: on.value as TriggerOn }
    const tg = parseTarget(target.value)
    if (tg) {
      out.target = tg
    }
    if (a === 'to') {
      try {
        const v = JSON.parse(to.value || '{}') as unknown
        if (!v || typeof v !== 'object' || Array.isArray(v)) {
          throw new Error('not an object')
        }
        out.to = v as Record<string, ParamInput>
        to.classList.remove('bad')
      } catch {
        to.classList.add('bad')
        return null
      }
    } else if (a === 'rest') {
      out.to = 'rest'
    } else if (a === 'play') {
      out.play = play.value as 'forward' | 'reverse' | 'toggle'
    }
    if (en.value !== '—') {
      out.enabled = en.value === 'enable'
    }
    if (ease.value === 'spring') {
      out.ease = {
        spring: {
          visualDuration: Number(vd.value) || 0.3,
          bounce: Number(bounce.value) || 0
        }
      }
    } else {
      out.duration = Math.max(0, Number(dur.value) || 0)
      if (ease.value === 'custom' && t.ease) {
        out.ease = t.ease
      } else if (ease.value !== 'ease') {
        out.ease = EASES[ease.value]
      }
    }
    const d = Number(delay.value) || 0
    if (d > 0) {
      out.delay = d
    }
    if (once.checked) {
      out.once = true
    }
    if (out.on === 'enter' || out.on === 'exit') {
      const rm =
        line0 === null
          ? margin.value.trim() || undefined
          : marginOf(Number(line.value))
      if (rm !== undefined) {
        out.rootMargin = rm
      }
      const th = Math.min(1, Math.max(0, Number(threshold.value) || 0))
      if (th > 0) {
        out.threshold = th
      }
      if (out.on === 'enter' && past.value === 'play') {
        out.past = 'play'
      }
    }
    return out
  }
  const emit = (): void => {
    sync()
    const next = build()
    if (next) {
      change(next)
    }
  }
  for (const el of [
    on,
    action,
    play,
    en,
    ease,
    dur,
    delay,
    vd,
    bounce,
    to,
    target,
    once,
    line,
    margin,
    threshold,
    past
  ]) {
    el.addEventListener('change', emit)
  }
  sync()
  const fireBtn = h(
    'button',
    {
      class: 'btn secondary sm',
      type: 'button',
      title: 'Run this trigger from the rest values'
    },
    icon('play', 12),
    'Run'
  )
  fireBtn.addEventListener('click', fire)
  const del = h(
    'button',
    { class: 'btn ghost sm danger', type: 'button' },
    icon('trash', 14),
    'Remove'
  )
  del.addEventListener('click', remove)
  return h(
    'div',
    { class: 'tform' },
    h(
      'div',
      { class: 'grid' },
      field('Event', on),
      field('Action', action),
      rows.to,
      rows.play,
      field('Enabled', en),
      field('Ease', ease),
      rows.dur,
      rows.vd,
      rows.bounce,
      field('Delay', unit(delay, 's')),
      field('Target', target),
      field('Once', once),
      rows.line,
      rows.margin,
      rows.threshold,
      rows.past
    ),
    h('div', { class: 'tfoot' }, fireBtn, h('span', { class: 'spacer' }), del)
  )
}
