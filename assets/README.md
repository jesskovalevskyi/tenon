# Brand assets

Hand-written, flat, geometric. One accent color (`#F5A524`) on an ink tile (`#0F172A`),
white (`#F8FAFC`) for the counter-block. No gradients, no text inside the favicon.

| File | What it is |
| --- | --- |
| `favicon.svg` | The mark: a white tenon block whose peg seats in the amber mortised block. Rounded 64×64 tile. |
| `favicon.ico` | 16/32/48 px raster of `favicon.svg`, for legacy browsers. |
| `apple-touch-icon.png` | 180×180 full-bleed square (no rounded corners; iOS applies its own mask). |
| `logo.svg` | Mark plus the "Tenon" wordmark, 240×64. |

Served by `server.mjs` at `/favicon.svg`, `/favicon.ico`, `/apple-touch-icon.png` and
`/logo.svg` (public, every surface, `cache-control: public, max-age=86400`). Referenced in
`<head>` on every page, and as the header logo on the landing page, `/login`, `/privacy`,
`/terms` and `/agents.md` (HTML).

The ICO/PNG are generated from the SVG with `cairosvg` + Pillow; regenerate them if the mark
changes (apple-touch uses the same paths on a square `#0F172A` background).
