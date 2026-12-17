import { UI_BASE, UI_TOKENS } from '../util/ui_css'
import { GLYPH_CSS } from './glyphs'

// The editor's styles (in its shadow root), on the tools' shared look
// (util/ui_css.ts).
export const CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.ed {
${UI_TOKENS}  --lw: 280px;
  --rw: 360px;
  /* The middle of the page area between the panels. */
  --mid: calc((100vw + var(--lw) - var(--rw)) / 2);
  /* Selection and hover: neutral, not the accent. */
  --sel: #f1f1f3;
  --sel-fg: #121214;
  --hov: rgb(255 255 255 / 0.7);
}
.ed[hidden] { display: none !important; }
.note { color: var(--danger); margin: 0; }
.empty { color: var(--muted-fg); margin: 0; padding: 4px 0; }
${UI_BASE}
${GLYPH_CSS}
/* Page overlays. Everything is at the top z-index (a WebGPU canvas at
   the one below can still paint over equal-z content); DOM order puts
   the overlays under the bar and panels. */
.catch { position: fixed; inset: 0; z-index: 2147483647; cursor: default; }
.ed.preview .catch { display: none; }
.box { position: fixed; z-index: 2147483647; pointer-events: none;
  border-radius: 4px; }
.box .tag { position: absolute; left: -2px; top: -24px; white-space: nowrap;
  padding: 3px 7px; border-radius: 5px; font: 600 11px/14px var(--mono); }
.box.lin .tag { top: 6px; left: 6px; }
/* Over the selection's bounds: a row above the selection's tag. */
.box.hover.same .tag { top: -50px; }
.box.hover.same.lin .tag { top: 32px; }
/* Hover: a thin line, nothing more. */
.box.hover { box-shadow: inset 0 0 0 1px var(--hov), 0 0 0 1px rgb(0 0 0 / 0.35); }
.box.hover .tag { background: rgb(38 38 42 / 0.95); color: #fff; font-weight: 500;
  box-shadow: 0 0 0 1px rgb(255 255 255 / 0.18); }
/* Selection: a solid frame with a halo, corner handles, a filled name
   tag and the size. */
.box.sel { box-shadow: inset 0 0 0 2px var(--sel), 0 0 0 1px rgb(0 0 0 / 0.55),
  0 0 0 3px rgb(0 0 0 / 0.35); }
.box.sel .tag { background: var(--sel); color: var(--sel-fg);
  box-shadow: 0 2px 8px rgb(0 0 0 / 0.4); }
.box .size { position: absolute; left: 50%; bottom: -24px; translate: -50% 0;
  white-space: nowrap; padding: 2px 6px; border-radius: 4px; background: var(--sel);
  color: var(--sel-fg); font: 500 10.5px/14px var(--mono); }
.box.sel.small .size { display: none; }
.box .hd { position: absolute; width: 8px; height: 8px; border-radius: 2px;
  background: var(--sel); box-shadow: inset 0 0 0 1.5px rgb(0 0 0 / 0.55), 0 1px 3px rgb(0 0 0 / 0.4); }
.box .hd.tl { left: -3px; top: -3px; }
.box .hd.tr { right: -3px; top: -3px; }
.box .hd.bl { left: -3px; bottom: -3px; }
.box .hd.br { right: -3px; bottom: -3px; }
.box.sel.pulse { animation: selpulse 450ms cubic-bezier(0.2, 0, 0, 1); }
@keyframes selpulse {
  from { outline: 2px solid rgb(255 255 255 / 0.8); outline-offset: 10px; }
  to { outline: 2px solid rgb(255 255 255 / 0); outline-offset: 0; }
}
/* The dimming outside the selection. */
.spot { position: fixed; z-index: 2147483647; inset: 0; width: 100vw; height: 100vh;
  pointer-events: none; }
.spot path { fill: rgb(6 6 9 / 0.7); }
.spot.fade { animation: spotin 220ms ease-out; }
@keyframes spotin { from { opacity: 0; } }
.ed.preview .spot, .ed.comparing .spot { display: none; }
/* Elements with effects: a faint dashed line. */
.box.mark { outline: 1px dashed rgb(255 255 255 / 0.35); outline-offset: -1px; }
.offchip { position: fixed; z-index: 2147483647; left: var(--mid); top: 54px;
  translate: -50% 0; display: inline-flex; align-items: center; gap: 6px; height: 28px;
  padding: 0 12px; border: 0; border-radius: 999px; background: var(--sel); color: var(--sel-fg);
  font: 500 12px var(--mono); cursor: pointer; box-shadow: 0 4px 14px rgb(0 0 0 / 0.45); }
.offchip.below { top: auto; bottom: 16px; }
.offchip[hidden] { display: none; }
.ed.preview .box.hover, .ed.preview .box.mark { display: none; }

.badge { display: inline-flex; align-items: center; height: 20px; padding: 0 6px;
  border-radius: var(--r-sm); background: var(--muted); color: var(--fg-2);
  font-size: 11px; font-weight: 500; white-space: nowrap; }
.badge.warn { background: rgb(242 184 75 / 0.14); color: var(--warn); }
.badge.ok { background: rgb(63 191 127 / 0.14); color: var(--ok); }
.code { display: inline-block; max-width: 100%; padding: 3px 6px;
  border-radius: 4px; background: var(--muted); font: 11px/1.35 var(--mono);
  color: var(--fg-2); word-break: break-all; }

.field { display: grid; grid-template-columns: 84px minmax(0, 1fr);
  align-items: center; column-gap: 8px; min-height: 28px; }
.fl { display: flex; align-items: center; gap: 2px; min-width: 0; }
.flt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--muted-fg); }
.prow.set .flt { color: var(--fg); }
.prow.set .flt::before { content: ''; display: inline-block; width: 5px; height: 5px;
  margin: 0 5px 1px 0; border-radius: 50%; background: var(--brand); }
.fc { display: flex; align-items: center; gap: 6px; min-width: 0; }
.fc.wrap { flex-wrap: wrap; padding: 4px 0; }
.field:has(> .fc.wrap) { align-items: start; }
.field:has(> .fc.wrap) > .fl { padding-top: 8px; }
.fc.vec { display: grid; grid-template-columns: repeat(auto-fit, minmax(0, 1fr)); }
.fc.vec .input.num { width: 100%; }
.live { grid-column: 2; font: 10.5px var(--mono); color: var(--brand); }
.live:empty { display: none; }

/* Toolbar */
/* Docked frame: the bar on top, the tree left, the inspector right */
.toolbar { position: fixed; z-index: 2147483647; top: 0; left: 0; right: 0;
  display: flex; align-items: center; gap: 2px; height: 44px; padding: 0 6px;
  background: rgb(17 17 19); box-shadow: 0 1px 0 var(--ring-1); white-space: nowrap;
  overflow: hidden; }
.toolbar .spacer { flex: 1; min-width: 8px; }
.zoom { display: inline-flex; align-items: center; gap: 0; margin-left: 6px;
  padding: 0 2px; border-radius: var(--r-md); background: var(--muted); }
.zoom[hidden] { display: none; }
.zoom .btn { color: var(--muted-fg); }
.zoomlbl { appearance: none; min-width: 48px; height: 24px; border: 0; border-radius: 4px;
  background: none; color: var(--fg-2); font: 500 11.5px var(--mono); cursor: pointer; }
.zoomlbl:hover { background: var(--hover); color: var(--fg); }
.zoomlbl[aria-pressed="true"] { color: var(--brand); }
.brand { display: inline-flex; align-items: center; gap: 6px; padding: 0 6px 0 4px;
  font-weight: 600; color: var(--fg); }
.brand .i { color: var(--brand); }
.sep { width: 1px; height: 18px; margin: 0 4px; background: var(--ring-1); }
.tabs { display: inline-flex; gap: 2px; padding: 2px; border-radius: var(--r-md);
  background: var(--muted); }
.tab { appearance: none; display: inline-flex; align-items: center; gap: 6px;
  height: 28px; padding: 0 10px; border: 0; border-radius: var(--r-sm);
  background: none; color: var(--muted-fg); font-weight: 500; cursor: pointer;
  transition-property: background-color, color, box-shadow;
  transition-duration: 120ms; }
.tab:hover { color: var(--fg); }
.tab[aria-pressed="true"] { background: #26262b; color: var(--fg);
  box-shadow: 0 0 0 1px var(--ring-1), 0 1px 2px rgb(0 0 0 / 0.4); }
.toolbar .btn.ghost.sm { color: var(--muted-fg); }
.toolbar .btn.ghost.sm kbd { margin-left: 2px; }
.file { appearance: none; display: inline-flex; align-items: center; gap: 8px;
  height: 28px; max-width: 240px; padding: 0 10px; border: 0; border-radius: var(--r-sm);
  background: none; color: var(--fg-2); cursor: pointer; font: 11.5px var(--mono); }
.file:hover { background: var(--hover); }
.file .ft { overflow: hidden; text-overflow: ellipsis; }
.dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--muted-2); }
.dot.ok { background: var(--ok); box-shadow: 0 0 0 3px rgb(63 191 127 / 0.18); }
.dot.dirty { background: var(--warn); box-shadow: 0 0 0 3px rgb(242 184 75 / 0.18); }
.dot.warn { background: var(--warn); }
.toolbar .btn.icon[aria-pressed="true"] { color: var(--fg); }
.toolbar .btn.icon[aria-pressed="false"] { color: var(--muted-fg); }
.chg { appearance: none; display: inline-flex; align-items: center; gap: 6px;
  height: 28px; padding: 0 8px; border: 0; border-radius: var(--r-sm);
  background: rgb(242 184 75 / 0.1); color: var(--fg-2); cursor: pointer;
  font-family: inherit; font-size: 11.5px; font-weight: 500; }
.chg:hover { background: rgb(242 184 75 / 0.18); color: var(--fg); }
.chg[hidden] { display: none; }
.sg { font: 600 11px var(--mono); }
.sg.add { color: var(--ok); }
.sg.rm { color: var(--danger); }
.sg.ch { color: var(--warn); }
.cmp { position: fixed; z-index: 2147483647; top: 56px; left: var(--mid);
  translate: -50% 0; display: none; align-items: center; gap: 8px; padding: 6px 12px;
  border-radius: 999px; background: var(--sel); color: var(--sel-fg); font-weight: 500;
  box-shadow: var(--shadow); pointer-events: none; }
.ed.comparing .cmp { display: flex; }
.ed.comparing .box.mark, .ed.comparing .box.sel { display: none; }

/* Menu */
.menu { position: fixed; z-index: 2147483647; display: flex; flex-direction: column;
  min-width: 200px; padding: 4px; border-radius: var(--r-md); background: var(--bg);
  box-shadow: var(--shadow); backdrop-filter: blur(12px); }
.menu button { appearance: none; display: flex; align-items: center; gap: 8px;
  height: 30px; padding: 0 8px; border: 0; border-radius: 4px; background: none;
  text-align: left; cursor: pointer; color: var(--fg-2); }
.menu button:hover, .menu button:focus-visible { background: var(--hover); color: var(--fg);
  box-shadow: none; }
.menu button .i, .menu button span.i { width: 14px; color: var(--muted-fg); }
.menu .hint { margin-left: auto; color: var(--muted-fg); font-size: 11px; }
.mlabel { padding: 6px 8px 4px; color: var(--muted-fg); font-size: 11px; font-weight: 500; }
.msep { height: 1px; margin: 4px -4px; background: var(--ring-1); }
.menu.changes { width: 300px; }
.menu .cid { min-width: 0; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; font: 11.5px var(--mono); }
.menu .sg { width: 12px; text-align: center; }
.mfoot { display: flex; align-items: center; gap: 6px; padding: 4px; }
.mfoot .hint { margin: 0 auto 0 4px; }

/* Banner and toast */
.banner { position: fixed; z-index: 2147483647; top: 56px; left: var(--mid);
  translate: -50% 0; max-width: calc(100vw - var(--lw) - var(--rw) - 16px);
  display: flex; align-items: center; gap: 10px; padding: 8px 8px 8px 12px;
  border-radius: var(--r-lg); background: var(--bg); box-shadow: var(--shadow);
  backdrop-filter: blur(12px); }
.banner .i { color: var(--brand); }
.banner .bt { margin-right: 6px; color: var(--fg-2); }
.toast { position: fixed; z-index: 2147483647; left: var(--mid); translate: -50% 0;
  bottom: 16px;
  display: flex; align-items: center; gap: 8px; padding: 10px 14px;
  border-radius: var(--r-lg); background: var(--bg); box-shadow: var(--shadow);
  color: var(--fg-2); }
.toast .i { color: var(--ok); }

/* Docked panels: the tree (left) and the inspector (right) */
.panel { position: fixed; z-index: 2147483647; top: 44px; bottom: 0;
  display: flex; flex-direction: column; background: rgb(17 17 19);
  overscroll-behavior: contain; }
.tree { left: 0; width: var(--lw); box-shadow: 1px 0 0 var(--ring-1); }
.insp { right: 0; width: var(--rw); box-shadow: -1px 0 0 var(--ring-1); }
.panel.collapsed > :not(.rail), .panel:not(.collapsed) > .rail { display: none; }
.grip { position: absolute; z-index: 2; top: 0; bottom: 0; width: 8px;
  cursor: col-resize; touch-action: none; }
.tree .grip { right: -4px; }
.insp .grip { left: -4px; }
.grip::after { content: ''; position: absolute; top: 0; bottom: 0; left: 3px;
  width: 2px; background: transparent; transition: background-color 120ms; }
.grip:hover::after, .grip.drag::after { background: rgb(255 255 255 / 0.5); }
.ed.resizing, .ed.resizing * { cursor: col-resize !important; user-select: none; }
.rail { appearance: none; display: flex; flex-direction: column; align-items: center;
  gap: 10px; width: 100%; height: 100%; padding: 12px 0; border: 0; background: none;
  color: var(--muted-fg); cursor: pointer; }
.rail:hover { background: var(--hover); color: var(--fg); }
.rlabel { writing-mode: vertical-rl; font-size: 11px; font-weight: 500;
  letter-spacing: 0.04em; }
.tree .rlabel { rotate: 180deg; }
.thead { display: flex; align-items: center; gap: 6px; height: 44px; flex: none;
  padding: 0 8px 0 14px; box-shadow: 0 1px 0 var(--ring-1); }
.ttitle { font-weight: 600; color: var(--fg); }
.tsearch { display: flex; align-items: center; gap: 8px; flex: none; padding: 8px 10px;
  color: var(--muted-fg); box-shadow: 0 1px 0 var(--ring-1); }
.tsearch .input { flex: 1; min-width: 0; }
.tlist { flex: 1; overflow: auto; padding: 6px; overscroll-behavior: contain;
  scrollbar-width: thin; scrollbar-color: var(--muted-2) transparent; }
.trow { display: flex; align-items: center; gap: 6px; height: 28px;
  padding: 0 6px 0 calc(4px + var(--d, 0) * 14px); border-radius: var(--r-sm);
  position: relative;
  cursor: pointer; color: var(--fg-2); user-select: none; }
/* The same states as on the page: hover is a thin light line (on the
   row or its element), the selection is filled like the frame's tag. */
.trow:hover, .trow.hover { background: rgb(255 255 255 / 0.04); color: var(--fg);
  box-shadow: inset 0 0 0 1px var(--hov); }
.trow[aria-selected="true"] { background: var(--sel); color: var(--sel-fg);
  box-shadow: 0 2px 8px rgb(0 0 0 / 0.3); }
.trow[aria-selected="true"]:hover, .trow[aria-selected="true"].hover {
  box-shadow: inset 0 0 0 1px rgb(0 0 0 / 0.35), 0 2px 8px rgb(0 0 0 / 0.3); }
.trow[aria-selected="true"] .tk, .trow[aria-selected="true"] .tl { color: var(--sel-fg); }
.trow[aria-selected="true"] .tl { opacity: 0.6; }
.trow[aria-selected="true"] .glyph { filter: saturate(1.4) brightness(0.55); }
.trow[aria-selected="true"] .badge { background: rgb(0 0 0 / 0.1); color: var(--sel-fg); }
.trow.dim .tl { color: var(--muted-fg); }
/* Nesting: a guide line per level above the row. */
.trow[aria-level]:not([aria-level="1"])::before { content: ''; position: absolute;
  top: 0; bottom: 0; left: calc(11px + (var(--d, 0) - 1) * 14px); width: 1px;
  background: var(--ring-1); }
.tc .badge.nest { background: transparent; box-shadow: inset 0 0 0 1px var(--ring-1);
  color: var(--muted-fg); }
.trow.page { margin-bottom: 4px; }
.trow.page .tl { font-family: inherit; font-weight: 500; color: var(--fg-2); }
.tw { flex: none; display: grid; place-items: center; width: 16px; height: 16px;
  border-radius: 3px; color: var(--muted-fg); }
.tw:not(:empty):hover { background: var(--hover); color: var(--fg); }
.tw .i { transition: rotate 150ms ease-out; }
.trow[aria-expanded="true"] .tw .i { rotate: 90deg; }
.tk { flex: none; color: var(--fg); font-weight: 500; }
.tl { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--muted-fg); }
.trow > .i { flex: none; color: var(--muted-fg); }
.trow[aria-selected="true"] > .i { color: var(--sel-fg); }
.trow.dim .tk { color: var(--fg-2); }
.trow.dim[aria-selected="true"] .tk, .trow.dim[aria-selected="true"] .tl { color: var(--sel-fg); }
.tgroup { appearance: none; display: flex; align-items: center; gap: 6px; width: 100%;
  height: 28px; margin-top: 8px; padding: 0 6px; border: 0; border-radius: var(--r-sm);
  background: none; color: var(--muted-fg); font-size: 11px; font-weight: 500;
  text-transform: uppercase; letter-spacing: 0.04em; cursor: pointer; }
.tgroup:hover { background: var(--hover); color: var(--fg-2); }
.tgroup .i { transition: rotate 150ms ease-out; }
.tgroup[aria-expanded="true"] .i { rotate: 90deg; }
.tgroup .muted { margin-left: auto; text-transform: none; letter-spacing: 0; }
.tc { display: flex; gap: 4px; flex: none; margin-left: auto; }
.tc .badge { height: 18px; padding: 0 5px; font-size: 10.5px; }
.tc { align-items: center; }
.selchips { display: flex; flex-wrap: wrap; gap: 4px; }
.stack { display: flex; flex-direction: column; gap: 2px; }
.subhead .muted { text-transform: none; letter-spacing: 0; font-weight: 400; }
.selchip { display: inline-flex; align-items: center; gap: 2px; height: 24px;
  padding: 0 2px 0 8px; border-radius: var(--r-sm); cursor: pointer;
  background: rgb(255 255 255 / 0.08); box-shadow: inset 0 0 0 1px rgb(255 255 255 / 0.2);
  font: 11px var(--mono); color: var(--fg); }
.scopeseg { align-self: stretch; }
.scopeseg .tab { flex: 1; justify-content: center; height: 26px; font-size: 12px; }
.field.scope .fc { gap: 8px; }
.sh .glyph { margin-right: -2px; }
.badge.fx { background: rgb(255 255 255 / 0.1); color: var(--fg-2); }
.tempty { margin: 0; padding: 16px 8px; color: var(--muted-fg); }
.pop { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain;
  scrollbar-width: thin; scrollbar-color: var(--muted-2) transparent; }
.pnone { display: flex; flex-direction: column; align-items: center; gap: 6px;
  padding: 48px 28px; text-align: center; color: var(--fg-2); }
.pnone .i { color: var(--muted-fg); margin-bottom: 4px; }
.pnone p { margin: 0; }
.phead { position: sticky; top: 0; z-index: 1; display: flex; align-items: flex-start;
  gap: 8px; padding: 12px 8px 10px 14px; background: var(--bg);
  box-shadow: 0 1px 0 var(--ring-1); }
.ptitle { flex: 1; min-width: 0; }
.ptitle h3 { margin: 0 0 2px; font: 600 12.5px/1.3 var(--mono); color: var(--fg);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ptitle p { margin: 0; }
.psec { display: flex; flex-direction: column; gap: 4px; padding: 10px 14px; }
.psec + .psec { box-shadow: 0 -1px 0 var(--ring-1); }
.psec.fx { gap: 8px; padding: 10px; }
.psec.fx > .empty, .psec.fx > .btn { margin: 0 4px; }
.pfoot2 { position: sticky; bottom: 0; padding: 10px; background: var(--bg);
  box-shadow: 0 -1px 0 var(--ring-1); }
.addfx { display: flex; flex-direction: column; gap: 6px; }
.cliprow { display: flex; gap: 6px; flex-wrap: wrap; padding: 2px 0; }
.cliprow .btn { flex: 1; justify-content: center; }
.addfx > .btn { align-self: stretch; justify-content: center; }
.addhead { display: flex; align-items: center; gap: 6px; }
.addhead .input { flex: 1; min-width: 0; }
.addlist { display: flex; flex-direction: column; max-height: min(40vh, 300px);
  overflow: auto; padding: 2px; border-radius: var(--r-sm);
  box-shadow: 0 0 0 1px var(--ring-1); scrollbar-width: thin;
  scrollbar-color: var(--muted-2) transparent; }
.addlist > p { padding: 8px; margin: 0; }
.additem { appearance: none; display: flex; align-items: center; gap: 8px; flex: none;
  height: 30px; padding: 0 8px; border: 0; border-radius: 4px; background: none;
  text-align: left; color: var(--fg-2); cursor: pointer; }
.additem:hover, .additem:focus-visible { background: var(--hover); color: var(--fg);
  box-shadow: none; outline: none; }
.additem .aid { margin-left: auto; color: var(--muted-fg); font: 10.5px var(--mono); }
.addhint { margin: 0; color: var(--muted-fg); font-size: 11px; }

/* Effect sections */
.sec { border-radius: var(--r-md); background: var(--surface);
  box-shadow: 0 0 0 1px var(--ring-1); }
.sh { display: flex; align-items: center; gap: 8px; height: 40px; padding: 0 6px 0 8px;
  cursor: pointer; list-style: none; border-radius: var(--r-md); user-select: none; }
.sh::-webkit-details-marker { display: none; }
.sh:hover { background: var(--hover); }
.sh > .i-chevronRight { color: var(--muted-fg); transition: rotate 150ms ease-out; }
.sec[open] > .sh > .i-chevronRight { rotate: 90deg; }
.sh .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; min-width: 0; }
.sh .switch { margin-right: 2px; }
.sb { display: flex; flex-direction: column; gap: 4px; padding: 4px 10px 10px; }
.params { display: flex; flex-direction: column; gap: 4px; padding-bottom: 6px;
  box-shadow: 0 1px 0 var(--ring-1); margin-bottom: 4px; }
.params:empty { display: none; }
.prow .btn.icon.xs { color: var(--muted-fg); }
.subhead { display: flex; align-items: center; justify-content: space-between;
  height: 28px; color: var(--muted-fg); font-size: 11px; font-weight: 500;
  text-transform: uppercase; letter-spacing: 0.04em; }
.subhead .btn { text-transform: none; letter-spacing: 0; font-size: 12px; }
.trigs { border-radius: var(--r-sm); box-shadow: 0 0 0 1px var(--ring-1); overflow: hidden; }
.trig + .trig { box-shadow: 0 -1px 0 var(--ring-1); }
.trig > summary { display: flex; align-items: center; gap: 6px; height: 32px;
  padding: 0 8px 0 4px; cursor: pointer; list-style: none; }
.trig > summary::-webkit-details-marker { display: none; }
.trig > summary:hover { background: var(--hover); }
.trig > summary > .i-chevronRight { color: var(--muted-fg); margin-left: auto;
  transition: rotate 150ms ease-out; }
.trig[open] > summary > .i-chevronRight { rotate: 90deg; }
.trig > summary .btn.icon.xs { color: var(--brand); }
.tsum { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font: 11px var(--mono); color: var(--fg-2); }
.tform { padding: 10px; background: rgb(0 0 0 / 0.18); box-shadow: 0 -1px 0 var(--ring-1); }
.tform .grid { display: grid; grid-template-columns: 72px minmax(0, 1fr);
  align-items: center; gap: 6px 8px; }
.frow { display: contents; }
.frow[hidden] { display: none; }
.frow > .fc .switch { margin: 6px 0; }
.tfoot { display: flex; align-items: center; gap: 6px; margin-top: 10px; }

/* Command palette */
.pal { position: fixed; z-index: 2147483647; top: 16vh; left: 50%; translate: -50% 0;
  width: min(560px, 92vw); border-radius: 14px; background: var(--bg);
  box-shadow: 0 0 0 1px var(--ring-1), 0 24px 64px rgb(0 0 0 / 0.55);
  backdrop-filter: blur(12px); overflow: hidden; }
.psearch { display: flex; align-items: center; gap: 10px; height: 48px; padding: 0 14px;
  box-shadow: 0 1px 0 var(--ring-1); color: var(--muted-fg); }
.psearch input { flex: 1; height: 100%; border: 0; background: none; padding: 0;
  font-size: 14px; color: var(--fg); }
.psearch input::placeholder { color: var(--muted-fg); }
.psearch input:focus-visible { box-shadow: none; }
.pal ul { list-style: none; margin: 0; padding: 6px; max-height: min(52vh, 380px);
  overflow: auto; scrollbar-width: thin; scrollbar-color: var(--muted-2) transparent; }
.pal .ghead { padding: 8px 8px 4px; color: var(--muted-fg); font-size: 11px; font-weight: 500; }
.pal li[role="option"] { display: flex; align-items: center; gap: 10px; height: 36px;
  padding: 0 8px; border-radius: var(--r-md); cursor: pointer; color: var(--fg-2); }
.pal li[role="option"] .i { color: var(--muted-fg); }
.pal li[aria-selected="true"] { background: var(--hover); color: var(--fg); }
.pal li[aria-selected="true"] .i { color: var(--brand); }
.pal .lbl { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pal .chips { display: flex; gap: 4px; margin-left: auto; flex: none; }
.pal .none { padding: 24px 8px; text-align: center; color: var(--muted-fg); }
.pfoot { display: flex; align-items: center; gap: 6px; padding: 8px 14px;
  box-shadow: 0 -1px 0 var(--ring-1); color: var(--muted-fg); font-size: 11px; }
.pfoot span { margin-right: 8px; }

@media (prefers-reduced-motion: reduce) {
  .btn, .tab, .switch, .switch::after, .input, .select, .slider::-webkit-slider-thumb,
  .sh > .i-chevronRight, .trig > summary > .i-chevronRight, .tw .i { transition: none; }
  .box.sel.pulse, .spot.fade { animation: none; }
  .btn:active:not([disabled]) { scale: none; }
}
`
