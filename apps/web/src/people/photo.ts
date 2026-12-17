/** Side of the stored square photo; enough for the 72 px card avatar on a 3x screen. */
export const AVATAR_SIZE = 256

async function decode(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; release: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      // 'from-image' applies the EXIF rotation, so phone photos are not sideways.
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() }
    } catch {
      // Fall through to an <img> element (older Safari, unusual formats).
    }
  }
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, release: () => URL.revokeObjectURL(url) }
  } catch {
    URL.revokeObjectURL(url)
    throw new Error('Не удалось открыть картинку. Выберите JPG, PNG или WebP.')
  }
}

/** The centre square of the picked picture, scaled to 256×256 and encoded as JPEG. */
export async function squareAvatar(file: Blob): Promise<Blob> {
  const { source, width, height, release } = await decode(file)
  try {
    const side = Math.min(width, height)
    if (!side) throw new Error('Не удалось открыть картинку. Выберите JPG, PNG или WebP.')
    const canvas = document.createElement('canvas')
    canvas.width = AVATAR_SIZE
    canvas.height = AVATAR_SIZE
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Браузер не смог обработать картинку.')
    // JPEG has no transparency: put PNG/WebP with an alpha channel on white.
    context.fillStyle = '#fff'
    context.fillRect(0, 0, AVATAR_SIZE, AVATAR_SIZE)
    context.imageSmoothingQuality = 'high'
    context.drawImage(source, (width - side) / 2, (height - side) / 2, side, side, 0, 0, AVATAR_SIZE, AVATAR_SIZE)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85))
    if (!blob) throw new Error('Не удалось подготовить фото.')
    return blob
  } finally {
    release()
  }
}
