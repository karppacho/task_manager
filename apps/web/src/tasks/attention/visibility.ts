import { topOverlayRoot } from '../../nav/overlayRoots'

export function insideAttentionViewport(rect: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right' | 'width' | 'height'>, width: number, height: number): boolean {
  return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.left >= 0 && rect.bottom <= height && rect.right <= width
}

/** Intersection alone does not mean the user saw the row: dialogs, drawers and fixed bars can cover it. */
export function attentionRowVisible(node: HTMLElement): boolean {
  if (!node.isConnected || document.visibilityState !== 'visible') return false
  // Lower dialogs/drawers can remain mounted beneath this card. Only the top root and actual hit tests matter.
  if (!topOverlayRoot().contains(node)) return false
  const rect = node.getBoundingClientRect(), style = getComputedStyle(node)
  if (style.visibility !== 'visible' || style.display === 'none' || !insideAttentionViewport(rect, document.documentElement.clientWidth, window.innerHeight)) return false
  const points = [[rect.left + 2, rect.top + 2], [rect.right - 2, rect.top + 2], [rect.left + rect.width / 2, rect.top + rect.height / 2], [rect.left + 2, rect.bottom - 2], [rect.right - 2, rect.bottom - 2]]
  return points.every(([x, y]) => { const hit = document.elementFromPoint(x, y); return hit !== null && (hit === node || node.contains(hit)) })
}
