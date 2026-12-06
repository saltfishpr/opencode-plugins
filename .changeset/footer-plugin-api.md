---
"@saltfishpr/opencode-footer": minor
---

Expose a plugin extension API via `@saltfishpr/opencode-footer/contract` so other OpenCode Desktop GUI plugins can register items in the footer.

- Export the `FooterItem` registry (`opencode-footer.item`) for contributing custom UI items with default `side` (`"left"` / `"right"`), `order`, `visibility`, and optional `preview`, wrapped in per-item `ErrorBoundary` isolation.
- Export and provide the `Footer` contract (`opencode-footer`) so other plugins can detect footer availability for fallback rendering and read reactive `isEnabled(id)` and `side(id)` state.
- Upgrade the footer layout to left/right sides and extend Settings › Footer so users can toggle, move between left and right, reorder, and reset all built-in and plugin-registered items while keeping existing display settings compatible.
