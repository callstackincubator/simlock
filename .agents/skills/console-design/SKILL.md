---
name: console-design
description: Draw or restyle anything in the operator's web console so it matches the reference renders — pick the tokens, compose the design-system components, keep text from overflowing, keep contrast and both themes, and check the look in a browser. Use when a change touches a `.css` or `.tsx` file under `ui/src/ds/` or `ui/src/screens/`, a colour, size, spacing, pill, table, chart or layout of the console, or `docs/internal/DESIGN.md`, or when the user says "restyle", "match the render", "make this look like the design", "add a component to the console" or "fix the contrast". The website and every other brand visual use `brand-visuals` instead.
---

# Design the console

The console's look has one reference: the renders in
`docs/internal/console-redesign/renders/` and the prototype that draws
them, `docs/internal/console-redesign/prototype/d.mjs`.
`docs/internal/DESIGN.md` is the same look in words. When the guide and a
render disagree, the render wins and the guide gets fixed; only the
amendments DESIGN.md writes out (Fleet, Baselines, the sidebar control,
WCAG-AA contrast) permit a difference.

The steps below name the section of DESIGN.md or of `ui/AGENTS.md` that
holds each figure. Read the section; this skill copies none of them.

A new page's code follows "Adding a page" in `ui/AGENTS.md`. A console
screen is public surface: the `change-public-surface` skill.

## 1. Open the render, then the section

Open the render of the page you change before any code. Then read the
part of DESIGN.md for what you draw:

| You change                                       | DESIGN.md section                      |
| ------------------------------------------------ | -------------------------------------- |
| A font, a size, a weight, a label                | Type                                   |
| A colour, a status, a tint                       | Colour                                 |
| A radius, a border, a gap, a control's height    | Shape and space                        |
| A page's grid, a breakpoint, text that can grow  | Layout                                 |
| A sidebar, card, pill, button, table, chart, row | Components, under the component's name |
| Focus, keys, motion, the words on the page       | Focus, keyboard, motion, voice         |
| The Settings page                                | Settings page                          |
| Something a render draws another way             | the amendment sections at the end      |

## 2. Use a token, never a literal

Every colour is a custom property on `:root`, and the sizes are tokens
too. They live in `ui/src/ds/foundation.css`. A value the guide names is
used through its token. A token that changes, or a new one, changes
DESIGN.md and that file together (DESIGN.md, opening paragraph).

Dark is the designed theme and the one the renders show. The light theme
keeps the same structure with its own values (DESIGN.md, "Colour"), and
the operator's theme choice overrides the system's both ways, so a colour
is set in each palette block of that file.

## 3. Compose the design-system components

- The components live in `ui/src/ds/`. A screen composes them and draws
  nothing of its own that one of them draws (DESIGN.md, "Components").
- `ui/src/ds/` knows nothing of Simlock's data: its props are plain
  values. A screen imports only `ds` and `state` (`ui/AGENTS.md`,
  "Layers"; lint holds it).
- Nothing sets a `style` element, because of the page's
  Content-Security-Policy. A level reaches CSS as a custom property
  through React's `style` prop, as `Meter` does (`ui/AGENTS.md`, "Look").

## 4. Keep the rules every page keeps

They are the "Look" list in `ui/AGENTS.md`, with the figures in DESIGN.md:

- Colour is never the only signal. A status is a pill with the daemon's
  own word; a meter or a ring only shades a figure printed beside it.
- Orange is brand and interaction only, never a state. Danger is
  `--status-error`.
- Text that can grow (a hostname, a holder, a device, a baseline) is cut
  on one line with the whole value in `title`. A holder id is shortened
  in the middle by the one helper in `ui/src/model/`. A status pill never
  shares a line with such text.
- Counts live in the page header or a group header, never on a filter or
  a tab. A tab never duplicates a section already on the page.
- Motion is short, never loops, and stops under
  `prefers-reduced-motion`. Charts never animate.
- The words follow "voice" in DESIGN.md: the CLI's names, verbs on
  buttons, no subtitle that explains.

## 5. Keep the layout at every width

The pages are designed at one desktop size, where every page fits with no
page scroll and only lists and feeds scroll inside their card. Below it
the grids give in the order DESIGN.md, "Layout", lists. No page scrolls
sideways at any width that section names:
`e2e/console/breakpoints.spec.ts` checks every page at each.

## 6. Keep the contrast

Every text and background pair meets WCAG AA (DESIGN.md, "Colour").

- `ui/src/ds/contrast.test.ts` computes the ratio of every chip, pill
  and button pairing from the tokens, in both themes.
- The axe check in `e2e/console/browser-checks.spec.ts` runs in both
  themes. It evaluates `color-contrast`; never suppress it.
- A reference colour that fails AA: change only that colour and keep the
  reference's geometry, type and fills. Record the selector, the colours,
  the ratios and paired images, as "Sidebar and contrast reference
  amendments" in DESIGN.md does.

## 7. A difference from a render is written down

A page that must differ from its render (the daemon has no such data, an
action does not exist) differs only under an amendment section in
DESIGN.md that says what differs and what still holds. Read the Fleet and
Baselines amendments for the shape. The original render files stay
unchanged.

## 8. Run

- What a page does is a DOM test; a rule of the model is a unit test
  (`ui/AGENTS.md`, "Tests").
- happy-dom lays nothing out. Geometry, overflow, colour, focus and axe
  are checked in the browser lane, `e2e/console/`: run the console specs
  the change touches.
- When a page's look changes, take the console screenshots and open the
  pictures the change touched. The command writes pictures of both
  themes and compares nothing.

The commands are the rows of "Tests agents run" in the `write-tests`
skill.
