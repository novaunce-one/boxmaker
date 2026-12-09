import { describe, expect, it } from 'vitest'
import { coverFaceTiles, COVER_MAX_TILES } from './tiling'
import { DEFAULT_CUT, type ImageSource, type Placement, type Rect2 } from './types'

const img: ImageSource = { width: 2, height: 2, rgba: new Uint8ClampedArray(16) }

function tile(w: number, h: number, center: [number, number] = [27, 17]): Placement {
  return { center, size: [w, h], rotation: 0, image: img, cut: { ...DEFAULT_CUT } }
}

// A face whose (u,v) bounds are [0,54]×[0,34]; with margin 2 the inset is 50×30.
const bbox: Rect2 = { min: [0, 0], max: [54, 34] }

describe('coverFaceTiles', () => {
  it('fills the inset with a touching grid phase-aligned to the template', () => {
    // Template at the inset centre (27, 17); inset is [2,52]×[2,32].
    const { tiles, truncated } = coverFaceTiles(tile(10, 10, [27, 17]), bbox, 2)
    expect(truncated).toBe(false)
    const us = [...new Set(tiles.map((t) => t.center[0]))].sort((a, b) => a - b)
    const vs = [...new Set(tiles.map((t) => t.center[1]))].sort((a, b) => a - b)
    // Copies step by exactly the tile size (seamless, no overlap).
    for (let i = 1; i < us.length; i++) expect(us[i] - us[i - 1]).toBeCloseTo(10, 6)
    for (let i = 1; i < vs.length; i++) expect(vs[i] - vs[i - 1]).toBeCloseTo(10, 6)
    // A copy sits exactly on the template's centre (it becomes the first tile).
    expect(us.some((u) => Math.abs(u - 27) < 1e-6)).toBe(true)
    expect(vs.some((v) => Math.abs(v - 17) < 1e-6)).toBe(true)
  })

  it('lets boundary copies overhang (to be cropped later), covering the edges', () => {
    const { tiles } = coverFaceTiles(tile(10, 10, [27, 17]), bbox, 2)
    const minCenterU = Math.min(...tiles.map((t) => t.center[0]))
    const maxCenterU = Math.max(...tiles.map((t) => t.center[0]))
    // Left/right copies reach past the inset edges (2 and 52) once half the tile is added.
    expect(minCenterU - 5).toBeLessThanOrEqual(2)
    expect(maxCenterU + 5).toBeGreaterThanOrEqual(52)
  })

  it('does not overlap: neighbours are exactly one tile-size apart', () => {
    const { tiles } = coverFaceTiles(tile(12, 8, [20, 15]), bbox, 2)
    // Group by row; within a row, adjacent u-centres differ by the width (12).
    const byV = new Map<number, number[]>()
    for (const t of tiles) {
      const k = Math.round(t.center[1] * 1e3)
      ;(byV.get(k) ?? byV.set(k, []).get(k)!).push(t.center[0])
    }
    for (const us of byV.values()) {
      us.sort((a, b) => a - b)
      for (let i = 1; i < us.length; i++) expect(us[i] - us[i - 1]).toBeCloseTo(12, 6)
    }
  })

  it('copies are independent (own center/cut) but share the image', () => {
    const src = tile(10, 10)
    const { tiles } = coverFaceTiles(src, bbox, 2)
    expect(tiles[0].image).toBe(src.image) // shared by reference
    expect(tiles[0].cut).not.toBe(src.cut) // cloned
    expect(tiles[0].center).not.toBe(tiles[1].center) // each copy its own center array
    expect(tiles[0].center[0]).not.toBe(tiles[1].center[0]) // and distinct positions
  })

  it('marks every copy as tiled so re-covering can replace them', () => {
    const { tiles } = coverFaceTiles(tile(10, 10), bbox, 2)
    expect(tiles.every((t) => t.tiled === true)).toBe(true)
  })

  it('caps a tiny tile on a big face and flags truncation', () => {
    const { tiles, truncated } = coverFaceTiles(tile(0.5, 0.5), bbox, 2)
    expect(truncated).toBe(true)
    expect(tiles.length).toBe(COVER_MAX_TILES)
  })

  it('returns nothing when the margin leaves no inset', () => {
    const { tiles } = coverFaceTiles(tile(10, 10), { min: [0, 0], max: [3, 3] }, 2)
    expect(tiles).toHaveLength(0)
  })
})
