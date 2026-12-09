import type { Placement, Rect2, Vec2 } from './types'

/**
 * Tile copies of an overlay to cover a face (the "Cover face" feature).
 *
 * The copies are laid out on a seamless, axis-aligned grid in the face's (u, v)
 * mm frame, stepping by the template's own size (edge-to-edge, no gap). The grid
 * is **phase-aligned to the template's own centre** — one copy sits exactly
 * where the template is, and the rest tile outward from it to fill the
 * margin-inset region. So the overlay you placed becomes the first tile and
 * neighbours extend from it; boundary copies overhang and are cropped to the
 * real face shape by `engraveFace`'s clip, so the end is "cut to fit".
 *
 * Copies share the template's decoded `image` by reference (immutable) and get
 * their own `center`/`cut`/`text` so each stays independently editable. The
 * caller is expected to replace the template itself with this grid (the template
 * becomes the tile at its own position — no duplicate / overlap).
 */

/** Hard cap on generated copies — keeps huge grids (tiny tile on a big face) sane. */
export const COVER_MAX_TILES = 400

export interface CoverResult {
  tiles: Placement[]
  /** True if the full grid exceeded `maxTiles` and was capped. */
  truncated: boolean
}

export function coverFaceTiles(
  template: Placement,
  bbox: Rect2,
  marginMm: number,
  maxTiles = COVER_MAX_TILES
): CoverResult {
  const w = Math.max(0.2, template.size[0])
  const h = Math.max(0.2, template.size[1])

  // Margin-inset region to cover (same inset the engrave clip uses).
  const minU = bbox.min[0] + marginMm
  const maxU = bbox.max[0] - marginMm
  const minV = bbox.min[1] + marginMm
  const maxV = bbox.max[1] - marginMm
  if (maxU <= minU || maxV <= minV) return { tiles: [], truncated: false }

  // Phase-align the grid to the template's own centre: a copy lands exactly at
  // (cu0, cv0) and the rest step outward by the tile size.
  const cu0 = template.center[0]
  const cv0 = template.center[1]
  // Column/row index ranges whose tiles can still overlap the inset. A wide
  // range is generated and filtered by the per-tile overlap test below.
  const iMin = Math.floor((minU - cu0) / w) - 1
  const iMax = Math.ceil((maxU - cu0) / w) + 1
  const jMin = Math.floor((minV - cv0) / h) - 1
  const jMax = Math.ceil((maxV - cv0) / h) + 1

  const tiles: Placement[] = []
  let truncated = false
  for (let j = jMin; j <= jMax; j++) {
    for (let i = iMin; i <= iMax; i++) {
      const cu = cu0 + i * w
      const cv = cv0 + j * h
      // Keep only copies whose rect overlaps the inset region, so none is fully
      // outside (engrave would otherwise warn + skip it). Boundary copies
      // overhang and are cropped by the face clip.
      if (cu + w / 2 <= minU || cu - w / 2 >= maxU || cv + h / 2 <= minV || cv - h / 2 >= maxV) continue
      if (tiles.length >= maxTiles) {
        truncated = true
        return { tiles, truncated }
      }
      tiles.push(cloneTile(template, [cu, cv]))
    }
  }
  return { tiles, truncated }
}

/** A copy of `template` at `center`: transform/cut cloned, image shared by ref. */
function cloneTile(p: Placement, center: Vec2): Placement {
  return {
    center: [center[0], center[1]],
    size: [p.size[0], p.size[1]],
    rotation: p.rotation,
    image: p.image,
    cut: { ...p.cut },
    ...(p.text ? { text: { ...p.text } } : {}),
    tiled: true // so a later Cover replaces this grid instead of stacking
  }
}
