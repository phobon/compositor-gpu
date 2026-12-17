// A glyph per effect (docs/EDITOR.md, E8), tinted by family, so effects
// are told apart at a glance in the tree, the cards and the add list.
// Effects this doesn't know (a site's own) can name one with
// EffectDef.glyph, else get a monogram of their label.

type Family = 'blur' | 'warp' | 'color' | 'light' | 'reveal' | 'motion'

interface Glyph {
  family: Family
  d: string
  /** Dots: a heavier stroke. */
  dots?: true
}

const GLYPHS: Record<string, Glyph> = {
  blur: {
    family: 'blur',
    d: 'M12 3.5c3 4 6 7 6 10.5a6 6 0 0 1-12 0c0-3.5 3-6.5 6-10.5z'
  },
  progressiveBlur: { family: 'blur', d: 'M4 6h16M6 10h12M8 14h8M10 18h4' },
  displace: {
    family: 'warp',
    d: 'M3 9c3-3 6 3 9 0s6-3 9 0M3 15c3-3 6 3 9 0s6-3 9 0'
  },
  lens: {
    family: 'warp',
    d: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5L20 20'
  },
  edgeLens: {
    family: 'warp',
    d: 'M4 5h16v14H4zM4 9c4 1.5 12 1.5 16 0M4 15c4-1.5 12-1.5 16 0'
  },
  ripple: {
    family: 'warp',
    d: 'M12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM12 19a7 7 0 1 0 0-14 7 7 0 0 0 0 14z'
  },
  rgbSplit: {
    family: 'color',
    d: 'M9.5 9.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM14.5 9.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 5a4 4 0 1 0 0 8 4 4 0 0 0 0-8z'
  },
  glitchSlices: { family: 'color', d: 'M4 6h10M8 10h12M4 14h9M10 18h10' },
  vignette: {
    family: 'light',
    d: 'M4 5h16v14H4zM12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z'
  },
  cursorGlow: {
    family: 'light',
    d: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8'
  },
  glow: {
    family: 'light',
    d: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z'
  },
  spotlight: {
    family: 'light',
    d: 'M9 3h6l3 10H6zM5 20.5c2-1.3 4.4-2 7-2s5 .7 7 2'
  },
  clickRipple: {
    family: 'light',
    d: 'M12 12h.01M8.5 12a3.5 3.5 0 0 1 7 0M5 12a7 7 0 0 1 14 0M5 16h14'
  },
  shockwave: {
    family: 'light',
    d: 'M12 12h.01M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1'
  },
  dissolve: {
    family: 'reveal',
    d: 'M5 5h.01M9 5h.01M13 7h.01M5 9h.01M9 11h.01M15 11h.01M19 15h.01M11 16h.01M6 15h.01M17 19h.01M13 19h.01',
    dots: true
  },
  reveal: {
    family: 'reveal',
    d: 'M4 4h16M4 4v16M20 4v16M8.5 4v10M12 4v13M15.5 4v7'
  },
  develop: {
    family: 'reveal',
    d: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.5 9h.01'
  },
  textStagger: {
    family: 'reveal',
    d: 'M3.5 18l3.5-11 3.5 11M4.8 14h4.4M13.5 18l3.5-11 3.5 11M14.8 14h4.4'
  },
  motion: { family: 'motion', d: 'M4 12h14M14 7l5 5-5 5M4 7v10' },
  hoverTilt: { family: 'motion', d: 'M6 8l10-3 2 11-10 3z' },
  rowHover: { family: 'motion', d: 'M4 6h16M4 12h16M4 18h16M2 12h.01' },
  pageTransition: {
    family: 'motion',
    d: 'M4 5h10v14H4zM10 9h10v12H10'
  },
  trail: {
    family: 'motion',
    d: 'M4 19c4 0 4-7 8-7s4-6 8-6M20 6h.01'
  }
}

// Trails share one glyph.
for (const id of ['touchTrail', 'trailPage', 'trailImage']) {
  GLYPHS[id] = GLYPHS.trail as Glyph
}

const NS = 'http://www.w3.org/2000/svg'

/** A tinted tile with the glyph of effect `id` (`label` for the
 * monogram fallback; `name` from EffectDef.glyph). */
export function effectGlyph(
  id: string,
  label: string,
  size = 18,
  name?: string
): HTMLElement {
  const g = GLYPHS[name ?? id] ?? GLYPHS[id]
  const tile = document.createElement('span')
  tile.className = `glyph g-${g?.family ?? 'other'}`
  tile.style.setProperty('--gs', `${size}px`)
  tile.title = label
  tile.setAttribute('aria-hidden', 'true')
  if (!g) {
    tile.textContent = (label.trim()[0] ?? '?').toUpperCase()
    return tile
  }
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  const p = document.createElementNS(NS, 'path')
  p.setAttribute('d', g.d)
  p.setAttribute('fill', 'none')
  p.setAttribute('stroke', 'currentColor')
  p.setAttribute('stroke-width', g.dots ? '3' : '2')
  p.setAttribute('stroke-linecap', 'round')
  p.setAttribute('stroke-linejoin', 'round')
  svg.append(p)
  tile.append(svg)
  return tile
}

/** The glyph tiles' styles (in the editor's shadow root). */
export const GLYPH_CSS = `
.glyph { flex: none; display: inline-grid; place-items: center;
  width: var(--gs); height: var(--gs); border-radius: calc(var(--gs) * 0.28);
  font: 700 calc(var(--gs) * 0.55) / 1 var(--mono); color: var(--gc);
  background: color-mix(in srgb, var(--gc) 16%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--gc) 28%, transparent); }
.glyph svg { width: 72%; height: 72%; }
.g-blur { --gc: #6fb1ff; }
.g-warp { --gc: #a493ff; }
.g-color { --gc: #ff7ab8; }
.g-light { --gc: #ffc35a; }
.g-reveal { --gc: #5fd6a4; }
.g-motion { --gc: #5fd0e6; }
.g-other { --gc: #b4b4bd; }
`
