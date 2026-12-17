import type { ConfigInstance, ParamInput, TriggerConfig } from '../fx/config'
import { h } from '../util/h'
import {
  findEffect,
  removeEffect,
  setEnabled,
  setMedia,
  setParam,
  setTrigger
} from './edits'
import { easeName, paramRow, triggerRow } from './form'
import { effectGlyph } from './glyphs'
import { icon } from './icons'
import type { EditSession, Target } from './session'

// The editor's effect card (docs/EDITOR.md): enabled, media, remove, a
// row per param, and the triggers, each a one-line summary that opens to
// its fields. Edits go through the session; `rebuild` asks the UI for a
// fresh card after a structural change (a trigger added or removed, a
// param reset).

const toVec = (v: unknown): number[] | null =>
  typeof v === 'number'
    ? [v]
    : typeof v === 'boolean'
      ? [v ? 1 : 0]
      : Array.isArray(v) || ArrayBuffer.isView(v)
        ? Array.from(v as ArrayLike<number>)
        : null

/** A param row's live readout. */
export interface LiveRow {
  handle: ConfigInstance['handle']
  key: string
  live(v: unknown): void
}

/** `pointerenter → to {"progress":0.35} · spring`. */
export function triggerSummary(t: TriggerConfig): string {
  const what = t.play
    ? `play ${t.play}`
    : t.to === 'rest'
      ? 'to rest'
      : t.to
        ? `to ${JSON.stringify(t.to)}`
        : ''
  const en = t.enabled === undefined ? '' : t.enabled ? 'enable' : 'disable'
  const ease = easeName(t.ease)
  const time = ease === 'spring' ? 'spring' : `${t.duration ?? 0.4}s ${ease}`
  return [`${t.on} → ${[what, en].filter(Boolean).join(', ') || '—'}`, time]
    .concat(t.once ? ['once'] : [])
    .join(' · ')
}

export function effectCard(
  s: EditSession,
  i: ConfigInstance,
  opts: {
    copies: number
    open: boolean
    liveRows: LiveRow[]
    rebuild: () => void
    /** The selected element, when it is one of several the effect is on:
     * offers to narrow the effect to it. */
    narrowTo?: Element
  }
): HTMLElement {
  const def = s.mods?.registry.getEffect(i.effect)
  const cfg = (() => {
    const live = s.live()
    return live ? findEffect(live.config, i.id)?.effect : undefined
  })()
  const now = () => s.live()?.config ?? null
  const enabled = h('input', {
    type: 'checkbox',
    class: 'switch',
    checked: cfg?.enabled ?? true,
    title: 'Enabled at rest',
    'aria-label': `${i.id} enabled`
  })
  enabled.addEventListener('click', (e) => e.stopPropagation())
  enabled.addEventListener('change', () => {
    const c = now()
    if (c) {
      s.commit(setEnabled(c, i.id, enabled.checked))
    }
  })
  const media = h('input', {
    type: 'text',
    class: 'input',
    placeholder: 'Any',
    value: cfg?.media ?? '',
    title: 'Only while this media query matches'
  })
  media.addEventListener('change', () => {
    const c = now()
    if (c) {
      s.commit(setMedia(c, i.id, media.value))
    }
  })
  const remove = h(
    'button',
    {
      class: 'btn ghost icon sm',
      type: 'button',
      title: `Remove ${i.id}`,
      'aria-label': `Remove ${i.id}`
    },
    icon('trash', 14)
  )
  remove.addEventListener('click', (e) => {
    e.preventDefault()
    const c = now()
    if (c) {
      s.commit(removeEffect(c, i.id))
      opts.rebuild()
    }
  })

  const copyBtn = h(
    'button',
    {
      class: 'btn ghost icon sm',
      type: 'button',
      title: `Copy ${i.id} (params and triggers) to paste on another element`,
      'aria-label': `Copy ${i.id}`
    },
    icon('copy', 14)
  )
  copyBtn.addEventListener('click', (e) => {
    e.preventDefault()
    if (s.copy([i.id], i.id)) {
      // The inspector has focus, which holds off its refresh: Paste
      // appears now.
      opts.rebuild()
    }
  })

  const params: HTMLElement[] = []
  for (const [key, pd] of Object.entries(def?.schema ?? {})) {
    const value = cfg?.params?.[key]
    const shown =
      (value !== undefined && def
        ? s.mods?.config.paramVec(def.schema, key, value)
        : null) ??
      toVec(i.handle.params[key]) ??
      []
    const r = paramRow(key, pd, value, shown, (v, done) => {
      const c = now()
      if (!c) {
        return
      }
      s.commit(
        setParam(c, i.id, key, v as ParamInput | undefined),
        `${i.id}.${key}`
      )
      if (done && v === undefined) {
        opts.rebuild()
      }
    })
    opts.liveRows.push({ handle: i.handle, key, live: r.live })
    params.push(r.row)
  }

  const triggers = (cfg?.triggers ?? []).map((t, n) => {
    const text = h('span', { class: 'tsum', text: triggerSummary(t) })
    const fire = h(
      'button',
      {
        class: 'btn ghost icon xs',
        type: 'button',
        title: 'Run this trigger from the rest values',
        'aria-label': 'Run'
      },
      icon('play', 12)
    )
    fire.addEventListener('click', (e) => {
      e.preventDefault()
      s.live()?.fire(i.id, n, { fromRest: true })
    })
    return h(
      'details',
      { class: 'trig' },
      h('summary', {}, fire, text, icon('chevronRight', 14)),
      triggerRow(
        t,
        (next) => {
          const c = now()
          if (c) {
            s.commit(setTrigger(c, i.id, n, next))
            text.textContent = triggerSummary(next)
            if (s.autoReplay) {
              s.replay(i.id, n)
            }
          }
        },
        () => s.live()?.fire(i.id, n, { fromRest: true }),
        () => {
          const c = now()
          if (c) {
            s.commit(setTrigger(c, i.id, n, null))
            opts.rebuild()
          }
        }
      )
    )
  })
  const addTrigger = h(
    'button',
    { class: 'btn ghost sm', type: 'button', title: 'Add a trigger' },
    icon('plus', 14),
    'Add'
  )
  addTrigger.addEventListener('click', () => {
    const c = now()
    if (c) {
      s.commit(
        setTrigger(c, i.id, cfg?.triggers?.length ?? 0, {
          on: 'pointerenter',
          to: 'rest'
        })
      )
      opts.rebuild()
    }
  })

  return h(
    'details',
    { class: 'sec', open: opts.open, 'data-id': i.id },
    h(
      'summary',
      { class: 'sh' },
      icon('chevronRight', 14),
      effectGlyph(i.effect, def?.label ?? i.effect, 20, def?.glyph),
      h('span', { class: 'name', text: i.id }),
      h('span', { class: 'badge', text: i.effect }),
      opts.copies > 1
        ? h('span', {
            class: 'badge warn',
            text: `×${opts.copies}`,
            title: `On ${opts.copies} elements`
          })
        : null,
      h('span', { class: 'spacer' }),
      enabled,
      copyBtn,
      remove
    ),
    h(
      'div',
      { class: 'sb' },
      opts.copies > 1 ? scopeRow(s, i.id, opts.copies, opts.narrowTo) : null,
      h(
        'div',
        { class: 'field' },
        h('div', { class: 'fl' }, h('span', { class: 'flt', text: 'Media' })),
        h('div', { class: 'fc' }, media)
      ),
      def
        ? h('div', { class: 'params' }, ...params)
        : h('p', {
            class: 'note',
            text: `No registered effect '${i.effect}'.`
          }),
      h(
        'div',
        { class: 'subhead' },
        h('span', { text: 'Triggers' }),
        addTrigger
      ),
      triggers.length
        ? h('div', { class: 'trigs' }, ...triggers)
        : h('p', {
            class: 'muted small',
            text: 'None: the effect sits at rest.'
          })
    )
  )
}

/** "On N elements", with a button narrowing the effect to `el`. */
function scopeRow(
  s: EditSession,
  id: string,
  n: number,
  el: Element | undefined
): HTMLElement {
  const only = el
    ? h('button', {
        class: 'btn secondary sm',
        type: 'button',
        text: 'Only this one',
        title:
          'Keep the effect on the selected element and take it off the others'
      })
    : null
  only?.addEventListener('click', (e) => {
    e.preventDefault()
    if (el) {
      s.narrow(id, el)
    }
  })
  return h(
    'div',
    { class: 'field scope' },
    h('div', { class: 'fl' }, h('span', { class: 'flt', text: 'Applies to' })),
    h('div', { class: 'fc' }, h('span', { text: `${n} elements` }), only)
  )
}

/** Copy every effect shown (`ids`), and paste the copied ones onto the
 * selection (`to`: the page, or elements). Paste is always there,
 * disabled until something that can go on the selection is copied.
 * `changed` rebuilds the inspector after either. */
export function clipRow(
  s: EditSession,
  ids: readonly string[],
  from: string,
  to: Target,
  changed: (pasted: string[]) => void
): HTMLElement {
  const clip = s.clipboard()
  const can = s.pastable(to === null ? 'page' : 'element')
  const copy =
    ids.length > 0
      ? h(
          'button',
          {
            class: 'btn secondary sm',
            type: 'button',
            title: 'Copy these effects (⌘C) to paste on other elements',
            'aria-label': 'Copy effects'
          },
          icon('copy', 14),
          ids.length === 1 ? 'Copy effect' : `Copy ${ids.length} effects`
        )
      : null
  copy?.addEventListener('click', () => {
    if (s.copy(ids, from)) {
      changed([])
    }
  })
  const title = !clip
    ? 'Nothing copied yet: copy an effect (its card’s copy button, or ⌘C) to paste it here'
    : !can.length
      ? `What’s copied can’t go on ${to === null ? 'the page' : 'an element'}`
      : `Paste ${can.map((e) => e.from).join(', ')} (⌘V), from ${clip.from}`
  const paste = h(
    'button',
    {
      class: 'btn secondary sm',
      type: 'button',
      title,
      disabled: !can.length,
      'aria-label': 'Paste effects'
    },
    icon('paste', 14),
    can.length === 1
      ? `Paste ${can[0]?.effect ?? 'effect'}`
      : can.length > 1
        ? `Paste ${can.length} effects`
        : 'Paste'
  )
  paste.addEventListener('click', () => changed(s.paste(to)))
  return h('div', { class: 'cliprow' }, copy, paste)
}

/** The Add effect button and, open, the effects for `scope`: hovering
 * (or focusing) one shows it on the target until the pointer leaves the
 * list; a click keeps it. `els`: the selected elements (none: the
 * page). With one element that has look-alikes, a switch adds to all of
 * them instead. */
export function addList(
  s: EditSession,
  scope: 'page' | 'element',
  els: readonly Element[],
  added: (id: string) => void,
  open = false
): HTMLElement {
  const defs = s.effectDefs(scope)
  const box = h('div', { class: 'addfx' })
  const one = els.length === 1 ? els[0] : undefined
  const similar = one ? s.similar(one) : null
  let wide = false
  const target = (): Target =>
    scope === 'page' ? null : wide && similar ? similar : els
  const btn = h(
    'button',
    { class: 'btn primary', type: 'button' },
    icon('plus', 14),
    scope === 'page'
      ? 'Add page effect'
      : els.length > 1
        ? `Add effect to ${els.length} elements`
        : 'Add effect'
  )
  const scopeSeg = similar
    ? (() => {
        const n = (() => {
          try {
            return document.querySelectorAll(similar).length
          } catch {
            return 0
          }
        })()
        const a = h('button', {
          class: 'tab',
          type: 'button',
          text: 'This element',
          'aria-pressed': 'true'
        })
        const b = h('button', {
          class: 'tab',
          type: 'button',
          text: `All ${n} like it`,
          title: similar,
          'aria-pressed': 'false'
        })
        const set = (w: boolean): void => {
          wide = w
          a.setAttribute('aria-pressed', String(!w))
          b.setAttribute('aria-pressed', String(w))
          s.endTry()
        }
        a.addEventListener('click', () => set(false))
        b.addEventListener('click', () => set(true))
        return h('span', { class: 'tabs scopeseg' }, a, b)
      })()
    : null
  const filter = h('input', {
    type: 'text',
    class: 'input',
    placeholder: 'Filter effects',
    'aria-label': 'Filter effects'
  })
  const cancel = h(
    'button',
    {
      class: 'btn ghost icon sm',
      type: 'button',
      title: 'Close (Esc)',
      'aria-label': 'Close'
    },
    icon('x', 14)
  )
  const list = h('div', { class: 'addlist', role: 'listbox' })
  const close = (): void => {
    s.endTry()
    box.classList.remove('open')
    box.replaceChildren(btn)
  }
  const pick = (d: (typeof defs)[number]): void => {
    const id = s.add(d, target())
    close()
    if (id) {
      added(id)
    }
  }
  const render = (): void => {
    const w = filter.value.toLowerCase().trim()
    const shown = defs.filter(
      (d) =>
        !w ||
        d.label.toLowerCase().includes(w) ||
        d.id.toLowerCase().includes(w)
    )
    list.replaceChildren(
      ...shown.map((d) => {
        const b = h(
          'button',
          { class: 'additem', type: 'button', role: 'option' },
          effectGlyph(d.id, d.label, 18, d.glyph),
          h('span', { text: d.label }),
          h('span', { class: 'aid', text: d.id })
        )
        b.addEventListener('pointerenter', () => s.tryEffect(d, target()))
        b.addEventListener('focus', () => s.tryEffect(d, target()))
        b.addEventListener('click', () => pick(d))
        return b
      })
    )
    if (!shown.length) {
      list.append(h('p', { class: 'muted small', text: 'No such effect.' }))
    }
  }
  list.addEventListener('pointerleave', () => s.endTry())
  filter.addEventListener('input', () => {
    s.endTry()
    render()
  })
  filter.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      list.querySelector<HTMLButtonElement>('.additem')?.click()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      list.querySelector<HTMLButtonElement>('.additem')?.focus()
    }
  })
  list.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next =
        e.key === 'ArrowDown' ? t.nextElementSibling : t.previousElementSibling
      if (next instanceof HTMLElement) {
        next.focus()
      } else if (e.key === 'ArrowUp') {
        filter.focus()
      }
    }
  })
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      close()
      btn.focus()
    }
  })
  cancel.addEventListener('click', close)
  const show = (): void => {
    box.classList.add('open')
    filter.value = ''
    render()
    box.replaceChildren(
      h('div', { class: 'addhead' }, filter, cancel),
      ...(scopeSeg ? [scopeSeg] : []),
      list,
      h('p', {
        class: 'addhint',
        text: 'Hover an effect to preview it; click to add it.'
      })
    )
    filter.focus()
  }
  btn.addEventListener('click', show)
  box.append(btn)
  if (open) {
    queueMicrotask(show)
  }
  return box
}
