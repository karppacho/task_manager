export interface TreeCamera { x: number; y: number; scale: number; fit: boolean }
export interface TreeSize { width: number; height: number }
export interface TreeBox extends TreeSize { id: string; parentId: string; x: number; y: number }
export const MIN_TREE_SCALE = .15
export const MAX_TREE_SCALE = 2

/** Saved navigation state may come from an older build or an external history entry. */
export function validTreeCamera(value: TreeCamera | undefined): value is TreeCamera {
  return !!value && [value.x, value.y, value.scale].every(Number.isFinite)
    && value.scale >= MIN_TREE_SCALE && value.scale <= MAX_TREE_SCALE && typeof value.fit === 'boolean'
}

export function constrainTreeCamera(camera: TreeCamera, world: TreeSize, viewport: TreeSize): TreeCamera {
  const width = world.width * camera.scale, height = world.height * camera.scale
  return { ...camera,
    x: width <= viewport.width - 50 ? (viewport.width - width) / 2
      : Math.max(60 - width, Math.min(viewport.width - 60, camera.x)),
    y: height <= viewport.height - 110 ? (viewport.height - 80 - height) / 2
      : Math.max(60 - height, Math.min(viewport.height - 120, camera.y)),
  }
}

export function fitTreeCamera(world: TreeSize, viewport: TreeSize): TreeCamera {
  const scale = Math.max(MIN_TREE_SCALE, Math.min(1, (viewport.width - 50) / Math.max(1, world.width), (viewport.height - 120) / Math.max(1, world.height)))
  return constrainTreeCamera({ scale, x: (viewport.width - world.width * scale) / 2,
    y: (viewport.height - 80 - world.height * scale) / 2, fit: true }, world, viewport)
}

/** Zoom about a screen point; x/y stay in viewport pixels, card coordinates stay in logical pixels. */
export function zoomTreeCamera(camera: TreeCamera, next: number, point: { x: number; y: number }): TreeCamera {
  const scale = Math.max(MIN_TREE_SCALE, Math.min(MAX_TREE_SCALE, next)), ratio = scale / camera.scale
  return { x: point.x - (point.x - camera.x) * ratio, y: point.y - (point.y - camera.y) * ratio, scale, fit: false }
}

export function treeConnectionPath(parent: TreeBox, children: readonly TreeBox[]): string {
  if (!children.length) return ''
  const x = parent.x + parent.width / 2, y = parent.y + parent.height
  const bus = y + Math.min(26, (Math.min(...children.map(box => box.y)) - y) / 2)
  const xs = [x, ...children.map(box => box.x + box.width / 2)]
  return `M${x},${y}V${bus}M${Math.min(...xs)},${bus}H${Math.max(...xs)}`
    + children.map(box => `M${box.x + box.width / 2},${bus}V${box.y}`).join('')
}
