# Edit mode (spec; E1-E6 built)

A design-tool workflow for `/fx`: pick a composited element on the page,
attach effects to it with triggers, tune their params, and save the
result to a JSON file in the site repo that production loads. Decided
with Ben 2026-11-05:

- The saved config is a JSON file in the site repo, written from the
  browser (File System Access); the site imports it and
  `applyConfig(fx, config)` builds the effects. The file is the source of
  truth and diffs in git.
- Elements are matched by `data-fx="name"`, else by a generated
  selector, which the editor flags as fragile.
- Triggers animate with a small built-in tween in the config runtime
  (no GSAP/Motion needed for config-driven effects). This narrows the M4
  rule (timing comes from the page's library) to code-driven effects;
  code can still drive any param of a config effect.
- The editor was first an `Edit` tab in `compositor-gpu/devtools`; since
  E6 it is its own entry, `compositor-gpu/editor`, on the page itself
  (Deviations (E6)).

Three parts, built in this order: the effect registry, the config runtime
(both in `/fx`, shipped to production), and the editor (devtools only).
The editor changes effects only through the runtime's `update()`, so
what you see while editing is what production runs.

## Config format

```jsonc
{
  "version": 1,
  "page": [                      // effects with no element (passes)
    { "id": "vig", "effect": "vignette",
      "params": { "amount": 0.4 }, "enabled": true, "triggers": [] }
  ],
  "elements": [
    {
      "match": { "fx": "hero" },           // or { "selector": "main > section:nth-child(2) img" }
      "effects": [
        {
          "id": "hero-light", "effect": "spotlight",
          "params": { "intensity": 0.2, "radius": 280 },
          "enabled": true,
          "triggers": [
            { "on": "pointerenter", "to": { "intensity": 0.6 },
              "duration": 0.3, "ease": [0.2, 0, 0, 1] },
            { "on": "pointerleave", "to": "rest", "duration": 0.5 }
          ]
        }
      ]
    }
  ]
}
```

- `params` are the rest values (what the effect shows with no trigger
  active). Omitted params take the effect's schema default.
- `id` is unique in the file; the runtime keys live handles by it.
- A selector matching several elements applies the effect to each
  (one handle per element); `data-fx` names may repeat for the same
  purpose.
- One file per page or route, chosen by the site. Breakpoints and
  per-route scoping inside one file are out of scope for v1.

### Triggers

`on`: `load`, `enter` / `exit` (viewport, IntersectionObserver with
`threshold`, `once`), `pointerenter`, `pointerleave`, `pointerdown`,
`pointerup`, `click`. Listeners go on the real DOM element: in replace
mode the source is hidden with `opacity: 0`, so it still gets pointer
events (hit-testing under GPU layer transforms is off near the edges, as
accepted 2026-10-08). Page effects take `load`, `enter`/`exit` of a named
element, and `click` anywhere.

Action, one of:

- `to`: param values to animate to, or `"rest"`.
- `enabled`: `true` / `false` (at once, or after the tween when both are
  given and it's `false`).
- `play`: `"forward"` / `"reverse"` / `"toggle"` for progress-based
  effects (motion, reveal, develop, dissolve, textStagger, morph): a
  tween of `progress` to 1 or 0.

Timing: `duration` (s), `delay` (s), `ease` (cubic-bezier array, or
`{ "spring": { "visualDuration": 0.4, "bounce": 0.2 } }`, the same
shapes `/dials` already edits). A trigger that fires mid-tween retargets
from the current values (springs keep their velocity). Under reduced
motion tweens land at once, as `motion.play()` does.

## Effect registry (`fx/registry.ts`)

The editor needs a list of effects with a uniform signature; the presets
today take `(fx, opts)`, `(fx, target, opts)` or `opts.target`.

```ts
registerEffect({
  id: 'spotlight',
  label: 'Spotlight',
  scope: 'element' | 'page',
  schema,                                  // ParamSchema + progress where it applies
  progress?: true,                         // drives `play`
  create(fx, el: Element | null, params) → { params, enabled, destroy() }
})
listEffects(): EffectDef[]
```

Every preset registers itself (one line next to its export). Sites
register their own effects the same way so they appear in the editor.
Writing WGSL in the editor is out of scope.

## Runtime (`fx/config.ts`)

```ts
const live = applyConfig(fx, config, { root?: ParentNode })
live.update(config)       // diff by id: same effect → assign params; else rebuild
live.fire(id, trigger)    // run a trigger by hand (editor preview, scripts)
live.get(id)              // the handles, for code that drives a config effect
live.resolve()            // re-match elements (after a route mounts content)
live.destroy()
```

- `update` with an equal config is a no-op, so an HMR reload of the JSON
  after the editor saves it doesn't rebuild anything.
- Elements that mount later: the site calls `resolve()`; a React hook
  `useFxConfig(config)` in `compositor-gpu/react` does it on mount.
- Composition with code-driven effects on the same element is the
  existing rule: transforms and motions combine into one layer
  transform; with two materials the later one wins.
- Inert without WebGPU (no listeners), and SSR-safe.

## Editor (devtools `Edit` tab)

Pick mode (`E` in the panel, or the tab's button):

- A fixed overlay marked `data-gpu-ignore` with a z-index above the
  canvas (so it gets no cutout) takes the pointer. Under it,
  `elementsFromPoint` finds the nearest candidate ancestor: named
  (`data-fx`), carrying a config effect, composited as a group (opacity,
  filter, blend, layer transform, region pass), under a material, an
  image/svg/canvas/video, or a text block. `[` / `]` or Alt+scroll walks
  up and down the ancestors; click selects; Escape leaves.
- Outlines come from Targets (`rect`, `space`), so drawing them reads no
  DOM per frame.
- Needs one new read-only core API, `graph.inspect()`: the scene's
  composited elements (groups with their element via `OpacityGroup.key`
  → `ElNode.el`, kind, bounds), materials with their targets, region
  passes and layer transforms, passes. The editor's layer list is built
  from it.

Panel:

- Left: a layer list: page effects, then elements with config effects,
  then other composited elements (dimmed). Selecting a row selects the
  element and scrolls it into view.
- Right: the selection: tag, `data-fx` or selector (with a "fragile"
  badge and a button copying `data-fx="…"` to paste into markup), what
  it composites as, its effects. Add effect (registry, filtered by
  scope); per effect: enabled, a param form from the schema (sliders,
  colour, vectors; plain DOM controls in the devtools' `h()`, not
  DialKit, which is an optional peer), and its triggers (add, edit,
  reorder, a button firing each one).
- Undo / redo over config snapshots (Cmd+Z in the tab).

Saving:

- "Open config…" / "Save as…" (`showOpenFilePicker` /
  `showSaveFilePicker`). The `FileSystemFileHandle` is kept in IndexedDB,
  so after a reload one click re-grants write permission.
- Autosave 300 ms after the last change, with a dirty marker; a draft is
  also kept in localStorage (`compositor-gpu:edit-draft`) until the file
  write succeeds.
- Without File System Access (Safari, Firefox): download / upload JSON.
- The editor loads the file it saves; on open it diffs the file against
  the page's applied config and offers to take either.

## Milestones

- E1: registry (all presets), config format and `applyConfig` /
  `update` / `fire`, triggers and the tween. `npm run test:unit`:
  diffing, trigger state, tween and spring retargeting. `test:fx` shots
  `fx-config` (a config equals the same effects built in code exactly)
  and `fx-config-then-off`.
- E2: `graph.inspect()`, pick mode, layer list, read-only inspector.
- E3: adding and removing effects, param and trigger editing through
  `update()`, undo.
- E4: saving (File System Access, IndexedDB handle, autosave, fallback).
- E5: on `/duo`, move one existing reveal from code to a config file;
  `useFxConfig`.

## Deviations (E1)

- Presets are listed in `fx/builtin_effects.ts`, not registered from
  each preset file: with `"sideEffects"` limited to `util/env.ts`, a
  bundler drops a preset module whose only use is registering itself.
  The registry imports that list, so using `applyConfig` bundles every
  listed preset. Each listed preset now exports its `schema`.
- Not listed: `gallery`, `morph`, `layoutMorph`, `radialReveal`,
  `touchTrail` (they take inputs beyond params). Region-capable passes
  (`blur`, `progressiveBlur`, `displace`, `rgbSplit`, `glitchSlices`,
  `lens`) take both scopes: fullscreen on the page, a region pass on an
  element. `shockwave` is the one impulse effect (`play` calls its
  `play()` at the click point, else the element).
- `motion` wraps `fx.motion` with flat params `from.x` .. `to.opacity`
  (x, y, scale, rotate, opacity) and `progress`; its own ease stays
  linear and the trigger's timing eases `progress`.
- Options that aren't params (`rgbSplit`/`lens` `followPointer`,
  `cursorGlow` `place`, `spotlight` `kinds`) keep their defaults.
- `update()` resets only effects whose entry changed: their instances
  go back to rest, triggers are rebound and `load` triggers run again.
  Params the new entry leaves unset return to the effect's own
  defaults (taken right after creation, so preset option defaults that
  differ from schema defaults hold). A changed `effect` or scope
  rebuilds.
- A trigger's `play` with `toggle` starts from the end nearer the rest
  `progress`.
- Colours in a config are hex strings or [r, g, b, a] (sRGB, 0..1).
- Region passes on one element no longer clobber each other: the
  runtime gives the graph the latest created enabled one
  (`isolateRegion` in `fx/effects.ts`). Before, turning off one region
  pass released the element from all of them (`fx-config` caught it:
  the code-built reveal, switched off, removed the config's). Only one
  still draws; chaining them is an open question.

## Deviations (E2)

- `graph.inspect()` returns `InspectedElement`s (`el`, `kinds`:
  opacity, filter, blend, region, transform, material; `alpha`,
  material labels, `depth`) from the current scene's groups and the
  registered materials. Cutouts and plain records aren't listed.
- The devtools find configs through `liveConfigs()` (`fx/config.ts`);
  a LiveConfig also has `instances()` and `version`. The editor loads
  `fx/config` by dynamic import on first show, so the devtools bundle
  doesn't carry the effects until then.
- Outlines use `getBoundingClientRect`, like the devtools' other
  outlines, on scroll, resize and a 500 ms refresh, not Targets: the
  tab may show elements that have none.
- Candidates while picking: `data-fx`, a config effect, an inspected
  element, img/svg/canvas/video/picture, or an element with its own
  text; `[` / `]` or Alt+wheel walk ancestors from there. Shift-click
  keeps picking.
- The inspector already fires triggers (planned for E3), from the rest
  values (`live.fire(id, n, { fromRest: true })`), so a `play forward`
  that already ran plays again.
- Materials that aren't active (disabled) are left out of `inspect()`.
- The outlines and the pick overlay sit at z-index 2147483646, the
  playground canvas's: a page whose canvas is mounted after the
  devtools at that z-index would cover them. (E7: the editor's are at
  2147483647.)
- `playground/fx.html` (not `?vr`) applies a demo config: the displace
  section's heading reveals on load, its image develops back on hover.

## Deviations (E3)

- Edits are pure functions over FxConfig (`devtools/edit_model.ts`:
  addEffect, removeEffect, setParam, setEnabled, setTrigger, uniqueId)
  applied with `live.update()`; `History` keeps whole configs (100
  steps), and changes to one param within 1.5 s (a slider drag) are one
  step. Undo / redo: buttons, ⌘Z / ⇧⌘Z / Ctrl+Y in the tab.
- `update()` retunes in place when only an effect's `params` changed:
  the rest values that changed are written, the others (a played
  `progress`) stay, and triggers aren't rebound or `load` run again.
- New effects get the id `<suggested name>-<effect>` (page effects:
  the effect id), made unique; an element without `data-fx` is matched
  by its generated selector.
- Controls (`devtools/edit_form.ts`): f32 slider and number (range from
  the schema, else from the default), vector fields, colour picker with
  alpha (saved as `#rrggbb[aa]`), a reset per set param, the live
  value beside it. Triggers: event, action (to / rest / play / none),
  `to` as JSON, enabled, ease (named curves or spring), duration or
  settle and bounce, delay, target (a bare name is a data-fx name),
  once; on enter / exit, Line (a % down the viewport the element's top
  crosses, saved as a bottom `rootMargin`; any other margin shows as
  text), Threshold and, on enter, At load (`past`: land or play).
  Custom bezier values are kept but not editable. Param sliders drag by
  distance (Shift: finer), snap to `step` (ints: 1), and `bool` params
  are switches.
- The inspector isn't rebuilt while focus is inside it, so a drag or a
  typed value isn't interrupted; live values update in place.
- With no config on the page, Start a config applies an empty one to
  `createEffects(compositor)`. Copy config puts the JSON on the
  clipboard until E4 saves it.
- Several configs on a page: a picker chooses which one is edited.

## Deviations (E4)

- `devtools/edit_store.ts` (`FileStore`): Open… / Save / Save as… with
  the File System Access API; the handle is kept in IndexedDB
  (`compositor-gpu` / `edit-handles`, keyed by page path). After a
  reload the file chip reads "click to allow writing": one click asks
  for write access again. Without the API: Upload… / Download.
- Autosave (on by default, a checkbox, `compositor-gpu:edit-autosave`)
  writes 300 ms after the last change; ⌘S saves at once. Every change
  also writes a draft to localStorage (`compositor-gpu:edit:<path>:draft`),
  cleared when a write succeeds. On first show a draft that differs
  from the page is offered back (Restore / Discard).
- Opening a file, or getting write access back, compares the file with
  the page (`devtools/edit_file.ts`: `diffConfigs`, by effect id) and,
  when they differ, offers Use the file (an undoable change) or Keep the
  page (written over the file on the next save).
- The file is two-space JSON with a final newline (`serialize`);
  `parseConfig` checks the shape and says what's wrong.
- The page must accept the file's HMR update (recipe in
  `src/fx/README.md`, Config), or each save reloads it.
  `playground/fx.html` imports `playground/fx.config.json` that way;
  writing the file from outside updated the page without a reload.
- Not tried: the pickers themselves (native dialogs) in an automated
  run.

## Deviations (E5)

- `useFxConfig(config, { root? })` in `compositor-gpu/react`: applies
  the config once the provider's runtime is up, passes each new config
  object to `update()` (a hot-reloaded JSON import: no remount), calls
  `resolve()` after every render of its component, and returns the
  LiveConfig. `resolve()` bumps `version` only when it created or
  dropped something, and config warnings are printed once per page.
- `media` on an effect (useReveal's `media`): while the query doesn't
  match none is created, and one is destroyed when it stops matching
  (a `change` listener re-resolves). The editor has a field for it;
  an effect whose query doesn't match has no instance, so it isn't
  listed until it does.
- Two trigger fields to express `useReveal`'s ScrollTrigger reveal:
  `rootMargin` on enter/exit (`'0px 0px -20% 0px'` is `'top 80%'`), and
  `past` on enter: an element already in view or scrolled above the
  line when observing starts lands at the trigger's end without
  animating (`'land'`, the default) or plays (`'play'`).
- MDS-home (`feature/duo_updates`): the AppleFeature screenshot's
  reveal moved from
  `useReveal(shotRef, DUO_REVEAL)` to `src/components/Duo/fx.config.json`
  (`applefeature-reveal`, a `motion` with `from.*` and a `play forward`
  enter trigger, 0.7 s, `[0.22, 1, 0.36, 1]`, media
  `(min-width: 768px)` as DUO_REVEAL), matched by
  `data-fx="duo-applefeature-shot"`, applied by `DuoFx` (useFxConfig)
  inside the provider; the branch's `?devtools` mounts the devtools.
- Differences from useReveal: the motion's rest is progress 0, so a
  shot below the line is hidden from apply rather than from the first
  ScrollTrigger refresh, and one already past it is shown on the first
  IntersectionObserver callback (a frame later); under reduced motion
  the shot appears at once when it enters instead of never being
  hidden; there are no dials (the editor tunes it).

## Deviations (E6): the on-page editor

Decided with Ben 2026-11-06: editing is its own experience, not a
devtools tab. On-canvas first; clicks select by default; it opens with
`?edit`, Alt+E or the devtools' Edit page button.

- `compositor-gpu/editor` (`src/editor/`): `mountEditor(compositor,
  { open?, shortcut? })`, one per compositor; `open` defaults to
  whether the URL has `?edit` (not `?edit=0`); Alt+E toggles. The
  React provider's `editor` prop mounts it; the devtools load it on
  their Edit page button or Alt+E. The devtools' Edit tab is removed.
- Select mode (the default): an overlay over the page takes the
  pointer; hover outlines the candidate (`[` / `]` or Alt+wheel walk
  ancestors), a click selects. Hold Space, or switch the toolbar to
  Preview, to use the page (hover and click triggers fire for real).
- Elements with config effects carry a dashed outline while editing.
- The selection gets a popover inspector beside it (right, else left,
  else at the viewport's right edge; kept within the viewport):
  composited-as chips, the match (and Copy data-fx), the effect cards
  (collapsible; enabled, media, remove, params, triggers as one-line
  summaries with ▶ that open to their fields), + Effect.
- A page effect is selected from the palette; its popover sits under
  the toolbar.
- ⌘K palette: page effects, composited elements and elements with
  effects (outlined as you move through them), "Page effect: …" to add
  one, and Save, Save as…, Open…, Undo, Redo, the mode, Close.
- Toolbar (top centre): Select / Preview, ⌘K, the file chip (click to
  save, or to allow writing again), Save, Undo, Redo, a menu (Open…,
  Save as…, Autosave, Copy config), close. Banners (a draft, a file
  that differs) under it; messages as a toast at the bottom.
- Code: `index.ts` (UI), `session.ts` (`EditSession`: config, undo,
  saving, inspection, no UI), `cards.ts`, `form.ts`, and the pure
  `edits.ts`, `file.ts`, `pick.ts` (moved from `src/devtools/`, still
  under `test/unit/edit_*.test.ts`), `store.ts`. `h()` moved to
  `src/util/h.ts` (the devtools re-export it).
- Look (2026-11-06): neutral dark surfaces with one accent (violet,
  also the outlines), 28 px controls on a 4 px grid, 6 / 8 / 12 px radii,
  depth from layered shadows and a 1 px ring. Params are label | control
  rows (slider with a filled track and a number field, X/Y/Z/W fields,
  swatch, hex and alpha); effects are collapsible sections with a switch
  and a remove icon; triggers a list of one-line summaries that open to
  a label | control form; the toolbar has a Select / Preview segmented
  control; the palette groups its results with keyboard hints. Line
  icons in `editor/icons.ts`.
- The same look covers every tool (2026-11-06): `src/util/ui_css.ts`
  holds the tokens (`UI_TOKENS`) and the shared buttons, fields,
  sliders, switches and kbd (`UI_BASE`), used by the editor, the
  devtools and the recording viewer. The devtools' bar has segmented
  tabs and filled buttons; tables, number cards, hitch factors,
  settings rows and element chips follow the editor's surfaces and
  type. The timeline, live view and HUD canvases keep their data colours
  and take the new neutrals and the accent for marks; the HUD gets the
  same radius and ring. DialKit panels get the look through its custom
  properties (`applyDialsTheme()` in `compositor-gpu/dials`, applied to
  its own panels; the playground calls it for its DialKit root), and the
  dials default to the dark theme.

## Deviations (E7): docked panels, saving the right file, previews

Asked for by Ben 2026-12-17, after deleting phobon.io's `edgeLens` and
saving: the picker had defaulted to `src/data/`, so the editor wrote a
new file there and the site's `src/fx/fx.config.json` kept the effect.

- Saving: `applyConfig(fx, config, { file })` (and `useFxConfig`'s
  `file`) names the file the page loaded, relative to the dev server's
  root. `compositor-gpu/vite` exports `configWriter()`, a dev-only
  Vite plugin serving `GET` / `PUT /__compositor-gpu/config?file=…`
  (`src/vite/`: .json under the root only, not in node_modules, same
  origin, with an `x-compositor-gpu` header; the text must parse as a
  config). With both, the editor reads and writes that file with no
  picker (`editor/dev_file.ts`), and the chip shows its path. The reply
  says whether a module on the page imports the file; when none does,
  the dot turns amber and a banner says a reload won't show the edits.
  Without the plugin the picker remains, suggesting the file's name and
  saying when the picked one isn't it.
- Echoes: the editor calls `live.expect(config)` before each write;
  `update()` ignores a config equal to one written (the file's hot
  reload), so it can't undo edits made during the round trip.
- Layout: the popover is gone. The editor docks a frame around the
  page: a 44 px bar across the top, the tree on the left and the
  inspector on the right, flush to the edges and opaque. With "Push
  the page aside" (the menu; on by default) `<html>` gets margins for
  them (`data-compositor-editing`, `--gpu-ed-t/l/r`, `!important`), so
  the page lays out between them and nothing is covered; the editor
  calls `compositor.invalidate()`, since a centred root moves without
  resizing. Media queries and `vw` still see the whole window, and
  `position: fixed` content at the window's edges stays under the
  panels. Off, the panels cover the page's edges.
- Panels resize by dragging their inner edge (tree 200–520 px,
  inspector 300–640 px) and collapse to a 36 px rail: the toolbar's
  end buttons, a double-click on the edge, or the rail to expand.
  Widths, collapse and push are kept (`compositor-gpu:edit-panels`).
  With nothing selected the inspector says how to select.
- Selection: a stronger outline (dark halo, white inner line), a pulse
  outward on select, and the rest of the page dimmed for a moment
  around it (four rects, not a clip-path or spread shadow: neither
  painted reliably over a WebGPU canvas). Labels go inside the box
  under the bar. Every overlay sits at the top z-index, in DOM order
  under the panels: at the one below, a WebGPU canvas at that z-index
  painted over them.
- Tree (`editor/tree.ts`, pure, `test/unit/edit_tree.test.ts`): a Page
  row (selecting it lists every page effect, with + Add page effect),
  then the elements with config effects, `data-fx` names or a
  composited group, nested under their nearest listed ancestor, with
  their kinds and effect counts. A filter matches labels, effect ids
  and kinds and keeps the ancestors of matches. Hovering a row outlines
  the element; clicking selects it and scrolls it into view; a selection
  made on the page opens its ancestors and scrolls its row into view.
  The `+` in the tree's header selects the Page with the add list open.
- Previews (none of them an undo step, draft or save):
  - The add list replaces the effect select: hovering or focusing an
    effect adds it to the selection for as long as the pointer stays in
    the list (`tryEffect` / `endTry`), a click keeps it.
  - Compare: hold `\` or the Compare button to show the baseline (what
    the file holds, last read or written, else the config when first
    seen), with a pill under the toolbar.
  - Changes: a chip (`Changes +1 −1 ~2`) lists the effects added,
    removed and changed against the baseline, each selecting its
    effect, with Revert all and Save.
  - Replay: editing a trigger runs it again from rest 350 ms after the
    last edit (menu: Replay edited triggers, on by default,
    `compositor-gpu:edit-replay`).
  Autosave and Copy config use the edited config, not a preview.

## Deviations (E8): scoping, multi-select, glyphs, the fitted view

Asked for by Ben 2026-12-17: a glitch added to one tile's image on
phobon.io went on every tile with the same `data-fx` name.

- Matches are exact by default. `selectorFor` pinned a `data-fx` name
  that several elements share (the tiles alternate `project-tile-a` /
  `-b`) only by the name, so the selector matched them all; such a
  name now gets the element's tag and position
  (`li[data-fx="project-tile-a"]:nth-of-type(3) > …`), and the session's
  `matchFor` uses a bare `{ fx }` only when no other element carries
  the name. The inspector's Match row says "Name shared ×N" then.
- Wider on purpose: with one element selected, the add list's switch
  offers "All N like it" (`similarSelector`: the shared name, else the
  tag-and-class path without positions from the nearest id or `data-fx`
  ancestor), previewed the same way. An effect on several elements
  shows "Applies to N elements" with Only this one (`narrow`,
  `moveEffect` in edits.ts). The card's ×N count was always 1 (it
  counted the selected element's instances); it counts all now.
- Multi-select: Shift- or ⌘-click on the page or in the tree adds or
  removes elements; every one is outlined. The inspector lists them
  (chips), the effects on all of them, and adds an effect to exactly
  those (a selector per element, joined with commas).
- Glyphs (`editor/glyphs.ts`): a line glyph per built-in effect on a
  tile tinted by family (blur, warp, colour, light, reveal, motion) in
  the tree (up to three per row), the cards, the add list and the
  palette. A site's effect picks one with `EffectDef.glyph` (a built-in
  effect's name), else shows a monogram of its label; phobon.io's
  trails map to 'trail'.
- The fitted view (the menu's Page section; the default): the page is
  laid out at the window's width and `<body>` scaled into the space
  between the panels (`transform: translateX() scale()`, its width the
  window's, a negative bottom margin returning the height the scale
  saves, `<html>` widened when zoomed past the space so it scrolls
  out from under the inspector). Zoom: the bar's − / % / +, ⌘+ / ⌘− and
  ⌘0 (fit). Media queries and `vw` see the width the page is laid out
  at. `position: fixed` elements inside `<body>` are relative to it
  while fitted (they scroll with the page). "Lay the page out between
  them" is E7's push; "Panels over the page" covers it.
- Core: the reader seeds the root's linear chain with its ancestors'
  transforms (`ancestorsLinear` in dom/tree.ts). Before, a transform on
  an ancestor of the root (here `<body>` over the playground's `#stage`)
  placed boxes right (they're solved from measured rects) but drew text
  at its unscaled size.
- Fixed: the inspector forgot which cards were open (it looked for
  `details.card`; the cards are `details.sec`).

## Deviations (E9): layers by type, names in source, content keys

Asked for by Ben 2026-12-17: the tree should say what things are, not
which element; effects should find elements by names in the markup.

- The tree is a flat list: Page, then each element with an effect in
  document order, labelled by kind and a hint (`editor/kinds.ts`:
  "Image · gravitics", "Heading · Projects", "Text · Audio…", "Group ·
  <data-fx name, heading or image>"), with a kind icon and its effect
  glyphs; tag and selector are in the row's title. Composited elements
  without effects sit in a folded "Other layers" group. Outlines and the
  inspector use the same labels. (`editor/tree.ts`, the nesting, is no
  longer used.)
- How an effect finds its element, in order (`matchFor`, the Match row
  says which):
  1. Named: a `data-fx` only it carries.
  2. Named in source: with `configWriter()` (its `locate`, default on)
     the dev server's transform tags every host JSX element with
     `data-gpu-src="path:line:col"` (`vite/jsx.ts`: oxc via Vite's
     `parseAst`, a source map for the shifted columns; client modules
     only, so a server render is untouched; a module derived from a file,
     a query id, only while its code is still the file's text, hence the
     plugin goes before a router's code splitting). Adding an effect to
     an element that is the only one from its line, without `data-fx`,
     names it `kind-hint` (unique on the page), sets the attribute at
     once, saves the config, then has the dev server write
     `data-fx='…'` into that JSX tag (`POST /__compositor-gpu/name`,
     the file's quote style; refused when the tag moved or has a
     `data-fx`). The config is saved first because writing the module
     can reload the page. If the write fails, the effect moves to a
     selector. Undo doesn't take the name back out of the source.
  3. By content (`keyedSelector` in pick.ts): list items, which share a
     line of JSX, are told apart by what's in them: its own key (a
     media `src`, `poster`, a link's `href`, `alt`, `aria-label`, id,
     a unique `data-fx`), a key inside it (`section.card:has(img[src=
     "…"])`), or the path below an ancestor with one.
  4. Fragile: positions (`selectorFor`), with Copy data-fx as before.
- phobon.io puts `configWriter()` first among its plugins so the route
  files (the tiles are in `routes/index.tsx`) are tagged before
  TanStack Router splits them.

## Deviations (E10): the selection stands out

Asked for by Ben 2026-12-17 ("just a thicker outline"):

- While something is selected the page stays dimmed outside it: an
  even-odd SVG path over the viewport with a hole per selected element,
  rounded to its border radius (scaled in the fitted view); it fades in
  on a new selection. `D` or the menu (Dim around the selection,
  `compositor-gpu:edit-dim`) turns it off. Not in Preview or Compare.
  (E7's one-second dim with four rects is gone.)
- The frame: a 2 px outline with a light and a dark halo, four corner
  handles, a filled name tag ("Image · gravitics") and the element's
  CSS size under it ("220 × 220", hidden on small elements); a pulse
  outward on select.
- Hover is a 1 px line with a lighter tag and no fill; elements with
  effects carry a faint dashed line, not on the selected ones.
- A selection scrolled out of view gets a chip at that edge ("↑ Image ·
  gravitics") that scrolls back to it.
- The dimming is 70% black. The tree uses the page's states: a selected
  row is filled with the brand colour like the frame's tag (white text,
  glyphs on white), a hovered row has the hover outline's thin brand
  line, and hovering an element on the page marks its row too
  (`hoverOn` / `hoverOff`, `markHoverRow`).

## Deviations (E11): reaching the layers around a selection

Asked for by Ben 2026-12-17: on phobon.io a click on a tile's image
selected the image, while its effects sit on the `li` (motion,
develop), the `a` (reveal) and the `section` (trailImage, hoverTilt).

- Layers: elements with an effect, a `data-fx` name, or composited on
  their own (`layerSet`). The inspector's "Layers here" stack lists the
  selection's layers above (outermost first), the selection, and the
  layers inside it, each with kind, hint and effect glyphs; a click
  selects one.
- Clicking inside the selection again selects the layer above it, and
  from the outermost back to the element under the pointer
  (`clickTarget`); while the pointer is over the selection the hover
  outline and its tag ("click: Group · tile-a") show what a click
  selects, a row above the selection's tag when the bounds coincide.
  Shift+Enter selects the layer above, Enter the first layer inside
  (else its first media or text element). `[` / `]` still walk the
  element under the pointer.
- A list item or span holding media or blocks is a Group, not Text.
- Selection and hover are neutral, not the accent (`--sel`, `--sel-fg`,
  `--hov` in editor/css.ts): a light frame, handles and tags with dark
  text, a dark hover tag with a light line, the same light fill on the
  selected tree and stack rows, faint white dashes on elements with
  effects. Controls (switches, sliders, primary buttons) keep the
  accent.
- The dimming fades in only when nothing was selected; changing the
  selection moves its hole without restarting the fade (the flash).

## Deviations (E12): copying effects between elements

- **Copy**: each effect card has a copy button; the inspector's
  **Copy effect / Copy N effects** button (or ⌘C with nothing selected
  on the page as text) copies every effect shown for the selection.
  A copy holds the effects' configs without their ids (`CopiedEffect`,
  `copyEffects` in edits.ts: params, media, enabled, triggers) and where
  they came from, in localStorage (`compositor-gpu:edit-clipboard`), so
  it pastes on another page or after a reload; it's also put on the
  system clipboard as JSON, for pasting into a config by hand.
- **Paste**: **Paste …** in the inspector (or ⌘V) adds the copied
  effects that can go on the selection (element-scoped ones onto
  elements, page-scoped ones onto the page) to the selected elements,
  matched and named as Add effect does (a `data-fx` name written into
  the JSX for one element), ids `${name}-${effect}` made unique
  (`pasteEffects`). One undo step per paste. The palette has both as
  actions.
- Triggers that listen on other elements (`target`) are pasted as they
  are: they still name the elements of the page they came from.

## Open questions

- Several region passes on one element (a blur and a reveal on the
  same card) drawn as a chain rather than the latest one alone.

- Per-breakpoint params (`@media` keys on `params`)?
- Should a selected element without `data-fx` get one written into
  the source by a dev-server endpoint, rather than copied by hand?
- Staggered triggers over the elements a selector matches, and a blur
  tied to a motion's progress, so the bento reveals can move too.
- Scroll-scrubbed triggers (`progress` bound to scroll through an
  element) — the GSAP recipe covers it today; a `scroll` trigger would
  make it editable.
