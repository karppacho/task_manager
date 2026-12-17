import { describe, expect, it } from 'vitest'
import { constrainTreeCamera, fitTreeCamera, treeConnectionPath, validTreeCamera, zoomTreeCamera, type TreeCamera } from './treeCanvasModel'

describe('desktop tree camera', () => {
  it('fits all of a large world with room for controls and never upscales a small company', () => {
    const world = { width: 2600, height: 1200 }, viewport = { width: 900, height: 650 }
    const camera = fitTreeCamera(world, viewport)
    expect(camera.scale).toBeLessThan(1)
    expect(camera.x).toBeGreaterThanOrEqual(0)
    expect(camera.y).toBeGreaterThanOrEqual(0)
    expect(camera.x + world.width * camera.scale).toBeLessThanOrEqual(viewport.width)
    expect(camera.y + world.height * camera.scale).toBeLessThanOrEqual(viewport.height - 70)
    expect(fitTreeCamera({ width: 200, height: 100 }, viewport).scale).toBe(1)
  })
  it('preserves the world point under the cursor when zoom changes or reaches its limits', () => {
    const before: TreeCamera = { scale: .4, x: -80, y: 35, fit: true }, point = { x: 350, y: 270 }
    for (const next of [1, 2, 100, .001]) {
      const after = zoomTreeCamera(before, next, point)
      expect((point.x - after.x) / after.scale).toBeCloseTo((point.x - before.x) / before.scale)
      expect((point.y - after.y) / after.scale).toBeCloseTo((point.y - before.y) / before.scale)
      expect(after.scale).toBeGreaterThanOrEqual(.15)
      expect(after.scale).toBeLessThanOrEqual(2)
      expect(after.fit).toBe(false)
    }
  })
  it('keeps some of a panned large tree reachable and centers a small world after resize', () => {
    const huge = { width: 3000, height: 2000 }, viewport = { width: 900, height: 650 }
    const next = constrainTreeCamera({ x: -1e6, y: 1e6, scale: 1, fit: false }, huge, viewport)
    expect(next.x + huge.width).toBeGreaterThanOrEqual(60)
    expect(next.y).toBeLessThanOrEqual(viewport.height - 120)
    const small = constrainTreeCamera(next, { width: 200, height: 100 }, viewport)
    expect(small.x).toBe(350)
    expect(small.y).toBe(235)
  })
  it('rejects malformed, nonfinite and obsolete saved camera values', () => {
    for (const value of [undefined, null, {}, { x: 0, y: 0, scale: NaN, fit: false }, { x: Infinity, y: 0, scale: 1, fit: false }, { x: 0, y: 0, scale: 3, fit: true }]) {
      expect(validTreeCamera(value as TreeCamera)).toBe(false)
    }
    expect(validTreeCamera({ x: -500, y: 120, scale: 1.5, fit: false })).toBe(true)
  })
  it('joins sibling cards across the free gutter under their own parent', () => {
    const parent = { id: 'a', parentId: '', x: 200, y: 0, width: 190, height: 200 }
    const children = [{ id: 'b', parentId: 'a', x: 50, y: 252, width: 190, height: 240 }, { id: 'c', parentId: 'a', x: 350, y: 252, width: 190, height: 220 }]
    expect(treeConnectionPath(parent, children)).toBe('M295,200V226M145,226H445M145,226V252M445,226V252')
    expect(treeConnectionPath(parent, [])).toBe('')
  })
})
