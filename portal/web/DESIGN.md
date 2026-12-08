---
name: Plumb portal
typography:
  display:
    fontFamily: "Plumb, Archivo, system-ui, sans-serif"
    fontSize: "clamp(36px, 4.2vw, 58px)"
    fontWeight: 800
  number:
    fontFamily: "Plumb, Archivo, system-ui, sans-serif"
    fontWeight: 800
  ui:
    fontFamily: "Plumb, Figtree, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 500
  body:
    fontFamily: "Plumb, Figtree, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 400
  label:
    fontFamily: "Plumb, Figtree, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 600
  small:
    fontFamily: "Plumb, Figtree, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
  mono:
    fontFamily: "JetBrains Mono, ui-monospace, monospace"
---

# Design System: Plumb portal

## Typography

One family name, two faces (`src/app.css` `@font-face "Plumb"`, both self-hosted variable latin woff2 in `public/fonts/`):

- **Archivo, weights 800-900:** headlines and big numbers only (page h1, the home headline, stat figures). Any rule at
  800 renders Archivo automatically.
- **Figtree, weights 300-700:** every label, link, button and line of body text. Nav links 500 at 15px in a muted
  ink (`--nav-ink`), brighter when active; the logo and one primary button carry the weight.
- **JetBrains Mono:** ids, costs and other machine values.

Floor: no text below 13px. Decided 2026-12-07 (nav round, reference runware.ai: Figtree 14/500, 64px bar, 24px
edges); `briefs/home-redesign.md` has the measurements.

## Edges

One edge system for the home and the app shell: bars 64px tall (56px plus a scrolling tab row on phones), first and
last items 24px from the viewport edge (16px under 600px).
