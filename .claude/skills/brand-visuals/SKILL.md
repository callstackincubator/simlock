---
name: brand-visuals
description: Make or change a Simlock brand visual — a page or section of the website, the social card, the README banner, a slide, a diagram or a video frame — in the brand's colour, type, layout, pixel imagery, motion and words, and regenerate the committed images. Use when a change touches a page, component, style or font under `website/src/`, `website/og/og.html`, `website/src/site/brand.ts` or `website/src/site/content.ts`, or `docs/internal/BRAND.md`, or when the user says "update the landing page", "change the hero", "redo the social card", "make a slide", "draw a diagram of this" or "write the copy for the site". The web console uses `console-design` instead.
---

# Make a brand visual

`docs/internal/BRAND.md` governs every brand visual and the site in
`website/`. The web console has its own guide, and the two share the
orange and nothing else (BRAND.md, "Scope"): for the console, the
`console-design` skill.

Each step names the section of BRAND.md that holds its figures. Read the
section; this skill copies none of them.

What an end-user docs page under `website/src/content/docs/` says has
its own steps: the `write-user-docs` skill (and `change-public-surface`
when code changed too).

## 1. Find what you are making

| You make or change                   | BRAND.md sections                           | Where it lives                                          |
| ------------------------------------ | ------------------------------------------- | ------------------------------------------------------- |
| The home page or one of its sections | Website, Layout, Components                 | `website/src/pages/index.astro` and the home components |
| The hero's stage                     | Website (the hero), Motion                  | `website/src/components/home/Hero.astro` and its files  |
| The 404 page                         | Website, Pixel imagery (the hollow scene)   | `website/src/pages/404.astro`                           |
| A dithered scene                     | Pixel imagery                               | `website/src/components/site/dither.ts`                 |
| The social card or the README banner | Social card and banner                      | `website/og/og.html`                                    |
| A slide, a diagram or a video frame  | Layout (the 16:9 frame), Components, Motion | —                                                       |
| Copy, a headline, a page title       | Words, Type (the two beats)                 | `website/src/site/content.ts`                           |

`website/README.md`, "Where things go", lists every other path in the
site.

## 2. Colour

- The values live in `website/src/site/brand.ts`, and nothing else in the
  site may hold an accent hex. Import the value; a value that changes
  changes there and in the table of BRAND.md, "Colour".
- Use the one accent sparingly, and never for status. An error in a
  pictured UI is white text with an `ERR` label; a device state is grey,
  hatched or dashed, never green or red.
- Text on an accent fill is always dark. Every piece of text meets the
  contrast figure "Colour" gives against its background, and `faint` is
  the dimmest text allowed.

## 3. Type

- Two fonts, both self-hosted from `website/src/fonts/`. The roles,
  sizes, weights and tracking are the table in BRAND.md, "Type".
- A headline has two beats, the second in the accent, with no italics.
- Mono is for labels, commands, ids and metadata, never for sentences.
- Platforms always run iOS, then Android. Hosts run macOS, then Linux.

## 4. Layout and components

- One centred frame with side hairlines, sections that open on a numbered
  hairline row, equal cells divided by hairlines (BRAND.md, "Layout").
- The radius is 0 everywhere. No shadows, no gradients.
- On a phone: one column and no sideways scroll.
- Build from the components BRAND.md, "Components", lists: the lockup,
  the buttons, the window, code, the command bar, the closing.
- A picture of the product (devices, the gateway table, the console) is
  drawn as a diagram in this language, never a screenshot.

## 5. Pixel imagery

All imagery is ordered dithering in three tones (BRAND.md, "Pixel
imagery"). The scenes are generated in
`website/src/components/site/dither.ts`: change a scene there.

- Text never sits on dither. A window or a card on top of it has a solid
  fill.
- Never a photo, a gradient, a landscape or 3D.
- Each scene has its place: the fleet behind the social card and the
  banner, the flow as the quiet backdrop, the hollow only on the 404
  page.

## 6. Motion

Pixel motion moves in steps; UI changes are short (BRAND.md, "Motion").

- Typed text is laid out at full length first, so nothing reflows.
- An animation loads near the viewport and runs only while visible. The
  server HTML and `prefers-reduced-motion` get the finished frame.
- On the hero's stage boxes appear by fading, never by moving, and every
  changing label keeps its size (BRAND.md, "Website").

## 7. Words

- Short and plain, one colleague to another, naming the reader. No
  marketing adjectives, and none of the words BRAND.md, "Words", bans.
- Lead with one Mac, then the cloud it grows into.
- All copy lives in `website/src/site/content.ts`. Page titles are built
  only by `website/src/site/meta.ts`.
- Every command, field and number comes from the user docs under
  `website/src/content/docs/`. Never invent one for a picture.

## 8. Regenerate the committed images

The social card, the banner and the icons under `website/public/` are
generated and committed. Run `pnpm og` in `website/` after changing
`website/src/site/content.ts`, `website/src/site/brand.ts`,
`website/og/og.html`, the hero's `website/src/components/home/story.ts`
or the fleet scene, and commit what it writes. `website/README.md`,
"Commands", says what the command needs installed once.

## 9. Run

When the diff touches `website/`: the website build and its HTTP API
check, a row of "Tests agents run" in the `write-tests` skill. The build
fails on a link to a page or a heading that does not exist
(`website/README.md`).

A change that makes BRAND.md false fixes it in the same change
(`docs/internal/agent-rules/always-in-scope.md` item 1).
