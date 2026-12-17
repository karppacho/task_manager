export interface MenuViewport { left: number; top: number; width: number; height: number }
export interface MenuAnchor { left: number; top: number; bottom: number }

/** Fixed coordinates in the visible viewport, including a raised keyboard or a zoomed visual viewport. */
export function attachmentMenuPosition(anchor: MenuAnchor, menu: { width: number; height: number }, viewport: MenuViewport) {
  const inset = 8
  const gap = 6
  const left = viewport.left + inset
  const top = viewport.top + inset
  const right = viewport.left + viewport.width - inset
  const bottom = viewport.top + viewport.height - inset
  const above = Math.max(0, anchor.top - gap - top)
  const below = Math.max(0, bottom - anchor.bottom - gap)
  const upwards = above >= below
  const room = Math.max(above, below)
  // With less than one row beside the button, use the viewport itself and allow overlap rather than hiding every source.
  const viewportHeight = Math.max(0, bottom - top)
  const maxHeight = Math.min(room >= 44 ? room : viewportHeight, viewportHeight)
  const height = Math.min(menu.height, maxHeight)
  const width = Math.min(menu.width, Math.max(0, right - left))
  return {
    left: Math.max(left, Math.min(anchor.left, right - width)),
    top: Math.max(top, Math.min(upwards ? anchor.top - gap - height : anchor.bottom + gap, bottom - height)),
    width,
    maxHeight,
  }
}
