import type { AtomView } from '@dsh-slop/workbench-contract'
import { LABEL_FONT, type CellLabel } from './cell-labels.ts'

/** Labels as they stand over the view, which is `width` CSS pixels wide. */
export interface ImageLabels { readonly labels: readonly CellLabel[]; readonly width: number; readonly color: string; readonly halo: string }

/** The labels are HTML, so the picture has to be opened and written once more to include them. */
async function withLabels(png: Blob, { labels, width, color, halo }: ImageLabels): Promise<Blob> {
  if (labels.length === 0) return png
  const canvas = document.createElement('canvas'), context = canvas.getContext('2d')
  if (context === null) return png
  const picture = await createImageBitmap(png)
  canvas.width = picture.width
  canvas.height = picture.height
  context.drawImage(picture, 0, 0)
  picture.close()
  context.scale(canvas.width / width, canvas.width / width)
  Object.assign(context, { font: `${LABEL_FONT}px ui-monospace, Menlo, Consolas, monospace`, textAlign: 'center', textBaseline: 'middle', lineJoin: 'round', lineWidth: 3, strokeStyle: halo, fillStyle: color })
  for (const { text, x, y, upright } of labels) {
    context.save()
    context.translate(x, y)
    if (upright) context.rotate(-Math.PI / 2)
    context.strokeText(text, 0, 0)
    context.fillText(text, 0, 0)
    context.restore()
  }
  return new Promise(resolve => { canvas.toBlob(blob => { resolve(blob ?? png) }, 'image/png') })
}

/** Copies the view as PNG. Saves a file instead where the browser offers no image clipboard, such as plain HTTP. */
export async function copyImage(view: AtomView, name: string, labels: ImageLabels): Promise<'copied' | 'saved'> {
  view.setStyle({ showAxes: true })
  const png = view.capture({ scale: 2 }).finally(() => { view.setStyle({ showAxes: false }) }).then(blob => withLabels(blob, labels))
  if (typeof ClipboardItem === 'function' && navigator.clipboard?.write !== undefined) {
    try {
      // Safari only accepts the write while the click is being handled, so it gets the promise, not the result.
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
      return 'copied'
    } catch { /* Not allowed here: save it. */ }
  }
  const url = URL.createObjectURL(await png), link = document.createElement('a')
  link.href = url
  link.download = `${name.replace(/[^\p{L}\p{N}._-]+/gu, '_')}.png`
  link.click()
  setTimeout(() => { URL.revokeObjectURL(url) }, 10_000)
  return 'saved'
}
