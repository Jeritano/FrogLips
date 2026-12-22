# Froglips UI kit

Token-styled primitives. The design-system foundation for Froglips: adopt these
incrementally in place of hand-rolled markup so styling + a11y stay centralized.

## Layers

1. **Tokens** — `src/styles/tokens.css`. Color tiers, semantic colors, light+dark
   themes, plus the 2026-05-31 additions: font-weight, line-height, elevation
   (`--elev-1..4`), motion (`--dur-*`, `--ease-*`), and a `prefers-reduced-motion`
   guard. **Resolve component values to tokens — avoid raw colors/spacing.**
2. **Primitives** — `src/components/ui/*`. Import from `components/ui`:
   ```tsx
   import { Button, Input, Textarea, Badge, Spinner, Kbd } from "../ui";
   ```
3. **Accessible components (Radix-backed)** — the `Dialog`, `Tooltip`,
   `DropdownMenu`, `Tabs` and `Switch` wrappers (and `Card` and `IconButton`)
   were removed as unused, and Radix is not a dependency now. Re-add a wrapper
   here, styled with tokens in `src/styles/ui.css`, when a real consumer
   appears.

## Setup

- `ui.css` is bundled via `App.css`’s `@import` chain — no per-component import.

## Adoption (incremental — do NOT mass-migrate)

Replace one component family at a time, lowest-risk first, verifying visually:

| Hand-rolled today                 | Replace with                                        |
| --------------------------------- | --------------------------------------------------- |
| `<button className="...">`        | `<Button variant size>`                             |
| `title="…"` tooltips (mouse-only) | a `Tooltip` wrapper, once re-added                  |
| absolutely-positioned menus       | a `DropdownMenu` wrapper, once re-added             |
| `ConfirmDialog` / modal kit       | a `Dialog` wrapper, once re-added                   |
| ad-hoc toggle checkboxes          | a `Switch` wrapper, once re-added                   |
| tab bars                          | a `Tabs` wrapper, once re-added                     |

The legacy per-feature CSS (`chat.css`, `panels.css`, …) and the `ui-` kit
coexist by namespace, so migration is page-by-page with no big-bang rewrite.

## Why this over shadcn/Tailwind

Froglips already had a strong token layer + ~6,900 lines of working CSS. Adopting
Tailwind would mean rewriting all of it. The token approach keeps the existing
look and migrates incrementally; headless Radix wrappers for keyboard and focus
behaviour can be added back one at a time when a component needs them.
