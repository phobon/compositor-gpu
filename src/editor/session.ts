import type { ConfigInstance, FxConfig, LiveConfig, Match } from '../fx/config'
import type { EffectDef } from '../fx/registry'
import type { InspectedElement } from '../gpu/graph'
import type { Compositor } from '../types'
import { devName, devRead, devWrite } from './dev_file'
import {
  addEffect,
  type CopiedEffect,
  copyEffects,
  History,
  moveEffect,
  pasteEffects,
  uniqueId
} from './edits'
import { type ConfigDiff, describeDiff, diffConfigs } from './file'
import { hintOf, kindOf } from './kinds'
import {
  keyedSelector,
  selectorFor,
  similarSelector,
  slugName,
  suggestName
} from './pick'
import { download, FileStore, upload } from './store'

// What the editor (docs/EDITOR.md) works on, apart from its UI: the
// page's config, its edits and undo, the file it saves to, and what the
// scene composites. /fx's config, registry and runtime are loaded by
// load(), so mounting the editor doesn't bundle the effects until then.

export interface Mods {
  config: typeof import('../fx/config')
  registry: typeof import('../fx/registry')
  effects: typeof import('../fx/effects')
}

/** A question for the person (an unsaved draft, a file that differs). */
export interface Banner {
  text: string
  actions: Record<string, () => void>
}

/** Autosave after the last change, ms. */
const AUTOSAVE_MS = 300
/** A trigger edit replays it after this long without another, ms. */
const REPLAY_MS = 350

const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b)

export type FileState = 'none' | 'needs-permission' | 'ready' | 'warn'

/** An effect's target: the page (null), elements, or a selector. */
export type Target = Element | readonly Element[] | string | null
const AUTOSAVE_KEY = 'compositor-gpu:edit-autosave'
const REPLAY_KEY = 'compositor-gpu:edit-replay'

export const countOf = (sel: string): number => {
  try {
    return document.querySelectorAll(sel).length
  } catch {
    return 0
  }
}

/** localStorage key of the copied effects. */
const CLIPBOARD_KEY = 'compositor-gpu:edit-clipboard'

/** What copy() keeps. */
export interface Clipboard {
  v: 1
  /** Where they were copied from (an element's name, or 'page'). */
  from: string
  effects: CopiedEffect[]
}

export class EditSession {
  mods: Mods | null = null
  readonly history = new History()
  readonly store = new FileStore()
  dirty = false
  liveIndex = 0
  /** The page's file (LiveConfig.file), written through the dev server
   * (compositor-gpu/vite); null without the plugin or a file. */
  dev: { file: string; imported: boolean } | null = null
  /** What the file holds (last read or written), else the config the
   * page had when the editor first saw it: what Compare shows and the
   * changes are counted against. */
  baseline: FxConfig | null = null
  private seen: LiveConfig | null = null
  /** An effect shown while hovering it in the add list (tryEffect). */
  private trial: { before: FxConfig; id: string } | null = null
  /** The edited config while Compare shows the baseline. */
  private stash: FxConfig | null = null
  private loading: Promise<Mods> | null = null
  private restored: Promise<void> | null = null
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private replayTimer: ReturnType<typeof setTimeout> | undefined
  private readonly listeners = new Set<() => void>()
  /** Set by the UI. */
  status: (s: string) => void = () => {}
  banner: (b: Banner | null) => void = () => {}

  constructor(readonly compositor: Compositor) {}

  /** Load /fx (once), then bring back the remembered file and any
   * draft. */
  load(): Promise<Mods> {
    this.loading ??= Promise.all([
      import('../fx/config'),
      import('../fx/registry'),
      import('../fx/effects')
    ]).then(([config, registry, effects]) => {
      this.mods = { config, registry, effects }
      this.restored ??= this.store.restore()
      this.watch()
      this.emit()
      return this.mods
    })
    return this.loading
  }

  /** Called after every change the UI should show. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit(): void {
    for (const fn of this.listeners) {
      fn()
    }
  }

  // What the page has.

  lives(): LiveConfig[] {
    return this.mods?.config.liveConfigs() ?? []
  }

  live(): LiveConfig | null {
    const ls = this.lives()
    return ls[Math.min(this.liveIndex, ls.length - 1)] ?? null
  }

  instances(): ConfigInstance[] {
    return this.live()?.instances() ?? []
  }

  inspected(): InspectedElement[] {
    try {
      return this.compositor.graph?.inspect() ?? []
    } catch {
      return []
    }
  }

  /** Elements with a config effect or composited by the scene. */
  known(): Set<Element> {
    const s = new Set<Element>()
    for (const i of this.instances()) {
      if (i.el) {
        s.add(i.el)
      }
    }
    for (const i of this.inspected()) {
      s.add(i.el)
    }
    return s
  }

  effectDefs(scope: 'page' | 'element'): EffectDef[] {
    return (this.mods?.registry.listEffects() ?? []).filter((d) =>
      d.scopes.includes(scope)
    )
  }

  /** The config being edited: the page's, apart from a preview. */
  edited(): FxConfig | null {
    return this.stash ?? this.trial?.before ?? this.live()?.config ?? null
  }

  /** Called by the UI's refresh: picks up a config applied since. */
  watch(): void {
    const live = this.live()
    if (!this.mods || live === this.seen) {
      return
    }
    this.seen = live
    if (live) {
      void this.attach(live)
    }
  }

  // Editing.

  commit(next: FxConfig, coalesce?: string): void {
    const live = this.live()
    if (!live) {
      return
    }
    this.endPreviews()
    this.baseline ??= live.config
    this.history.push(live.config, coalesce, performance.now())
    live.update(next)
    this.changed()
  }

  undo(): void {
    this.endPreviews()
    const live = this.live()
    const prev = live && this.history.undo(live.config)
    if (live && prev) {
      live.update(prev)
      this.changed()
    }
  }

  redo(): void {
    this.endPreviews()
    const live = this.live()
    const next = live && this.history.redo(live.config)
    if (live && next) {
      live.update(next)
      this.changed()
    }
  }

  /** A match for exactly `els`: a `data-fx` name only they carry, else
   * a selector for each (joined): content keys (an image's src, a link's
   * href…), else positions. */
  matchFor(els: Element | readonly Element[]): Match {
    const list = Array.isArray(els) ? els : [els as Element]
    const first = list[0]
    const fx = first?.getAttribute('data-fx')
    if (
      fx &&
      list.every((e) => e.getAttribute('data-fx') === fx) &&
      countOf(`[data-fx="${CSS.escape(fx)}"]`) === list.length
    ) {
      return { fx }
    }
    return {
      selector: list
        .map((e) => keyedSelector(e, countOf) ?? selectorFor(e, countOf))
        .join(', ')
    }
  }

  /** How a new effect on `el` would find it. */
  matchKind(el: Element): 'name' | 'source' | 'content' | 'position' {
    const m = this.matchFor(el)
    if ('fx' in m) {
      return 'name'
    }
    if (this.sourceOf(el)) {
      return 'source'
    }
    return keyedSelector(el, countOf) ? 'content' : 'position'
  }

  /** `el`'s line of JSX (compositor-gpu/vite tags elements with it in
   * dev), when `el` is the only element from it (not a list item) and
   * has no `data-fx`. */
  sourceOf(el: Element): string | null {
    const src = el.getAttribute('data-gpu-src')
    if (
      !this.dev ||
      !src ||
      el.hasAttribute('data-fx') ||
      countOf(`[data-gpu-src="${CSS.escape(src)}"]`) !== 1
    ) {
      return null
    }
    return src
  }

  /** Give `el` a `data-fx` name for its JSX (sourceOf): set on the
   * element now, so effects can match by it at once; `nameWrite`
   * writes it into the source. Null when `el` can't be named so. */
  private nameFor(el: Element): { name: string; src: string } | null {
    const src = this.sourceOf(el)
    if (!src) {
      return null
    }
    const base = slugName(`${kindOf(el)} ${hintOf(el, 40)}`)
    let name = base
    for (let n = 2; countOf(`[data-fx="${name}"]`) > 0; n++) {
      name = `${base}-${n}`
    }
    el.setAttribute('data-fx', name)
    return { name, src }
  }

  /** Save the config, then write the name into the JSX: the write can
   * reload the page (a module that doesn't take hot updates), which
   * must not lose the effect. If it fails, the effects on the name
   * move to a selector. */
  private async nameWrite(
    el: Element,
    n: { name: string; src: string }
  ): Promise<void> {
    clearTimeout(this.saveTimer)
    await this.write()
    const r = await devName(n.src, n.name)
    if (r?.ok) {
      this.status(
        `Named it data-fx="${n.name}" in ${n.src.replace(/:\d+:\d+$/, '')}.`
      )
      return
    }
    el.removeAttribute('data-fx')
    const live = this.live()
    if (live) {
      let c = live.config
      for (const g of c.elements ?? []) {
        if ('fx' in g.match && g.match.fx === n.name) {
          for (const e of g.effects) {
            c = moveEffect(c, e.id, this.matchFor(el))
          }
        }
      }
      live.update(c)
      this.changed()
    }
    this.status(
      `Couldn’t name it in source${r?.error ? `: ${r.error}` : ''}; matched by a selector.`
    )
  }

  /** A selector for the elements like `el`, when there are others. */
  similar(el: Element): string | null {
    return similarSelector(el, countOf)
  }

  /** Where `add` / `tryEffect` put an effect: the page (null), the
   * elements given, or a selector (`similar`). */
  private target(
    to: Target,
    def: EffectDef,
    c: FxConfig
  ): { match: Match | null; id: string } {
    if (to === null) {
      return { match: null, id: uniqueId(c, def.id) }
    }
    if (typeof to === 'string') {
      return { match: { selector: to }, id: uniqueId(c, def.id) }
    }
    const els = Array.isArray(to) ? to : [to as Element]
    const base = els[0] ? suggestName(els[0]) : 'element'
    return {
      match: this.matchFor(els),
      id: uniqueId(c, `${base}-${def.id}`)
    }
  }

  /** Add effect `def` (see Target); returns its id. */
  add(def: EffectDef, to: Target): string | null {
    this.endTry()
    const live = this.live()
    if (!live) {
      return null
    }
    const one =
      to instanceof Element
        ? to
        : Array.isArray(to) && to.length === 1
          ? to[0]
          : null
    const named = one instanceof Element ? this.nameFor(one) : null
    const t = this.target(to, def, live.config)
    this.commit(addEffect(live.config, t.match, def.id, t.id))
    if (named && one instanceof Element) {
      void this.nameWrite(one, named)
    }
    return t.id
  }

  /** The copied effects (copy()), kept in localStorage so they paste
   * on another page or after a reload. */
  clipboard(): Clipboard | null {
    try {
      const raw = localStorage.getItem(CLIPBOARD_KEY)
      const c = raw ? (JSON.parse(raw) as Clipboard) : null
      return c?.v === 1 && Array.isArray(c.effects) && c.effects.length
        ? c
        : null
    } catch {
      return null
    }
  }

  /** Copy effects `ids` (params, media, enabled, triggers); `from`
   * names where they came from in the paste button. */
  copy(ids: readonly string[], from: string): number {
    const live = this.live()
    const effects = live ? copyEffects(live.config, ids) : []
    if (!effects.length) {
      return 0
    }
    const clip: Clipboard = { v: 1, from, effects }
    try {
      localStorage.setItem(CLIPBOARD_KEY, JSON.stringify(clip))
    } catch {
      this.status('Couldn’t keep the copy (storage is off).')
      return 0
    }
    // Also as text, for pasting into a config by hand.
    void navigator.clipboard
      ?.writeText(
        JSON.stringify(
          effects.map(({ from: _f, ...e }) => e),
          null,
          2
        )
      )
      .catch(() => {})
    this.status(
      `Copied ${effects.length === 1 ? (effects[0]?.from ?? 'an effect') : `${effects.length} effects`}.`
    )
    this.emit()
    return effects.length
  }

  /** Of the copied effects, those that can go on `to` (the page, or
   * elements). */
  pastable(to: 'page' | 'element'): CopiedEffect[] {
    const reg = this.mods?.registry
    return (this.clipboard()?.effects ?? []).filter((e) =>
      reg?.getEffect(e.effect)?.scopes.includes(to)
    )
  }

  /** Paste the copied effects onto `to` (see Target: the page, the
   * elements given, or a selector); returns the new ids. */
  paste(to: Target): string[] {
    this.endTry()
    const live = this.live()
    const effects = this.pastable(to === null ? 'page' : 'element')
    if (!live || !effects.length) {
      return []
    }
    const one =
      to instanceof Element
        ? to
        : Array.isArray(to) && to.length === 1
          ? to[0]
          : null
    const named = one instanceof Element ? this.nameFor(one) : null
    let match: Match | null = null
    let base: string | null = null
    if (typeof to === 'string') {
      match = { selector: to }
    } else if (to !== null) {
      const els = Array.isArray(to) ? to : [to as Element]
      match = this.matchFor(els)
      base = els[0] ? suggestName(els[0]) : 'element'
    }
    const r = pasteEffects(live.config, match, effects, base)
    this.commit(r.config)
    if (named && one instanceof Element) {
      void this.nameWrite(one, named)
    }
    this.status(
      `Pasted ${r.ids.length === 1 ? r.ids[0] : `${r.ids.length} effects`}.`
    )
    return r.ids
  }

  /** Move effect `id` onto `el` alone (it matched several). */
  narrow(id: string, el: Element): void {
    const live = this.live()
    if (live) {
      const named = this.nameFor(el)
      this.commit(moveEffect(live.config, id, this.matchFor(el)))
      if (named) {
        void this.nameWrite(el, named)
      }
    }
  }

  // Previews: none of them is an edit (no undo step, draft or save).

  /** Show `def` (see Target) until endTry() or add(). */
  tryEffect(def: EffectDef, to: Target): void {
    const live = this.live()
    if (!live) {
      return
    }
    this.endCompare()
    const before = this.trial?.before ?? live.config
    const t = this.target(to, def, before)
    this.trial = { before, id: t.id }
    live.update(addEffect(before, t.match, def.id, t.id))
  }

  get trying(): boolean {
    return this.trial !== null
  }

  endTry(): void {
    const t = this.trial
    if (t) {
      this.trial = null
      this.live()?.update(t.before)
    }
  }

  get comparing(): boolean {
    return this.stash !== null
  }

  /** Show the baseline (the saved file) instead of the edits, or stop. */
  compare(on: boolean): void {
    const live = this.live()
    if (!live) {
      return
    }
    if (on && !this.stash) {
      this.endTry()
      const b = this.baseline
      if (b && !same(b, live.config)) {
        this.stash = live.config
        live.update(b)
      }
    } else if (!on) {
      this.endCompare()
    }
    this.emit()
  }

  private endCompare(): void {
    const s = this.stash
    if (s) {
      this.stash = null
      this.live()?.update(s)
    }
  }

  private endPreviews(): void {
    this.endTry()
    this.endCompare()
  }

  /** What the edits change against the baseline. */
  changes(): ConfigDiff | null {
    const c = this.edited()
    const b = this.baseline
    return c && b ? diffConfigs(b, c) : null
  }

  /** Back to the baseline (an undoable change). */
  revertAll(): void {
    if (this.baseline) {
      this.commit(this.baseline)
    }
  }

  /** Run trigger `n` of effect `id` from rest once its edits settle. */
  replay(id: string, n: number): void {
    clearTimeout(this.replayTimer)
    this.replayTimer = setTimeout(
      () => this.live()?.fire(id, n, { fromRest: true }),
      REPLAY_MS
    )
  }

  /** Apply an empty config on a page that has none. */
  startConfig(): void {
    const m = this.mods
    if (!m) {
      return
    }
    m.config.applyConfig(m.effects.createEffects(this.compositor), {
      version: 1
    })
    this.liveIndex = m.config.liveConfigs().length - 1
    this.emit()
  }

  // Saving.

  get autosave(): boolean {
    try {
      return localStorage.getItem(AUTOSAVE_KEY) !== '0'
    } catch {
      return true
    }
  }

  set autosave(on: boolean) {
    try {
      localStorage.setItem(AUTOSAVE_KEY, on ? '1' : '0')
    } catch {
      // Storage blocked.
    }
    if (on && this.dirty && this.canWrite()) {
      this.scheduleSave()
    }
    this.emit()
  }

  /** Run a trigger again after each edit of it (replay()). */
  get autoReplay(): boolean {
    try {
      return localStorage.getItem(REPLAY_KEY) !== '0'
    } catch {
      return true
    }
  }

  set autoReplay(on: boolean) {
    try {
      localStorage.setItem(REPLAY_KEY, on ? '1' : '0')
    } catch {
      // Storage blocked.
    }
    this.emit()
  }

  /** A save needs no picker or permission prompt. */
  private canWrite(): boolean {
    return this.dev !== null || this.store.state === 'ready'
  }

  /** After every change: a draft, then the file (autosave). */
  private changed(): void {
    const live = this.live()
    this.dirty = true
    if (live) {
      this.store.saveDraft(live.config)
    }
    if (this.autosave && this.canWrite()) {
      this.scheduleSave()
    }
    this.emit()
  }

  private scheduleSave(): void {
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => void this.write(), AUTOSAVE_MS)
  }

  private async write(): Promise<boolean> {
    const live = this.live()
    const c = this.edited()
    if (!live || !c) {
      return false
    }
    // The file's hot reload brings `c` back: not a change.
    live.expect(c)
    let ok: boolean
    const dev = this.dev
    if (dev) {
      const r = await devWrite(dev.file, c)
      ok = !!r?.ok
      if (r?.ok) {
        dev.imported = !!r.imported
        this.store.clearDraft()
        if (!r.imported) {
          this.banner({
            text: `Wrote ${dev.file}, but nothing on the page imports it, so a reload won't show the edits. Check the file given to applyConfig.`,
            actions: { OK: () => {} }
          })
        }
      } else {
        this.status(
          `Couldn’t write ${dev.file}${r?.error ? `: ${r.error}` : ''}.`
        )
      }
    } else {
      ok = await this.store.write(c)
      if (!ok) {
        this.status(`Couldn’t write ${this.store.name ?? 'the file'}.`)
      }
    }
    if (ok) {
      this.baseline = c
      if (same(this.edited(), c)) {
        this.dirty = false
      }
    }
    this.emit()
    return ok
  }

  async save(): Promise<void> {
    const live = this.live()
    if (!live) {
      return
    }
    clearTimeout(this.saveTimer)
    if (this.dev) {
      if (await this.write()) {
        this.status(`Saved ${this.dev.file}.`)
      }
      return
    }
    if (!this.store.supported) {
      download(live.config)
      this.dirty = false
      this.store.clearDraft()
      this.emit()
      return
    }
    if (this.store.state === 'none') {
      await this.saveAs()
      return
    }
    if (
      this.store.state === 'needs-permission' &&
      !(await this.store.grant())
    ) {
      this.emit()
      return
    }
    if (await this.write()) {
      this.status(`Saved ${this.store.name}.`)
    }
  }

  async saveAs(): Promise<void> {
    const live = this.live()
    const c = this.edited()
    const want = live?.file?.split('/').pop()
    if (live && c && (await this.store.saveAs(c, want))) {
      this.dirty = false
      this.baseline = c
      this.banner(null)
      this.status(
        want && this.store.name !== want
          ? `Saved ${this.store.name}, but the page loads ${live.file}.`
          : `Saved ${this.store.name}.`
      )
    }
    this.emit()
  }

  async openFile(): Promise<void> {
    try {
      const c = this.store.supported ? await this.store.open() : await upload()
      if (c) {
        this.offerFile(c, this.store.name ?? 'The file')
      }
    } catch (e) {
      this.status(`Not a config: ${(e as Error).message}`)
    }
    this.emit()
  }

  /** Write access again after a reload (the file chip). */
  async allow(): Promise<void> {
    if (this.store.state !== 'needs-permission') {
      return
    }
    if (await this.store.grant()) {
      await this.compareFile()
    }
    this.emit()
  }

  /** Write a pending change now (the editor closing). */
  flush(): void {
    clearTimeout(this.saveTimer)
    if (this.dirty && this.canWrite()) {
      void this.write()
    }
  }

  /** A config the editor hadn't seen: find its file, then offer a draft
   * or the file when they differ from the page. */
  private async attach(live: LiveConfig): Promise<void> {
    await this.restored
    this.baseline = live.config
    this.dev = null
    let file: FxConfig | null = null
    if (live.file) {
      const r = await devRead(live.file)
      if (r) {
        this.dev = { file: live.file, imported: r.imported }
        file = r.config
        if (r.config) {
          this.baseline = r.config
        } else {
          this.status(`${live.file}: ${r.error ?? 'unreadable'}`)
        }
      }
    }
    if (this.seen !== live) {
      return
    }
    const d = this.store.draft()
    if (d) {
      const diff = describeDiff(diffConfigs(live.config, d.config))
      if (diff) {
        const at = new Date(d.at).toLocaleTimeString()
        this.banner({
          text: `Unsaved edits from ${at} (${diff}).`,
          actions: {
            Restore: () => this.commit(d.config),
            Discard: () => this.store.clearDraft()
          }
        })
      } else {
        this.store.clearDraft()
      }
    }
    if (!d) {
      if (file) {
        this.offerFile(file, live.file ?? 'The file')
      } else if (!this.dev && this.store.state === 'ready') {
        await this.compareFile()
      }
    }
    this.emit()
  }

  private async compareFile(): Promise<void> {
    try {
      const c = await this.store.read()
      if (c) {
        this.baseline = c
        this.offerFile(c, this.store.name ?? 'The file')
      }
    } catch (e) {
      this.status(`${this.store.name}: ${(e as Error).message}`)
    }
  }

  /** `c` was read from a file: use it, or keep the page's (written over
   * the file on the next save). */
  private offerFile(c: FxConfig, name: string): void {
    const live = this.live()
    if (!live) {
      return
    }
    const diff = describeDiff(diffConfigs(live.config, c))
    if (!diff) {
      this.dirty = false
      this.banner(null)
      return
    }
    this.banner({
      text: `${name} differs from the page (${diff}).`,
      actions: {
        'Use the file': () => {
          this.commit(c)
          this.baseline = c
          this.dirty = false
          this.store.clearDraft()
          this.emit()
        },
        'Keep the page': () => {
          this.dirty = true
          if (this.autosave && this.canWrite()) {
            this.scheduleSave()
          }
          this.emit()
        }
      }
    })
  }

  /** The file chip's dot. */
  fileState(): FileState {
    return this.dev ? (this.dev.imported ? 'ready' : 'warn') : this.store.state
  }

  /** The file chip's text and title. */
  fileLabel(): { text: string; title: string } {
    const dev = this.dev
    if (dev) {
      return {
        text: `${dev.file} · ${this.dirty ? 'unsaved' : 'saved'}`,
        title: dev.imported
          ? 'Saved through the dev server (compositor-gpu/vite)'
          : 'Nothing on the page imports this file: a reload won’t show the edits'
      }
    }
    const st = this.store.state
    const name = this.store.name ?? ''
    const file = this.live()?.file
    return {
      text:
        st === 'none'
          ? this.dirty
            ? 'No file · unsaved'
            : 'No file'
          : st === 'needs-permission'
            ? `${name} · click to allow writing`
            : `${name} · ${this.dirty ? 'unsaved' : 'saved'}`,
      title:
        (st === 'needs-permission'
          ? 'The browser asks again after a reload'
          : st === 'ready'
            ? 'The file the edits are written to'
            : 'Save to choose a file') +
        (file
          ? `. The page loads ${file}: add configWriter() from compositor-gpu/vite to the dev server to save it without a picker.`
          : '')
    }
  }
}
