import { CAPACITY_SHOT_MAX_BYTES, CAPACITY_SHOT_TYPES } from '@/lib/capacityBoard'

/** The longest edge a stored screenshot keeps; bigger pictures are shrunk before they are uploaded. */
const MAX_EDGE = 1800
/** A picture at or under this size goes up exactly as it is. */
const KEEP_AS_IS_BYTES = 1_500_000

/** The images in a paste or drop: only PNG, JPEG and WebP count. */
export function imagesFrom(files: ArrayLike<File> | null | undefined): File[] {
  return Array.from(files ?? []).filter((f) => CAPACITY_SHOT_TYPES.includes(f.type))
}

/** How many of the dropped or picked files were not usable images, so the page can say so. */
export function rejectedCount(files: ArrayLike<File> | null | undefined): number {
  return Array.from(files ?? []).length - imagesFrom(files).length
}

/**
 * The picture to upload: small ones unchanged, big ones shrunk to MAX_EDGE on the long side and re-saved (PNG stays PNG, so text in a
 * screenshot stays sharp; photos become JPEG). Where the browser cannot draw it, the original is used. Throws when it is still over the cap.
 */
export async function prepareShot(file: Blob): Promise<Blob> {
  let out: Blob = file
  if (file.size > KEEP_AS_IS_BYTES && typeof createImageBitmap === 'function' && typeof document !== 'undefined') {
    try {
      const bmp = await createImageBitmap(file)
      const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(bmp.width * scale))
      canvas.height = Math.max(1, Math.round(bmp.height * scale))
      canvas.getContext('2d')?.drawImage(bmp, 0, 0, canvas.width, canvas.height)
      const type = file.type === 'image/png' && scale < 1 ? 'image/png' : 'image/jpeg'
      const resized = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.85))
      if (resized && resized.size < file.size) out = resized
    } catch { /* keep the original */ }
  }
  if (out.size > CAPACITY_SHOT_MAX_BYTES) throw new Error('That picture is too big (8 MB at most). Crop it and try again.')
  return out
}
