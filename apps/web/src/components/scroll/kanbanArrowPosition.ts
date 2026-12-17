/** The approved mobile position, in board coordinates; arrows are 44px circles. */
export function kanbanArrowPosition(board: { top: number; bottom: number; height: number }, viewport: { top: number; height: number }) {
  const bottom = viewport.top + viewport.height
  const anchor = board.top + Math.min(160, board.height / 2)
  const center = Math.min(board.bottom - 22, Math.max(board.top + 22, anchor, viewport.top + viewport.height / 2))
  return {
    top: center - board.top,
    hidden: board.height < 44 || center - 22 < viewport.top || center + 22 > bottom,
  }
}
